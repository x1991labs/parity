import type { EmailMessage, EmailProvider } from '../types.ts';
import { validateMessage } from './validate.ts';

export interface LocalOutboxEntry {
  id: string;
  sentAt: string;
  message: EmailMessage;
}

interface LocalState {
  outbox: LocalOutboxEntry[];
  byKey: Map<string, string>;
}

// On globalThis so dev-server module reloads and duplicated bundles share one outbox.
const STATE = Symbol.for('@x1991/email/local-outbox');

function state(): LocalState {
  const holder = globalThis as { [STATE]?: LocalState };
  holder[STATE] ??= { outbox: [], byKey: new Map() };
  return holder[STATE];
}

/** Messages "sent" by the local provider in this process, oldest first. */
export function localOutbox(): readonly LocalOutboxEntry[] {
  return state().outbox;
}

export function clearLocalOutbox(): void {
  const s = state();
  s.outbox.length = 0;
  s.byKey.clear();
}

/**
 * Development / test substitute: no network, same validation as production, same idempotency
 * semantics (a repeated key returns the first id and stores nothing).
 */
export function createLocalProvider(env: Record<string, string | undefined>): EmailProvider {
  const dir = env.EMAIL_LOCAL_DIR?.trim();
  return {
    name: 'local',
    async send(message: EmailMessage): Promise<{ id: string }> {
      validateMessage(message, env);
      const s = state();
      const existing = s.byKey.get(message.idempotencyKey);
      if (existing !== undefined) return { id: existing };

      const id = `local_${globalThis.crypto.randomUUID()}`;
      const entry: LocalOutboxEntry = { id, sentAt: new Date().toISOString(), message: structuredClone(message) };
      s.byKey.set(message.idempotencyKey, id);
      s.outbox.push(entry);

      if (dir) {
        // Imported lazily so runtimes without a filesystem can still load this module.
        const [{ mkdir, writeFile }, { join }] = await Promise.all([import('node:fs/promises'), import('node:path')]);
        await mkdir(dir, { recursive: true });
        const { html, ...rest } = entry.message;
        await writeFile(join(dir, `${id}.html`), html, 'utf8');
        await writeFile(join(dir, `${id}.json`), `${JSON.stringify({ id, sentAt: entry.sentAt, ...rest }, null, 2)}\n`, 'utf8');
      }
      return { id };
    },
  };
}
