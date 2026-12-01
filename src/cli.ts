#!/usr/bin/env node
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Store } from './store.js';
import { Bridge } from './bridge.js';
import { HOST_SPECS, isInboxHost, parseHost } from './hosts.js';
import { Sessions } from './sessions.js';
import { contextHook } from './context-hook.js';
import { defaultHome } from './paths.js';
import { doctor } from './doctor.js';
import { startMonitor } from './monitor.js';
import { startMcp } from './mcp.js';
import type { Host } from './types.js';

const usage = `Session Bridge - connect existing local Codex, Claude Code, and Antigravity (AGY) sessions

session-bridge doctor
session-bridge connect --host codex|claude|agy --target [codex:|claude:|agy:]UUID
session-bridge sessions --host codex|claude|agy [--limit N] [--cursor CURSOR]
session-bridge status-update --host codex|claude|agy --text TEXT
session-bridge message-send --host codex|claude|agy --target UUID --key KEY --body-file PATH [--reply-to MESSAGE | --notice]
session-bridge messages-read --host codex|claude|agy [--message MESSAGE | --notification-token TOKEN | --unread-only] [--limit N] [--cursor CURSOR]
session-bridge disconnect --host codex|claude|agy --target UUID

Codex commands use the current shell's CODEX_THREAD_ID. AGY commands use the current
shell's ANTIGRAVITY_CONVERSATION_ID. Claude commands require a fresh --session-id
supplied by the current skill/hook, never the MCP startup environment.
MCP has six tools by default. --legacy-tools opts into the 0.1 catalog for migration.
The following legacy/operator commands remain available:
session-bridge attach --host codex --session-id UUID [--label TEXT]
session-bridge peers
session-bridge pair --self PEER --peer PEER
session-bridge send --self PEER --peer PEER --key KEY --body TEXT
session-bridge receive --self PEER --message MESSAGE
session-bridge reply --self PEER --message MESSAGE --claim CLAIM --body TEXT
session-bridge status --self PEER [--message MESSAGE]
session-bridge cancel --self PEER --message MESSAGE
session-bridge disconnect --self PEER --pairing PAIRING
session-bridge stop --self PEER
session-bridge mcp --host codex|claude|agy
session-bridge monitor [--host claude|agy] [--session-id UUID] [--label TEXT] [--once] [--timeout-seconds N]

Options: --home PATH (or SESSION_BRIDGE_HOME), --codex-command PATH.
For send/reply, --body-file PATH safely reads UTF-8 instead of --body.
Send also accepts --kind request|notice and --ttl-seconds 1..86400.
All regular commands emit JSON. MCP stdout is protocol-only; monitor stdout is notices-only.
No command starts, resumes, or duplicates a model session.
`;

