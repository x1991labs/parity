/**
 * Destination security, the part that needs no database: which addresses are
 * public, which names may be destinations, what an origin is, and which
 * origins need the stronger (DNS) verification.
 *
 * The address lists are the executor's own test lists
 * (crates/parity-executor/src/netpolicy.rs), copied: the two implementations
 * must refuse and allow the same addresses.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { classifyAddress, classifyAnswer, parseAddress, parseBlocks, parseIpv4, parseIpv6 } from '../src/server/managed/address-policy.ts';
import { DENIED_HOST_SUFFIXES, OriginRefusal, assertSupportedScheme, checkHostName, dnsChallenge, httpChallengeUrl, methodPolicy, nameFacts, originUrl, parseOrigin, type Origin } from '../src/server/managed/hosts.ts';

const denied = (address: string): boolean => !classifyAddress(address).public;

describe('address policy: the executor\'s rule, in TypeScript', () => {
  test('refuses every forbidden IPv4 range', () => {
    for (const address of [
      '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.255.255.254',
      '169.254.169.254', '169.254.0.1', '172.16.0.1', '172.31.255.254', '192.0.0.1', '192.0.0.170', '192.0.2.1', '192.88.99.1',
      '192.168.0.1', '192.168.255.254', '198.18.0.1', '198.19.255.254', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250',
      '240.0.0.1', '255.255.255.255',
    ]) {
      expect(denied(address), `${address} must be refused`).toBe(true);
    }
  });

  test('allows public IPv4 next to each forbidden range', () => {
    for (const address of [
      '1.1.1.1', '8.8.8.8', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.1', '169.253.255.255',
      '169.255.0.0', '172.15.255.255', '172.32.0.0', '192.0.1.1', '192.0.3.1', '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0',
      '198.51.99.255', '198.51.101.0', '203.0.112.255', '203.0.114.0', '223.255.255.255',
    ]) {
      expect(denied(address), `${address} is public and must be allowed`).toBe(false);
    }
  });

  test('refuses every forbidden IPv6 range: mapped, compatible, NAT64, 6to4, Teredo, metadata, unique-local, link-local', () => {
    for (const address of [
      '::', '::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:8.8.8.8', '::10.0.0.1', '::7f00:1', '64:ff9b::a00:1',
      '64:ff9b::7f00:1', '64:ff9b::808:808', '64:ff9b:1::1', '100::1', '2001::1', '2001:0:a00:1::1', '2001:2::1', '2001:10::1', '2001:db8::1',
      '2002:a00:1::1', '2002:7f00:1::1', '2002:c0a8:101::1', '3fff::1', 'fc00::1', 'fd00:ec2::254', 'fdff:ffff::1', 'fe80::1', 'febf::1', 'fec0::1',
      'ff02::1', 'ff0e::1', '4000::1', '8000::1', 'e000::1', '1::1',
    ]) {
      expect(denied(address), `${address} must be refused`).toBe(true);
    }
  });

  test('allows global unicast IPv6', () => {
    for (const address of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::64', '2001:200::1', '2003::1', '3ffe::1']) {
      expect(denied(address), `${address} is public and must be allowed`).toBe(false);
    }
  });

  test('the five addresses the specification names (T3) are each refused, with the reason', () => {
    expect(classifyAddress('::ffff:10.0.0.1')).toEqual({ public: false, reason: 'an IPv4-mapped address (::ffff:0:0/96)' });
    expect(classifyAddress('64:ff9b::a00:1')).toEqual({ public: false, reason: 'a NAT64 address (64:ff9b::/96)' });
    expect(classifyAddress('169.254.169.254')).toMatchObject({ public: false, reason: expect.stringContaining('cloud metadata') });
    expect(classifyAddress('fd00:ec2::254')).toMatchObject({ public: false, reason: expect.stringContaining('unique-local') });
    expect(classifyAddress('100.64.0.1')).toMatchObject({ public: false, reason: expect.stringContaining('carrier-grade NAT') });
  });

  test('every spelling of the same IPv6 address gets the same verdict', () => {
    for (const spelling of ['::ffff:7f00:1', '::FFFF:127.0.0.1', '0:0:0:0:0:ffff:7f00:0001', '0000:0000:0000:0000:0000:ffff:127.0.0.1', '[::ffff:127.0.0.1]']) {
      expect(parseAddress(spelling), spelling).toEqual({ family: 6, value: 0xffff7f000001n });
      expect(denied(spelling), spelling).toBe(true);
    }
    expect(parseIpv6('2606:4700:4700::1111')).toBe(parseIpv6('2606:4700:4700:0:0:0:0:1111'));
  });

  test('what is not plainly an address is refused, never guessed at', () => {
    for (const text of ['', 'example.com', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '0x7f.0.0.1', '1.2.3.-4', '::1%eth0', ':::1', '1::2::3', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '12345::', '1.2.3.4::1', '::1.2.3', 'g::1', '2130706433']) {
      expect(parseIpv4(text) ?? parseIpv6(text), JSON.stringify(text)).toBeNull();
      expect(classifyAddress(text).public, JSON.stringify(text)).toBe(false);
    }
  });

  test('a name with one refused address is refused whole, in either order, across A and AAAA; an empty answer is refused', () => {
    expect(classifyAnswer(['93.184.216.34', '2606:2800:220:1::1'])).toEqual({ public: true });
    expect(classifyAnswer(['93.184.216.34', '10.0.0.5']).public).toBe(false);
    expect(classifyAnswer(['10.0.0.5', '93.184.216.34']).public).toBe(false);
    expect(classifyAnswer(['93.184.216.34', 'fd00:ec2::254']).public).toBe(false);
    expect(classifyAnswer(['93.184.216.34', 'not-an-address']).public).toBe(false);
    expect(classifyAnswer([])).toEqual({ public: false, reason: 'the name has no address' });
  });

  test('operator blocks are refused even when public', () => {
    const blocks = parseBlocks(['34.120.0.7', '2600:1900::/28']);
    expect(classifyAnswer(['34.120.0.7'], blocks).public).toBe(false);
    expect(classifyAnswer(['34.120.0.8'], blocks).public).toBe(true);
    expect(classifyAnswer(['2600:1900:4000::1'], blocks).public).toBe(false);
    expect(classifyAnswer(['2600:1910::1'], blocks).public).toBe(true);
    for (const bad of ['10.0.0.0/33', 'fd00::/129', 'example.com/8', '10.0.0.0/x']) expect(() => parseBlocks([bad]), bad).toThrow();
  });
});

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof OriginRefusal) return err.code;
    throw err;
  }
  return 'accepted';
};

describe('host names', () => {
  test('the deny-list contains every name the executor refuses', () => {
    // Read from the crate, not copied: if the executor's list grows, this fails until ours does.
    const source = readFileSync(new URL('../../../crates/parity-executor/src/destination.rs', import.meta.url), 'utf8');
    const list = /pub const DENIED_HOST_SUFFIXES: &\[&str\] = &\[([\s\S]*?)\];/.exec(source)![1]!;
    const executors = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect(executors.length).toBeGreaterThan(10);
    for (const suffix of executors) expect(DENIED_HOST_SUFFIXES, suffix).toContain(suffix);
    expect(DENIED_HOST_SUFFIXES).toContain('x1991labs.com');
  });

  test('localhost, internal names, our own domains and address spellings are refused', () => {
    for (const host of [
      'localhost', 'foo.localhost', 'intranet', 'db', 'api.internal', 'printer.local', 'x.test', 'x.example', 'x.invalid', 'x.onion', 'router.lan', 'nas.home',
      'wiki.corp', 'x.home.arpa', '1.0.0.127.in-addr.arpa', 'metadata.google.internal', 'metadata.goog', 'x.metadata.azure.com',
      'x1991labs.com', 'parity.x1991labs.com', 'app.parity.x1991labs.com',
      'example.com.', 'a..b.com', '-', 'a b.com', 'exa*mple.com', '*.example.com', 'foo.123', 'foo.0x7f', `${'a'.repeat(64)}.com`, `${'a.'.repeat(130)}com`,
    ]) {
      expect(refusal(() => checkHostName(host)), host).toBe('denied_host_name');
    }
    expect(refusal(() => checkHostName('api.acme-shop.com'))).toBe('accepted');
    expect(refusal(() => checkHostName('xn--caf-dma.fr'))).toBe('accepted');
  });

  test('the operator\'s additions and the application\'s own host are refused too', () => {
    const policy = { deniedSuffixes: ['Corp.Example.', 'app.parity.dev'] };
    expect(refusal(() => checkHostName('wiki.corp.example', policy))).toBe('denied_host_name');
    expect(refusal(() => checkHostName('app.parity.dev', policy))).toBe('denied_host_name');
    expect(refusal(() => checkHostName('corp.example.org', policy))).toBe('accepted');
  });

  test('a public suffix is not a host, and a name under no public suffix is not a public name', () => {
    for (const host of ['co.uk', 'com.au', 'github.io', 'herokuapp.com', 'vercel.app', 's3.amazonaws.com']) expect(refusal(() => nameFacts(host)), host).toBe('public_suffix');
    expect(refusal(() => nameFacts('api.madeuptld'))).toBe('not_a_public_name');
    expect(nameFacts('api.acme-shop.co.uk')).toEqual({ registrableDomain: 'acme-shop.co.uk', publicSuffix: 'co.uk', sharedPlatform: false });
    expect(nameFacts('me.github.io')).toMatchObject({ publicSuffix: 'github.io', sharedPlatform: true });
    // An operator names a platform the list does not know.
    expect(nameFacts('tenant.apps.bigcorp.com', { sharedSuffixes: ['apps.bigcorp.com'] }).sharedPlatform).toBe(true);
    expect(refusal(() => nameFacts('apps.bigcorp.com', { sharedSuffixes: ['apps.bigcorp.com'] }))).toBe('public_suffix');
  });
});

describe('an origin is a scheme, a host name and a port, and nothing else', () => {
  test('accepted forms', () => {
    expect(parseOrigin('https://api.acme-shop.com')).toEqual({ scheme: 'https', host: 'api.acme-shop.com', port: 443 });
    expect(parseOrigin('https://API.Acme-Shop.com:8443/')).toEqual({ scheme: 'https', host: 'api.acme-shop.com', port: 8443 });
    expect(parseOrigin('https://café.fr')).toEqual({ scheme: 'https', host: 'xn--caf-dma.fr', port: 443 });
    expect(originUrl({ scheme: 'https', host: 'a.example.org', port: 443 })).toBe('https://a.example.org');
    expect(originUrl({ scheme: 'https', host: 'a.example.org', port: 8443 })).toBe('https://a.example.org:8443');
    expect(originUrl({ scheme: 'http', host: 'a.example.org', port: 443 })).toBe('http://a.example.org:443');
  });

  test('address literals are refused in every spelling', () => {
    for (const url of [
      'https://127.0.0.1', 'https://10.0.0.1:8443', 'https://169.254.169.254', 'https://2130706433', 'https://0x7f000001', 'https://0177.0.0.1', 'https://127.1',
      'https://0x7f.1', 'https://[::1]', 'https://[::ffff:10.0.0.1]', 'https://[fd00:ec2::254]', 'https://[64:ff9b::a00:1]', 'https://1.1.1.1', 'https://[2606:4700:4700::1111]',
    ]) {
      expect(refusal(() => parseOrigin(url)), url).toBe('address_literal');
    }
  });

  test('everything that is not a bare https/http origin is refused', () => {
    const cases: [string, string][] = [
      ['ftp://api.acme-shop.com', 'scheme'],
      // Plain http is not a managed-execution destination, on any port, in any spelling.
      ['http://api.acme-shop.com', 'plaintext_unsupported'],
      ['http://api.acme-shop.com:443', 'plaintext_unsupported'],
      ['HTTP://api.acme-shop.com:8080', 'plaintext_unsupported'],
      ['file:///etc/passwd', 'scheme'],
      ['javascript:alert(1)', 'scheme'],
      ['https://user:pw@api.acme-shop.com', 'userinfo'],
      ['https://:@api.acme-shop.com', 'userinfo'],
      ['https://api.acme-shop.com@evil.example.org', 'userinfo'],
      ['https://api.acme-shop.com/admin', 'not_an_origin'],
      ['https://api.acme-shop.com/?x=1', 'not_an_origin'],
      ['https://api.acme-shop.com?', 'not_an_origin'],
      ['https://api.acme-shop.com#frag', 'not_an_origin'],
      ['https://api.acme-shop.com:0', 'malformed_url'],
      ['https://api.acme-shop.com:99999', 'malformed_url'],
      ['https://api.acme-shop.com\\@evil.example.org', 'malformed_url'],
      ['https://api.acme-shop.com /', 'malformed_url'],
      ['https://api.acme-shop.com\t', 'malformed_url'],
      ['api.acme-shop.com', 'malformed_url'],
      ['', 'malformed_url'],
      ['https://localhost', 'denied_host_name'],
      ['https://localhost:3000', 'denied_host_name'],
      ['https://api.internal', 'denied_host_name'],
      ['https://parity.x1991labs.com', 'denied_host_name'],
      ['https://*.acme-shop.com', 'denied_host_name'],
      ['https://api.acme-shop.com.', 'denied_host_name'],
      ['https://co.uk', 'public_suffix'],
      ['https://github.io', 'public_suffix'],
      ['https://api.notatld', 'not_a_public_name'],
    ];
    for (const [url, code] of cases) expect(refusal(() => parseOrigin(url)), url).toBe(code);
  });
});

describe('which methods verify an origin, and which names are shared-platform names', () => {
  const origin = (scheme: 'https' | 'http', host: string, port = scheme === 'https' ? 443 : 80): Origin => ({ scheme, host, port });

  test('a name the customer\'s organisation registers, over TLS: either method, the long period', () => {
    expect(methodPolicy(origin('https', 'api.acme-shop.com'))).toEqual({ allowed: ['dns', 'http'], sharedPlatform: false });
    expect(methodPolicy(origin('https', 'api.acme-shop.co.uk', 8443))).toEqual({ allowed: ['dns', 'http'], sharedPlatform: false });
  });

  test('plain http: no method at all', () => {
    expect(refusal(() => methodPolicy(origin('http', 'api.acme-shop.com')))).toBe('plaintext_unsupported');
    expect(refusal(() => methodPolicy(origin('http', 'acme.vercel.app', 443)))).toBe('plaintext_unsupported');
    expect(refusal(() => assertSupportedScheme({ scheme: 'http' }))).toBe('plaintext_unsupported');
    expect(() => assertSupportedScheme({ scheme: 'https' })).not.toThrow();
  });

  test('a name under a shared platform: either method (DNS is not mandatory), and it is marked as shared', () => {
    for (const host of ['acme.github.io', 'acme-api.herokuapp.com', 'acme.vercel.app', 'acme-git-main-team.vercel.app', 'acme.pages.dev', 'acme.workers.dev', 'acme.netlify.app', 'acme.azurewebsites.net',
      'abc123.execute-api.us-east-1.amazonaws.com', 'acme.ngrok-free.app', 'acme.trycloudflare.com', 'acme.fly.dev', 'acme.onrender.com', 'acme.web.app']) {
      expect(methodPolicy(origin('https', host)), host).toEqual({ allowed: ['dns', 'http'], sharedPlatform: true });
    }
    // The operator's additions count the same.
    expect(methodPolicy(origin('https', 'tenant.apps.bigcorp.com'), { sharedSuffixes: ['apps.bigcorp.com'] }).sharedPlatform).toBe(true);
    expect(methodPolicy(origin('https', 'tenant.apps.bigcorp.com')).sharedPlatform).toBe(false);
  });

  test('the platform\'s own name is never a destination: it is a public suffix, not a host anyone controls as a whole', () => {
    for (const url of ['https://vercel.app', 'https://herokuapp.com', 'https://github.io', 'https://pages.dev', 'https://ngrok-free.app']) expect(refusal(() => parseOrigin(url)), url).toBe('public_suffix');
    expect(refusal(() => parseOrigin('https://apps.bigcorp.com', { sharedSuffixes: ['apps.bigcorp.com'] }))).toBe('public_suffix');
  });

  test('the challenge: a TXT record under the host, and a URL that does not contain what must be served', () => {
    const o = origin('https', 'api.acme-shop.com', 8443);
    expect(dnsChallenge(o, 'pc_token')).toEqual({ name: '_parity-challenge.api.acme-shop.com', type: 'TXT', value: 'parity-challenge=pc_token' });
    expect(httpChallengeUrl(o, 'abc123')).toBe('https://api.acme-shop.com:8443/.well-known/parity-challenge/abc123');
    expect(httpChallengeUrl(origin('https', 'api.acme-shop.com'), 'abc123')).toBe('https://api.acme-shop.com/.well-known/parity-challenge/abc123');
  });
});
