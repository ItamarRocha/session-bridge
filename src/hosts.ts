import { basename } from 'node:path';

export const HOSTS = ['codex', 'claude', 'agy'] as const;
export type Host = (typeof HOSTS)[number];
export type InboxHost = 'claude' | 'agy';

export interface HostSpec {
  readonly envVar: string | null;
  readonly autoAttach: boolean;
  readonly allowProvisionalConnect: boolean;
  readonly requiresActiveReceiver: boolean;
  readonly receiverTransport: 'native_queue' | 'inbox';
  readonly usesHookContext: boolean;
  readonly cliFallback: boolean;
  readonly defaultLabel: (cwd: string) => string;
}

export const HOST_SPECS: Record<Host, HostSpec> = {
  codex: {
    envVar: 'CODEX_THREAD_ID',
    autoAttach: true,
    allowProvisionalConnect: true,
    requiresActiveReceiver: false,
    receiverTransport: 'native_queue',
    usesHookContext: false,
    cliFallback: true,
    defaultLabel: () => 'Codex',
  },
  claude: {
    envVar: null,
    autoAttach: false,
    allowProvisionalConnect: false,
    requiresActiveReceiver: true,
    receiverTransport: 'inbox',
    usesHookContext: true,
    cliFallback: false,
    defaultLabel: (cwd) => `Claude (${basename(cwd)})`,
  },
  agy: {
    envVar: 'ANTIGRAVITY_CONVERSATION_ID',
    autoAttach: true,
    allowProvisionalConnect: false,
    requiresActiveReceiver: false,
    receiverTransport: 'inbox',
    usesHookContext: true,
    cliFallback: true,
    defaultLabel: (cwd) => `AGY (${basename(cwd)})`,
  },
};

export function isHost(value: string): value is Host {
  return (HOSTS as readonly string[]).includes(value);
}

export function parseHost(value: string): Host {
  if (!isHost(value)) throw new Error(`Host must be one of: ${HOSTS.join(', ')}.`);
  return value;
}

export function isInboxHost(value: string): value is InboxHost {
  return isHost(value) && HOST_SPECS[value].receiverTransport === 'inbox';
}
