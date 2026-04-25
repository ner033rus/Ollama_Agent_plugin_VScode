import type {
  OllamaChatMessage,
  OllamaChatRequest,
  OllamaStreamChunk,
  OllamaToolCall,
} from './types';

export interface StreamUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface StreamChatResult {
  content: string;
  rawError?: string;
  usage?: StreamUsage;
  toolCalls?: OllamaToolCall[];
}

function normalizeBaseUrl(base: string): string {
  return base.replace(/\/+$/, '');
}

export function normalizeOllamaBaseUrl(raw: string): string {
  let normalized = raw.trim();
  if (!normalized) {
    return 'http://127.0.0.1:11434';
  }
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `http://${normalized}`;
  }
  return normalizeBaseUrl(normalized);
}

function usageFromChunk(chunk: OllamaStreamChunk | undefined): StreamUsage | undefined {
  if (!chunk) {
    return undefined;
  }
  return {
    promptTokens: typeof chunk.prompt_eval_count === 'number' ? chunk.prompt_eval_count : 0,
    completionTokens: typeof chunk.eval_count === 'number' ? chunk.eval_count : 0,
  };
}

export async function streamChat(
  baseUrl: string,
  body: OllamaChatRequest,
  signal: AbortSignal,
  onToken: (delta: string) => void
): Promise<StreamChatResult> {
  const url = `${normalizeBaseUrl(baseUrl)}/api/chat`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const t = await res.text();
    return { content: '', rawError: `HTTP ${res.status}: ${t.slice(0, 2000)}` };
  }

  if (!res.body) {
    return { content: '', rawError: 'Empty response body' };
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let lastChunk: OllamaStreamChunk | undefined;
  let lastUsage: StreamUsage | undefined;
  const toolCalls = new Map<number, OllamaToolCall>();

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        let chunk: OllamaStreamChunk;
        try {
          chunk = JSON.parse(trimmed) as OllamaStreamChunk;
        } catch {
          continue;
        }
        lastChunk = chunk;
        if (chunk.error) {
          return { content, rawError: chunk.error };
        }
        const u = usageFromChunk(chunk);
        if (u) {
          lastUsage = u;
        }
        const piece = chunk.message?.content ?? '';
        if (piece) {
          const delta = toDeltaContent(content, piece);
          if (delta) {
            content += delta;
            onToken(delta);
          }
        }
        mergeToolCalls(toolCalls, chunk.message?.tool_calls);
      }
    }
    if (buf.trim()) {
      try {
        const chunk = JSON.parse(buf.trim()) as OllamaStreamChunk;
        lastChunk = chunk;
        const u2 = usageFromChunk(chunk);
        if (u2) {
          lastUsage = u2;
        }
        if (chunk.message?.content) {
          const delta = toDeltaContent(content, chunk.message.content);
          if (delta) {
            content += delta;
            onToken(delta);
          }
        }
        mergeToolCalls(toolCalls, chunk.message?.tool_calls);
      } catch {
        /* ignore trailing parse errors */
      }
    }
  } finally {
    reader.releaseLock();
  }

  const usage = lastUsage ?? usageFromChunk(lastChunk);
  const mergedToolCalls = [...toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map((entry) => entry[1]);

  return { content, usage, toolCalls: mergedToolCalls.length > 0 ? mergedToolCalls : undefined };
}

export async function fetchModels(baseUrl: string, signal?: AbortSignal): Promise<string[]> {
  const url = `${normalizeBaseUrl(baseUrl)}/api/tags`;
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Failed to list models: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { models?: { name: string }[] };
  return (data.models ?? []).map((m) => m.name);
}

export type { OllamaChatMessage };

function mergeToolCalls(target: Map<number, OllamaToolCall>, incoming: OllamaToolCall[] | undefined): void {
  if (!Array.isArray(incoming)) {
    return;
  }
  for (const call of incoming) {
    const idx = typeof call.index === 'number' ? call.index : target.size;
    const prev = target.get(idx);
    const prevArgs =
      typeof prev?.function?.arguments === 'string'
        ? prev.function.arguments
        : prev?.function?.arguments
          ? JSON.stringify(prev.function.arguments)
          : '';
    const nextArgs =
      typeof call.function?.arguments === 'string'
        ? call.function.arguments
        : call.function?.arguments
          ? JSON.stringify(call.function.arguments)
          : '';
    target.set(idx, {
      id: call.id ?? prev?.id,
      type: call.type ?? prev?.type ?? 'function',
      index: idx,
      function: {
        name: call.function?.name ?? prev?.function?.name,
        arguments: mergeArgumentStrings(prevArgs, nextArgs),
      },
    });
  }
}

function mergeArgumentStrings(previous: string, incoming: string): string {
  if (!previous) {
    return incoming;
  }
  if (!incoming) {
    return previous;
  }
  // Some servers stream full argument snapshot per chunk, others stream deltas.
  if (incoming.startsWith(previous)) {
    return incoming;
  }
  if (previous.startsWith(incoming)) {
    return previous;
  }
  return `${previous}${incoming}`;
}

function toDeltaContent(previous: string, incoming: string): string {
  if (!incoming) {
    return '';
  }
  // Some backends stream cumulative snapshots instead of pure token deltas.
  if (!previous) {
    return incoming;
  }
  if (incoming.startsWith(previous)) {
    return incoming.slice(previous.length);
  }
  if (previous.startsWith(incoming)) {
    return '';
  }
  return incoming;
}
