import assert from 'node:assert/strict';

// Schema and store inspections belong to the test application. The recording
// contains the ordinary requests and responses made by its developer client.
export function referenceGraph(url, headers, stop, request, ok, stages) {
  const names = ['publishers', 'depots', 'titles', 'reservations'];
  const collection = (name) => '/collections/' + name;
  const docs = (name) => collection(name) + '/documents';
  const get = (path, method = 'GET', body) => ok(url + path, method, body, headers);
  const field = (name, type, reference) => ({ name, type, ...(reference ? { reference } : {}) });
  const schemas = [
    [field('label', 'string')],
    [field('label', 'string')],
    [field('label', 'string'), field('publisher_ref', 'string', 'publishers.id')],
    [
      field('label', 'string'),
      field('title_ref', 'string', 'titles.id'),
      field('depot_ref', 'string', 'depots.id'),
      field('copies', 'int32'),
    ],
  ];
  const labels = ['Amber Press', 'North Warehouse', 'Mirror atlas', 'Parity transfer case'];
  let overflow;
  let exported;
  const seedCounts = [1, 4, 7, 10];
  async function reset(role) {
    for (const name of [...names].reverse()) {
      const r = await request(url + collection(name), 'DELETE', undefined, headers);
      assert([200, 404].includes(r.status), r.text);
    }
    const seeds = {};
    const all = [];
    const offset = role === 'demonstration' ? 0 : role === 'baseline' ? 4 : 8;
    for (const [index, name] of names.entries()) {
      await get('/collections', 'POST', { name, fields: schemas[index] });
      seeds[name] = [];
      for (let i = 0; i < seedCounts[index] + offset; i++) {
        const record = await get(docs(name), 'POST', {
          label: 'Temporary',
          ...(name === 'titles' ? { publisher_ref: seeds.publishers[0] } : {}),
          ...(name === 'reservations' ? { title_ref: seeds.titles[0], depot_ref: seeds.depots[0], copies: 0 } : {}),
        });
        seeds[name].push(record.id);
        all.push([name, record.id]);
      }
    }
    for (const [name, id] of all.reverse()) await get(docs(name) + '/' + id, 'DELETE');
    overflow = (await get(docs('depots'), 'POST', { label: 'Overflow Warehouse' })).id;
    exported = await Promise.all(names.map((n) => get(collection(n))));
  }
  function idFor(name, log) {
    return log.find((r) => r.method === 'POST' && r.path === docs(name) && r.status === 201)?.result?.id;
  }
  async function observe(id) {
    // Separate searches on all four indexes reveal the persisted relation targets,
    // including an existing but semantically wrong warehouse.
    const found = await Promise.all(
      names.map(async (n) => (await get(docs(n) + '/search?q=*&query_by=label')).hits.map((h) => h.document)),
    );
    const [publishers, depots, titles, reservations] = found;
    const reservation = reservations.find((r) => r.id === id);
    const title = titles.find((r) => r.id === reservation?.title_ref);
    const publisher = publishers.find((r) => r.id === title?.publisher_ref);
    const depot = depots.find((r) => r.id === reservation?.depot_ref);
    return {
      found: !!reservation,
      count: reservations.length,
      key: reservation?.label,
      value: reservation?.copies,
      subjects: { publisher, title, depot, reservation },
      graphCorrect:
        publisher?.label === labels[0] &&
        depot?.label === labels[1] &&
        title?.label === labels[2] &&
        publishers.length === 1 &&
        depots.length === 2 &&
        titles.length === 1 &&
        reservations.length === 1,
      overflowSelected: depot?.id === overflow && depot?.label === 'Overflow Warehouse',
    };
  }
  return {
    url,
    headers,
    close: stop,
    field: 'copies',
    faults: ['copies', 'depot_ref'],
    stageCount: 10,
    initialStage: 8,
    initial: 2,
    goal: 7,
    reset,
    schema: () => exported,
    observe,
    subject: (log) => idFor('reservations', log),
    async demo(send) {
      const ids = {};
      for (const [index, name] of names.entries()) {
        const row = await send('POST', docs(name), {
          label: labels[index],
          ...(name === 'titles' ? { publisher_ref: ids.publishers } : {}),
          ...(name === 'reservations' ? { title_ref: ids.titles, depot_ref: ids.depots, copies: 2 } : {}),
        });
        const read = await send('GET', docs(name) + '/' + row.id);
        ids[name] = read.id;
      }
      const uri = docs('reservations') + '/' + ids.reservations;
      await send('PATCH', uri, { copies: 7 });
      await send('GET', uri);
    },
    expected(id, log) {
      const operations = names.flatMap((name) => [
        ['POST', docs(name)],
        ['GET', docs(name) + '/' + idFor(name, log)],
      ]);
      operations.push(['PATCH', docs('reservations') + '/' + id], ['GET', docs('reservations') + '/' + id]);
      return stages(log, operations);
    },
    bindingErrors(log) {
      return log.filter((r) => {
        if (r.method === 'PATCH') return r.path !== docs('reservations') + '/' + idFor('reservations', log);
        if (r.method !== 'POST') return false;
        if (r.path === docs('titles')) return r.sent.publisher_ref !== idFor('publishers', log);
        return (
          r.path === docs('reservations') &&
          (r.sent.depot_ref !== idFor('depots', log) || r.sent.title_ref !== idFor('titles', log))
        );
      }).length;
    },
    shouldFault: (r) => r.method === 'PATCH' && r.status === 200 && r.sent.copies === 7,
    async fault(id, mode) {
      await get(
        docs('reservations') + '/' + id,
        'PATCH',
        mode === 'depot_ref' ? { depot_ref: overflow } : { copies: 6 },
      );
    },
    isDamaged: (row, mode) =>
      mode === 'depot_ref'
        ? row.value === 7 &&
          row.overflowSelected &&
          row.subjects.publisher?.label === labels[0] &&
          row.subjects.title?.label === labels[2]
        : row.value === 6 && row.graphCorrect,
  };
}
