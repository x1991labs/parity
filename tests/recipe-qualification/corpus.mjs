// Replay known identity, business-value and hollow-success failure classes through
// the recorded-recipe entry point, reusing the permanent instrument and its server.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execute } from '../differential/lib/engine.mjs';
import { addresses, makeCase } from '../differential/lib/generate.mjs';
import { Environment } from '../differential/lib/server.mjs';

const [bin, output] = process.argv.slice(2);
assert(bin && output, 'usage: node tests/recipe-qualification/corpus.mjs BINARY OUTPUT');
const binary = path.resolve(bin);
const pins = { identifiers:'installation', state:'fresh', source:'requests', expect:'none', auth:'none',
  absent:'404', resources:'1', rows:'4', envelope:'array', self_ref:'none', second_id:'none', singleton:'none',
  time_form:'none', secret:'none', installation_value:'none', random_member:'none', writes:'create-update', create_echo:'row' };
const cases = {
  wrongReadId: { relation:'fault', fault_kind:'fresh_identifier', fault_op:'item', id_form:'uuid' },
  hollow200: { relation:'standin', standin:'empty-json', id_form:'uuid' },
  idAsCount: { relation:'identical', id_form:'int-small' },
  reusedSubject: { relation:'identical', id_form:'uuid' },
  reusedSequentialSubject: { relation:'identical', identifiers:'shared', id_form:'int-small' },
  reusedClientAddress: { relation:'identical', id_form:'email' },
  replacedPriorRow: { relation:'identical', id_form:'uuid' },
  liveReadTimestamp: { relation:'identical', id_form:'uuid', time_form:'rfc3339-ms', time_role:'request', time_name:'other' },
};
const sha = x => createHash('sha256').update(x).digest('hex');

