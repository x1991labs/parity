// From the per-case verdicts to the result: per property the cases checked and the violations,
// and the violations grouped by the dimension values of the place they happened at, each group
// with one command that runs exactly one of its cases again.
import { SURE, chance } from './differential.mjs';
import { AS_SEEN, BY_CONSTRUCTION, DIMENSIONS } from './dimensions.mjs';
import { PROPERTIES } from './oracles.mjs';

const keyOf = (entry) => `${entry.kind} | ${entry.tags.join(' ')}`;

/** Groups `{ caseId, kind, tags, detail }` entries by kind and tags, largest first. */
export function group(entries, cases) {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const groups = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!groups.has(key)) groups.set(key, { key, kind: entry.kind, tags: entry.tags, cases: new Set(), entries: 0, examples: [] });
    const g = groups.get(key);
    g.cases.add(entry.caseId);
    g.entries += entry.scenarios ?? 1;
    if (g.examples.length < 3 && !g.examples.some((e) => e.caseId === entry.caseId)) g.examples.push({ caseId: entry.caseId, detail: entry.detail });
  }
  return [...groups.values()].map((g) => {
    const ids = [...g.cases].sort((a, b) => a - b);
    // What all the cases of the group have in common beyond the place itself.
    const named = new Set(g.tags.map((t) => t.split('=')[0]));
    const common = ids.length < 2 ? [] : DIMENSIONS.map((d) => d.name).filter((name) => !named.has(name) && byId.get(ids[0]).dims[name] !== '-' && ids.every((id) => byId.get(id).dims[name] === byId.get(ids[0]).dims[name])).map((name) => `${name}=${byId.get(ids[0]).dims[name]}`);
    const notes = g.tags.filter((t) => t in BY_CONSTRUCTION).map((t) => `${t}: ${BY_CONSTRUCTION[t]}`);
    const seen = g.tags.filter((t) => t in AS_SEEN).map((t) => `${t}: ${AS_SEEN[t]}`);
    return { key: g.key, kind: g.kind, tags: g.tags, cases: ids, entries: g.entries, common, notes, seen, examples: g.examples };
  }).sort((a, b) => b.cases.length - a.cases.length || b.entries - a.entries || a.key.localeCompare(b.key));
}

