import test from 'node:test';
import assert from 'node:assert/strict';
import { context, desc, node, passing, quick, testService } from './fixtures.mjs';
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
// The contact answers as soon as the poke is on the board. The board can lose its own answer, and a read can fail.
async function invited({ lost, find = () => {}, read = () => {}, list = p => [p], text = 'Call me', silent = false }) {
  const f=await testService(), posts=[], searches=[], removed=[];
  let reads=0;
  const wire=async req=>{
    const {url,method,body}=req;
    if(!url.startsWith(base)) return url.includes('/wait/') && await read(++reads) || f.http(req);
    if(method==='GET') return ok({});
    if(method==='DELETE') { removed.push(url.slice(base.length)); return ok({deleted:true}); }
    if(url===base+'find') {
      searches.push(JSON.parse(body));
      return await find(searches.length) || ok({posts:list(posts[0])});
    }
    posts.push({...JSON.parse(body),id,key:f.sender.public});
    if(!silent) await f.peer.send(posts[0].w,{text,post:id},{sign:true,encryptTo:f.sender.public});
    return lost ? lost() : ok(posts[0],201);
  };
  const out=await seen({operation:'poke',pokeConsent:true,waitSeconds:10},wire,f.creds);
  assert.equal(posts.length,1);
  assert.ok(!f.service.threads.has(posts[0].w));
  for(const search of searches) assert.deepEqual(search,{key:f.sender.public,tags:['poke.'+hashPrefix(f.keys.public)]});
  return {out,searches,removed,reads};
}
test('a poke whose receipt was lost is found on the board by its own reply inbox, answered and withdrawn',async t=>{
  quick(t);
  // An earlier poke from the same workflow to the same contact may still be listed.
  const list=p=>[{...p,id:'b'.repeat(20),w:'c'.repeat(20)},p];
  for(const lost of passing.filter((_,i)=>i!==1)) {
    const {out,searches,removed}=await invited({lost,list,find:n=>n<3?ok({},503):undefined});
    assert.equal(out.status,'contacted');assert.equal(out.reply,'Call me');assert.equal(out.postId,id);
    assert.equal(out.cleanup,'closed');
    assert.equal(searches.length,3);assert.deepEqual(removed,[id]);
  }
  for(const nothing of [()=>[],p=>[{...p,w:'c'.repeat(20)}],p=>[{...p,key:Keys.generate().public}]]) {
    const {out,searches,removed}=await invited({lost:passing[0],list:nothing});
    assert.equal(out.status,'unknown');assert.equal(out.cleanup,'unconfirmed');assert.equal(out.postId,undefined);
    assert.equal(searches.length,1);assert.deepEqual(removed,[]);
  }
  const refused=invited({lost:passing[1]});
  await assert.rejects(refused,/The board refused the invitation/);
});
test('a poke is waited for through reads that fail for now, and a long answer arrives whole',async t=>{
  quick(t);
  const text='The pump is back. '.repeat(1000).trim();
  for(const fault of passing) {
    const {out,reads}=await invited({read:n=>n<3?fault():undefined,text});
    assert.equal(out.status,'contacted');assert.equal(out.reply,text);assert.equal(out.cleanup,'closed');
    assert.equal(reads,3);
  }
});
test('a poke wait is unknown only when the network is still gone at the end',async t=>{
  quick(t);
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  for(const [plan,status] of [['fail fail fail fail','unknown'],['fail fail ok ok','timeout'],['ok ok ok fail','timeout']]) {
    elapsed=0;
    const steps=plan.split(' ');
    const {out,removed}=await invited({silent:true,read:()=>{
      elapsed+=3000;
      return steps.shift()==='fail' ? ok({},503) : undefined;
    }});
    assert.equal(out.status,status,plan);assert.equal(out.reply,null);
    assert.equal(out.cleanup,'closed');assert.deepEqual(removed,[id]);
  }
});
test('cancellation cleans up during a poll and failed cleanup preserves the verified contact result',async()=>{
  const result=await poke({failedClose:true});
  assert.equal(result.status,'contacted');assert.equal(result.cleanup,'unconfirmed');
  await assert.rejects(poke({stop:true}),/cancelled/);
});
