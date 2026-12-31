import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const require=createRequire(import.meta.url);
const { PackageDirectoryLoader }=require('n8n-core');
const loader=new PackageDirectoryLoader(resolve(process.env.AAMIO_PACKAGE_DIR || '.'));
await loader.loadAll();
const node=loader.nodeTypes.aamioTrigger.type;
const token=randomBytes(32).toString('base64url');
const event={ version:1,kind:'message',sender_prefix:'deadbeef',event_id:'6'.repeat(64),verified:true };
async function dispatch(body, given=token, mime='application/json', stored=token) {
  let code;
  const result=await node.webhook.call({
    getHeaderData:()=>({'content-type':mime,'x-aamio-token':given,authorization:'hidden'}),
    getCredentials:async name=>{assert.equal(name,'aamioTriggerApi');return {token:stored}},
    getBodyData:()=>body,
    getResponseObject:()=>({status:value=>{code=value;return {end(){}}}}),
  });
  assert.ok(!JSON.stringify(result).includes(token));
  if(code) assert.deepEqual(result,{noWebhookResponse:true});
  return {code,result};
}
test('n8n-core loads trigger, two isolated local credential tests, no agent tool or external registration',async()=>{
  const d=node.description;
  assert.deepEqual(d.inputs,[]);
  assert.ok(!d.usableAsTool);
  assert.equal(d.webhooks[0].httpMethod,'POST');
  assert.equal(d.webhooks[0].responseMode,'onReceived');
  assert.equal(loader.credentialTypes.aamioTriggerApi.type.properties[0].typeOptions.password,true);
  assert.equal(loader.credentialTypes.aamioScopeApi.type.properties[0].typeOptions.password,true);
  assert.equal((await node.methods.credentialTest.checkToken({data:{token}})).status,'OK');
  assert.equal((await node.methods.credentialTest.checkToken({data:{token:'short'}})).status,'Error');
  const data={};
  const ctx={getWorkflowStaticData:()=>data,getWebhookName:()=>'default',getNodeWebhookUrl:()=>('https://example.invalid/'+token)};
  const methods=node.webhookMethods.default;
  assert.equal(await methods.checkExists.call(ctx),false);
  assert.equal(await methods.create.call(ctx),true);
  assert.equal(await methods.checkExists.call(ctx),true);
  assert.ok(!JSON.stringify(data).includes(token));
  assert.equal(await methods.delete.call(ctx),true);
  assert.deepEqual(data,{});
});
test('POST accepts only the two exact event shapes and never treats metadata as a decision',async()=>{
  for(const [kind,verified,evidence] of [['message',true,'listener_checked_signature'],['poke',false,'board_attested']]){
    const incoming={...event,kind,verified};
    const {result}=await dispatch(incoming,token,'application/json; charset=utf-8');
    assert.deepEqual(result.workflowData,[[{json:{...incoming,evidence,approved:null}}]]);
    assert.equal((await dispatch({...incoming,verified:!verified})).code,400);
  }
});
test('missing, multiple, weak and wrong tokens fail closed without any workflow data',async()=>{
  for(const v of [null,'','x'.repeat(token.length),token+'x',[token],token+', '+token,'é'.repeat(43)]){
    assert.equal((await dispatch(event,v)).code,403);
  }
  assert.equal((await dispatch(event,'weak','application/json','weak')).code,403);
  assert.equal((await dispatch(event,token,'text/plain')).code,415);
});
test('no payload passthrough, malformed events and injected approvals do not run a workflow',async()=>{
  for(const bad of [null,[],{},[event],...[
    {kind:'approval'},{verified:'true'},{version:2},{sender_prefix:'wrong'},{event_id:'0'.repeat(63)},
    {event_id:'F'.repeat(64)},{text:'yes'},{approved:true},{reply_to:'wrong'},{verified:null}].map(p=>({...event,...p}))]){
    assert.equal((await dispatch(bad)).code,400);
  }
});
