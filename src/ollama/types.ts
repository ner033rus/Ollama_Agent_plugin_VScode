export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface OllamaToolCall {
  id?: string;
  type?: string;
  index?: number;
  function?: {
    name?: string;
    /**
     * Streaming deltas use concatenated strings.
     * When sending chat history to `/api/chat`, Ollama expects a JSON object here, not a string.
     */
    arguments?: string | Record<string, unknown>;
  };
}

export interface OllamaChatMessage {
  role: ChatRole;
  content: string;
  tool_calls?: OllamaToolCall[];
  /** Some servers use `name` on tool result messages */
  name?: string;
  tool_call_id?: string;
}

export interface OllamaToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OllamaChatRequest {
  model: string;
  messages: OllamaChatMessage[];
  tools?: OllamaToolDefinition[];
  stream: boolean;
  /** Reasoning/thinking trace when model supports it (Ollama chat API). */
  think?: boolean | string;
  options?: Record<string, unknown>;
}

export interface OllamaStreamChunk {
  model?: string;
  created_at?: string;
  message?: {
    role?: string;
    content?: string;
    thinking?: string;
    tool_calls?: OllamaToolCall[];
  };
  done?: boolean;
  error?: string;
  /** Present on final chunk(s) in /api/chat stream */
  prompt_eval_count?: number;
  eval_count?: number;
}
