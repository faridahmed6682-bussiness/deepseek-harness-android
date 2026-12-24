import type { GenerateOptions, Lane, LlmAdapter, StreamChunk } from '../core/types.js';
import { safeFetch, readCapped, redact } from '../core/ssrf.js';

// OpenAI-compatible adapter with key-pool rotation across user-added free lanes.
// Failover happens only before the first token is emitted.
export class OpenAiCompatAdapter implements LlmAdapter {
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const lanes = options.lanes
      .filter((l) => l.enabled && l.apiKey && l.baseUrl && l.model)
      .filter((l) => !l.cooldownUntil || l.cooldownUntil <= Date.now())
      .sort((a, b) => a.priority - b.priority);
    if (lanes.length === 0) throw new Error('কোনো সক্রিয় API লেন নেই। লেন যোগ করুন।');

    let lastError = '';
    for (const lane of lanes) {
      let emitted = false;
      try {
        for await (const chunk of this.streamLane(lane, options)) {
          if (chunk.type === 'text-delta' || chunk.type === 'tool-call') emitted = true;
          yield chunk;
        }
        options.onLaneHealth?.({ laneId: lane.id, status: 'ok', messageBn: 'ঠিক আছে' });
        return;
      } catch (err) {
        const e = err as Error & { status?: number; retryAfterMs?: number };
        lastError = redact(e.message || 'error', [lane.apiKey]);
        if (options.signal?.aborted) throw e;
        if (emitted) throw new Error(lastError);
        const health = classify(lane, e);
        options.onLaneHealth?.(health);
        // try next lane
      }
    }
    throw new Error(`সব লেন ব্যর্থ হয়েছে। শেষ ত্রুটি: ${lastError}`);
  }

  private async *streamLane(lane: Lane, options: GenerateOptions): AsyncIterable<StreamChunk> {
    const url = lane.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    const body: Record<string, unknown> = {
      model: lane.model,
      stream: true,
      messages: options.messages.map(toWireMessage),
    };
    if (options.tools.length > 0) {
      body.tools = options.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      body.tool_choice = 'auto';
    }
    const timeout = AbortSignal.timeout(120_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const res = await safeFetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${lane.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(new Error('redirect_not_allowed'), { status: res.status });
    }
    if (!res.ok || !res.body) {
      const text = res.body ? (await readCapped(res, 8192)).slice(0, 500) : '';
      const retryAfter = res.headers.get('retry-after');
      throw Object.assign(
        new Error(redact(`HTTP ${res.status} ${text}`, [lane.apiKey])),
        { status: res.status, retryAfterMs: parseRetryAfter(retryAfter) },
      );
    }
    yield { type: 'lane', laneId: lane.id, laneName: lane.name, model: lane.model };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolCalls = new Map<number, { id: string; name: string; args: string }>();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > 1_000_000) throw new Error('response_too_large');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') continue;
        let json: any;
        try { json = JSON.parse(data); } catch { continue; }
        const choice = json.choices?.[0];
        const delta = choice?.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) {
          yield { type: 'text-delta', text: delta.content };
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = toolCalls.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          toolCalls.set(idx, cur);
        }
        if (json.usage) {
          yield { type: 'usage', promptTokens: json.usage.prompt_tokens, completionTokens: json.usage.completion_tokens };
        }
        if (choice?.finish_reason) {
          for (const cur of toolCalls.values()) {
            let args: Record<string, unknown> = {};
            try { args = JSON.parse(cur.args || '{}'); } catch { args = {}; }
            yield { type: 'tool-call', call: { id: cur.id, name: cur.name, arguments: args } };
          }
          toolCalls.clear();
          yield { type: 'finish', reason: String(choice.finish_reason) };
        }
      }
    }
  }
}

function toWireMessage(m: GenerateOptions['messages'][number]): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId ?? '' };
  if (m.role === 'assistant' && m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({
        id: c.id, type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.arguments) },
      })),
    };
  }
  return { role: m.role, content: m.content };
}

function classify(lane: Lane, e: Error & { status?: number; retryAfterMs?: number }) {
  const now = Date.now();
  if (e.status === 429) {
    return { laneId: lane.id, status: 'rate_limited' as const, cooldownUntil: now + (e.retryAfterMs ?? 60_000), messageBn: 'রেট লিমিট — কিছুক্ষণ অপেক্ষা' };
  }
  if (e.status === 401 || e.status === 403) {
    return { laneId: lane.id, status: 'bad_key' as const, cooldownUntil: now + 24 * 3600_000, messageBn: 'API key ভুল বা অনুমতি নেই' };
  }
  if (e.status === 404) {
    return { laneId: lane.id, status: 'model_not_found' as const, cooldownUntil: now + 24 * 3600_000, messageBn: 'মডেল পাওয়া যায়নি' };
  }
  return { laneId: lane.id, status: 'error' as const, cooldownUntil: now + 30_000, messageBn: 'সাময়িক ত্রুটি' };
}

function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(v) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(ms, 30 * 60_000);
}
