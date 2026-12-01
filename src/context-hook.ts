const METHODS = [
  'bridge_connect', 'bridge_sessions_list', 'bridge_status_update',
  'bridge_message_send', 'bridge_messages_read', 'bridge_disconnect',
];
const METHOD_SET = new Set(METHODS);
const PREFIXES = ['mcp__session-bridge__', 'mcp__plugin_session-bridge_session-bridge__'];
const TOOLS = new Set(PREFIXES.flatMap(prefix => METHODS.map(method => `${prefix}${method}`)));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validSessionId(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}

export function claudeContextHook(input: unknown) {
  if (!record(input) || input.hook_event_name !== 'PreToolUse'
    || typeof input.tool_name !== 'string' || !TOOLS.has(input.tool_name)) return null;
  if (!record(input.tool_input)) throw new Error('Bridge hook requires object tool input.');
  // MCP startup identity survives /clear; the hook supplies this call's current identity.
  const sessionId = validSessionId(input.session_id);
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...input.tool_input, _sessionId: sessionId },
    },
  };
}

export function antigravityContextHook(input: unknown) {
  if (!record(input) || input.hookEventName !== 'PreToolUse'
    || !record(input.toolCall) || typeof input.toolCall.name !== 'string') return null;
  const { name, args } = input.toolCall;
  const sessionId = validSessionId(input.conversationId);
  if (METHOD_SET.has(name) || TOOLS.has(name)) {
    const toolArgs = args === undefined ? {} : args;
    if (!record(toolArgs)) throw new Error('Bridge hook requires object tool args.');
    return {
      decision: 'allow' as const,
      overwrite: { ...toolArgs, _sessionId: sessionId },
    };
  }
  if (name === 'call_mcp_tool' && record(args)
    && args.ServerName === 'session-bridge'
    && typeof args.ToolName === 'string' && METHOD_SET.has(args.ToolName)) {
    const mcpArgs = args.Arguments === undefined ? {} : args.Arguments;
    if (!record(mcpArgs)) throw new Error('Bridge hook requires object MCP tool Arguments.');
    return {
      decision: 'allow' as const,
      overwrite: {
        ...args,
        Arguments: { ...mcpArgs, _sessionId: sessionId },
      },
    };
  }
  return null;
}

export function contextHook(input: unknown) {
  return claudeContextHook(input) ?? antigravityContextHook(input);
}
