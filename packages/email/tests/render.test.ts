import { describe, expect, it } from 'vitest';
import { PermanentEmailError, listUnsubscribeHeaders, renderEmail, type RunFailedProps } from '../src/index.ts';
import { templates } from '../src/registry.ts';
import { dark } from '../src/theme.ts';

const base: RunFailedProps = {
  projectName: 'shop-api',
  orgName: 'Northwind',
  runUrl: 'https://parity.example.test/runs/run_123',
  summary: { total: 142, unchanged: 139, changed: 3, errors: 0, inconclusive: 0 },
  topChanges: [{ scenario: 'GET /orders/{id}', message: 'Status changed from 200 to 404' }],
  unsubscribeUrl: 'https://parity.example.test/unsubscribe?token=abc',
};
const with_ = (over: Partial<RunFailedProps>): RunFailedProps => ({ ...base, ...over });
const ZWSP = String.fromCharCode(0x200b);
const visible = (html: string) => html.split(ZWSP).join('');

describe('parity/run-failed subject', () => {
  it.each([
    [{ total: 142, unchanged: 139, changed: 3, errors: 0, inconclusive: 0 }, 'Behaviour changed in shop-api — 3 of 142 scenarios'],
    [{ total: 142, unchanged: 130, changed: 3, errors: 5, inconclusive: 4 }, 'Behaviour changed in shop-api — 3 of 142 scenarios'],
    [{ total: 1, unchanged: 0, changed: 1, errors: 0, inconclusive: 0 }, 'Behaviour changed in shop-api — 1 of 1 scenario'],
    [{ total: 142, unchanged: 140, changed: 0, errors: 2, inconclusive: 0 }, 'shop-api — 2 scenarios could not be executed'],
    [{ total: 142, unchanged: 141, changed: 0, errors: 1, inconclusive: 3 }, 'shop-api — 1 scenario could not be executed'],
    [{ total: 142, unchanged: 139, changed: 0, errors: 0, inconclusive: 3 }, 'shop-api — 3 scenarios were inconclusive'],
    [{ total: 142, unchanged: 141, changed: 0, errors: 0, inconclusive: 1 }, 'shop-api — 1 scenario was inconclusive'],
    [{ total: 2000, unchanged: 800, changed: 1200, errors: 0, inconclusive: 0 }, 'Behaviour changed in shop-api — 1,200 of 2,000 scenarios'],
    [{ total: 0, unchanged: 0, changed: 0, errors: 0, inconclusive: 0 }, 'shop-api — run failed'],
  ])('%j → %s', async (summary, expected) => {
    expect((await renderEmail('parity/run-failed', with_({ summary }))).subject).toBe(expected);
  });

  it('strips CR/LF and control characters, and caps length', async () => {
    const { subject } = await renderEmail(
      'parity/run-failed',
      with_({ projectName: `shop\r\nBcc: attacker@evil.test\u0000${String.fromCharCode(0x202e)}${'x'.repeat(500)}` }),
    );
    expect(subject).not.toMatch(/[\r\n\u0000-\u001f]/);
    expect(subject).not.toContain(String.fromCharCode(0x202e));
    expect(subject.startsWith('Behaviour changed in shop Bcc: attacker@evil.test')).toBe(true);
    expect(subject.length).toBeLessThanOrEqual(200);
  });
});

