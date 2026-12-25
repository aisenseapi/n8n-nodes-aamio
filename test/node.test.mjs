import test from 'node:test';
import assert from 'node:assert/strict';
import { Keys, hex, threadSigningInput, sha256hex } from 'aamio';
import { createRequire } from 'node:module';
import { testService, context, node, credential, loadFromCore } from './fixtures.mjs';

const poll = req => req.url.includes('/wait/');
const delivered = req => req.method==='POST' && !req.url.includes('/p/lookup');
const tagText = tag => ({ text: tag+' YES' });
const cleaned = f => {
  assert.deepEqual([...f.service.threads.keys()], [f.recipient.w]);
  assert.equal(f.requests.filter(r=>r.method==='DELETE').length, 1);
};
test('the package loads with n8n-core and checks an identity offline', async () => {
  const {nodeType,credential,httpRequest} = await loadFromCore();
  const f = await testService();
  assert.equal(nodeType.description.name,'aamio');
  assert.equal(credential.properties[0].typeOptions.password,true);
  assert.equal(typeof httpRequest,'function');
  const [[out]]=await nodeType.execute.call(context(f.creds,{operation:'identity'},f.http));
  assert.deepEqual(out.json,{senderPublicKey:f.sender.public});
  assert.equal(f.requests.length,0);
});

test('invalid, self and unusable keys fail before any request', async()=>{
  const f=await testService();
  for(const [field,value] of [['privateKey','x'.repeat(64)],['recipient','short'],['recipient',f.sender.public],['recipient','A'.repeat(43)]]) {
    const creds={...f.creds,[field]:value};
    let real;
    await assert.rejects(node.execute.call(context(creds,{operation:'identity'},f.http)),e=>{ real=e.message; return true; });
    // The credential test stops with the same words as a run.
    await assert.rejects(credential.authenticate(creds,{url:'/health'}),e=>e.message===real);
  }
  for (const changes of [{waitSeconds:1},{waitSeconds:301},{waitSeconds:20.2},{message:' '},{message:'?'.repeat(5601)},
    {operation:'bad'},{replyType:'other'},{options:{address:'https://evil.invalid'}}]) await assert.rejects(f.run(changes));
  assert.equal(f.requests.length,0);
});

test('the credential test asks only if the service answers, and never sends a key',async()=>{
  const f=await testService();
  assert.deepEqual(credential.test,{request:{baseURL:'https://aamio.at',url:'/health',method:'GET'}});
  const request={...credential.test.request,headers:{accept:'application/json'}}, before=structuredClone(request);
  assert.deepEqual(await credential.authenticate(f.creds,request),before);
  // n8n adds no field of its own to the two keys.
  const { injectDomainRestrictionFields } = createRequire(import.meta.url)('n8n-workflow');
  assert.deepEqual(injectDomainRestrictionFields(credential).map(p=>p.name),['privateKey','recipient']);
  assert.equal(node.methods,undefined);
  assert.ok(node.description.credentials.every(c=>!c.testedBy));
});

test('encrypted alert has no reply address, plaintext, seed or read key on the wire',async()=>{
  const f=await testService();
  const result=await f.run({operation:'send',message:'Tromsø 📦 \n 18°C'});
  const got=(await f.peer.read(f.recipient)).messages[0];
  assert.ok(got.verified && got.encrypted && got.checked && got.from===f.sender.public);
  assert.equal(got.json.text,'Tromsø 📦 \n 18°C');
  assert.equal(got.json.reply_to,undefined);
  assert.deepEqual(result,{status:'sent',messageHash:got.sha256});
  assert.ok(!JSON.stringify(f.requests).includes('Tromsø'));
  assert.ok(!JSON.stringify(f.requests).includes(f.creds.privateKey));
  assert.ok(f.requests.every(r=>!r.headers['X-Read'] && r.disableFollowRedirect && r.maxRedirects===0 && r.url.startsWith('https://aamio.at/')));
  assert.deepEqual(f.requests.map(r=>r.method),['GET','POST']);
});

