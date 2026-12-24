import type { Context } from './context.js';
import type { ChatMessage, Lane, LaneHealth, LlmAdapter, SessionEvent, ToolCall } from './types.js';
import type { ToolRegistry } from '../plugins/tools.js';
import { redact } from './ssrf.js';

// Turn/step agent loop as a plugin seam: model -> tool calls -> results -> model.
export interface AgentEvent {
  type: 'lane' | 'delta' | 'tool_call' | 'tool_result' | 'lane_health' | 'error' | 'done';
  [key: string]: unknown;
}

export class AgentLoop {
  constructor(private ctx: Context) {}

  async *run(opts: {
    messages: ChatMessage[];
    lanes: Lane[];
    signal?: AbortSignal;
    approveTool?: (call: ToolCall) => Promise<boolean>;
  }): AsyncIterable<AgentEvent> {
    const llm = this.ctx.get<LlmAdapter>('llm');
    const tools = this.ctx.get<ToolRegistry>('tools');
    const sessions = this.ctx.get<{ append(e: SessionEvent): void }>('sessions');
    const messages = [...opts.messages];
    const secrets = opts.lanes.map((l) => l.apiKey);
    const maxSteps = 8;

    for (let step = 0; step < maxSteps; step++) {
      let text = '';
      const calls: ToolCall[] = [];
      const health: LaneHealth[] = [];
      try {
      for await (const chunk of llm.stream({
        messages,
        tools: tools.schemas(),
        lanes: opts.lanes,
        signal: opts.signal,
        onLaneHealth: (h) => health.push(h),
      })) {
        if (chunk.type === 'lane') yield { type: 'lane', laneId: chunk.laneId, laneName: chunk.laneName, model: chunk.model };
        else if (chunk.type === 'text-delta') { text += chunk.text; yield { type: 'delta', text: chunk.text }; }
        else if (chunk.type === 'tool-call') calls.push(chunk.call);
      }
      } finally {
        for (const h of health) yield { type: 'lane_health', ...h };
      }
      sessions.append({ ts: Date.now(), type: 'assistant/message', data: { text: redact(text, secrets), toolCalls: calls.map((c) => c.name) } });

      if (calls.length === 0) { yield { type: 'done' }; return; }
      messages.push({ role: 'assistant', content: text, toolCalls: calls });

      for (const call of calls) {
        yield { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments };
        const tool = tools.get(call.name);
        let result: string;
        if (!tool) {
          result = `unknown tool: ${call.name}`;
        } else if (tool.requiresApproval && !(await opts.approveTool?.(call))) {
          result = 'ব্যবহারকারী অনুমোদন দেননি।';
        } else {
          try {
            result = await tool.execute(call.arguments, opts.signal);
          } catch (err) {
            result = `tool error: ${redact((err as Error).message, secrets)}`;
          }
        }
        result = redact(result, secrets);
        yield { type: 'tool_result', id: call.id, name: call.name, result: result.slice(0, 2000) };
        messages.push({ role: 'tool', content: result, toolCallId: call.id, name: call.name });
      }
    }
    yield { type: 'error', message: 'সর্বোচ্চ ধাপ শেষ হয়েছে।' };
    yield { type: 'done' };
  }
}

export class SessionLog {
  private events: SessionEvent[] = [];
  append(e: SessionEvent): void {
    this.events.push(e);
    if (this.events.length > 500) this.events.splice(0, this.events.length - 500);
  }
  list(): SessionEvent[] { return [...this.events]; }
}