/** Everything the run found, as data. */
export function summarize(results, meta) {
  const cases = results.map((r) => ({ id: r.id, dims: r.dims }));
  const properties = {};
  for (const name of Object.keys(PROPERTIES)) {
    const row = { says: PROPERTIES[name].says, absolute: PROPERTIES[name].absolute, checked: 0, old: { checked: 0, cases: 0, violations: 0 }, new: { checked: 0, cases: 0, violations: 0 }, both_cases: 0, groups: { both: [], only_new: [], only_new_unmatched: [], only_old: [], only_old_unmatched: [] }, listed: { old: {}, new: {} } };
    const entries = { both: [], only_new: [], only_new_unmatched: [], only_old: [], only_old_unmatched: [] };
    for (const r of results) {
      const [a, b] = [r.old.properties[name], r.new.properties[name]];
      // A case is checked by a binary when the property had something of that binary's to judge.
      const [ca, cb] = [Boolean(a?.applies && a.checked > 0), Boolean(b?.applies && b.checked > 0)];
      if (ca) row.old.checked += 1;
      if (cb) row.new.checked += 1;
      if (ca || cb) row.checked += 1;
      const [va, vb] = [a?.violations ?? [], b?.violations ?? []];
      if (va.length) { row.old.cases += 1; row.old.violations += va.length; }
      if (vb.length) { row.new.cases += 1; row.new.violations += vb.length; }
      if (va.length && vb.length) row.both_cases += 1;
      const [ka, kb] = [new Set(va.map(keyOf)), new Set(vb.map(keyOf))];
      // "Only NEW" says something about NEW against OLD only where OLD was judged on the case too.
      for (const v of vb) entries[ka.has(keyOf(v)) ? 'both' : ca ? 'only_new' : 'only_new_unmatched'].push({ caseId: r.id, ...v });
      for (const v of va) if (!kb.has(keyOf(v))) entries[cb ? 'only_old' : 'only_old_unmatched'].push({ caseId: r.id, ...v });
      for (const [side, judged] of [['old', a], ['new', b]]) for (const l of judged?.listed ?? []) row.listed[side][l.kind] = (row.listed[side][l.kind] ?? 0) + 1;
    }
    for (const which of Object.keys(entries)) row.groups[which] = group(entries[which], cases);
    // Of the cases a binary calls changed on identical copies: in how many every such place is one where the two
    // copies hold different data by construction, and in how many some place is not.
    if (name === 'P-identical') {
      const split = (side) => {
        const violating = results.map((r) => r[side].properties[name]?.violations ?? []).filter((v) => v.length > 0);
        const elsewhere = (x) => !x.by_construction && !x.as_seen;
        return {
          only_where_the_copies_differ_by_construction: violating.filter((v) => v.every((x) => x.by_construction)).length,
          also_where_they_showed_different_rows: violating.filter((v) => v.some((x) => !x.by_construction) && !v.some(elsewhere)).length,
          also_elsewhere: violating.filter((v) => v.some(elsewhere)).length,
        };
      };
      row.by_construction = { old: split('old'), new: split('new') };
    }
    properties[name] = row;
  }
  // What counts (chance is not a likely author of it), and what was seen and not established.
  const differential = { worse: [], better: [], open: [], betterOpen: [] };
  for (const r of results) for (const d of r.differential) differential[d.status === 'counted' ? d.direction : d.direction === 'worse' ? 'open' : 'betterOpen'].push({ caseId: r.id, ...d });
  const total = (list) => list.reduce((sum, d) => sum + (d.scenarios ?? 1), 0);
  const part = (list) => ({ cases: new Set(list.map((d) => d.caseId)).size, entries: total(list), groups: group(list, cases) });
  const unusable = results.filter((r) => r.old.harness || r.new.harness || r.old.setup || r.new.setup).map((r) => ({ id: r.id, old: r.old.harness ?? r.old.setup ?? null, new: r.new.harness ?? r.new.setup ?? null, machine: r.old.setup_spoiled || r.new.setup_spoiled }));
  const runsOf = (side) => results.flatMap((r) => (side === 'new' && r.same ? [] : r[side].runs));
  const runs = [...runsOf('old'), ...runsOf('new')];
  const furtherRuns = results.flatMap((r) => (r.further ? [...r.further.old, ...r.further.new] : []));
  const allRuns = [...runs, ...furtherRuns];
  const incompleteCases = results.filter((r) => r.incomplete).map((r) => r.id);
  const tallyBy = (list, key) => list.reduce((tally, r) => ({ ...tally, [key(r)]: (tally[key(r)] ?? 0) + 1 }), {});
  // A run that was sound only when it was repeated, with no sign of the machine: over the whole result, per binary.
  const shaky = (side) => { const all = runsOf(side).filter((r) => !r.spoiled); return [all.filter((r) => r.repeated_for && !r.sign_of_the_machine && r.trouble !== r.repeated_for).length, all.length]; };
  const [sa, sb] = [shaky('old'), shaky('new')];
  const overall = [];
  if (!meta.same && sa[1] > 0 && sb[1] > 0 && sb[0] / sb[1] > sa[0] / sa[1] && chance(sa[0], sa[1], sb[0], sb[1]) <= SURE) overall.push({ direction: 'worse', kind: 'runs that are sound only when repeated (an error, a miscount or no report at first, with no sign of the machine)', detail: `${sb[0]} of ${sb[1]} runs of NEW against ${sa[0]} of ${sa[1]} of OLD` });
  const coverage = Object.fromEntries(DIMENSIONS.map((d) => [d.name, Object.fromEntries(d.values.map((v) => [v, results.filter((r) => r.dims[d.name] === v).length]))]));
  return {
    meta: {
      ...meta, incomplete: incompleteCases.length > 0 || meta.binary_changes?.length > 0, incomplete_cases: incompleteCases,
      cases: results.length, compare_runs: allRuns.length, further_runs: furtherRuns.length, cases_run_further: results.filter((r) => r.further).length,
      repeated_for_the_machine: allRuns.filter((r) => r.retried && r.sign_of_the_machine).length, spoiled_by_the_machine: allRuns.filter((r) => r.spoiled).length,
      spoiled_by: tallyBy(allRuns.filter((r) => r.spoiled), (r) => r.spoiled_by ?? 'unknown'),
      // Trouble the machine showed no sign of: gone when the run was repeated, or there again and judged as the binary's.
      repeated_for_trouble: { old: tallyBy(runsOf('old').filter((r) => r.repeated_for && !r.sign_of_the_machine && r.trouble !== r.repeated_for), (r) => r.repeated_for), new: tallyBy(runsOf('new').filter((r) => r.repeated_for && !r.sign_of_the_machine && r.trouble !== r.repeated_for), (r) => r.repeated_for) },
      judged_with_trouble: { old: tallyBy(runsOf('old').filter((r) => !r.spoiled && r.trouble), (r) => r.trouble), new: tallyBy(runsOf('new').filter((r) => !r.spoiled && r.trouble), (r) => r.trouble) },
      setups_repeated: results.filter((r) => r.old.setup_repeated || r.new.setup_repeated).length, without_a_report: runs.filter((r) => r.noReport).length,
    },
    properties,
    'D-worse': {
      says: 'every case and scenario where NEW is worse than OLD by the orderings in lib/differential.mjs, and separately where it is better; a difference counts when two equal binaries would show as much in fewer than one comparison in a thousand',
      worse: part(differential.worse), better: part(differential.better), not_established: part(differential.open), better_not_established: part(differential.betterOpen), overall,
    },
    unusable,
    coverage,
    cases: results,
  };
}

