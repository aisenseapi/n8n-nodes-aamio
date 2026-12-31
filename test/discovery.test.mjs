import test from 'node:test';
import assert from 'node:assert/strict';
import { context, desc, node, testService } from './fixtures.mjs';
import { Aamio, Keys, boardDeleteSigningInput, boardSigningInput, hashPrefix, scopeAddress, verify } from 'aamio';
import { createRequire } from 'node:module';
const { NodeHelpers } = createRequire(import.meta.url)('n8n-workflow');
const base = 'https://board.aamio.at/';
const id = 'abcdef234567abcdef23';
const scopeSecret = 'a'.repeat(32);
const scope = scopeAddress(scopeSecret);
const ok = (data,statusCode=200) => ({ statusCode, body: JSON.stringify(data) });
const seen = async (settings, http, credential={}, override={}, flags={}) => {
  const ctx = context(credential,settings,http,flags);
  ctx.getNode = () => ({ ...desc, parameters: { resource:'discovery', ...settings }, ...override });
  const [[o]] = await node.execute.call(ctx);
  assert.deepEqual(o.pairedItem, {item:0});
  assert.equal(o.json.approved, null);
  return o.json;
};
const no = () => { assert.fail('Unexpected network request'); };
const post = (extra={}) => ({id, title:'Help with a manual', kind:'offer', tags:['translate_en'],
  key:Keys.generate().public, expire_at:Math.floor(Date.now()/1000)+100, ...extra });
const settings = { operation:'board', tag:'translate_en' };

