import { describe, expect, it } from 'vitest';
import { senderFor } from '../src/index.ts';

describe('senderFor', () => {
  it('defaults to the product identity on the shared sending domain', () => {
    expect(senderFor('parity', {})).toBe('Parity <notifications@mail.x1991labs.com>');
  });

  it('honours the per-product env override', () => {
    expect(senderFor('parity', { PARITY_EMAIL_FROM: 'Parity Staging <staging@mail.x1991labs.com>' })).toBe(
      'Parity Staging <staging@mail.x1991labs.com>',
    );
  });

  it('ignores a blank override and trims whitespace', () => {
    expect(senderFor('parity', { PARITY_EMAIL_FROM: '   ' })).toBe('Parity <notifications@mail.x1991labs.com>');
    expect(senderFor('parity', { PARITY_EMAIL_FROM: ' a@mail.x1991labs.com ' })).toBe('a@mail.x1991labs.com');
  });

  it('reads process.env when no env is passed', () => {
    const before = process.env.PARITY_EMAIL_FROM;
    process.env.PARITY_EMAIL_FROM = 'Env <env@mail.x1991labs.com>';
    try {
      expect(senderFor('parity')).toBe('Env <env@mail.x1991labs.com>');
    } finally {
      if (before === undefined) delete process.env.PARITY_EMAIL_FROM;
      else process.env.PARITY_EMAIL_FROM = before;
    }
  });

  it('throws for an unregistered product', () => {
    expect(() => senderFor('nope' as never, {})).toThrow(/Unknown product/);
  });
});
