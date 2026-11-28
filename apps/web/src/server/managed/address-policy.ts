/**
 * Which addresses a managed-execution destination may resolve to.
 *
 * The same rule as the executor's `netpolicy.rs`, written once more here so
 * the control plane can refuse a host at verification time. The executor
 * remains the enforcement point for requests: it validates the address in the
 * same lookup its connection uses. This module validates what a resolver said
 * a moment ago, which is a weaker statement and is treated as one.
 *
 * The rule is an allow-list by exclusion: IPv4 must be outside every
 * special-purpose block; IPv6 must be inside global unicast (2000::/3) and
 * outside the special blocks carved from it. Transition forms that embed an
 * IPv4 address (IPv4-mapped, IPv4-compatible, NAT64, 6to4, Teredo) are refused
 * as whole prefixes, whatever they embed.
 *
 * Pure: no imports, no I/O. Pinned against the executor's own test lists in
 * tests/managed-address-policy.test.ts.
 */

export type ParsedAddress = { family: 4; value: bigint } | { family: 6; value: bigint };

/** Strict dotted decimal: four octets, no leading zeros, nothing else. */
export function parseIpv4(text: string): bigint | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

/** RFC 4291 text forms, including `::` and an embedded IPv4 tail. No zone identifiers. */
export function parseIpv6(text: string): bigint | null {
  if (text.length < 2 || text.length > 45 || !/^[0-9a-fA-F:.]+$/.test(text)) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    const pieces = part.split(':');
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.includes('.')) {
        // An IPv4 tail is only valid as the last piece.
        if (i !== pieces.length - 1) return null;
        const v4 = parseIpv4(piece);
        if (v4 === null) return null;
        out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
        out.push(parseInt(piece, 16));
      }
    }
    return out;
  };
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (head === null || tail === null) return null;
  // An IPv4 tail in the head is only the end of the address when there is no `::`.
  if (halves.length === 2 && halves[0]!.includes('.')) return null;
  let all: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    all = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    all = head;
  }
  if (all.length !== 8) return null;
  let value = 0n;
  for (const group of all) value = (value << 16n) | BigInt(group);
  return value;
}

/** An address literal in its plain text form (brackets around IPv6 are accepted). */
export function parseAddress(text: string): ParsedAddress | null {
  const trimmed = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
  const v4 = parseIpv4(trimmed);
  if (v4 !== null) return { family: 4, value: v4 };
  const v6 = parseIpv6(trimmed);
  if (v6 !== null) return { family: 6, value: v6 };
  return null;
}

interface Block {
  family: 4 | 6;
  network: bigint;
  prefix: number;
  reason: string;
}

function block(cidr: string, reason: string): Block {
  const [address, prefix] = cidr.split('/') as [string, string];
  const parsed = parseAddress(address);
  if (!parsed) throw new Error(`bad block ${cidr}`);
  return { family: parsed.family, network: parsed.value, prefix: Number(prefix), reason };
}

function contains(b: Block, address: ParsedAddress): boolean {
  if (b.family !== address.family) return false;
  const width = b.family === 4 ? 32n : 128n;
  const shift = width - BigInt(b.prefix);
  return address.value >> shift === b.network >> shift;
}

/** IPv4 blocks that are never a customer's public API (IANA special-purpose registry). */
export const DENIED_V4: readonly Block[] = [
  block('0.0.0.0/8', 'the unspecified network (0.0.0.0/8)'),
  block('10.0.0.0/8', 'a private network (10.0.0.0/8)'),
  block('100.64.0.0/10', 'carrier-grade NAT space (100.64.0.0/10)'),
  block('127.0.0.0/8', 'loopback (127.0.0.0/8)'),
  block('169.254.0.0/16', 'link-local, which includes cloud metadata services (169.254.0.0/16)'),
  block('172.16.0.0/12', 'a private network (172.16.0.0/12)'),
  block('192.0.0.0/24', 'reserved for protocol assignments (192.0.0.0/24)'),
  block('192.0.2.0/24', 'a documentation range (192.0.2.0/24)'),
  block('192.88.99.0/24', 'the 6to4 relay range (192.88.99.0/24)'),
  block('192.168.0.0/16', 'a private network (192.168.0.0/16)'),
  block('198.18.0.0/15', 'a benchmarking range (198.18.0.0/15)'),
  block('198.51.100.0/24', 'a documentation range (198.51.100.0/24)'),
  block('203.0.113.0/24', 'a documentation range (203.0.113.0/24)'),
  block('224.0.0.0/4', 'multicast (224.0.0.0/4)'),
  block('240.0.0.0/4', 'reserved, which includes broadcast (240.0.0.0/4)'),
];

