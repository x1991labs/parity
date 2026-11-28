import { describe, expect, it } from 'vitest';
import type { Difference, Json } from '@x1991/parity-report';
import { buildRows, childPath, countMarks, foldRows } from '../../src/components/workspace/json-diff';

const diff = (partial: Partial<Difference> & Pick<Difference, 'path' | 'kind'>): Difference => ({ id: `d_${partial.path}`, location: 'body', message: '', ...partial });
const text = (rows: ReturnType<typeof buildRows>, side: 'left' | 'right') => rows.map((r) => (r[side] ? `${'  '.repeat(r[side]!.indent)}${r[side]!.name ? `"${r[side]!.name}": ` : ''}${r[side]!.text}${r[side]!.comma ? ',' : ''}` : '')).join('\n');

describe('json diff layout', () => {
  it('renders paths the way the engine does', () => {
    expect(childPath('$', 'items')).toBe('$.items');
    expect(childPath('$.items', 2)).toBe('$.items[2]');
    expect(childPath('$', 'odd key')).toBe("$['odd key']");
    expect(childPath('$', "it's")).toBe("$['it\\'s']");
  });

  it('marks only what the engine reported', () => {
    const baseline: Json = { id: 'ord_1', total: 57.59, discount: { code: 'WELCOME10' }, requestId: 'a' };
    const candidate: Json = { id: 'ord_9', total: 63.99, discount: null, requestId: 'b' };
    const rows = buildRows(baseline, candidate, [
      diff({ path: '$.total', kind: 'value_changed', baseline: 57.59, candidate: 63.99 }),
      diff({ path: '$.discount', kind: 'value_changed', baseline: { code: 'WELCOME10' }, candidate: null }),
    ]);
    const mark = (path: string) => rows.filter((r) => r.path === path).map((r) => r.mark);
    expect(mark('$.total')).toEqual(['changed']);
    expect(new Set(mark('$.discount'))).toEqual(new Set(['changed']));
    // Differs textually, but the engine did not report it (correlated id, ignored field).
    expect(mark('$.id')).toEqual(['excluded']);
    expect(mark('$.requestId')).toEqual(['excluded']);
    expect(rows.find((r) => r.path === '$.total')?.differenceId).toBe('d_$.total');
  });

  it('keeps both sides valid, aligned JSON', () => {
    const baseline: Json = { a: 1, gone: [1, 2], nested: { x: true } };
    const candidate: Json = { a: 1, nested: { x: true, y: null }, added: 'v' };
    const rows = buildRows(baseline, candidate, [
      diff({ path: '$.gone', kind: 'field_removed', baseline: [1, 2] }),
      diff({ path: '$.nested.y', kind: 'null_vs_missing', candidate: null }),
      diff({ path: '$.added', kind: 'field_added', candidate: 'v' }),
    ]);
    expect(JSON.parse(text(rows, 'left'))).toEqual(baseline);
    expect(JSON.parse(text(rows, 'right'))).toEqual(candidate);
    expect(countMarks(rows)).toMatchObject({ removed: 4, added: 2, excluded: 0 });
  });

  it('aligns array insertions instead of shifting every later element', () => {
    const baseline: Json = { items: [{ id: 'a' }, { id: 'b' }] };
    const candidate: Json = { items: [{ id: 'a' }, { id: 'new' }, { id: 'b' }] };
    const rows = buildRows(baseline, candidate, [diff({ path: '$.items[1]', kind: 'element_added', candidate: { id: 'new' } })]);
    const marks = countMarks(rows);
    expect(marks.added).toBe(3);
    expect(marks.excluded).toBe(0);
    expect(marks.changed).toBe(0);
    expect(JSON.parse(text(rows, 'right'))).toEqual(candidate);
  });

  it('colours a reordered array through the container difference', () => {
    const rows = buildRows({ tags: ['a', 'b'] }, { tags: ['b', 'a'] }, [diff({ path: '$.tags', kind: 'order_changed' as Difference['kind'], baseline: ['a', 'b'], candidate: ['b', 'a'] })]);
    expect(countMarks(rows)).toMatchObject({ changed: 3, excluded: 0 });
  });

  it('handles documents of different shapes and missing sides', () => {
    const rows = buildRows({ error: { code: 'x' } }, [1, 2], [diff({ path: '$', kind: 'body_changed', baseline: { error: { code: 'x' } }, candidate: [1, 2] })]);
    expect(rows.every((r) => r.mark === 'changed')).toBe(true);
    expect(buildRows(undefined, undefined, [])).toEqual([]);
    expect(buildRows(undefined, { a: 1 }, []).every((r) => r.left === null)).toBe(true);
  });

  it('folds long unchanged runs and expands on demand', () => {
    const big: Record<string, Json> = {};
    for (let i = 0; i < 40; i++) big[`k${i}`] = i;
    const rows = buildRows({ ...big, total: 1 }, { ...big, total: 2 }, [diff({ path: '$.total', kind: 'value_changed', baseline: 1, candidate: 2 })]);
    const folded = foldRows(rows, new Set());
    const fold = folded.find((item) => item.kind === 'fold');
    expect(fold && fold.kind === 'fold' && fold.count).toBeGreaterThan(30);
    expect(folded.length).toBeLessThan(rows.length);
    expect(foldRows(rows, new Set([0])).length).toBe(rows.length);
  });

  it('stays fast on large documents', () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({ row: i, sku: `S-${i}`, quantity: i % 7 }));
    const started = performance.now();
    const rows = buildRows({ items }, { items: items.map((it, i) => (i === 2500 ? { ...it, quantity: 99 } : it)) }, [diff({ path: '$.items[2500].quantity', kind: 'value_changed', baseline: 1, candidate: 99 })]);
    expect(rows.length).toBeGreaterThan(20000);
    expect(countMarks(rows).changed).toBe(1);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
