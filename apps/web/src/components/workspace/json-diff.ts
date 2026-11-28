/**
 * Side-by-side alignment of two JSON documents.
 *
 * The comparison engine is the only authority on what counts as a
 * difference. This module never decides that: it lays the two documents out
 * line by line and colours a line only when the engine reported a difference
 * at that location. Values that differ textually without an engine difference
 * (ignored paths, correlated identifiers, numbers within tolerance) are marked
 * `excluded`, so the viewer can say "differs, but the rules exclude it"
 * instead of silently showing two different values as equal.
 */
import type { Difference, Json } from '@x1991/parity-report';

export type Mark = 'same' | 'changed' | 'added' | 'removed' | 'excluded';

export interface Cell {
  indent: number;
  /** Member name when this line starts an object member. */
  name?: string;
  text: string;
  type: 'string' | 'number' | 'literal' | 'punct';
  comma: boolean;
}

export interface Row {
  path: string;
  left: Cell | null;
  right: Cell | null;
  mark: Mark;
  /** The engine difference responsible for the mark, when there is one. */
  differenceId?: string;
}

export type DisplayItem = { kind: 'row'; row: Row; index: number } | { kind: 'fold'; id: number; count: number; from: number };

const SIMPLE_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Mirrors `jsonpath::render` in the engine, so paths can be matched as strings. */
export function childPath(parent: string, key: string | number): string {
  if (typeof key === 'number') return `${parent}[${key}]`;
  return SIMPLE_KEY.test(key) ? `${parent}.${key}` : `${parent}['${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`;
}

interface Index {
  changed: Map<string, Difference>;
  removed: Map<string, Difference>;
  added: Map<string, Difference>;
}

function indexDifferences(differences: Difference[]): Index {
  const index: Index = { changed: new Map(), removed: new Map(), added: new Map() };
  for (const d of differences) {
    if (d.location !== 'body') continue;
    const hasBaseline = 'baseline' in d && d.baseline !== undefined;
    const hasCandidate = 'candidate' in d && d.candidate !== undefined;
    if (hasBaseline && hasCandidate) index.changed.set(d.path, d);
    else if (hasBaseline) index.removed.set(d.path, d);
    else index.added.set(d.path, d);
  }
  return index;
}

const isObject = (v: Json | undefined): v is { [key: string]: Json } => typeof v === 'object' && v !== null && !Array.isArray(v);

function equal(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => equal(item, b[i]));
  const ao = a as { [key: string]: Json };
  const bo = b as { [key: string]: Json };
  const keys = Object.keys(ao);
  return keys.length === Object.keys(bo).length && keys.every((k) => k in bo && equal(ao[k], bo[k]));
}

function scalarCell(value: Json, indent: number, name: string | undefined, comma: boolean): Cell {
  if (typeof value === 'string') return { indent, name, text: JSON.stringify(value), type: 'string', comma };
  if (typeof value === 'number') return { indent, name, text: String(value), type: 'number', comma };
  return { indent, name, text: String(value), type: 'literal', comma };
}

/** Lines for one whole value on one side. */
function lines(value: Json, indent: number, name: string | undefined, comma: boolean, path: string, out: Array<{ cell: Cell; path: string }>) {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push({ cell: { indent, name, text: '[]', type: 'punct', comma }, path });
      return;
    }
    out.push({ cell: { indent, name, text: '[', type: 'punct', comma: false }, path });
    value.forEach((item, i) => lines(item, indent + 1, undefined, i < value.length - 1, childPath(path, i), out));
    out.push({ cell: { indent, text: ']', type: 'punct', comma }, path });
  } else if (isObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      out.push({ cell: { indent, name, text: '{}', type: 'punct', comma }, path });
      return;
    }
    out.push({ cell: { indent, name, text: '{', type: 'punct', comma: false }, path });
    keys.forEach((key, i) => lines(value[key]!, indent + 1, key, i < keys.length - 1, childPath(path, key), out));
    out.push({ cell: { indent, text: '}', type: 'punct', comma }, path });
  } else {
    out.push({ cell: scalarCell(value, indent, name, comma), path });
  }
}

