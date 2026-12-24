import type { Plugin } from '../core/context.js';
import type { ToolDefinition } from '../core/types.js';
import { assertPublicHttpsUrl, redact } from '../core/ssrf.js';

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  register(tool: ToolDefinition): () => void {
    if (this.tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
    return () => { this.tools.delete(tool.name); };
  }
  get(name: string): ToolDefinition | undefined { return this.tools.get(name); }
  schemas() {
    return [...this.tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }));
  }
  list() {
    return [...this.tools.values()].map((t) => ({
      name: t.name, description: t.description, requiresApproval: !!t.requiresApproval,
    }));
  }
}

/** Built-in safe tools plugin: web_fetch (SSRF-guarded), calculator, datetime. */
export const builtinToolsPlugin: Plugin = {
  name: 'builtin-tools',
  inject: ['tools'],
  apply(ctx) {
    const tools = ctx.get<ToolRegistry>('tools');
    const disposers = [
      tools.register({
        name: 'web_fetch',
        description: 'Fetch a public https URL and return its text (untrusted data).',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
        execute: async (args, signal) => {
          const url = await assertPublicHttpsUrl(String(args.url ?? ''));
          const timeout = AbortSignal.timeout(15_000);
          const res = await fetch(url, {
            redirect: 'manual',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            headers: { 'user-agent': 'HarnessAgent/1.0' },
          });
          if (res.status >= 300 && res.status < 400) throw new Error('redirect_not_allowed');
          if (!res.ok) throw new Error(`fetch_failed_${res.status}`);
          const text = (await res.text()).slice(0, 200_000);
          const clean = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          return `[untrusted web content from ${url.origin}]\n${redact(clean.slice(0, 12_000))}`;
        },
      }),
      tools.register({
        name: 'calculator',
        description: 'Evaluate a simple arithmetic expression (+ - * / parentheses).',
        parameters: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] },
        execute: async (args) => String(evalArithmetic(String(args.expression ?? ''))),
      }),
      tools.register({
        name: 'datetime',
        description: 'Current date/time in Asia/Dhaka.',
        parameters: { type: 'object', properties: {} },
        execute: async () => new Intl.DateTimeFormat('bn-BD', {
          timeZone: 'Asia/Dhaka', dateStyle: 'full', timeStyle: 'medium',
        }).format(new Date()),
      }),
    ];
    return () => disposers.forEach((d) => d());
  },
};

// Safe arithmetic evaluator (no eval): numbers, + - * / % parentheses.
export function evalArithmetic(expr: string): number {
  const tokens = expr.match(/\d+(?:\.\d+)?|[+\-*/%()]/g);
  if (!tokens || tokens.join('') !== expr.replace(/\s+/g, '')) throw new Error('invalid_expression');
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  function parseExpr(): number {
    let v = parseTerm();
    while (peek() === '+' || peek() === '-') { const op = next(); const r = parseTerm(); v = op === '+' ? v + r : v - r; }
    return v;
  }
  function parseTerm(): number {
    let v = parseFactor();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = next(); const r = parseFactor();
      if ((op === '/' || op === '%') && r === 0) throw new Error('division_by_zero');
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  }
  function parseFactor(): number {
    const t = next();
    if (t === '(') { const v = parseExpr(); if (next() !== ')') throw new Error('invalid_expression'); return v; }
    if (t === '-') return -parseFactor();
    if (t === '+') return parseFactor();
    const n = Number(t);
    if (!Number.isFinite(n)) throw new Error('invalid_expression');
    return n;
  }
  const result = parseExpr();
  if (pos !== tokens.length) throw new Error('invalid_expression');
  return result;
}