for (const choice of ['YES','NO']) {
  test('one contact receives an alert and answers a second message with '+choice,async()=>{
    const f=await testService();
    await f.peer.presence.publish({w:f.recipient.w});
    await f.run({options:{},operation:'send',message:'Inventory changed.'});
    const message=(await f.peer.read(f.recipient)).messages[0];
    assert.equal(message.json.text,'Inventory changed.');
    assert.ok(message.verified && message.checked && message.encrypted);
    f.control.before=async r=>{
      if(!poll(r))return;
      await f.reply(tag=>({text:tag+' '+choice}));
    };
    const answer=await f.run({options:{}});
    assert.equal(answer.status,'answered');
    assert.equal(answer.replyVerified,true);
    assert.equal(answer.approved,choice==='YES');
    assert.equal(answer.cleanup,'closed');
    assert.equal((await f.peer.read(f.recipient)).messages.length,2);
    assert.ok(!JSON.stringify(f.requests).includes('Inventory changed.'));
    assert.ok(!JSON.stringify(f.requests).includes('Need four tripods?'));
    cleaned(f);
  });
}

test('reject unsigned, forged, unencrypted, stale and wrong-key messages, then accept a valid reply',async()=>{
  const f=await testService();
  let reads=0;
  f.control.before=async req=>{
    if(!poll(req))return;
    if(++reads===1){
      const q=await f.question();
      const inbox=f.service.threads.get(q.reply_to);
      assert.deepEqual(inbox.allow,[f.keys.public]);
      await f.reply(tagText,false);
      await f.reply({text:'YES'});
      await f.reply({text:'OLDREF YES'});
      await f.reply(t=>({text:t+' YES!'}));
      const stranger=Keys.generate();
      const body=stranger.seal(f.sender.public,JSON.stringify(tagText(q.reply_to.slice(0,6).toUpperCase())));
      const fake={body,sha256:sha256hex(body),from:stranger.public,verified:true,sig:stranger.sign(threadSigningInput(q.reply_to,body))};
      inbox.messages.push({...fake,seq:5},{...fake,seq:6,from:f.keys.public},{...fake,seq:7,from:f.keys.public,sig:null});
      await f.reply(tagText);
      inbox.messages.at(-1).sha256='0'.repeat(64);
    } else {
      assert.match(req.url,/after\/8\/wait\/25$/);
      await f.reply(tag=>({text:tag+' NO'}));
    }
  };
  const out=await f.run();
  assert.equal(out.ignored,8);
  assert.equal(out.approved,false);
  assert.equal(out.replyVerified,true);
  assert.equal(reads,2);cleaned(f);
});
test('encrypted free text is data, never a decision',async()=>{
  const f=await testService();
  f.control.before=async r=>{if(poll(r)) await f.reply(tag=>({text:tag.toLowerCase()+' YES, check shelf B.'}));};
  const out=await f.run({replyType:'text'});
  assert.equal(out.reply,'YES, check shelf B.');
  assert.equal(out.approved,null);cleaned(f);
});
for (const offset of [0,6,-6,61,-61,121,-121]) {
  test('automatic lookup and decision format with n8n clock offset '+offset+'s',async t=>{
    const f=await testService();
    await f.peer.presence.publish({w:f.recipient.w,ttl:60});
    const host=Date.now()+offset*1000;
    t.mock.method(Date,'now',()=>host);
    let incoming;
    f.control.before=async req=>{
      if(!poll(req))return;
      incoming=(await f.peer.read(f.recipient)).messages.at(-1);
      await f.reply(tagText);
    };
    const out=await f.run({options:{},waitSeconds:120});
    assert.equal(out.status,'answered');
    assert.equal(out.approved,true);
    assert.equal(out.replyVerified,true);
    assert.equal(incoming.json.reply_to_expires_at,incoming.at+120);
    assert.ok(f.requests.some(r=>r.url.endsWith('/p/lookup')));
    assert.ok(f.requests.some(r=>r.url.endsWith('/gate')));
    const code=incoming.json.reply_to.slice(0,6).toUpperCase();
    assert.ok(incoming.json.text.endsWith('\n\nReply '+code+' YES or '+code+' NO within 120 seconds.'));
    assert.ok(incoming.checked && incoming.verified && incoming.encrypted);
    cleaned(f);
  });
}