/** IPv6 blocks that are refused, checked before the global-unicast rule so the reason is exact. */
export const DENIED_V6: readonly Block[] = [
  block('::/128', 'the unspecified address (::)'),
  block('::1/128', 'loopback (::1)'),
  block('::ffff:0:0/96', 'an IPv4-mapped address (::ffff:0:0/96)'),
  block('::/96', 'an IPv4-compatible address (::/96)'),
  block('64:ff9b::/96', 'a NAT64 address (64:ff9b::/96)'),
  block('64:ff9b:1::/48', 'a local-use NAT64 address (64:ff9b:1::/48)'),
  block('100::/64', 'the discard prefix (100::/64)'),
  block('2001::/32', 'a Teredo address (2001::/32)'),
  block('2001::/23', 'reserved for protocol assignments (2001::/23)'),
  block('2001:db8::/32', 'a documentation range (2001:db8::/32)'),
  block('2002::/16', 'a 6to4 address (2002::/16)'),
  block('3fff::/20', 'a documentation range (3fff::/20)'),
  block('fc00::/7', 'unique-local (fc00::/7), which includes fd00:ec2::254'),
  block('fe80::/10', 'link-local (fe80::/10)'),
  block('fec0::/10', 'site-local (fec0::/10)'),
  block('ff00::/8', 'multicast (ff00::/8)'),
];

const GLOBAL_UNICAST_V6 = block('2000::/3', '');

export type AddressVerdict = { public: true } | { public: false; reason: string };

/** Whether a resolver's answer is an address a managed run may be sent to. Unparseable is refused. */
export function classifyAddress(text: string): AddressVerdict {
  const address = parseAddress(text.trim());
  if (!address) return { public: false, reason: 'not an address this service can read' };
  const denied = (address.family === 4 ? DENIED_V4 : DENIED_V6).find((b) => contains(b, address));
  if (denied) return { public: false, reason: denied.reason };
  if (address.family === 6 && !contains(GLOBAL_UNICAST_V6, address)) {
    return { public: false, reason: 'outside global unicast IPv6 space (2000::/3)' };
  }
  return { public: true };
}

/** An operator's additional blocks (`10.0.0.0/8`, `2600:1900::/28`, or a bare address). Throws on a bad entry. */
export function parseBlocks(list: readonly string[]): Block[] {
  return list.map((entry) => {
    const text = entry.trim();
    const [address, prefix] = text.split('/') as [string, string | undefined];
    const parsed = parseAddress(address);
    if (!parsed) throw new Error(`\`${text}\` is not an address block`);
    const width = parsed.family === 4 ? 32 : 128;
    const bits = prefix === undefined ? width : /^[0-9]{1,3}$/.test(prefix) ? Number(prefix) : NaN;
    if (!Number.isInteger(bits) || bits > width) throw new Error(`\`${text}\` has an invalid prefix length`);
    return { family: parsed.family, network: parsed.value, prefix: bits, reason: `in a range this service is configured to refuse (${text})` };
  });
}

/**
 * The verdict for a whole answer: every address must be public. One refused
 * address refuses the name, in either order, across A and AAAA, the same as
 * the executor. An empty answer is refused: there is nothing to send to.
 */
export function classifyAnswer(addresses: readonly string[], extraDenied: readonly Block[] = []): AddressVerdict {
  if (addresses.length === 0) return { public: false, reason: 'the name has no address' };
  for (const text of addresses) {
    const parsed = parseAddress(text.trim());
    const operator = parsed ? extraDenied.find((b) => contains(b, parsed)) : undefined;
    if (operator) return { public: false, reason: `${text} is ${operator.reason}` };
    const verdict = classifyAddress(text);
    if (!verdict.public) return { public: false, reason: `${text} is ${verdict.reason}` };
  }
  return { public: true };
}
