/**
 * The verification token: what a workspace publishes (DNS TXT value, or the
 * body of the well-known URL) to prove it controls an origin.
 *
 * A token is BOUND, cryptographically, to the four things it was issued for:
 *
 *   the organisation      (its id)
 *   the exact origin      (scheme + host + port)
 *   the challenge         (its id, which is also in the well-known URL)
 *   the expiry            (the moment the challenge stops being accepted)
 *
 *   token = "pc1_" + 32 hex (random) + "_" + 64 hex (HMAC-SHA-256 over the
 *           four values and the random part, under a key derived from this
 *           deployment's data key)
 *
 * The binding is CHECKED, not merely stored: before a check is started and
 * again before a verification is written, the token on the destination's row
 * must be the token this server would have issued for that row's own
 * organisation, origin, challenge and expiry. A token copied to another
 * organisation's row, another origin, another challenge, or a row whose
 * expiry was moved, is not that token and verifies nothing, whatever the
 * destination serves. So the random secret is not the only thing standing
 * between one workspace's proof and another's.
 *
 * The token is not a credential: it is public by design once published. The
 * key it is derived from never leaves this application.
 */
import { createHmac } from 'node:crypto';
import { derivedSecret, derivedSecrets, safeEqual } from '../crypto.ts';
import { originText, type Origin } from './hosts.ts';
import { randomHex } from './wire.ts';

const PURPOSE = 'managed-challenge-token/v1';
const TOKEN_PATTERN = /^pc1_([0-9a-f]{32})_([0-9a-f]{64})$/;

export interface TokenBinding {
  orgId: string;
  origin: Origin;
  challengeId: string;
  /** Milliseconds since the epoch: the challenge's expiry. */
  expiresAt: number;
}

function mac(key: Buffer, binding: TokenBinding, salt: string): string {
  // One value per line; none of them can contain a line break (ids and host names are checked where they are made).
  const message = ['parity-challenge/v1', binding.orgId, originText(binding.origin), binding.challengeId, String(binding.expiresAt), salt].join('\n');
  return createHmac('sha256', key).update(message).digest('hex');
}

/** A new challenge id and the token bound to it. */
export function issueChallenge(input: Omit<TokenBinding, 'challengeId'>): { challengeId: string; token: string } {
  const challengeId = randomHex(16);
  const salt = randomHex(16);
  return { challengeId, token: `pc1_${salt}_${mac(derivedSecret(PURPOSE), { ...input, challengeId }, salt)}` };
}

/**
 * Whether `token` is the token this server issued for exactly this
 * organisation, origin, challenge and expiry. Accepts a token issued under a
 * data key that has since been rotated out of first place.
 */
export function tokenIsBoundTo(token: string, binding: TokenBinding): boolean {
  const match = TOKEN_PATTERN.exec(token);
  if (!match) return false;
  const [, salt, tag] = match as unknown as [string, string, string];
  // Every key is tried, without stopping at the first match.
  let bound = false;
  for (const key of derivedSecrets(PURPOSE)) if (safeEqual(mac(key, binding, salt), tag)) bound = true;
  return bound;
}