async function run(caseName, completeView = false) {
  const c = makeCase(20261129,7,{ ...pins, ...cases[caseName] });
  const resource = c.def.resources[0];
  const { list } = addresses(c.def,resource);
  const dir = await mkdtemp(path.join(os.tmpdir(),'parity-recipe-corpus-'));
  const services = [];
  async function start(side, install) {
    const instance = new Environment(c,side);
    services.push(instance);
    instance.restore(install);
    await instance.listen();
    return instance;
  }
  try {
    const recording = await start('baseline', 1);
    const trace = [];
    async function observe(method, route, body) {
      const response = await fetch(recording.origin + route, { method, body: body && JSON.stringify(body),
        headers: body ? {'content-type':'application/json'} : {} });
      assert(response.ok);
      const payload = await response.json();
      trace.push({ request:{method,url:recording.origin+route,headers:[],queryString:[],
        ...(body ? {postData:{mimeType:'application/json',text:JSON.stringify(body)}} : {})},
        response:{status:response.status,headers:[],content:{mimeType:'application/json',text:JSON.stringify(payload)}} });
      return payload;
    }
    const createBody = {name:'Qualification-sample', count:1,active:true};
    if (caseName === 'reusedClientAddress') createBody.email = 'fixture@qualification.test';
    const created = await observe('POST',list,createBody);
    const route = list + '/' + created[resource.key];
    await observe('GET',route);
    await observe('PATCH',route,{count:7});
    assert.equal((await observe('GET',route)).count,7);
    await writeFile(path.join(dir,'source.har'),JSON.stringify({log:{version:'1.2',creator:{name:'corpus',version:'1'},entries:trace}}));
    const baseline = await start('baseline', 2);
    const config = {version:1,environments:{baseline:{url:baseline.origin,allow_mutations:true}}};
    await writeFile(path.join(dir,'parity.yaml'),JSON.stringify(config));
    const learnArgs = ['recipe','learn','--recording','source.har','--recipe','frozen.json'];
    if (completeView) {
      // The generator's array list returns every row exactly once, without pagination.
      await writeFile(path.join(dir,'inventory.json'),JSON.stringify({complete_item_views:[
        {collection_path:list, items_pointer:'', identity_pointer:'/' + resource.key}
      ]}));
      learnArgs.push('--context','inventory.json');
    }
    const learn = await execute(binary,learnArgs,dir);
    const result = {caseName, completeView, seed:20261129, caseId:7, pins:{...pins,...cases[caseName]}, learnExit:learn.code, learnDiagnostic:learn.stderr, pairs:[]};
    if (learn.code !== 0) return result;
    const candidate = await start('candidate', 3);
    config.environments.candidate = {url:candidate.origin,allow_mutations:true};
    await writeFile(path.join(dir,'parity.yaml'),JSON.stringify(config));
    const handle = candidate.handle.bind(candidate);
    let fault = false;
    candidate.handle = request => {
      if (fault && caseName === 'wrongReadId' && request.method === 'PATCH') candidate.faultOn = true;
      if (fault && caseName === 'hollow200') candidate.standInOn = true;
      const answer = handle(request);
      if (fault && ['reusedSubject','reusedSequentialSubject','reusedClientAddress'].includes(caseName) && request.method === 'POST' && answer.status < 300) {
        // A buggy create handler overwrites a pre-existing row and returns its address.
        const table = candidate.tables.get(resource.name);
        const [created] = table.splice(-1);
        const decoy = table[0];
        Object.assign(decoy, {name:created.name, count:created.count, active:created.active});
        answer.text = JSON.stringify({...JSON.parse(answer.text), [resource.key]:decoy.id});
      }
      if (fault && caseName === 'replacedPriorRow' && request.method === 'POST' && answer.status < 300) {
        // The newly issued subject exists, but a different original member disappeared.
        candidate.tables.get(resource.name).splice(0, 1);
      }
      if (fault && caseName === 'idAsCount' && request.method === 'PATCH' && answer.status === 200) {
        const subject = candidate.tables.get(resource.name).find(r => String(r.id) === decodeURIComponent(request.target.split('/').at(-1)));
        assert(subject);
        subject.count = subject.id;
      }
      return answer;
    };
    for (const condition of (caseName === 'liveReadTimestamp' ? ['clean','clean-repeat'] : ['clean','challenged'])) {
      fault = condition === 'challenged';
      baseline.restore(11);
      candidate.restore(12);
      const stdout = await execute(binary,['recipe','compare','--recipe','frozen.json','--json'],dir);
      for (const s of services) assert(!s.crashed, s.crashed?.stack);
      const report = JSON.parse(stdout.stdout);
      result.pairs.push({condition,exit:stdout.code,verdict:report.outcome,differences:report.differences,stopped:report.candidate?.stopped ?? report.baseline?.stopped,
        baselineRows:baseline.tables.get(resource.name).filter(row=>row.n>=Number(pins.rows)).map(({id,count,active})=>({id,count,active})),
        candidateRows:candidate.tables.get(resource.name).filter(row=>row.n>=Number(pins.rows)).map(({id,count,active})=>({id,count,active})),
        priorRowsRemaining:candidate.tables.get(resource.name).filter(row=>row.n<Number(pins.rows)).length,
        priorRowsOverwritten:candidate.tables.get(resource.name).filter(row=>row.n<Number(pins.rows) && row.name==='Qualification-sample').map(({id,count})=>({id,count})),
        applied:candidate.applied.map(a=>({op:a.op,path:a.path,kind:a.kind}))});
    }
    return result;
  } finally {
    await Promise.all(services.map(s=>s.close()));
    await rm(dir,{recursive:true,force:true});
  }
}
const binaryDigest = sha(await readFile(binary));
const results = [];
for (const k of Object.keys(cases)) results.push(await run(k));
for (const k of ['wrongReadId','hollow200','reusedSubject','liveReadTimestamp','replacedPriorRow']) {
  results.push(await run(k,true));
}
assert.equal(sha(await readFile(binary)),binaryDigest);
await writeFile(output,JSON.stringify({binary:binaryDigest,results},null,2)+'\n');
console.log(results.map(r=>[r.caseName,r.completeView?'declared-inventory':'har',r.learnExit,r.pairs.map(p=>p.verdict)]));
