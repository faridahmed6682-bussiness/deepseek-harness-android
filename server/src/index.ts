import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Context } from './core/context.js';
import { AgentLoop, SessionLog } from './core/agent-loop.js';
import { OpenAiCompatAdapter } from './plugins/openai-compat.js';
import { ToolRegistry, builtinToolsPlugin } from './plugins/tools.js';
import { assertPublicHttpsUrl, redact } from './core/ssrf.js';
import type { ChatMessage, Lane } from './core/types.js';

// Stateless server: API keys arrive per-request from the phone, are used
// in memory only, never persisted and never logged.
const PORT = Number(process.env.PORT ?? 3000);
const APP_TOKEN = process.env.APP_TOKEN ?? '';
if (process.env.NODE_ENV === 'production' && APP_TOKEN.length < 16) {
  console.error('APP_TOKEN (min 16 chars) required in production');
  process.exit(1);
}

export async function buildContext(): Promise<Context> {
  const ctx = new Context();
  ctx.provide('tools', new ToolRegistry());
  ctx.provide('sessions', new SessionLog());
  ctx.provide('llm', new OpenAiCompatAdapter());
  await ctx.plugin(builtinToolsPlugin);
  ctx.provide('agentLoop', new AgentLoop(ctx));
  return ctx;
}

function authorized(req: IncomingMessage): boolean {
  if (!APP_TOKEN) return process.env.NODE_ENV !== 'production';
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(token);
  const b = Buffer.from(APP_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 512_000) throw new Error('body_too_large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sanitizeLanes(raw: unknown): Lane[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 32).map((l: any, i: number) => ({
    id: String(l?.id ?? `lane-${i}`).slice(0, 64),
    name: String(l?.name ?? 'Lane').slice(0, 80),
    baseUrl: String(l?.baseUrl ?? ''),
    apiKey: String(l?.apiKey ?? ''),
    model: String(l?.model ?? '').slice(0, 160),
    priority: Number.isFinite(l?.priority) ? Number(l.priority) : i,
    enabled: l?.enabled !== false,
    cooldownUntil: Number.isFinite(l?.cooldownUntil) ? Number(l.cooldownUntil) : undefined,
  }));
}

let activeTurns = 0;

export async function handle(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { ok: true, service: 'harness-agent', plugins: ctx.pendingPlugins() });
    }
    if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

    if (req.method === 'GET' && url.pathname === '/plugins') {
      return json(res, 200, { tools: ctx.get<ToolRegistry>('tools').list() });
    }

    if (req.method === 'POST' && url.pathname === '/lanes/test') {
      const body = await readJson(req);
      const lane = sanitizeLanes([body.lane])[0];
      if (!lane?.baseUrl || !lane.apiKey) return json(res, 400, { ok: false, messageBn: 'Base URL ও API key দিন।' });
      const base = await assertPublicHttpsUrl(lane.baseUrl.replace(/\/+$/, ''));
      const r = await fetch(`${base.origin}${base.pathname.replace(/\/+$/, '')}/models`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
        headers: { authorization: `Bearer ${lane.apiKey}` },
      });
      if (r.ok) {
        const data: any = await r.json().catch(() => ({}));
        const models = Array.isArray(data?.data) ? data.data.map((m: any) => String(m.id)).slice(0, 100) : [];
        return json(res, 200, { ok: true, messageBn: 'সংযোগ ঠিক আছে', models });
      }
      return json(res, 200, { ok: false, messageBn: r.status === 401 || r.status === 403 ? 'API key ভুল' : `সার্ভার ত্রুটি ${r.status}` });
    }

    if (req.method === 'POST' && url.pathname === '/chat') {
      if (activeTurns >= 2) return json(res, 429, { error: 'busy', messageBn: 'সার্ভার ব্যস্ত, একটু পরে চেষ্টা করুন।' });
      const body = await readJson(req);
      const lanes = sanitizeLanes(body.lanes);
      const messages: ChatMessage[] = Array.isArray(body.messages)
        ? body.messages.slice(-40).map((m: any) => ({
            role: ['system', 'user', 'assistant'].includes(m?.role) ? m.role : 'user',
            content: String(m?.content ?? '').slice(0, 20_000),
          }))
        : [];
      if (messages.length === 0) return json(res, 400, { error: 'messages_required' });
      activeTurns++;
      const abort = new AbortController();
      req.on('close', () => abort.abort());
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      });
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      try {
        const loop = ctx.get<AgentLoop>('agentLoop');
        for await (const ev of loop.run({ messages, lanes, signal: abort.signal })) {
          send(ev.type, ev);
        }
      } catch (err) {
        send('error', { type: 'error', message: redact((err as Error).message, lanes.map((l) => l.apiKey)) });
      } finally {
        activeTurns--;
        res.end();
      }
      return;
    }

    return json(res, 404, { error: 'not_found' });
  } catch (err) {
    return json(res, 400, { error: redact((err as Error).message) });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ctx = await buildContext();
  createServer((req, res) => { void handle(ctx, req, res); }).listen(PORT, () => {
    console.log(`harness-agent server on :${PORT}`);
  });
}
