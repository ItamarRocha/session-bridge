import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { antigravityContextHook } from '../src/context-hook.js';
import { startMonitor } from '../src/monitor.js';
import { Sessions } from '../src/sessions.js';
import { Store } from '../src/store.js';

const run = promisify(execFile);
const entry = resolve('dist/cli.js');
const CODEX_ID = '11111111-1111-4111-8111-111111111111';
const CLAUDE_ID = '22222222-2222-4222-8222-222222222222';
const AGY_ID = '33333333-3333-4333-8333-333333333333';
const NATIVE_QUEUE_ID = '12345678-1234-4234-8234-123456789012';

const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
);

function cleanEnv(extra: Record<string, string> = {}) {
  const env = { ...baseEnv, ...extra };
  if (!('CODEX_THREAD_ID' in extra)) delete env.CODEX_THREAD_ID;
  if (!('CLAUDE_SESSION_ID' in extra)) delete env.CLAUDE_SESSION_ID;
  if (!('ANTIGRAVITY_CONVERSATION_ID' in extra)) delete env.ANTIGRAVITY_CONVERSATION_ID;
  return env;
}

function fakeCodex(home: string) {
  const command = join(home, 'fake-codex');
  const capture = join(home, 'native-queue.jsonl');
  writeFileSync(
    command,
    `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify(args) + '\\n');\nconsole.log('Queued message ${NATIVE_QUEUE_ID} for thread ' + args[2] + '.');\n`,
    { mode: 0o700 },
  );
  return {
    command,
    queued: (): string[][] => readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
  };
}

function extractToken(text: string): string {
  const match = /\{"notificationToken":"([^"\n]+)"\}/.exec(text);
  assert.ok(match, `Expected notificationToken in notice: ${text}`);
  return match[1]!;
}

