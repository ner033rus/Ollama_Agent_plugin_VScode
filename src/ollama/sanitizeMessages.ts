import type { OllamaChatMessage } from './types';

export function sanitizeMessagesForOllama(messages: OllamaChatMessage[]): OllamaChatMessage[] {
  return messages.map((m) => {
    const base: OllamaChatMessage = {
      role: m.role,
      content: typeof m.content === 'string' ? m.content : String(m.content ?? ''),
    };
    if (m.tool_call_id) {
      base.tool_call_id = m.tool_call_id;
    }
    if (m.name) {
      base.name = m.name;
    }
    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      base.tool_calls = m.tool_calls.map((c) => ({
        ...c,
        function: c.function
          ? {
              ...c.function,
              arguments:
                typeof c.function.arguments === 'string'
                  ? tryParseJson(c.function.arguments)
                  : c.function.arguments,
            }
          : c.function,
      }));
    }
    return base;
  });
}

function tryParseJson(value: string): string | Record<string, unknown> {
  const text = value.trim();
  if (!text) {
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'object' && parsed) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return value;
  }
  return value;
}
