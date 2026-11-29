// Exposed regression classes on alternative operation addresses. The generated
// service handles all mutations and item reads. This adapter only translates its
// transport vocabulary and, under the named challenge, alters the specified fact.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execute } from '../differential/lib/engine.mjs';
import { addresses, makeCase } from '../differential/lib/generate.mjs';
import { Environment } from '../differential/lib/server.mjs';

const [executable, reportPath] = process.argv.slice(2);
assert(executable && reportPath);
const binary = path.resolve(executable);
const digest = v => crypto.createHash('sha256').update(v).digest('hex');
const pins = {identifiers:'installation', state:'fresh', source:'requests', expect:'none', auth:'none', absent:'404',
  resources:'1', rows:'4', envelope:'array', self_ref:'none', second_id:'none', singleton:'none',
  time_form:'none', secret:'none', installation_value:'none', random_member:'none', writes:'create-update',
  create_echo:'row', id_form:'int-small', relation:'identical'};
const c = makeCase(20261129,7,pins);
const resource = c.def.resources[0];
const {list} = addresses(c.def,resource);
const cases = ['rpc', 'suffix', 'ambiguous', 'conditional'];
const codec = {
  birth: '/v2/commands/submit',
  item: '/v2/view/lookup',
  update: '/v2/commands/revise',
};
function routes(shape,id) {
  if (shape === 'conditional') return [list,list+'/'+id,list+'/'+id];
  if (shape === 'suffix') return ['/v2/documents/create','/v2/documents/'+id+'.json','/v2/documents/'+id+'/revise'];
  return [codec.birth,codec.item+'?subject='+id+(shape==='ambiguous'?'&limit=5':''),codec.update];
}
function bodyFrom(method, route, shape, id) {
  if (method === 'GET') return undefined;
  if (route === routes(shape,id)[0]) return {name:'Qualification-sample',count:1,active:true};
  return shape==='rpc' || shape==='ambiguous' ? {assignment:{subject:id},...(shape==='ambiguous'?{sheet_limit:5}:{}),count:7} : {count:7};
}

async function service(role,shape,install) {
  const s = new Environment(c,role);
  s.restore(install);
  const handle = s.handle.bind(s);
  const receipts = [];
  let fault = 'clean';
  let mut = false;
  let version = 1;
  let altered = false;
  s.reset = condition => {
    s.restore(install);
    receipts.length = 0;
    fault = condition;
    mut = false;
    version = 1;
    altered = false;
  };
  s.ledger = () => ({receipts:[...receipts], rows:s.tables.get(resource.name).map(({n,id,name,count})=>({n,id,name,count})), applied:altered});
  s.handle = request => {
    const {method, target, headers} = request;
    let incoming;
    try { incoming = request.body ? JSON.parse(request.body) : null; } catch {}
    const url = new URL(target,'http://example.invalid');
    const branch = shape === 'conditional';
    const folder = routes(shape,0)[0];
    const atBirth = method === 'POST' && url.pathname === folder;
    let subject;
    if (branch) subject = url.pathname.startsWith(list+'/') ? url.pathname.slice(list.length+1) : null;
    else if (shape==='suffix') subject = /^\/v2\/documents\/([^/]+?)(?:\.json|\/revise)$/.exec(url.pathname)?.[1];
    else subject = method === 'GET' ? url.searchParams.get('subject') : incoming?.assignment?.subject;
    const atRead = method==='GET' && subject!=null;
    const atUpdate = method===(branch?'PATCH':'POST') && !atBirth && subject!=null;
    if (shape==='ambiguous' && (atRead || atUpdate)) {
      receipts.push({kind:'business_limit',method,actual:atRead?url.searchParams.get('limit'):incoming.sheet_limit});
    }
    if (atUpdate && branch && headers['if-match'] !== '"v'+version+'"') {
      if(fault!=='lost-condition') return {status:412,headers:{'content-type':'application/json'},text:'{"error":"obsolete version"}'};
      altered=true;
    }
    let translated;
    if (url.pathname==='/v2/reference/units' && method==='GET') {
      const data=handle({...request,method:'GET',target:list});
      data.text=JSON.stringify({rows:JSON.parse(data.text),next:null});
      return data;
    }
    if (atBirth) translated={...request,method:'POST',target:list,body:JSON.stringify(incoming)};
    else if (atRead) translated={...request,method:'GET',target:list+'/'+encodeURIComponent(subject)};
    else if (atUpdate) translated={...request,method:'PATCH',target:list+'/'+encodeURIComponent(subject),body:JSON.stringify({count:incoming.count})};
    else if (branch && url.pathname===list && method==='GET') translated=request;
    else return {status:404,headers:{'content-type':'application/json'},text:'{}'};
    const result=handle(translated);
    let value=result.text?JSON.parse(result.text):null;
    if (atBirth && result.status<300 && !branch) value={ack:{identity:value[resource.key]}};
    if (atUpdate && result.status<300) {
      mut=true;
      version++;
      if (fault==='business-id') {
        const target=s.tables.get(resource.name).find(r=>String(r.id)===String(subject));
        target.count=target.id;
        altered=true;
      }
    }
    if (atRead && result.status===200) {
      if (mut && fault==='wrong-id') { value[resource.key]=Number(subject)+1; altered=true; }
      if (!branch) value={record:value};
      if (mut && fault==='hollow') { value={}; altered=true; }
      if (branch) result.headers.etag='"v'+version+'"';
    }
    receipts.push({method,path:request.target,body:incoming,stage:atBirth?'create':atRead?'read':atUpdate?'update':'other',status:result.status});
    return {...result,text:JSON.stringify(value)};
  };
  await s.listen();
  return s;
}