describe('parity/run-failed html', () => {
  it('is a complete document with the expected content', async () => {
    const { html } = await renderEmail(
      'parity/run-failed',
      with_({
        repository: 'northwind/shop-api',
        pullRequest: 482,
        baselineRevision: '9F2C1E7AB04D5C6E8F1A2B3C4D5E6F708192A3B4',
        candidateRevision: 'release-2026.11',
        summary: { total: 142, unchanged: 136, changed: 3, errors: 2, inconclusive: 1 },
      }),
    );
    const v = visible(html);
    expect(html).toMatch(/^<!DOCTYPE html/i);
    expect(v).toContain('3 of 142 scenarios in shop-api behaved differently from the baseline.');
    expect(v).toContain('A further 2 could not be executed and 1 was inconclusive.');
    for (const label of ['Changed', 'Errors', 'Inconclusive', 'Unchanged', 'Repository', 'Pull request', 'Revisions']) {
      expect(v).toContain(`>${label}<`);
    }
    expect(v).toContain('northwind/shop-api');
    expect(v).toContain('#<!-- -->482');
    expect(v).toContain('9f2c1e7'); // SHA shortened to 7
    expect(v).not.toContain('9f2c1e7a');
    expect(v).toContain('release-2026.11'); // non-SHA kept
    expect(v).toContain('GET /orders/{id}');
    expect(v).toContain('Review the run');
    expect(html).toContain('href="https://parity.example.test/runs/run_123"');
    expect(html).toContain('href="https://parity.example.test/unsubscribe?token=abc"');
    expect(v).toContain('You are receiving this because run notifications are on for shop-api in Northwind.');
    expect(v).toContain('x1991 Labs');
    expect(html).toContain('max-width:560px');
    expect(html).not.toMatch(/<img|<script|linear-gradient|box-shadow/i);
  });

  it('has a preheader', async () => {
    const { html } = await renderEmail('parity/run-failed', with_({ pullRequest: 7 }));
    expect(html).toContain('3 changed, 0 errors, 0 inconclusive, 139 unchanged. Pull request #7. Review the run before you merge.');
    expect(html).toMatch(/<div[^>]*style="display:none[^"]*"[^>]*data-skip-in-text/);
  });

  it('carries dark-mode hooks while keeping the light theme inline', async () => {
    const { html } = await renderEmail('parity/run-failed', base);
    expect(html).toContain('<meta name="color-scheme" content="light dark"');
    expect(html).toContain('<meta name="supported-color-schemes" content="light dark"');
    expect(html).toContain('@media (prefers-color-scheme:dark)');
    expect(html).toContain(`.em-bg{background-color:${dark.bg} !important}`);
    expect(html).toContain(`.em-text{color:${dark.text} !important}`);
    expect(html).toContain(`.em-button{background-color:${dark.buttonBg} !important;color:${dark.buttonText} !important}`);
    expect(html).toContain('[data-ogsc] .em-text');
    expect(html).toMatch(/class="[^"]*em-surface[^"]*"[^>]*style="[^"]*background-color:#FFFFFF/);
    expect(html).toMatch(/class="[^"]*em-button[^"]*"/);
    // No dark colour is ever inlined: clients that ignore <style> get a pure light email.
    const body = html.slice(html.indexOf('<body'));
    for (const value of Object.values(dark)) expect(body).not.toContain(value);
  });

  it('escapes hostile input and never turns it into markup or links', async () => {
    const { html, text } = await renderEmail(
      'parity/run-failed',
      with_({
        projectName: '<script>alert(1)</script>',
        orgName: '"><img src=x onerror=alert(1)>',
        repository: 'evil/<b>repo</b>',
        topChanges: [
          { scenario: '<script>steal()</script>', message: '<a href="https://evil.test/login">click here</a>' },
          { scenario: 'javascript:alert(1)', message: 'see https://evil.test/login or evil.test and mail a@evil.test' },
        ],
      }),
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toContain('<b>repo');
    expect(visible(html)).toContain('&lt;script&gt;steal()&lt;/script&gt;');
    expect(visible(html)).toContain('&lt;a href=&quot;https://evil.test/login&quot;&gt;click here&lt;/a&gt;');
    // The only links are the two validated URLs.
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(new Set(hrefs)).toEqual(new Set([base.runUrl, base.unsubscribeUrl]));
    // Auto-link bait is broken up in the HTML part...
    expect(html).not.toContain('evil.test');
    expect(html).not.toContain('javascript:alert');
    // ...and left readable in the text part.
    expect(text).toContain('see https://evil.test/login or evil.test and mail a@evil.test');
  });

  it('strips control characters and caps untrusted strings at 200 characters', async () => {
    const { html, text } = await renderEmail(
      'parity/run-failed',
      with_({ topChanges: [{ scenario: `a\u0000b\u001b[31mc\r\nd\u0085e`, message: 'm'.repeat(5000) }] }),
    );
    expect(text).toContain('1. a b [31mc d e');
    expect(html).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u0085]/);
    expect(html).not.toContain('m'.repeat(201));
    expect(html).toContain(`${'m'.repeat(199)}…`);
    expect(text).not.toContain('m'.repeat(201));
  });

  it('shows at most five changes and a "+N more" line', async () => {
    const topChanges = Array.from({ length: 9 }, (_, i) => ({ scenario: `scenario-${i}`, message: `message-${i}` }));
    const many = await renderEmail(
      'parity/run-failed',
      with_({ topChanges, summary: { total: 100, unchanged: 60, changed: 40, errors: 0, inconclusive: 0 } }),
    );
    expect(many.html).toContain('scenario-4');
    expect(many.html).not.toContain('scenario-5');
    expect(many.html).toContain('+<!-- -->35<!-- --> more in the run');
    expect(many.text).toContain('+35 more in the run');

    // Caller passed more than the summary accounts for: trust the longer list.
    const longer = await renderEmail('parity/run-failed', with_({ topChanges }));
    expect(longer.text).toContain('+4 more in the run');

    const exact = await renderEmail('parity/run-failed', with_({ topChanges: topChanges.slice(0, 3) }));
    expect(exact.text).not.toContain('more in the run');
  });

  it('omits optional context cleanly', async () => {
    const { html, text } = await renderEmail('parity/run-failed', with_({ topChanges: [], pullRequest: -1 }));
    for (const absent of ['Repository', 'Pull request', 'Revisions', 'Top changes', 'undefined', 'NaN']) {
      expect(html).not.toContain(absent);
      expect(text).not.toContain(absent);
    }
  });
});

