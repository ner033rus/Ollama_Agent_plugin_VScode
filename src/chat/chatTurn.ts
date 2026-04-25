import { streamChat } from '../ollama/client';
import { sanitizeMessagesForOllama } from '../ollama/sanitizeMessages';
import type { OllamaChatMessage, OllamaToolDefinition } from '../ollama/types';

export interface ChatTurnCallbacks {
  onToken: (s: string) => void;
  onUsage?: (usage: { promptTokens: number; completionTokens: number }) => void;
}

export async function runChatTurn(options: {
  baseUrl: string;
  model: string;
  messages: OllamaChatMessage[];
  tools?: OllamaToolDefinition[];
  executeTool?: (name: string, args: unknown) => Promise<string>;
  signal: AbortSignal;
  callbacks: ChatTurnCallbacks;
  /** Max assistant→tool cycles per user message (default 6). Presets like «ИИ» may pass a higher value. */
  maxToolRounds?: number;
}): Promise<{
  messages: OllamaChatMessage[];
  error?: string;
  usage?: { promptTokens: number; completionTokens: number };
  toolRoundLimitReached?: boolean;
}> {
  const { baseUrl, model, signal, callbacks } = options;
  const messages = [...options.messages];

  if (signal.aborted) {
    return { messages, error: 'aborted' };
  }

  let turnPrompt = 0;
  let turnCompletion = 0;
  const maxToolRounds = Math.max(1, Math.min(64, options.maxToolRounds ?? 6));

  for (let i = 0; i < maxToolRounds; i += 1) {
    const safeMessages = sanitizeMessagesForOllama(messages);
    const requestBody = {
      model,
      messages: safeMessages,
      tools: options.tools,
      stream: true,
    };
    const result = await streamChat(baseUrl, requestBody, signal, (t) => callbacks.onToken(t));

    if (signal.aborted) {
      return { messages, error: 'aborted' };
    }
    if (result.rawError) {
      return { messages, error: result.rawError };
    }
    if (result.usage) {
      turnPrompt += result.usage.promptTokens;
      turnCompletion += result.usage.completionTokens;
      callbacks.onUsage?.(result.usage);
    }

    const toolCalls = result.toolCalls ?? [];
    messages.push({
      role: 'assistant',
      content: result.content ?? '',
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    });

    if (!toolCalls.length) {
      return {
        messages,
        usage: { promptTokens: turnPrompt, completionTokens: turnCompletion },
      };
    }
    if (!options.executeTool) {
      return { messages, error: 'Model requested tools but no executor is configured.' };
    }

    for (const call of toolCalls) {
      const name = call.function?.name ?? '';
      const rawArgs = call.function?.arguments;
      let parsedArgs: unknown = rawArgs;
      if (typeof rawArgs === 'string') {
        try {
          parsedArgs = rawArgs.trim() ? JSON.parse(rawArgs) : {};
        } catch {
          parsedArgs = { raw: rawArgs };
        }
      }
      let toolResult: string;
      try {
        toolResult = await options.executeTool(name, parsedArgs);
      } catch (err) {
        toolResult = `Tool ${name} failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      messages.push({
        role: 'tool',
        content: toolResult,
        name,
        tool_call_id: call.id,
      });
    }
  }

  return {
    messages,
    usage: { promptTokens: turnPrompt, completionTokens: turnCompletion },
    toolRoundLimitReached: true,
  };
}