test('a forward clock jump during the wait does not discard an on-time NO',async t=>{
  const f=await testService();
  let host=Date.now();
  t.mock.method(Date,'now',()=>host);
  f.control.before=async r=>{
    if(!poll(r))return;
    host+=3600000;
    await f.reply(tag=>({text:tag+' NO'}));
  };
  const out=await f.run({waitSeconds:10});
  assert.equal(out.status,'answered');assert.equal(out.approved,false);cleaned(f);
});
test('delivery consumes time and a backward clock jump cannot extend the wait',async t=>{
  const f=await testService();
  let host=Date.now(),elapsed=0,waitUrl;
  t.mock.method(Date,'now',()=>host);
  t.mock.method(performance,'now',()=>elapsed);
  f.control.before=async r=>{
    if(delivered(r))elapsed+=2000;
    if(!poll(r))return;
    waitUrl=r.url;
    await f.reply(tagText);
    host-=3600000;
    elapsed=10000;
  };
  const out=await f.run({waitSeconds:10});
  assert.match(waitUrl,/wait\/8$/);
  assert.equal(out.status,'timeout');assert.equal(out.approved,null);assert.equal(out.replyVerified,false);cleaned(f);
});
test('a signed YES timestamped at the server deadline cannot use the cleanup grace period',async()=>{
  const f=await testService();
  f.control.before=async r=>{
    if(!poll(r))return;
    f.service.time+=10;
    await f.reply(tagText);
  };
  const out=await f.run({waitSeconds:10});
  assert.equal(out.status,'timeout');assert.equal(out.approved,null);assert.equal(out.replyVerified,false);cleaned(f);
});
test('remaining inbox lifetime shortens the poll without moving the advertised deadline',async t=>{
  const f=await testService();
  let waitUrl;
  t.mock.method(performance,'now',()=>0);
  f.control.after=(r,res)=>r.method==='PUT'?{...res,headers:{'X-Seconds-Left':'68'}}:undefined;
  f.control.before=async r=>{
    if(!poll(r))return;
    waitUrl=r.url;
    await f.reply(tagText);
  };
  const out=await f.run({waitSeconds:10});
  assert.match(waitUrl,/wait\/8$/);
  assert.equal((await f.question()).reply_to_expires_at,f.service.time+10);
  assert.equal(out.approved,true);cleaned(f);
});
test('a delayed delivery keeps the original server deadline even without optional lifetime fields',async()=>{
  const f=await testService();
  const opened=f.service.time;
  f.control.after=(r,res)=>{
    if(r.method!=='PUT')return;
    const {instance,expire_at,allow}=JSON.parse(res.body);
    return {...res,body:{instance,expire_at,allow}};
  };
  f.control.before=async r=>{
    if(delivered(r))f.service.time+=2;
    if(poll(r))await f.reply(tagText);
  };
  const out=await f.run({waitSeconds:300});
  const entry=(await f.peer.read(f.recipient)).messages.at(-1);
  assert.equal(entry.json.reply_to_expires_at,opened+300);
  assert.equal(entry.json.reply_to_expires_at-entry.at,298);
  assert.equal(out.approved,true);cleaned(f);
});
test('invalid reply inbox lifetime stops delivery and still closes the inbox',async()=>{
  for(const [fields,left] of [[{expire_at:'bad'}],[{expire_at:0}],[{created_at:1}],[{ttl:70}],
    [{},'60'],[{},'181'],[{},'not a number']]){
    const f=await testService();
    f.control.after=(r,res)=>r.method==='PUT'?{...res,body:{...JSON.parse(res.body),...fields},
      headers:{'x-seconds-left':left}}:undefined;
    await assert.rejects(f.run({waitSeconds:120}),/private reply inbox/);
    assert.ok(!f.requests.some(delivered));cleaned(f);
  }
});
test('automatic lookup still rejects a closed or nearly expired destination before opening a reply inbox',async()=>{
  for(const left of ['0','1','bad']){
    const f=await testService();
    await f.peer.presence.publish({w:f.recipient.w,ttl:60});
    f.control.after=(r,res)=>r.url.endsWith('/gate')?{...res,headers:{'x-seconds-left':left}}:undefined;
    await assert.rejects(f.run({options:{}}),/No open inbox/);
    assert.deepEqual(f.requests.map(r=>r.method),['POST','GET']);
    assert.ok(!f.requests.some(delivered));
  }
});
// Advice lets every message in (https://aamio.at/api.md, "A gate has two buckets"). Try aamio in a browser opens such an inbox.
for (const gate of [{advise:{pow:{bits:16,covers:1}}},{advise:{pow:{bits:16,covers:1}},require:{}}]) {
  test('an inbox that only advises work takes the question and gives a verified answer: '+JSON.stringify(gate),async()=>{
    const f=await testService();
    f.service.gates.set(f.recipient.w,gate);
    f.control.before=async r=>{if(poll(r))await f.reply(tagText);};
    const result=await f.run();
    assert.equal(result.status,'answered');assert.equal(result.approved,true);assert.equal(result.replyVerified,true);cleaned(f);
    assert.ok(f.requests.every(r=>!Object.keys(r.headers).some(h=>h.toLowerCase()==='x-work')));
    assert.equal((await f.run({operation:'send'})).status,'sent');
  });
}
test('a required or unknown condition stops before a reply inbox is opened or anything is sent',async()=>{
  for(const gate of [{require:{pow:{bits:8,covers:1}}},{require:{per_key:1}},{advise:{pow:{bits:16,covers:1}},require:{per_key:1}},
    {later:{pow:{bits:8}}},{advise:{pow:{bits:16}},later:{}},{require:true},{require:['pow']},{advise:'pow'}]){
    const f=await testService();
    f.service.gates.set(f.recipient.w,gate);
    // Fail at once if the node goes past the door, instead of waiting for an answer.
    f.control.before=r=>{assert.equal(r.method,'GET');};
    for(const operation of ['ask','send']) await assert.rejects(f.run({operation}),/without extra delivery conditions/,JSON.stringify(gate));
    assert.deepEqual(f.requests.map(r=>r.method),['GET','GET']);
  }
});
test('stop cancels a read, not the final DELETE',async()=>{
  const f=await testService(),controller=new AbortController();
  f.control.before=async r=>{if(poll(r))controller.abort();};
  await assert.rejects(f.run({},{signal:controller.signal}),/cancel/i);
  assert.equal(f.requests.at(-1).abortSignal,undefined);cleaned(f);
});
test('server must confirm the one permitted key',async()=>{
  const f=await testService();
  f.control.after=(r,res)=>r.method==='PUT'?{...res,body:{...JSON.parse(res.body),allow:['*']}}:undefined;
  await assert.rejects(f.run(),/private reply inbox/);
  assert.ok(!f.requests.some(delivered));cleaned(f);
});
test('a replaced inbox does not authorize a decision',async()=>{
  const f=await testService();
  f.control.before=async r=>{if(poll(r))await f.reply(tagText);};
  f.control.after=(r,res)=>poll(r)?{...res,body:{...JSON.parse(res.body),instance:'changed'}}:undefined;
  await assert.rejects(f.run(),/changed or expired/);cleaned(f);
});
test('a failed check creates nothing and sends nothing',async()=>{
  for(const statusCode of [301,404,410,429,500]){
    const f=await testService();
    f.control.before=()=>({statusCode,body:'{}'});
    await assert.rejects(f.run(),statusCode===429?/Too many/:/inbox|response/);
    assert.equal(f.requests.length,1);
  }
});
test('unknown recipient: no public fallback and no hidden retry',async()=>{
  const f=await testService();
  await assert.rejects(f.run({options:{}}),/No open inbox/);
  assert.equal(f.requests.length,1);
  assert.ok(f.requests[0].url.endsWith('/p/lookup'));
});
test('lost delivery confirmation never triggers a second send',async()=>{
  const f=await testService();
  f.service.failNext('lost');
  await assert.rejects(f.run(),/could not be confirmed/);
  assert.equal(f.requests.filter(delivered).length,1);cleaned(f);
});
test('cleanup failure is visible, reply is retained, no internal details in output',async()=>{
  const f=await testService();
  f.service.closeFailures.push('network');
  f.control.before=async r=>{if(poll(r))await f.reply(tagText);};
  const out=await f.run();
  assert.equal(out.cleanup,'unconfirmed');assert.equal(out.approved,true);
  const serialized=JSON.stringify(out);
  assert.ok(!serialized.includes(f.creds.privateKey)&&!serialized.includes(f.requests.at(-1).headers['X-Read']));
  assert.equal(f.requests.filter(delivered).length,1);
});
test('n8n item links and continue-on-fail redact raw transport errors',async()=>{
  const f=await testService();
  f.control.before=async r=>{if(poll(r))throw Error(JSON.stringify(r)+hex(f.sender.seed));};
  const [out]=await node.execute.call(context(f.creds,[{operation:'ask',message:'Ready?',options:{address:f.recipient.w}},{operation:'identity'}],f.http,{soft:true}));
  assert.deepEqual(out.map(x=>x.pairedItem),[{item:0},{item:1}]);
  assert.equal(out[0].json.status,'error');
  assert.ok(!JSON.stringify(out).includes(f.creds.privateKey));
  assert.ok(!JSON.stringify(out).includes(f.requests.at(-1).headers['X-Read']));cleaned(f);
});
