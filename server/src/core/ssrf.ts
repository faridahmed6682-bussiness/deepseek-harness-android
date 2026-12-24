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
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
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
  const host = url.hostname.replace(/\.$/, '');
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