const ALIGN_BUDGET = 250_000;

/** Longest-common-subsequence alignment of two arrays by deep equality. */
function alignArrays(b: Json[], c: Json[]): Array<[number | null, number | null]> {
  if (b.length === c.length || b.length * c.length > ALIGN_BUDGET || b.length === 0 || c.length === 0) {
    const out: Array<[number | null, number | null]> = [];
    for (let i = 0; i < Math.max(b.length, c.length); i++) out.push([i < b.length ? i : null, i < c.length ? i : null]);
    return out;
  }
  const n = b.length;
  const m = c.length;
  const bs = b.map((v) => JSON.stringify(v));
  const cs = c.map((v) => JSON.stringify(v));
  const table = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * (m + 1) + j] = bs[i] === cs[j] ? table[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(table[(i + 1) * (m + 1) + j]!, table[i * (m + 1) + j + 1]!);
    }
  }
  const out: Array<[number | null, number | null]> = [];
  let gapB: number[] = [];
  let gapC: number[] = [];
  const flush = () => {
    const common = Math.min(gapB.length, gapC.length);
    for (let k = 0; k < common; k++) out.push([gapB[k]!, gapC[k]!]);
    for (const i of gapB.slice(common)) out.push([i, null]);
    for (const j of gapC.slice(common)) out.push([null, j]);
    gapB = [];
    gapC = [];
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && bs[i] === cs[j]) {
      flush();
      out.push([i, j]);
      i++;
      j++;
    } else if (j >= m || (i < n && table[(i + 1) * (m + 1) + j]! >= table[i * (m + 1) + j + 1]!)) {
      gapB.push(i++);
    } else {
      gapC.push(j++);
    }
  }
  flush();
  return out;
}

/**
 * Builds aligned rows for two documents. `differences` are the engine's
 * differences for this step; only `location: "body"` entries are used.
 */