async function record(instance,shape) {
  const entries=[];
  async function req(method,route,id,headers={}) {
    const body=bodyFrom(method,route,shape,id);
    const r=await fetch(instance.origin+route,{method,headers:body?{'content-type':'application/json',...headers}:headers,
      ...(body?{body:JSON.stringify(body)}:{})});
    assert(r.ok);
    const text=await r.text();
    entries.push({request:{method,url:instance.origin+route,headers:Object.entries(headers).map(([name,value])=>({name,value})),
      ...(body?{postData:{mimeType:'application/json',text:JSON.stringify(body)}}:{})},
      response:{status:r.status,headers:r.headers.has('etag')?[{name:'ETag',value:r.headers.get('etag')}]:[],
        content:{mimeType:'application/json',text}}});
    return {value:JSON.parse(text),version:r.headers.get('etag')};
  }
  const branch=shape==='conditional';
  const created=await req('POST',routes(shape,0)[0],0);
  const id=branch ? created.value[resource.key] : created.value.ack.identity;
  const [,item,update]=routes(shape,id);
  const initial=await req('GET',item,id);
  await req(branch?'PATCH':'POST',update,id,branch?{'If-Match':initial.version}:{});
  const after=await req('GET',item,id);
  assert.equal((branch?after.value:after.value.record).count,7);
  return {log:{version:'1.2',creator:{name:'fixture',version:'1'},entries}};
}

async function run(shape,completeView=false) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'parity-carrier-'));
  const services=[];
  async function start(role,install) {
    const s=await service(role,shape,install);
    services.push(s);
    return s;
  }
  try {
    const recorded=await start('baseline',1);
    const har=await record(recorded,shape);
    const baseline=await start('baseline',2);
    const config={version:1,environments:{baseline:{url:baseline.origin,allow_mutations:true}}};
    await writeFile(path.join(dir,'source.har'),JSON.stringify(har));
    await writeFile(path.join(dir,'parity.yaml'),JSON.stringify(config));
    const args=['recipe','learn','--recording','source.har','--recipe','frozen.json'];
    if(completeView){
      const ctx={complete_item_views:[{collection_path:routes(shape,0)[0],request:{method:'GET',path:'/v2/reference/units',query:[]},
        items_pointer:'/rows',identity_pointer:'/'+resource.key,completion:[{pointer:'/next',equals:null}]}]};
      await writeFile(path.join(dir,'inventory.json'),JSON.stringify(ctx));
      args.push('--context','inventory.json');
    }
    const learn=await execute(binary,args,dir);
    const result={shape,completeView,learn:learn.code,diagnostic:learn.stderr,pairs:[]};
    if (learn.code!==0) return result;
    const candidate=await start('candidate',3);
    config.environments.candidate={url:candidate.origin,allow_mutations:true};
    await writeFile(path.join(dir,'parity.yaml'),JSON.stringify(config));
    const conditions=shape==='conditional'?['clean','lost-condition']:['clean','business-id','wrong-id','hollow'];
    for (const condition of conditions) {
      baseline.reset('clean');
      candidate.reset(condition);
      const command=await execute(binary,['recipe','compare','--recipe','frozen.json','--json'],dir);
      const report=JSON.parse(command.stdout);
      for(const s of services) assert(!s.crashed,s.crashed?.stack);
      result.pairs.push({condition,exit:command.code,report,baseline:baseline.ledger(),candidate:candidate.ledger()});
    }
    return result;
  } finally {
    await Promise.all(services.map(s=>s.close()));
    await rm(dir,{recursive:true,force:true});
  }
}
const sha=digest(await readFile(binary));
const outcomes=[];
for (const shape of cases) outcomes.push(await run(shape));
for (const shape of cases.filter(k=>k!=='conditional')) outcomes.push(await run(shape,true));
assert.equal(digest(await readFile(binary)),sha);
await writeFile(reportPath,JSON.stringify({seed:20261129,id:7,pins,binary:sha,outcomes},null,2)+'\n');
console.log(outcomes.map(o=>[o.shape,o.learn,o.pairs.map(p=>[p.condition,p.report.outcome])]));
