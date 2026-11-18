import net from 'node:net';

export type FastifyTrustProxyFunction = (address: string, hop: number) => boolean;
export type FastifyTrustProxyConfig = boolean | string[] | FastifyTrustProxyFunction;

const NAMED_PROXY_SUBNETS = new Set(['loopback', 'linklocal', 'uniquelocal']);
const DISALLOWED_WILDCARDS = new Set(['true', 'yes', 'on', '*', 'all']);

export interface ParsedTrustProxySpec {
  enabled: boolean;
  entries: string[];
  maxHops?: number | undefined;
}

function addNamedSubnetToBlockList(blockList: net.BlockList, named: string): void {
  if (named === 'loopback') {
    blockList.addSubnet('127.0.0.0', 8, 'ipv4');
    blockList.addAddress('::1', 'ipv6');
    return;
  }
  if (named === 'linklocal') {
    blockList.addSubnet('169.254.0.0', 16, 'ipv4');
    blockList.addSubnet('fe80::', 10, 'ipv6');
    return;
  }
  if (named === 'uniquelocal') {
    blockList.addSubnet('10.0.0.0', 8, 'ipv4');
    blockList.addSubnet('172.16.0.0', 12, 'ipv4');
    blockList.addSubnet('192.168.0.0', 16, 'ipv4');
    blockList.addSubnet('fc00::', 7, 'ipv6');
  }
}

function addTokenToBlockList(blockList: net.BlockList, token: string): string {
  const lower = token.toLowerCase();
  if (NAMED_PROXY_SUBNETS.has(lower)) {
    addNamedSubnetToBlockList(blockList, lower);
    return lower;
  }

  if (DISALLOWED_WILDCARDS.has(lower) || /^\d+$/.test(lower)) {
    throw new Error(
      `Unsafe TRUST_PROXY entry "${token}". Wildcards and unvalidated numeric hop counts are forbidden; specify explicit IP/CIDR entries or named ranges (loopback, linklocal, uniquelocal).`,
    );
  }

  const slashIdx = token.indexOf('/');
  if (slashIdx !== -1) {
    const ip = token.slice(0, slashIdx);
    const prefixStr = token.slice(slashIdx + 1);
    const familyNum = net.isIP(ip);
    if (familyNum === 0) {
      throw new Error(`Invalid IP address in TRUST_PROXY CIDR entry "${token}"`);
    }
    if (!/^\d+$/.test(prefixStr)) {
      throw new Error(`Invalid CIDR prefix length in TRUST_PROXY entry "${token}"`);
    }
    const prefix = Number(prefixStr);
    const maxPrefix = familyNum === 4 ? 32 : 128;
    if (prefix === 0) {
      throw new Error(
        `Wildcard /0 CIDR "${token}" is forbidden in TRUST_PROXY; configure explicit proxy network ranges`,
      );
    }
    if (prefix < 1 || prefix > maxPrefix) {
      throw new Error(
        `CIDR prefix "${prefixStr}" out of range (1..${maxPrefix.toString()}) in TRUST_PROXY entry "${token}"`,
      );
    }
    blockList.addSubnet(ip, prefix, familyNum === 4 ? 'ipv4' : 'ipv6');
    return `${ip}/${prefix.toString()}`;
  }

  const familyNum = net.isIP(token);
  if (familyNum === 0) {
    throw new Error(
      `Invalid TRUST_PROXY entry "${token}". Expected valid IPv4/IPv6, CIDR, or loopback/linklocal/uniquelocal.`,
    );
  }
  blockList.addAddress(token, familyNum === 4 ? 'ipv4' : 'ipv6');
  return token;
}

function normalizeRemoteAddress(rawAddress: string): string {
  const trimmed = rawAddress.trim();
  const zoneIdx = trimmed.indexOf('%');
  const withoutZone = zoneIdx !== -1 ? trimmed.slice(0, zoneIdx) : trimmed;
  if (withoutZone.toLowerCase().startsWith('::ffff:')) {
    const mapped = withoutZone.slice(7);
    if (net.isIPv4(mapped)) {
      return mapped;
    }
  }
  return withoutZone;
}

/**
 * Parses and strictly validates TRUST_PROXY (+ optional TRUST_PROXY_HOPS).
 * Rejects wildcard (`true`, `*`, `0.0.0.0/0`, `::/0`) and hop-only numeric specs
 * so Fastify never blindly trusts arbitrary `X-Forwarded-For` headers.
 */
export function parseTrustProxySpec(rawTrustProxy: string, maxHops?: number): ParsedTrustProxySpec {
  const trimmed = rawTrustProxy.trim();
  if (!trimmed) {
    throw new Error(
      'TRUST_PROXY cannot be empty. Use "false" to disable proxy trust or specify explicit IP/CIDR entries.',
    );
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === 'off') {
    if (maxHops !== undefined) {
      throw new Error('TRUST_PROXY_HOPS cannot be set when TRUST_PROXY is disabled');
    }
    return {
      enabled: false,
      entries: [],
    };
  }

  if (DISALLOWED_WILDCARDS.has(lower) || /^\d+$/.test(lower)) {
    throw new Error(
      `Unsafe TRUST_PROXY value "${rawTrustProxy}". Use "false" or an explicit comma-separated allowlist of proxy IPs, CIDRs, or named subnets (loopback, linklocal, uniquelocal).`,
    );
  }

  const rawTokens = trimmed.split(',').map((t) => t.trim());
  if (rawTokens.some((t) => t.length === 0)) {
    throw new Error('TRUST_PROXY contains an empty comma-separated entry');
  }

  const validationBlockList = new net.BlockList();
  const normalizedEntries = rawTokens.map((token) =>
    addTokenToBlockList(validationBlockList, token),
  );

  return {
    enabled: true,
    entries: normalizedEntries,
    maxHops,
  };
}

export function isValidTrustProxySpec(rawTrustProxy: string): boolean {
  try {
    parseTrustProxySpec(rawTrustProxy);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a validated TRUST_PROXY (+ optional TRUST_PROXY_HOPS) specification
 * into a safe Fastify `trustProxy` configuration option.
 */
export function resolveFastifyTrustProxy(
  rawTrustProxy: string,
  maxHops?: number,
): FastifyTrustProxyConfig {
  const parsed = parseTrustProxySpec(rawTrustProxy, maxHops);
  if (!parsed.enabled) {
    return false;
  }

  if (parsed.maxHops === undefined) {
    return parsed.entries;
  }

  const blockList = new net.BlockList();
  for (const entry of parsed.entries) {
    addTokenToBlockList(blockList, entry);
  }
  const allowedHops = parsed.maxHops;

  return (address: string, hop: number): boolean => {
    if (hop >= allowedHops) {
      return false;
    }
    const normalized = normalizeRemoteAddress(address);
    const familyNum = net.isIP(normalized);
    if (familyNum === 0) {
      return false;
    }
    return blockList.check(normalized, familyNum === 4 ? 'ipv4' : 'ipv6');
  };
}
