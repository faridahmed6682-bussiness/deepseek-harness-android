// Shared vocabulary, mirroring the harness seams: llm adapter, tools, sessions.

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface Lane {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  priority: number;
  enabled: boolean;
  cooldownUntil?: number;
}

export type StreamChunk =
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call'; call: ToolCall }
  | { type: 'lane'; laneId: string; laneName: string; model: string }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number }
  | { type: 'finish'; reason: string };

export interface GenerateOptions {
  messages: ChatMessage[];
  tools: ToolSchema[];
  lanes: Lane[];
  signal?: AbortSignal;
  onLaneHealth?: (h: LaneHealth) => void;
}

export interface LaneHealth {
  laneId: string;
  status: 'ok' | 'rate_limited' | 'bad_key' | 'model_not_found' | 'error';
  cooldownUntil?: number;
  messageBn: string;
}

export interface LlmAdapter {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolDefinition extends ToolSchema {
  /** Destructive/external tools need user approval before execute. */
  requiresApproval?: boolean;
  execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
}

export interface SessionEvent {
  ts: number;
  type: string;
  data: Record<string, unknown>;
}
