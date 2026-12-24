import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

// SSRF guard for user-supplied base URLs and the web-fetch tool.
const BLOCKED_V4: Array<[number, number]> = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8],
  [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0a80000, 16],
  [0xc6120000, 15], [0xf0000000, 4],
];

export function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0);
}

export function isBlockedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    return BLOCKED_V4.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (n & mask) === (base & mask);
    });
  }
  if (kind === 6) {
    const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
    // IPv4-mapped / compatible in dotted or hex form
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
    const hexMapped = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16), lo = parseInt(hexMapped[2], 16);
      return isBlockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // Only global unicast 2000::/3 allowed, minus special registries
    const first = parseInt(lower.split(':')[0] || '0', 16);
    if ((first & 0xe000) !== 0x2000) return true;
    if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0db8:')) return true; // documentation
    if (lower.startsWith('2002:')) return true; // 6to4 can embed private IPv4
    if (lower.startsWith('64:ff9b:')) return true; // NAT64
    return false;
  }
  return true; // not an IP at all -> blocked
}

/** Validate a user URL: https only, no userinfo, port 443 only, public IPs only. */
export async function assertPublicHttpsUrl(raw: string): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('invalid_url'); }
  if (url.protocol !== 'https:') throw new Error('https_required');
  if (url.username || url.password) throw new Error('userinfo_not_allowed');
  if (url.port && url.port !== '443') throw new Error('port_not_allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost') throw new Error('host_not_allowed');
  if (isIP(host)) {
    if (isBlockedIp(host)) throw new Error('private_ip_blocked');
    return url;
  }
  // Reject numeric-encoded hosts (decimal/octal/hex IP tricks).
  if (/^[0-9a-fx.]+$/i.test(host) && /[0-9]/.test(host) && !/[g-z]/i.test(host)) {
    throw new Error('numeric_host_blocked');
  }
  const records = await lookup(host, { all: true });
  if (records.length === 0) throw new Error('dns_failed');
  for (const r of records) {
    if (isBlockedIp(r.address)) throw new Error('private_ip_blocked');
  }
  return url;
}

/** Redact secrets from any text before logging or sending to the model. */
export function redact(text: string, extraSecrets: string[] = []): string {
  let out = text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/\bAIza[A-Za-z0-9_-]{8,}/g, 'AIza***')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}/g, 'gh_***')
    .replace(/\bgsk_[A-Za-z0-9_-]{8,}/g, 'gsk_***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/(x-api-key\s*[:=]\s*)[^\s"']+/gi, '$1***');
  for (const s of extraSecrets) {
    if (s && s.length >= 6) out = out.split(s).join('***');
  }
  return out;
}

import { Agent } from 'undici';

/** Fetch with DNS pinning: connects to the validated IP, TLS SNI = hostname.
 *  Prevents DNS-rebinding TOCTOU between guard check and connect. */
export async function safeFetch(rawUrl: string, init: RequestInit = {}): Promise<Response> {
  const url = await assertPublicHttpsUrl(rawUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let pinned: string | null = null;
  let family = 4;
  if (isIP(host)) {
    pinned = host; family = isIP(host);
  } else {
    const records = await lookup(host, { all: true });
    for (const r of records) if (isBlockedIp(r.address)) throw new Error('private_ip_blocked');
    pinned = records[0].address; family = records[0].family;
  }
  const agent = new Agent({
    connect: {
      servername: isIP(host) ? undefined : host,
      lookup: (_h: string, _o: unknown, cb: (e: Error | null, a: string, f: number) => void) =>
        cb(null, pinned as string, family),
    } as any,
  });
  try {
    return await fetch(url, { ...init, redirect: 'manual', dispatcher: agent } as any);
  } finally {
    // Close after body consumed by caller is not possible here; undici Agent
    // with keep-alive disabled via headers is handled by caller timeouts.
    setTimeout(() => { void agent.close().catch(() => {}); }, 130_000).unref?.();
  }
}

/** Read a response body with a hard byte cap. */
export async function readCapped(res: Response, capBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > capBytes) { await reader.cancel().catch(() => {}); throw new Error('response_too_large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
