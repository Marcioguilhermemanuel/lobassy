import { describe, expect, it } from 'vitest';
import {
  isValidTrustProxySpec,
  parseTrustProxySpec,
  resolveFastifyTrustProxy,
} from '../../../src/config/trust-proxy.js';

describe('GAP-P0-05 Unit — Secure trustProxy Configuration', () => {
  it('returns false when TRUST_PROXY is disabled ("false" / "off")', () => {
    expect(resolveFastifyTrustProxy('false')).toBe(false);
    expect(resolveFastifyTrustProxy('off')).toBe(false);
    expect(parseTrustProxySpec('false')).toEqual({ enabled: false, entries: [] });
  });

  it('rejects wildcard, /0 CIDRs, hop-only integers, and malformed IPs', () => {
    const invalidInputs = [
      '',
      '   ',
      'true',
      'TRUE',
      '*',
      'all',
      'yes',
      '1',
      '2',
      '0.0.0.0/0',
      '::/0',
      '999.999.999.999',
      '10.0.0.0/33',
      '2001:db8::/129',
      '127.0.0.1, ',
      'loopback, true',
    ];

    for (const raw of invalidInputs) {
      expect(isValidTrustProxySpec(raw)).toBe(false);
      expect(() => resolveFastifyTrustProxy(raw)).toThrow();
    }

    expect(() => resolveFastifyTrustProxy('false', 1)).toThrow(/disabled/);
  });

  it('compiles explicit IP, CIDR, and named subnet allowlists into string[] when no hop cap is set', () => {
    expect(resolveFastifyTrustProxy('127.0.0.1, ::1, 10.0.0.0/8, LOOPBACK')).toEqual([
      '127.0.0.1',
      '::1',
      '10.0.0.0/8',
      'loopback',
    ]);
  });

  it('builds a hop-bounded allowlist predicate when TRUST_PROXY_HOPS is specified', () => {
    const fn = resolveFastifyTrustProxy('loopback, 10.20.0.0/16', 1);
    expect(typeof fn).toBe('function');
    if (typeof fn !== 'function') return;

    // Immediate peer (hop 0) inside allowlist is trusted (including IPv4-mapped IPv6)
    expect(fn('127.0.0.1', 0)).toBe(true);
    expect(fn('::ffff:127.0.0.1', 0)).toBe(true);
    expect(fn('10.20.4.15', 0)).toBe(true);

    // Extra spoofed hops beyond TRUST_PROXY_HOPS are rejected even if they match allowlist CIDRs
    expect(fn('127.0.0.1', 1)).toBe(false);
    expect(fn('10.20.4.15', 1)).toBe(false);

    // Untrusted immediate peer is rejected even at hop 0
    expect(fn('198.51.100.77', 0)).toBe(false);
    expect(fn('not-an-ip', 0)).toBe(false);
  });
});