test('n8n resolves every legacy operation without a resource and selects the correct new editor fields', () => {
  const d = node.description;
  const params = p => NodeHelpers.getNodeParameters(d.properties,p,true,false,{typeVersion:1},d);
  for(const operation of ['ask','send','identity','practice','preview']) {
    const p = params({operation});
    assert.equal(p.resource,'contact');
    assert.equal(p.operation,operation);
    assert.ok(!('modelPartner' in p || 'pokeConsent' in p));
  }
  for(const operation of ['model','scope','poke','board']) {
    const p=params({resource:'discovery',operation});
    assert.equal(p.operation,operation);
    assert.equal('message' in p,operation==='model');
    assert.equal('tag' in p,['scope','board'].includes(operation));
    if(operation==='model') assert.equal(p.modelConsent,false);
    if(operation==='poke') assert.equal(p.pokeConsent,false);
  }
});
test('public board reads have an exact tag, no credentials, no redirects and no reply address or body in output', async () => {
  const one = post({w:'do-not-forward',text:'do-not-forward'});
  const result = await seen(settings, r => {
    assert.equal(r.url,base+'find'); assert.equal(r.method,'POST');
    assert.ok(r.disableFollowRedirect && r.maxRedirects===0);
    assert.deepEqual(JSON.parse(r.body),{kind:'offer',tags:['translate_en']});
    return ok({posts:[one,one,post({id:'b'.repeat(20),tags:['translate_en.other']}),post({expire_at:1,id:'c'.repeat(20)}),
      post({id:'d'.repeat(20),kind:'need'}),post({id:'e'.repeat(20),title:'\u202eunsafe'})]});
  });
  assert.equal(result.verified,false);
  assert.equal(result.posts.length,1);
  assert.equal(result.posts[0].publicKey,one.key);
  assert.ok(!JSON.stringify(result).includes('do-not-forward'));
});
test('bounded list never silently invites a contact',async()=>{
  let calls=0;
  const p=post();
  const result=await seen(settings,()=>{calls++;return ok({posts:Array.from('abcdefghijklmnopqrstuv',letter=>({...p,id:letter.repeat(20)}))})});
  assert.equal(result.posts.length,20);
  assert.equal(result.truncated,true);
  assert.equal(calls,1);
});
test('scope requires matching page and post, no downgrade or secret in the output or error', async()=>{
  const s={...settings,operation:'scope'};
  const p=post({scope});
  const result = await seen(s,r=>{
    assert.equal(r.url,base+'find');
    assert.equal(JSON.parse(r.body).scope_key,scopeSecret);
    return ok({scope,posts:[p]});
  },{scopeSecret});
  assert.equal(result.posts[0].id,id);
  assert.ok(!JSON.stringify(result).includes(scopeSecret));
  for(const page of [{posts:[p]},{scope,posts:[post()]},{scope:'c'.repeat(20),posts:[]},{scope,posts:null}]) {
    await assert.rejects(seen(s,()=>ok(page),{scopeSecret}),/source or a valid page/);
  }
  await assert.rejects(seen(settings,()=>ok({scope,posts:[]})));
  await assert.rejects(seen(settings,()=>ok({posts:[p]})));
  await assert.rejects(seen(s,no,{scopeSecret:scope}));
  const out=await seen(s,()=>{throw Error(scopeSecret)}, {scopeSecret},{},{soft:true});
  assert.equal(out.status,'error'); assert.ok(!JSON.stringify(out).includes(scopeSecret));
});
test('manual mode, literal consent, one item and no retry required for public invitation',async()=>{
  const f=await testService();
  for(const operation of ['poke','model','scope','board']){
    const s={...settings,operation,pokeConsent:true,modelConsent:true};
    for(const o of [{type:desc.type+'Tool'},{retryOnFail:true}]) await assert.rejects(seen(s,no,f.creds,o),/one input/);
    const ctx=context(f.creds,[s,s],no);ctx.getNode=()=>({...desc,parameters:s});
    await assert.rejects(node.execute.call(ctx),/one input/);
  }
  for(const pokeConsent of ['true',1,'={{true}}',false]) await assert.rejects(seen({operation:'poke',pokeConsent},no,f.creds),/Allow the public/);
  for(const tag of ['','={{ $json.tag }}','sentence with spaces','tag/other','a'.repeat(33)]) await assert.rejects(seen({...settings,tag},no),/tag/);
  assert.equal((await seen({operation:'poke',pokeConsent:true},no,{connectSecret:'PRACTICE'})).status,'practice');
});
async function poke({lost=false, deny=false, badPage=false, failedClose=false, stop=false}={}) {
  const f=await testService();
  const other=new Aamio({keys:Keys.generate(),fetch:f.service.fetch});
  const controller=new AbortController();
  let invites=0, deletes=0;
  let w;
  const wire=async req=>{
    if(!req.url.startsWith(base)) {
      if(req.url.includes('/wait/')) {
        if(badPage) return ok({exists:true,reset:true,messages:[],next:0});
        if(stop) controller.abort();
      }
      if(req.method==='DELETE' && failedClose) return ok({},503);
      return f.http(req);
    }
    const {url,method,headers,body}=req;
    assert.ok(!headers['X-Read']);
    if(method==='GET' && url===base+'.well-known/aamio-board.json') return ok({});
    if(method==='DELETE' && url===base+id) {
      deletes++;
      assert.ok(verify(f.sender.public,boardDeleteSigningInput(id,body),headers['X-Sig']));
      return ok({deleted:true});
    }
    assert.equal(method,'POST');assert.equal(url,base);
    const p=JSON.parse(body);
    assert.ok(verify(f.sender.public,boardSigningInput(f.sender.public,body),headers['X-Sig']));
    assert.deepEqual(p.tags,['poke.'+hashPrefix(f.keys.public)]);
    assert.equal(p.kind,'need');assert.equal(p.title,'Poke');
    assert.ok(!body.includes('confidential'));
    w=p.w; invites++;
    if(lost) throw Error('internal data');
    if(deny) return ok({},403);
    const direct={text:'YES',post:id};
    const send=(from,content,encryptTo=f.sender.public)=>from.send(w,content,{sign:true,encryptTo});
    await send(other,direct);
    await send(f.peer,direct,null);
    await send(f.peer,{...direct,post:'z'.repeat(20)});
    await send(f.peer,{text:'ok',post:id});
    await send(f.peer,direct);
    f.service.threads.get(w).messages.at(-2).sig='invalid';
    return ok({...p,key:f.sender.public,id},201);
  };
  const op={operation:'poke',pokeConsent:true,message:'confidential',waitSeconds:10};
  const r=await seen(op,wire,f.creds,{},{signal:controller.signal,soft:true});
  assert.equal(invites,1);
  assert.equal(deletes,deny||lost ? 0:1);
  assert.equal(f.service.threads.has(w),failedClose);
  assert.ok(f.hidden(r));
  return r;
}
test('a valid signed encrypted YES to a poke is a contact reply only, after four invalid answers',async()=>{
  const result=await poke();
  assert.equal(result.status,'contacted');assert.equal(result.reply,'YES');
  assert.equal(result.replyVerified,true);assert.equal(result.cleanup,'closed');
});
test('lost acceptance never duplicates a post, stale inbox cannot start a conversation',async()=>{
  const lost=await poke({lost:true});
  assert.equal(lost.status,'unknown');assert.equal(lost.cleanup,'unconfirmed');
  assert.equal((await poke({deny:true})).status,'error');
  assert.equal((await poke({badPage:true})).status,'unknown');
});
test('cancellation cleans up during a poll and failed cleanup preserves the verified contact result',async()=>{
  const result=await poke({failedClose:true});
  assert.equal(result.status,'contacted');assert.equal(result.cleanup,'unconfirmed');
  await assert.rejects(poke({stop:true}),/cancelled/);
});
