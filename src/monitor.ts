import { HOST_SPECS, isInboxHost } from './hosts.js';
import { Store } from './store.js';
import { inboxNotice, messageNotice } from './transport.js';
import type { InboxHost, InboxNotification } from './types.js';

export interface MonitorOptions {
  host?: InboxHost;
  once?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  outputTimeoutMs?: number;
}

export async function startMonitor(
  home: string,
  label: string,
  output: (line: string) => void | Promise<void>,
  sessionId?: string,
  options: MonitorOptions = {},
) {
  const host = options.host ?? 'claude';
  if (!isInboxHost(host)) throw new Error('Monitor host must be claude or agy.');
  const once = options.once ?? false;
  const timeoutMs = options.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86_400_000)) {
    throw new Error('Monitor timeout must be an integer between 1 and 86400000 milliseconds.');
  }
  if (once && !sessionId) {
    throw new Error('One-shot monitor requires a native session UUID.');
  }
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const outputTimeoutMs = options.outputTimeoutMs ?? 2_000;
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 1_000
    || !Number.isInteger(outputTimeoutMs) || outputTimeoutMs < 1 || outputTimeoutMs > 2_000) {
    throw new Error('Monitor intervals must be positive; polling is at most 1s and output waits at most 2s.');
  }
  const store = new Store(home);
  let receiver: ReturnType<Store['acquireReceiver']> | undefined;
  let inFlight: InboxNotification | undefined;
  let poll: NodeJS.Timeout | undefined;
  let waitTimeout: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let handlingTimeout = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  const abort = new AbortController();
  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // Lifecycle observation is optional; awaiting done still reports the original failure.
  void done.catch(() => {});
  const close = (failure?: unknown) => closing ??= (async () => {
    closed = true;
    clearTimeout(poll);
    clearTimeout(waitTimeout);
    clearInterval(heartbeat);
    abort.abort();
    let cleanupError: unknown;
    try {
      if (inFlight && receiver) store.finishNotificationDelivery(inFlight.id, {
        state: 'unknown', detail: 'Native notification output did not complete; inspect the inbox before recovery.',
      }, receiver.ownerToken);
    } catch (error) { cleanupError = error; }
    try { if (receiver) store.releaseReceiver(receiver.peer.id, receiver.ownerToken); }
    catch (error) { cleanupError ??= error; }
    try { store.close(); } catch (error) { cleanupError ??= error; }
    if (failure !== undefined || cleanupError !== undefined) rejectDone(failure ?? cleanupError);
    else resolveDone();
    if (cleanupError !== undefined) throw cleanupError;
  })();
  const stop = (failure?: unknown) => { void close(failure).catch(() => {}); };
  const write = async (line: string) => {
    if (closed) return;
    let timeout: NodeJS.Timeout | undefined;
    let cancel!: () => void;
    try {
      await Promise.race([
        Promise.resolve().then(() => { if (!closed) return output(line); }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Monitor output did not complete before its deadline.')), outputTimeoutMs);
          cancel = () => reject(new Error('Monitor is closed.'));
          abort.signal.addEventListener('abort', cancel, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      abort.signal.removeEventListener('abort', cancel);
    }
  };
  try {
    receiver = store.acquireReceiver({
      host,
      label: label || HOST_SPECS[host].defaultLabel(process.cwd()),
      nativeSessionId: sessionId,
    });
    const { peer, ownerToken, ticket } = receiver;
    heartbeat = setInterval(() => {
      if (closed) return;
      try { if (!store.renewReceiver(peer.id, ownerToken)) stop(); }
      catch (error) { stop(error); }
    }, 1_000);
    if (once && peer.nativeSessionId) {
      const existing = store.notificationStatus(peer.id).notification;
      if (existing && existing.state !== 'pending') {
        await write(`Session Bridge already has a ${existing.state} inbox notification awaiting consumption; run messages-read --host ${host} --unread-only to inspect unread messages.`);
        await close();
        return { peer, close: () => close(), done };
      }
    } else if (!once) {
      const hostName = host === 'agy' ? 'AGY' : 'Claude';
      await write(sessionId
        ? `Session Bridge receiver ready for ${hostName} session ${sessionId}. Call bridge_connect with the native session ID selected by the user. Connecting permits messages; work follows this session's existing scope and permissions.`
        : `Session Bridge monitor ready. Your shareable peer ID is ${peer.id}. Bind this session's MCP tools by calling bridge_attach with ${JSON.stringify({ ticket })}. Keep the ticket in this session; share only the peer ID. Pairing alone does not authorize tasks from another agent.`);
    }
    const check = async () => {
      if (closed || handlingTimeout) return;
      try {
        if (peer.nativeSessionId) {
          const notification = store.reserveNotification(peer.id);
          if (notification && store.beginNotificationDelivery(notification.id, ownerToken)) {
            if (once) {
              clearTimeout(waitTimeout);
              waitTimeout = undefined;
            }
            inFlight = notification;
            await write(inboxNotice(notification, home, store.peer(notification.to)));
            if (closed) return;
            store.finishNotificationDelivery(notification.id, {
              state: 'submitted', detail: 'Written to the native receiver notification stream; model receipt is pending.',
            }, ownerToken);
            inFlight = undefined;
            if (once) {
              stop();
              return;
            }
          }
        } else {
          for (let count = 0; count < 20 && !closed; count++) {
            const message = store.pendingNotifications(peer.id, ownerToken, 1)[0];
            if (!message) break;
            await write(messageNotice(message, home, peer));
            if (closed) return;
            if (!store.markNotified(peer.id, ownerToken, message.id) && !store.renewReceiver(peer.id, ownerToken)) {
              stop();
              return;
            }
          }
        }
        if (!closed && !handlingTimeout) poll = setTimeout(() => { void check(); }, pollIntervalMs);
      } catch (error) { if (!closed) stop(error); }
    };
    if (!closed) poll = setTimeout(() => { void check(); }, 0);
    if (!closed && timeoutMs !== undefined) {
      waitTimeout = setTimeout(() => {
        if (closed || inFlight || handlingTimeout) return;
        handlingTimeout = true;
        clearTimeout(poll);
        void write('Session Bridge wait timed out with no new inbox notification.')
          .then(() => { if (!closed) stop(); })
          .catch(error => { if (!closed) stop(error); });
      }, timeoutMs);
    }
    return { peer, close: () => close(), done };
  } catch (error) {
    try { await close(error); } catch { /* Preserve the startup failure after releasing resources. */ }
    throw error;
  }
}