const pad = (text, width) => String(text).padEnd(width);

/** The result as a table for a person. `command(id)` gives the command that runs one case again. */
export function render(summary, { command, only = [], limit = 12 }) {
  const lines = [];
  const m = summary.meta;
  const show = (name) => only.length === 0 || only.includes(name);
  lines.push(`Differential harness: seed ${m.seed}, ${m.cases} cases, ${m.runs} runs each (${m.compare_runs} compare runs), ${m.seconds} s`);
  lines.push(`  old  ${m.old.path}  (${m.old.version}${m.same ? '; the same binary as new, run once' : ''})`);
  lines.push(`       SHA-256 ${m.old.sha256}`);
  lines.push(`  new  ${m.new.path}  (${m.new.version})`);
  lines.push(`       SHA-256 ${m.new.sha256}`);
  if (m.incomplete_cases.length) lines.push(`  incomplete evidence in ${m.incomplete_cases.length} case(s): ${m.incomplete_cases.slice(0, 12).join(', ')}`);
  if (m.binary_changes?.length) lines.push(`  incomplete evidence: the contents of these binaries changed or could not be rechecked: ${m.binary_changes.join(', ')}`);
  lines.push(`  load average ${m.load_start.join(' ')} at the start, ${m.load_end.join(' ')} at the end; waited ${m.waited_for_ports_s} s (summed over the cases running at a time) for loopback ports to come free`);
  const kinds = (tally) => (Object.keys(tally).length ? Object.entries(tally).map(([why, n]) => `${why}: ${n}`).join('; ') : 'none');
  lines.push(`  the machine: ${m.repeated_for_the_machine} run(s) and ${m.setups_repeated} setup(s) repeated once for it, ${m.spoiled_by_the_machine} run(s) spoiled twice and left out${m.spoiled_by_the_machine ? ` (${kinds(m.spoiled_by)})` : ''}`);
  lines.push(`  trouble with no sign of the machine: gone when the run was repeated: OLD ${kinds(m.repeated_for_trouble.old)}; NEW ${kinds(m.repeated_for_trouble.new)}. There again, and judged as the binary's: OLD ${kinds(m.judged_with_trouble.old)}; NEW ${kinds(m.judged_with_trouble.new)}`);
  if (m.cases_run_further) lines.push(`  ${m.cases_run_further} case(s) were run further for a suspicion (${m.further_runs} of the compare runs)`);
  if (m.filter) lines.push(`  only cases with ${m.filter}`);
  lines.push('');
  lines.push(`${pad('property', 15)}${pad('cases checked', 20)}${pad('OLD violates in', 26)}${pad('NEW violates in', 26)}both`);
  for (const [name, row] of Object.entries(summary.properties)) {
    if (!show(name)) continue;
    lines.push(`${pad(name, 15)}${pad(`${row.old.checked} old, ${row.new.checked} new`, 20)}${pad(`${row.old.cases} cases (${row.old.violations})`, 26)}${pad(`${row.new.cases} cases (${row.new.violations})`, 26)}${row.both_cases} cases`);
  }
  const d = summary['D-worse'];
  if (show('D-worse')) {
    lines.push(`${pad('D-worse', 15)}${pad(m.cases, 15)}NEW worse in ${d.worse.cases} cases (${d.worse.entries} entries), better in ${d.better.cases} cases (${d.better.entries} entries)`);
    if (d.not_established.entries || d.better_not_established.entries) lines.push(`${pad('', 30)}seen and not established (within what chance does between two equal binaries): worse in ${d.not_established.cases} cases (${d.not_established.entries} entries), better in ${d.better_not_established.cases} cases (${d.better_not_established.entries} entries)`);
    for (const o of d.overall) lines.push(`${pad('', 30)}OVER THE WHOLE RESULT, NEW IS ${o.direction.toUpperCase()}: ${o.kind}: ${o.detail}`);
  }
  const split = summary.properties['P-identical']?.by_construction;
  if (split && show('P-identical')) lines.push('', `P-identical, read with care: the two copies of a case are two installations of one code, and most hold some data of their own (see "by construction" below). Cases in which every place called changed is such a place: OLD ${split.old.only_where_the_copies_differ_by_construction}, NEW ${split.new.only_where_the_copies_differ_by_construction}; cases with, beside those, only places where the servers saw the two show different rows ("as the servers saw it" below): OLD ${split.old.also_where_they_showed_different_rows}, NEW ${split.new.also_where_they_showed_different_rows}; cases with a place that is neither: OLD ${split.old.also_elsewhere}, NEW ${split.new.also_elsewhere}.`);
  if (summary.unusable.length) {
    lines.push('', `${summary.unusable.length} case(s) could not be set up or run by one binary or both, and that binary is judged by nothing in them:`);
    for (const u of summary.unusable.slice(0, 12)) lines.push(`  case ${u.id}${u.machine ? ' (the machine)' : ''}: ${u.old ? `old: ${String(u.old).split('\n')[0].slice(0, 140)}` : ''}${u.old && u.new ? '; ' : ''}${u.new ? `new: ${String(u.new).split('\n')[0].slice(0, 140)}` : ''}`);
  }

  const section = (title, groups) => {
    if (groups.length === 0) return;
    lines.push('', title);
    for (const g of groups.slice(0, limit)) {
      lines.push(`  [${g.cases.length} case(s), ${g.entries} entr${g.entries === 1 ? 'y' : 'ies'}] ${g.kind}`);
      lines.push(`      at: ${g.tags.join(' ') || '(no place named)'}`);
      for (const note of g.notes) lines.push(`      by construction, ${note}`);
      for (const note of g.seen ?? []) lines.push(`      as the servers saw it, ${note}`);
      if (g.common.length) lines.push(`      all of its cases also have: ${g.common.join(' ')}`);
      lines.push(`      e.g. case ${g.examples[0].caseId}: ${g.examples[0].detail}`);
      lines.push(`      cases: ${g.cases.slice(0, 16).join(', ')}${g.cases.length > 16 ? ', ...' : ''}`);
      lines.push(`      again: ${command(g.cases[0])}`);
    }
    if (groups.length > limit) lines.push(`  ... and ${groups.length - limit} smaller group(s): see the JSON result`);
  };
  if (show('D-worse')) {
    section('NEW IS WORSE THAN OLD (D-worse), by where', d.worse.groups);
    section('SEEN AND NOT ESTABLISHED: NEW looked worse, within what chance does between two equal binaries (not counted)', d.not_established.groups);
    section('NEW IS BETTER THAN OLD, by where', d.better.groups);
  }
  for (const [name, row] of Object.entries(summary.properties)) {
    if (!show(name)) continue;
    section(`${name}: violated by NEW and not by OLD`, row.groups.only_new);
    section(`${name}: violated by BOTH`, row.groups.both);
    section(`${name}: violated by OLD and not by NEW`, row.groups.only_old);
    section(`${name}: violated by NEW in cases where OLD had nothing to judge (no scenario ran, or the run was stopped)`, row.groups.only_new_unmatched);
    section(`${name}: violated by OLD in cases where NEW had nothing to judge`, row.groups.only_old_unmatched);
    const listed = Object.entries(row.listed.new);
    if (listed.length) lines.push('', `${name}: seen and not held against the engine (NEW): ${listed.map(([kind, n]) => `${kind}: ${n}`).join('; ')}`);
  }
  return lines.join('\n');
}
