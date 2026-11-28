import { randomBytes } from 'node:crypto';

export type IdPrefix = 'prj' | 'tok' | 'run' | 'scn' | 'rev' | 'aud' | 'sub' | 'eml';

/** Random, non-sequential identifier: `<prefix>_` + 16 hex chars (64 bits). */
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function slugify(input: string): string {
  const slug = input
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'workspace';
}
