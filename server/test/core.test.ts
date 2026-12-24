import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '../src/core/context.js';
import { assertPublicHttpsUrl, isBlockedIp, redact } from '../src/core/ssrf.js';
import { evalArithmetic } from '../src/plugins/tools.js';
import { AgentLoop, SessionLog } from '../src/core/agent-loop.js';
import { ToolRegistry, builtinToolsPlugin } from '../src/plugins/tools.js';
import type { LlmAdapter } from '../src/core/types.js';

test('plugin activates when inject deps ready', async () => {
  const ctx = new Context();
  let applied = false;
  await ctx.plugin({ name: 'p', inject: ['x'], apply: () => { applied = true; } });
  assert.equal(applied, false);
  ctx.provide('x', {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(applied, true);
});

test('waterfall veto', async () => {
  const ctx = new Context();
  ctx.on('gate', async (v: number, next: any) => (v > 10 ? v : next(v)));
  assert.equal(await ctx.waterfall('gate', 5, async (v) => v + 1), 6);
  assert.equal(await ctx.waterfall('gate', 50, async (v) => v + 1), 50);
});

test('ssrf blocks private and metadata IPs', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fd00::1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', 'fec0::1', 'ff02::1', '2001:db8::1']) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  assert.equal(isBlockedIp('8.8.8.8'), false);
  await assert.rejects(() => assertPublicHttpsUrl('http://example.com'));
  await assert.rejects(() => assertPublicHttpsUrl('https://127.0.0.1/x'));
  await assert.rejects(() => assertPublicHttpsUrl('https://user:pass@example.com'));
  await assert.rejects(() => assertPublicHttpsUrl('https://example.com:8080'));
  await assert.rejects(() => assertPublicHttpsUrl('https://2130706433'));
});

test('redact removes secrets', () => {
  const out = redact('key sk-abcdefgh1234 Bearer abc.def gsk_xyz12345678', ['mysecretvalue']);
  assert.ok(!out.includes('sk-abcdefgh'));
  assert.ok(!out.includes('abc.def'));
  assert.equal(redact('a mysecretvalue b', ['mysecretvalue']), 'a *** b');
});

test('calculator safe evaluator', () => {
  assert.equal(evalArithmetic('2+3*4'), 14);
  assert.equal(evalArithmetic('(2+3)*4'), 20);
  assert.throws(() => evalArithmetic('2;process.exit()'));
  assert.throws(() => evalArithmetic('1/0'));
});

test('agent loop runs tool then finishes', async () => {
  const ctx = new Context();
  ctx.provide('tools', new ToolRegistry());
  ctx.provide('sessions', new SessionLog());
  let step = 0;
  const fake: LlmAdapter = {
    async *stream() {
      step++;
      if (step === 1) {
        yield { type: 'tool-call', call: { id: 'c1', name: 'calculator', arguments: { expression: '6*7' } } };
        yield { type: 'finish', reason: 'tool_calls' };
      } else {
        yield { type: 'text-delta', text: 'উত্তর ৪২' };
        yield { type: 'finish', reason: 'stop' };
      }
    },
  };
  ctx.provide('llm', fake);
  await ctx.plugin(builtinToolsPlugin);
  const loop = new AgentLoop(ctx);
  const events: string[] = [];
  for await (const ev of loop.run({
    messages: [{ role: 'user', content: '6*7?' }],
    lanes: [{ id: 'l1', name: 'test', baseUrl: 'https://example.com/v1', apiKey: 'k', model: 'm', priority: 0, enabled: true }],
  })) events.push(ev.type);
  assert.deepEqual(events, ['tool_call', 'tool_result', 'delta', 'done']);
});