export function buildRows(baseline: Json | undefined, candidate: Json | undefined, differences: Difference[]): Row[] {
  const index = indexDifferences(differences);
  const rows: Row[] = [];

  const oneSided = (value: Json, side: 'left' | 'right', indent: number, name: string | undefined, comma: boolean, path: string, inherited: { mark: Mark; id?: string } | null) => {
    const reported = side === 'left' ? index.removed.get(path) : index.added.get(path);
    const mark: Mark = reported ? (side === 'left' ? 'removed' : 'added') : (inherited?.mark ?? 'excluded');
    const id = reported?.id ?? inherited?.id;
    const out: Array<{ cell: Cell; path: string }> = [];
    lines(value, indent, name, comma, path, out);
    for (const line of out) rows.push({ path: line.path, left: side === 'left' ? line.cell : null, right: side === 'right' ? line.cell : null, mark, differenceId: id });
  };

  const walk = (b: Json | undefined, c: Json | undefined, pathB: string, pathC: string, indent: number, name: string | undefined, commaB: boolean, commaC: boolean, inherited: { mark: Mark; id?: string } | null) => {
    if (b === undefined && c === undefined) return;
    if (b === undefined) return oneSided(c as Json, 'right', indent, name, commaC, pathC, inherited);
    if (c === undefined) return oneSided(b, 'left', indent, name, commaB, pathB, inherited);

    const reported = index.changed.get(pathB);
    // A difference reported on a container (reordering, whole-body change) colours what differs inside it.
    const context = reported ? { mark: 'changed' as Mark, id: reported.id } : inherited;

    if (isObject(b) && isObject(c)) {
      const keysB = Object.keys(b);
      const keysC = Object.keys(c);
      if (keysB.length === 0 && keysC.length === 0) {
        rows.push({ path: pathB, left: { indent, name, text: '{}', type: 'punct', comma: commaB }, right: { indent, name, text: '{}', type: 'punct', comma: commaC }, mark: 'same' });
        return;
      }
      const open = (comma: boolean): Cell => ({ indent, name, text: '{', type: 'punct', comma });
      rows.push({ path: pathB, left: open(false), right: open(false), mark: reported ? 'changed' : 'same', differenceId: reported?.id });
      const order = [...keysB, ...keysC.filter((k) => !(k in b))];
      const lastB = keysB[keysB.length - 1];
      const lastC = keysC[keysC.length - 1];
      for (const key of order) {
        walk(key in b ? b[key] : undefined, key in c ? c[key] : undefined, childPath(pathB, key), childPath(pathC, key), indent + 1, key, key !== lastB, key !== lastC, context);
      }
      rows.push({ path: pathB, left: { indent, text: '}', type: 'punct', comma: commaB }, right: { indent, text: '}', type: 'punct', comma: commaC }, mark: 'same' });
      return;
    }

    if (Array.isArray(b) && Array.isArray(c)) {
      if (b.length === 0 && c.length === 0) {
        rows.push({ path: pathB, left: { indent, name, text: '[]', type: 'punct', comma: commaB }, right: { indent, name, text: '[]', type: 'punct', comma: commaC }, mark: 'same' });
        return;
      }
      rows.push({ path: pathB, left: { indent, name, text: '[', type: 'punct', comma: false }, right: { indent, name, text: '[', type: 'punct', comma: false }, mark: reported ? 'changed' : 'same', differenceId: reported?.id });
      for (const [i, j] of alignArrays(b, c)) {
        walk(i === null ? undefined : b[i], j === null ? undefined : c[j], childPath(pathB, i ?? j!), childPath(pathC, j ?? i!), indent + 1, undefined, i !== null && i < b.length - 1, j !== null && j < c.length - 1, context);
      }
      rows.push({ path: pathB, left: { indent, text: ']', type: 'punct', comma: commaB }, right: { indent, text: ']', type: 'punct', comma: commaC }, mark: 'same' });
      return;
    }

    // Scalars, or values of different shapes: render each side in full, line against line.
    const same = equal(b, c);
    const mark: Mark = same ? 'same' : reported ? 'changed' : (context?.mark ?? 'excluded');
    const id = same ? undefined : (reported?.id ?? context?.id);
    const left: Array<{ cell: Cell; path: string }> = [];
    const right: Array<{ cell: Cell; path: string }> = [];
    lines(b, indent, name, commaB, pathB, left);
    lines(c, indent, name, commaC, pathC, right);
    for (let k = 0; k < Math.max(left.length, right.length); k++) {
      rows.push({ path: left[k]?.path ?? right[k]!.path, left: left[k]?.cell ?? null, right: right[k]?.cell ?? null, mark, differenceId: id });
    }
  };

  walk(baseline, candidate, '$', '$', 0, undefined, false, false, null);
  return rows;
}

/** Collapses long runs of unchanged lines, keeping `context` lines around every change. */
export function foldRows(rows: Row[], expanded: ReadonlySet<number>, context = 3, minimum = 8): DisplayItem[] {
  const items: DisplayItem[] = [];
  let i = 0;
  let foldId = 0;
  while (i < rows.length) {
    if (rows[i]!.mark !== 'same') {
      items.push({ kind: 'row', row: rows[i]!, index: i });
      i++;
      continue;
    }
    let end = i;
    while (end < rows.length && rows[end]!.mark === 'same') end++;
    const length = end - i;
    const head = i === 0 ? 0 : context;
    const tail = end === rows.length ? 0 : context;
    const id = foldId++;
    if (length - head - tail >= minimum && !expanded.has(id)) {
      for (let k = i; k < i + head; k++) items.push({ kind: 'row', row: rows[k]!, index: k });
      items.push({ kind: 'fold', id, count: length - head - tail, from: i + head });
      for (let k = end - tail; k < end; k++) items.push({ kind: 'row', row: rows[k]!, index: k });
    } else {
      for (let k = i; k < end; k++) items.push({ kind: 'row', row: rows[k]!, index: k });
    }
    i = end;
  }
  return items;
}

export function countMarks(rows: Row[]): Record<Mark, number> {
  const out: Record<Mark, number> = { same: 0, changed: 0, added: 0, removed: 0, excluded: 0 };
  for (const row of rows) out[row.mark] += 1;
  return out;
}