function createV4Database(home: string) {
  const file = join(home, 'bridge.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE peers (
        id TEXT PRIMARY KEY, host TEXT NOT NULL CHECK (host IN ('codex','claude')),
        label TEXT NOT NULL, native_session_id TEXT, endpoint TEXT,
        created_at INTEGER NOT NULL, closed_at INTEGER,
        ticket_hash TEXT UNIQUE, attached_at INTEGER,
        status_text TEXT, status_updated_at INTEGER,
        receiver_owner TEXT, receiver_checked_at INTEGER, receiver_expires_at INTEGER
      );
      CREATE TABLE pairings (
        id TEXT PRIMARY KEY, a TEXT NOT NULL REFERENCES peers(id), b TEXT NOT NULL REFERENCES peers(id),
        created_at INTEGER NOT NULL, closed_at INTEGER, CHECK (a < b)
      );
      CREATE UNIQUE INDEX active_pair ON pairings(a,b) WHERE closed_at IS NULL;
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, pairing_id TEXT NOT NULL REFERENCES pairings(id),
        from_peer TEXT NOT NULL REFERENCES peers(id), to_peer TEXT NOT NULL REFERENCES peers(id),
        kind TEXT NOT NULL CHECK (kind IN ('request','reply','notice')), body TEXT NOT NULL,
        reply_to TEXT UNIQUE REFERENCES messages(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        delivery TEXT NOT NULL DEFAULT 'stored' CHECK (delivery IN ('stored','dispatching','submitted','unknown')),
        delivery_detail TEXT, acknowledged_at INTEGER, claim_id TEXT, claim_expires_at INTEGER,
        answered_by TEXT REFERENCES messages(id), cancelled_at INTEGER,
        idempotency_key TEXT, input_hash TEXT,
        notified_at INTEGER, notified_by TEXT,
        UNIQUE(from_peer,idempotency_key), CHECK (from_peer <> to_peer)
      );
      CREATE INDEX inbox ON messages(to_peer,acknowledged_at,created_at);
      CREATE TABLE inbox_notifications (
        id TEXT PRIMARY KEY, recipient_key TEXT NOT NULL, to_peer TEXT NOT NULL REFERENCES peers(id),
        state TEXT NOT NULL CHECK (state IN ('pending','submitting','submitted','unknown')),
        created_at INTEGER NOT NULL, consumed_at INTEGER, delivery_detail TEXT, native_queue_id TEXT,
        dispatch_owner TEXT, successor_id TEXT REFERENCES inbox_notifications(id)
      );
      CREATE UNIQUE INDEX outstanding_notification ON inbox_notifications(recipient_key) WHERE consumed_at IS NULL;
      CREATE TABLE notification_receipts (
        notification_id TEXT NOT NULL REFERENCES inbox_notifications(id),
        message_id TEXT NOT NULL REFERENCES messages(id), ordinal INTEGER NOT NULL,
        PRIMARY KEY(notification_id,message_id), UNIQUE(notification_id,ordinal)
      );
      CREATE INDEX peer_native_identity ON peers(native_session_id COLLATE NOCASE,host) WHERE closed_at IS NULL;
      CREATE INDEX peer_identity_history ON peers(host,native_session_id COLLATE NOCASE);
      CREATE INDEX message_history_from ON messages(from_peer,created_at DESC,id DESC);
      CREATE INDEX message_history_to ON messages(to_peer,created_at DESC,id DESC);
      PRAGMA user_version=4;
    `);
  } finally {
    db.close();
  }
  chmodSync(file, 0o600);
  return file;
}

test('schema v4 to v5 migration preserves all existing records, keeps foreign keys enabled, and enables agy peers', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sb-v4-migrate-'));
  chmodSync(home, 0o700);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = createV4Database(home);
  const ownerToken = 'receiver_v4_owner';
  const ownerHash = createHash('sha256').update(ownerToken).digest('hex');
  const ticket = 'sbt_v4_pending_ticket';
  const ticketHash = createHash('sha256').update(ticket).digest('hex');
  const now = 1_000_000;

  const v4 = new DatabaseSync(file);
  try {
    v4.exec('PRAGMA foreign_keys=ON;');
    v4.prepare(`INSERT INTO peers(id,host,label,native_session_id,endpoint,created_at,closed_at,ticket_hash,attached_at,status_text,status_updated_at,receiver_owner,receiver_checked_at,receiver_expires_at)
      VALUES('sb_a_codex','codex','Codex v4',?,NULL,?,NULL,NULL,?,'Working on v4',?,NULL,NULL,NULL)`).run(CODEX_ID, now, now, now);
    v4.prepare(`INSERT INTO peers(id,host,label,native_session_id,endpoint,created_at,closed_at,ticket_hash,attached_at,status_text,status_updated_at,receiver_owner,receiver_checked_at,receiver_expires_at)
      VALUES('sb_b_claude','claude','Claude v4',?,NULL,?,NULL,NULL,?,'Reviewing v4',?,?,?,?)`).run(CLAUDE_ID, now, now, now, ownerHash, now, now + 5_000);
    v4.prepare(`INSERT INTO peers(id,host,label,native_session_id,endpoint,created_at,closed_at,ticket_hash,attached_at,status_text,status_updated_at,receiver_owner,receiver_checked_at,receiver_expires_at)
      VALUES('sb_c_ticket','claude','Legacy ticket peer',NULL,NULL,?,NULL,?,NULL,NULL,NULL,NULL,NULL,NULL)`).run(now, ticketHash);
    v4.prepare(`INSERT INTO pairings(id,a,b,created_at,closed_at) VALUES('pair_v4','sb_a_codex','sb_b_claude',?,NULL)`).run(now);
    v4.prepare(`INSERT INTO messages(id,pairing_id,from_peer,to_peer,kind,body,reply_to,created_at,expires_at,delivery,acknowledged_at,claim_id,claim_expires_at,answered_by,idempotency_key)
      VALUES('msg_req','pair_v4','sb_a_codex','sb_b_claude','request','Check migration',NULL,?,?, 'stored', ?, 'claim_v4', ?, NULL, 'k-req')`).run(now, now + 3_600_000, now, now + 1_800_000);
    v4.prepare(`INSERT INTO messages(id,pairing_id,from_peer,to_peer,kind,body,reply_to,created_at,expires_at,delivery,idempotency_key)
      VALUES('msg_rep','pair_v4','sb_b_claude','sb_a_codex','reply','Looks good','msg_req',?,?, 'stored', 'k-rep')`).run(now + 10, now + 3_600_000);
    v4.prepare(`UPDATE messages SET answered_by='msg_rep' WHERE id='msg_req'`).run();
    v4.prepare(`INSERT INTO inbox_notifications(id,recipient_key,to_peer,state,created_at,consumed_at,delivery_detail,dispatch_owner)
      VALUES('ntf_done',?,'sb_b_claude','submitted',?,?,'Delivered',?)`).run(`claude:${CLAUDE_ID}`, now, now + 5, ownerHash);
    v4.prepare(`INSERT INTO notification_receipts(notification_id,message_id,ordinal) VALUES('ntf_done','msg_req',0)`).run();
    v4.prepare(`INSERT INTO inbox_notifications(id,recipient_key,to_peer,state,created_at,consumed_at,delivery_detail,native_queue_id)
      VALUES('ntf_open',?,'sb_a_codex','submitted',?,NULL,'Queued',?)`).run(`codex:${CODEX_ID}`, now + 10, NATIVE_QUEUE_ID);

    assert.throws(() => {
      v4.prepare(`INSERT INTO peers(id,host,label,native_session_id,created_at) VALUES('sb_agy','agy','AGY',?,?)`).run(AGY_ID, now);
    }, /CHECK constraint failed/, 'v4 schema must reject agy host prior to migration');
  } finally {
    v4.close();
  }

  const store = new Store(home, () => now + 100);
  t.after(() => store.close());

  assert.equal(store.peer('sb_a_codex').statusText, 'Working on v4');
  assert.equal(store.peer('sb_b_claude').statusText, 'Reviewing v4');
  assert.equal(store.receiverStatus('sb_b_claude').state, 'available');
  assert.equal(store.renewReceiver('sb_b_claude', ownerToken), true);
  assert.equal(store.attach(ticket).id, 'sb_c_ticket');
  assert.equal(store.pairings('sb_a_codex').length, 1);
  assert.equal(store.message('sb_a_codex', 'msg_req').answeredBy, 'msg_rep');
  assert.equal(store.notificationStatus('sb_a_codex').notification?.id, 'ntf_open');
  assert.equal(store.notificationStatus('sb_a_codex').notification?.nativeQueueId, NATIVE_QUEUE_ID);
  const replayed = store.consumeNotification('sb_b_claude', 'ntf_done');
  assert.equal(replayed.consumed, false);
  assert.deepEqual(replayed.claims.map(claim => claim.message.id), ['msg_req']);

  const agy = store.ensureNativePeer({ host: 'agy', nativeSessionId: AGY_ID, label: 'AGY migrated' });
  assert.equal(agy.host, 'agy');
  assert.equal(agy.nativeSessionId, AGY_ID);
  const pair = store.pair(agy.id, 'sb_a_codex');
  const sent = store.send(agy.id, { to: 'sb_a_codex', body: 'Post-migration check', idempotencyKey: 'post-v5' });
  assert.equal(sent.pairingId, pair.id);

  const inspect = new DatabaseSync(file);
  try {
    assert.equal(inspect.prepare('PRAGMA user_version').get()!.user_version, 5);
    assert.deepEqual(inspect.prepare('PRAGMA foreign_key_check').all(), []);
    inspect.exec('PRAGMA foreign_keys=ON;');
    assert.throws(() => {
      inspect.prepare(`INSERT INTO pairings(id,a,b,created_at) VALUES('pair_bad','sb_a_codex','sb_missing',1)`).run();
    }, /FOREIGN KEY constraint failed/);
  } finally {
    inspect.close();
  }
});

test('schema v4 migration rolls back cleanly if foreign key integrity fails', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sb-v4-fk-fail-'));
  chmodSync(home, 0o700);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = createV4Database(home);
  const corrupt = new DatabaseSync(file);
  try {
    corrupt.exec(`
      PRAGMA foreign_keys=OFF;
      INSERT INTO pairings(id,a,b,created_at) VALUES('pair_orphan','sb_missing_a','sb_missing_b',1);
    `);
  } finally {
    corrupt.close();
  }
  assert.throws(() => new Store(home), /foreign key check/i);
  const verify = new DatabaseSync(file);
  try {
    assert.equal(verify.prepare('PRAGMA user_version').get()!.user_version, 4);
  } finally {
    verify.close();
  }
});

test('Sessions supports agy auto-attach, agy: prefix addressing, and bidirectional exchange with Codex and Claude', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sb-agy-sessions-'));
  const store = new Store(home, () => 1_000_000);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const fake = fakeCodex(home);

  const codex = new Sessions(store, 'codex', CODEX_ID, fake.command);
  const agy = new Sessions(store, 'agy', AGY_ID, fake.command);
  const claudeReceiver = store.acquireReceiver({ host: 'claude', nativeSessionId: CLAUDE_ID, label: 'Claude peer' });
  const claude = new Sessions(store, 'claude', CLAUDE_ID, fake.command);

  assert.equal(agy.list().activationRequired, true);
  assert.equal((await claude.connect(`agy:${AGY_ID}`)).state, 'activation_required');
  assert.equal(store.findNativePeer(AGY_ID, 'agy'), null);
  await assert.rejects(agy.connect(`agy:${AGY_ID}`), /Cannot connect a session to itself/);

  const connected = await agy.connect(`codex:${CODEX_ID}`);
  assert.equal(connected.state, 'pending');
  assert.equal(connected.self!.provider, 'agy');
  assert.equal(connected.self!.address, `agy:${AGY_ID}`);
  assert.equal(connected.self!.receiver.transport, 'inbox');
  assert.equal(agy.list().activationRequired, false, 'AGY does not require a persistent monitor to stay active');

  const request = await agy.send({ sessionId: `codex:${CODEX_ID}`, text: 'Please inspect the diff.', idempotencyKey: 'agy-req-1' });
  assert.equal(request.recipientInbox.notification?.state, 'submitted');
  assert.equal(fake.queued().length, 1);
  const codexNotice = fake.queued()[0]![4]!;
  assert.ok(codexNotice.includes('If MCP uses a different bridge home, use the CLI command with --home'));

  const codexRead = await codex.readNotification(extractToken(codexNotice));
  assert.equal(codexRead.messages[0]!.text, 'Please inspect the diff.');
  assert.equal(codexRead.messages[0]!.from.provider, 'agy');

  const reply = await codex.send({
    sessionId: `agy:${AGY_ID}`,
    replyTo: request.messageId,
    text: 'All checks look solid.',
    idempotencyKey: 'codex-rep-1',
  });
  assert.equal(reply.recipientInbox.notification?.state, 'pending');
  const agyNotification = store.notificationStatus(store.findNativePeer(AGY_ID, 'agy')!.id).notification!;
  assert.equal(store.beginNotificationDelivery(agyNotification.id), false, 'AGY inbox notification requires an active receiver lease');

  const agyReceiver = store.acquireReceiver({ host: 'agy', nativeSessionId: AGY_ID, label: 'AGY receiver' });
  assert.equal(store.beginNotificationDelivery(agyNotification.id, agyReceiver.ownerToken), true);
  store.finishNotificationDelivery(agyNotification.id, { state: 'submitted', detail: 'Delivered' }, agyReceiver.ownerToken);
  store.releaseReceiver(agyReceiver.peer.id, agyReceiver.ownerToken);

  const agyRead = await agy.readNotification(agyNotification.id);
  assert.equal(agyRead.notification.consumed, true);
  assert.equal(agyRead.messages[0]!.text, 'All checks look solid.');

  const claudeConnect = await claude.connect(AGY_ID);
  assert.equal(claudeConnect.state, 'connected');
  assert.equal(claudeConnect.session!.provider, 'agy');
  const unregisteredAgy = randomUUID();
  assert.equal((await codex.connect(`agy:${unregisteredAgy}`)).state, 'activation_required');
  assert.equal(store.findNativePeer(unregisteredAgy, 'agy'), null);
  store.releaseReceiver(claudeReceiver.peer.id, claudeReceiver.ownerToken);
});

test('monitor with host agy and once handles async delivery, timeout, and already-outstanding diagnostics without token leaks', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sb-agy-monitor-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });

  const codex = store.ensureCodexPeer({ nativeSessionId: CODEX_ID });
  const agy = store.ensureNativePeer({ host: 'agy', nativeSessionId: AGY_ID });
  store.pair(codex.id, agy.id);

  await assert.rejects(startMonitor(home, '', () => {}, undefined, { host: 'agy', once: true }), /native session UUID/);
  await assert.rejects(startMonitor(home, '', () => {}, AGY_ID, { host: 'agy', once: true, timeoutMs: 0 }), /timeout/);

  const asyncLines: string[] = [];
  const asyncMonitor = await startMonitor(home, '', line => { asyncLines.push(line); }, AGY_ID, {
    host: 'agy',
    once: true,
    pollIntervalMs: 10,
    timeoutMs: 5_000,
  });
  await delay(25);
  assert.equal(asyncLines.length, 0, 'One-shot monitor must not print a startup readiness banner');
  store.send(codex.id, { to: agy.id, body: 'Async reply body', idempotencyKey: 'async-1' });
  await asyncMonitor.done;
  assert.equal(asyncLines.length, 1);
  const deliveredToken = extractToken(asyncLines[0]!);
  assert.ok(asyncLines[0]!.includes(`--host agy --notification-token ${deliveredToken}`));
  assert.ok(!asyncLines[0]!.includes('Async reply body'));
  assert.equal(store.receiverStatus(agy.id).state, 'unavailable', 'One-shot monitor must release its lease before exiting');
  assert.equal(store.notificationStatus(agy.id).notification?.state, 'submitted');

  const alreadySubmittedLines: string[] = [];
  const submittedMonitor = await startMonitor(home, '', line => { alreadySubmittedLines.push(line); }, AGY_ID, {
    host: 'agy',
    once: true,
    pollIntervalMs: 10,
  });
  await submittedMonitor.done;
  assert.equal(alreadySubmittedLines.length, 1);
  assert.equal(
    alreadySubmittedLines[0],
    'Session Bridge already has a submitted inbox notification awaiting consumption; run messages-read --host agy --unread-only to inspect unread messages.',
  );
  assert.ok(!alreadySubmittedLines[0]!.includes(deliveredToken), 'Diagnostic must never leak the opaque notification token');
  assert.equal(store.receiverStatus(agy.id).state, 'unavailable');

  store.consumeNotification(agy.id, deliveredToken);

  const timeoutLines: string[] = [];
  const timeoutMonitor = await startMonitor(home, '', line => { timeoutLines.push(line); }, AGY_ID, {
    host: 'agy',
    once: true,
    pollIntervalMs: 10,
    timeoutMs: 40,
  });
  await timeoutMonitor.done;
  assert.deepEqual(timeoutLines, ['Session Bridge wait timed out with no new inbox notification.']);
  assert.equal(store.receiverStatus(agy.id).state, 'unavailable');

  store.send(codex.id, { to: agy.id, body: 'Unknown state body', idempotencyKey: 'unknown-1' });
  const unknownNotification = store.reserveNotification(agy.id)!;
  const tempLease = store.acquireReceiver({ host: 'agy', nativeSessionId: AGY_ID, label: 'Temp' });
  assert.equal(store.beginNotificationDelivery(unknownNotification.id, tempLease.ownerToken), true);
  store.finishNotificationDelivery(unknownNotification.id, { state: 'unknown', detail: 'Lost output' }, tempLease.ownerToken);
  store.releaseReceiver(tempLease.peer.id, tempLease.ownerToken);

  const unknownLines: string[] = [];
  const unknownMonitor = await startMonitor(home, '', line => { unknownLines.push(line); }, AGY_ID, {
    host: 'agy',
    once: true,
    pollIntervalMs: 10,
  });
  await unknownMonitor.done;
  assert.equal(
    unknownLines[0],
    'Session Bridge already has a unknown inbox notification awaiting consumption; run messages-read --host agy --unread-only to inspect unread messages.',
  );
  assert.ok(!unknownLines[0]!.includes(unknownNotification.id), 'Unknown diagnostic must never leak the opaque notification token');
  assert.equal(store.receiverStatus(agy.id).state, 'unavailable');
});

test('built CLI completes bidirectional agy <-> codex exchange with custom --home and monitor --host agy --once', { timeout: 20_000 }, async (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), 'sb-agy-cli-'));
  const cleanups: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    try { for (const fn of cleanups.reverse()) await fn(); }
    finally { rmSync(home, { recursive: true, force: true }); }
  });
  const fake = fakeCodex(home);
  const agyEnv = cleanEnv({ ANTIGRAVITY_CONVERSATION_ID: AGY_ID });
  const codexEnv = cleanEnv({ CODEX_THREAD_ID: CODEX_ID });

  const runJson = async (args: string[], env: Record<string, string>) => {
    const result = await run(process.execPath, [entry, ...args, '--home', home, '--codex-command', fake.command], { env });
    return JSON.parse(result.stdout);
  };

  const connected = await runJson(['connect', '--host', 'agy', '--target', `codex:${CODEX_ID}`], agyEnv);
  assert.equal(connected.state, 'pending');
  assert.equal(connected.self.provider, 'agy');
  assert.equal(connected.self.sessionId, AGY_ID);

  const reqFile = join(home, 'req.txt');
  writeFileSync(reqFile, 'Verify the agy bridge path.');
  const sent = await runJson(
    ['message-send', '--host', 'agy', '--target', `codex:${CODEX_ID}`, '--body-file', reqFile, '--key', 'cli-agy-1'],
    agyEnv,
  );
  assert.equal(sent.recipientInbox.notification.state, 'submitted');

  const codexNotice = fake.queued()[0]![4]!;
  assert.ok(codexNotice.includes(`--home '${home}' --host codex --notification-token`));
  assert.ok(codexNotice.includes(`If MCP uses a different bridge home, use the CLI command with --home '${home}' to read and reply.`));
  const codexToken = extractToken(codexNotice);

  const codexRead = await runJson(['messages-read', '--host', 'codex', '--notification-token', codexToken], codexEnv);
  assert.equal(codexRead.notification.consumed, true);
  assert.equal(codexRead.messages[0].text, 'Verify the agy bridge path.');
  assert.equal(codexRead.messages[0].from.address, `agy:${AGY_ID}`);

  const watcher = spawn(
    process.execPath,
    [entry, 'monitor', '--host', 'agy', '--once', '--timeout-seconds', '10', '--home', home],
    { env: agyEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  cleanups.push(() => { if (watcher.exitCode === null && watcher.signalCode === null) watcher.kill('SIGKILL'); });
  let watchStdout = '';
  let watchStderr = '';
  watcher.stdout.setEncoding('utf8').on('data', chunk => { watchStdout += chunk; });
  watcher.stderr.setEncoding('utf8').on('data', chunk => { watchStderr += chunk; });
  const watchExit = once(watcher, 'exit');

  await delay(250);
  const replyFile = join(home, 'reply.txt');
  writeFileSync(replyFile, 'Verified from Codex over custom bridge home.');
  await runJson(
    ['message-send', '--host', 'codex', '--target', `agy:${AGY_ID}`, '--reply-to', sent.messageId, '--body-file', replyFile, '--key', 'cli-codex-reply'],
    codexEnv,
  );

  const [code, signal] = await watchExit;
  assert.equal(code, 0, watchStderr);
  assert.equal(signal, null);
  const lines = watchStdout.trim().split('\n');
  assert.equal(lines.length, 1, `Expected a single wakeup notice line, got: ${watchStdout}`);
  const agyToken = extractToken(lines[0]!);
  assert.ok(lines[0]!.includes(`--home '${home}' --host agy --notification-token ${agyToken}`));

  const observer = new Store(home);
  cleanups.push(() => observer.close());
  const agyPeer = observer.findNativePeer(AGY_ID, 'agy')!;
  assert.equal(observer.receiverStatus(agyPeer.id).state, 'unavailable');

  const alreadySubmitted = await run(
    process.execPath,
    [entry, 'monitor', '--host', 'agy', '--once', '--home', home],
    { env: agyEnv },
  );
  assert.match(alreadySubmitted.stdout, /already has a submitted inbox notification/);
  assert.ok(!alreadySubmitted.stdout.includes(agyToken), 'CLI already-submitted diagnostic must not leak token');

  const agyRead = await runJson(['messages-read', '--host', 'agy', '--notification-token', agyToken], agyEnv);
  assert.equal(agyRead.notification.consumed, true);
  assert.equal(agyRead.messages[0].text, 'Verified from Codex over custom bridge home.');
  assert.equal(agyRead.messages[0].replyTo, sent.messageId);

  const timedOut = await run(
    process.execPath,
    [entry, 'monitor', '--host', 'agy', '--once', '--timeout-seconds', '1', '--home', home],
    { env: agyEnv },
  );
  assert.equal(timedOut.stdout.trim(), 'Session Bridge wait timed out with no new inbox notification.');
  assert.equal(observer.receiverStatus(agyPeer.id).state, 'unavailable');

  await assert.rejects(
    run(process.execPath, [entry, 'monitor', '--host', 'codex', '--home', home], { env: agyEnv }),
    /claude or agy/i,
  );
  await assert.rejects(
    run(process.execPath, [entry, 'monitor', '--host', 'agy', '--once', '--timeout-seconds', '0', '--home', home], { env: agyEnv }),
    /timeout-seconds/,
  );
  await assert.rejects(
    run(process.execPath, [entry, 'monitor', '--host', 'agy', '--once', '--home', home], { env: cleanEnv() }),
    /native session UUID/i,
  );
});

test('mcp --host agy accepts _sessionId supplied by antigravityContextHook and rejects missing context', { timeout: 15_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sb-agy-mcp-'));
  const fake = fakeCodex(home);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, 'mcp', '--host', 'agy', '--home', home, '--codex-command', fake.command],
    env: cleanEnv(),
    stderr: 'pipe',
    cwd: process.cwd(),
  });
  const client = new Client({ name: 'test-agy-mcp', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  });
  await client.connect(transport);

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(Array.isArray(result.content));
    const text = result.content.find(item => item.type === 'text');
    assert.ok(text && typeof text.text === 'string');
    if (result.isError) throw new Error(text.text);
    return JSON.parse(text.text);
  };

  await assert.rejects(call('bridge_sessions_list', {}), /native session context is unavailable/);

  const hookResult = antigravityContextHook({
    hookEventName: 'PreToolUse',
    conversationId: AGY_ID,
    toolCall: { name: 'bridge_connect', args: { sessionId: `codex:${CODEX_ID}`, _sessionId: randomUUID() } },
  });
  assert.ok(hookResult);
  const connected = await call('bridge_connect', hookResult.overwrite);
  assert.equal(connected.state, 'pending');
  assert.equal(connected.self.provider, 'agy');
  assert.equal(connected.self.sessionId, AGY_ID);

  const listHook = antigravityContextHook({
    hookEventName: 'PreToolUse',
    conversationId: AGY_ID,
    toolCall: {
      name: 'call_mcp_tool',
      args: { ServerName: 'session-bridge', ToolName: 'bridge_sessions_list', Arguments: {} },
    },
  });
  assert.ok(listHook && 'Arguments' in listHook.overwrite);
  const listed = await call('bridge_sessions_list', listHook.overwrite.Arguments as Record<string, unknown>);
  assert.equal(listed.activationRequired, false);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].sessionId, CODEX_ID);
});