async function main() {
  const options: ParseArgsOptionsConfig = Object.fromEntries([
    'home', 'host', 'session-id', 'label', 'self', 'peer', 'message', 'claim', 'pairing',
    'body', 'body-file', 'key', 'kind', 'ttl-seconds', 'timeout-seconds', 'codex-command',
    'target', 'text', 'reply-to', 'limit', 'cursor', 'notification-token',
  ].map(name => [name, { type: 'string' }]));
  options.help = { type: 'boolean' };
  options['legacy-tools'] = {type: 'boolean'};
  options.notice = {type: 'boolean'};
  options['unread-only'] = {type: 'boolean'};
  options.once = {type: 'boolean'};
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options,
  });
  const command = positionals[0];
  if (!command || command === 'help' || values.help) {
    process.stdout.write(usage);
    return;
  }
  if (positionals.length !== 1) throw new Error('Use named options. Run session-bridge --help for syntax.');
  const option = (name: string) => typeof values[name] === 'string' ? values[name] as string : undefined;
  const required = (name: string) => {
    const value = option(name);
    if (!value) throw new Error(`Missing --${name}.`);
    return value;
  };
  const host = (): Host => parseHost(required('host'));
  const body = () => {
    const text = option('body');
    const file = option('body-file');
    if ((text === undefined) === (file === undefined)) throw new Error('Use exactly one of --body or --body-file.');
    if (!file) return text!;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 32_768) throw new Error('Body file must be a regular UTF-8 file no larger than 32 KiB.');
    return readFileSync(file, 'utf8');
  };
  if (command === 'context-hook') {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      input += String(chunk);
      if (Buffer.byteLength(input) > 262144) throw new Error('Hook input exceeds 256 KiB.');
    }
    const output = contextHook(JSON.parse(input));
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
    return;
  }
  const home = resolve(option('home') ?? defaultHome());
  const codexCommand = option('codex-command') ?? process.env.SESSION_BRIDGE_CODEX_COMMAND;
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

  if (command === 'doctor') { print(await doctor(home, codexCommand)); return; }
  if (command === 'monitor') {
    const rawMonitorHost = option('host') ?? 'claude';
    if (!isInboxHost(rawMonitorHost)) throw new Error('Monitor --host must be claude or agy.');
    const rawTimeout = option('timeout-seconds');
    let timeoutMs: number | undefined;
    if (rawTimeout !== undefined) {
      const timeoutSeconds = Number(rawTimeout);
      if (!/^\d+$/.test(rawTimeout) || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86_400) {
        throw new Error('--timeout-seconds must be an integer between 1 and 86400.');
      }
      timeoutMs = timeoutSeconds * 1_000;
    }
    const envVar = HOST_SPECS[rawMonitorHost].envVar;
    const monitorSessionId = option('session-id') ?? (envVar ? process.env[envVar] || undefined : undefined);
    let monitor: Awaited<ReturnType<typeof startMonitor>> | undefined;
    let outputError: Error | undefined;
    process.stdout.on('error', error => {
      outputError = error;
      void monitor?.close().catch(() => { process.exitCode = 1; });
    });
    const output = (line: string) => new Promise<void>((resolve, reject) => {
      process.stdout.write(`${line}\n`, error => error ? reject(error) : resolve());
    });
    const stop = () => void monitor?.close().catch(() => { process.exitCode = 1; });
    try {
      monitor = await startMonitor(home, option('label') ?? '', output, monitorSessionId, {
        host: rawMonitorHost,
        once: Boolean(values.once),
        timeoutMs,
      });
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      await monitor.done;
      if (outputError) throw outputError;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      // Node can retain a pipe write after stdout.destroy(); bound shutdown after releasing the lease.
      process.stdout.destroy();
      const exitDeadline = setTimeout(() => { process.exit(process.exitCode ?? 0); }, 250);
      exitDeadline.unref();
    }
    return;
  }
  const store = new Store(home);
  if (command === 'mcp') {
    const instance = await startMcp(store, host(), codexCommand, {legacy: Boolean(values['legacy-tools'])});
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      try { instance.bridge.detach(); } catch { /* Unattached connections own no peer. */ }
      store.close();
    };
    instance.server.server.onclose = cleanup;
    const stop = () => { cleanup(); void instance.server.close(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('exit', cleanup);
    return;
  }
  try {
    if (['connect', 'sessions', 'status-update', 'message-send', 'messages-read'].includes(command) || (command === 'disconnect' && option('target'))) {
      const provider = host();
      const envVar = HOST_SPECS[provider].envVar;
      const nativeId = envVar ? process.env[envVar] ?? option('session-id') : option('session-id');
      const sessions = new Sessions(store, provider, nativeId, codexCommand);
      switch (command) {
        case 'connect': print(await sessions.connect(required('target'))); break;
        case 'sessions': print(sessions.list({limit: option('limit') === undefined ? undefined : Number(option('limit')), cursor: option('cursor')})); break;
        case 'status-update': print(sessions.updateStatus(required('text'))); break;
        case 'message-send': print(await sessions.send({sessionId: required('target'), text: body(), idempotencyKey: required('key'), replyTo: option('reply-to'), expectsReply: values.notice ? false : undefined})); break;
        case 'messages-read': {
          const limit = option('limit') === undefined ? undefined : Number(option('limit'));
          const notificationToken = option('notification-token');
          if (notificationToken !== undefined && (option('message') !== undefined || option('cursor') !== undefined)) throw new Error('A notification read uses its own bounded batch; omit --message and --cursor.');
          print(notificationToken !== undefined ? await sessions.readNotification(required('notification-token'), limit)
            : sessions.read({messageId: option('message'), limit, cursor: option('cursor'), unreadOnly: Boolean(values['unread-only'])}));
          break;
        }
        case 'disconnect': print(sessions.disconnect(required('target'))); break;
      }
      return;
    }
    if (command === 'peers') { print(store.peers()); return; }
    if (command === 'attach') {
      const provider = host();
      if (provider !== 'codex') {
        throw new Error(provider === 'claude'
          ? 'Claude attaches through the private ticket from its monitor, using bridge_attach in MCP.'
          : 'AGY uses the six-method session interface (connect/message-send/messages-read), not legacy attach.');
      }
      const bridge = new Bridge(store, 'codex', codexCommand);
      print(bridge.attach({ sessionId: required('session-id'), label: option('label') }));
      return;
    }
    const self = store.peer(required('self'));
    const bridge = new Bridge(store, self.host, codexCommand);
    bridge.bindLocalPeer(self.id);
    switch (command) {
      case 'pair': print(bridge.pair(required('peer'))); break;
      case 'send': {
        const kind = option('kind') ?? 'request';
        if (kind !== 'request' && kind !== 'notice') throw new Error('--kind must be request or notice.');
        const ttl = option('ttl-seconds');
        print(await bridge.send({ to: required('peer'), body: body(), idempotencyKey: required('key'), kind, ttlSeconds: ttl === undefined ? undefined : Number(ttl) }));
        break;
      }
      case 'receive': print(bridge.receive(required('message'))); break;
      case 'reply': print(await bridge.reply(required('message'), required('claim'), body())); break;
      case 'status': print(bridge.status(option('message'))); break;
      case 'cancel': print(bridge.cancel(required('message'))); break;
      case 'disconnect': print(bridge.disconnect(required('pairing'))); break;
      case 'stop': print(bridge.detach()); break;
      default: throw new Error(`Unknown command: ${command}. Run session-bridge --help.`);
    }
  } finally { store.close(); }
}

main().catch(error => {
  process.stderr.write(`${JSON.stringify({ error: error instanceof Error ? error.message : 'Bridge command failed.' })}\n`);
  process.exitCode = 1;
});
