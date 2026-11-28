/**
 * The keys of the control plane ↔ executor relationship, from the environment
 * (env.ts `config.managed`) and nowhere else:
 *
 *   dispatch key (Ed25519, PRIVATE half here)   signs jobs and cancellations
 *   executor signing key (Ed25519, public half)  verifies polls, progress, results
 *   executor sealing key (X25519, public half)   credentials are sealed to it
 *
 * The control plane holds exactly one secret of this relationship, the
 * dispatch key, and it cannot open a sealed box with it.
 */
import { config } from '../env.ts';
import { HttpError } from '../errors.ts';
import { ed25519PublicKey, keyBytes, keyId, validWireId } from './wire.ts';

export interface ExecutorKeys {
  executorId: string;
  signingPublicKeys: Uint8Array[];
  sealingPublicKey: Uint8Array;
  /** SECRET: the dispatch key's 32-byte seed. Never logged, never returned. */
  dispatchSeed: Uint8Array;
  dispatchKeyId: string;
}

const unconfigured = (what: string): HttpError =>
  // Names the setting, never a value.
  new HttpError(503, 'managed_execution_unconfigured', `Managed execution is not configured on this service (${what}).`);

let cache: { source: string; keys: ExecutorKeys } | null = null;

/** Throws 503 `managed_execution_unconfigured` when a key or the executor's name is missing or malformed. */
export function executorKeys(): ExecutorKeys {
  const m = config.managed;
  const source = [m.executorId, m.executorSigningPublicKeys.join(','), m.executorSealingPublicKey, m.dispatchSigningKey].join('|');
  if (cache && cache.source === source) return cache.keys;
  if (!m.executorId || !validWireId(m.executorId)) throw unconfigured('PARITY_MANAGED_EXECUTOR_ID');
  if (m.executorSigningPublicKeys.length === 0) throw unconfigured('PARITY_MANAGED_EXECUTOR_SIGNING_PUBLIC_KEYS');
  if (!m.executorSealingPublicKey) throw unconfigured('PARITY_MANAGED_EXECUTOR_SEALING_PUBLIC_KEY');
  if (!m.dispatchSigningKey) throw unconfigured('PARITY_MANAGED_DISPATCH_SIGNING_KEY');
  const read = (text: string, name: string): Uint8Array => {
    try {
      return keyBytes(text, name);
    } catch {
      throw unconfigured(`${name} is not a 32-byte base64 key`);
    }
  };
  const dispatchSeed = read(m.dispatchSigningKey, 'PARITY_MANAGED_DISPATCH_SIGNING_KEY');
  const keys: ExecutorKeys = {
    executorId: m.executorId,
    signingPublicKeys: m.executorSigningPublicKeys.map((key) => read(key, 'PARITY_MANAGED_EXECUTOR_SIGNING_PUBLIC_KEYS')),
    sealingPublicKey: read(m.executorSealingPublicKey, 'PARITY_MANAGED_EXECUTOR_SEALING_PUBLIC_KEY'),
    dispatchSeed,
    dispatchKeyId: keyId(ed25519PublicKey(dispatchSeed)),
  };
  cache = { source, keys };
  return keys;
}