describe('parity/run-failed text alternative', () => {
  it('is a readable plain-text email, not stripped HTML', async () => {
    const { text } = await renderEmail(
      'parity/run-failed',
      with_({
        repository: 'northwind/shop-api',
        pullRequest: 482,
        baselineRevision: '9f2c1e7ab04d5c6e8f1a2b3c4d5e6f708192a3b4',
        candidateRevision: 'c41d0a93e5b7f6a8d9c0b1a2f3e4d5c6b7a89012',
      }),
    );
    expect(text).toContain('https://parity.example.test/runs/run_123');
    expect(text).toContain('https://parity.example.test/unsubscribe?token=abc');
    expect(text).toContain('3 of 142 scenarios in shop-api behaved differently from the baseline.');
    expect(text).toContain('  Changed:      3');
    expect(text).toContain('  Unchanged:    139');
    expect(text).toContain('Revisions:    9f2c1e7 -> c41d0a9');
    expect(text).toContain('Pull request: #482');
    expect(text).toContain('1. GET /orders/{id}\n   Status changed from 200 to 404');
    expect(text).toContain('\n-- \n');
    expect(text).toContain('x1991 Labs');
    expect(text).not.toMatch(/<[a-z/][^>]*>/i);
    expect(text).not.toContain(ZWSP);
    expect(text).not.toContain('&');
  });
});

describe('renderEmail validation', () => {
  it.each([
    ['runUrl', 'javascript:alert(1)'],
    ['runUrl', 'JaVaScRiPt:alert(1)'],
    ['runUrl', ' data:text/html,<script>alert(1)</script>'],
    ['runUrl', '/runs/123'],
    ['runUrl', ''],
    ['runUrl', 'https://user:pass@parity.example.test/'],
    ['unsubscribeUrl', 'javascript:void(0)'],
    ['unsubscribeUrl', 'mailto:unsubscribe@example.test'],
  ] as const)('rejects %s = %j', async (field, value) => {
    await expect(renderEmail('parity/run-failed', with_({ [field]: value }))).rejects.toBeInstanceOf(PermanentEmailError);
  });

  it('normalises whitespace tricks inside URLs instead of emitting them', async () => {
    const { html } = await renderEmail('parity/run-failed', with_({ runUrl: 'https://parity.example.test/ru\nns/1' }));
    expect(html).toContain('href="https://parity.example.test/runs/1"');
  });

  it('rejects invalid counts and unknown templates', async () => {
    await expect(
      renderEmail('parity/run-failed', with_({ summary: { ...base.summary, changed: -1 } })),
    ).rejects.toBeInstanceOf(PermanentEmailError);
    await expect(
      renderEmail('parity/run-failed', with_({ summary: { ...base.summary, total: Number.NaN } })),
    ).rejects.toBeInstanceOf(PermanentEmailError);
    await expect(renderEmail('parity/nope' as never, base as never)).rejects.toBeInstanceOf(PermanentEmailError);
    await expect(renderEmail('constructor' as never, base as never)).rejects.toBeInstanceOf(PermanentEmailError);
  });
});

describe('registry', () => {
  it('every template renders every fixture, and ids are prefixed with their product', async () => {
    for (const [id, definition] of Object.entries(templates)) {
      expect(id.startsWith(`${definition.product}/`)).toBe(true);
      for (const props of Object.values(definition.fixtures)) {
        const out = await renderEmail(id as keyof typeof templates, props);
        expect(out.subject.length).toBeGreaterThan(0);
        expect(out.html).toContain('</html>');
        expect(out.text.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('listUnsubscribeHeaders', () => {
  it('builds RFC 8058 one-click headers', () => {
    expect(listUnsubscribeHeaders('https://parity.example.test/u?t=1')).toEqual({
      'List-Unsubscribe': '<https://parity.example.test/u?t=1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(() => listUnsubscribeHeaders('javascript:alert(1)')).toThrow(PermanentEmailError);
    expect(() => listUnsubscribeHeaders('https://x.test/a>\r\nBcc: a@b.c')).not.toThrow();
    expect(listUnsubscribeHeaders('https://x.test/a>\r\nBcc: a@b.c')['List-Unsubscribe']).not.toMatch(/[\r\n]|>.+>/);
  });
});
