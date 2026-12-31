import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { context, testService, loadFromCore } from './fixtures.mjs';
import { generateSender } from '../tools/sender.mjs';

const require = createRequire(import.meta.url);
const runtime = require('n8n-workflow');
runtime.Expression.registerLegacyEvaluator(createRequire(require.resolve('n8n-workflow'))('@n8n/tournament').Tournament);
const dir = resolve(process.env.AAMIO_PACKAGE_DIR || '.');
const pkg = JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
const {nodeType,credential} = await loadFromCore(dir);
const type = pkg.name + '.' + nodeType.description.name;

test('node and credentials show the same aamio mark in light and dark mode', () => {
  assert.equal(nodeType.description.displayName, 'aamio');
  assert.equal(credential.displayName, 'Aamio API');
  const icon = (folder, mode) => readFileSync(join(dir, 'dist', folder, 'aamio.' + mode + '.svg'), 'utf8');
  for (const [mode, colour] of [['light', '#2F2932'], ['dark', '#EBEBEC']]) {
    const name = 'aamio.' + mode + '.svg';
    assert.ok(nodeType.description.iconUrl[mode].replaceAll('\\','/').endsWith('/nodes/Aamio/' + name));
    assert.ok(credential.iconUrl[mode].replaceAll('\\','/').endsWith('/credentials/' + name));
    const svg = icon('nodes/Aamio', mode);
    assert.equal(icon('credentials', mode), svg);
    assert.ok(svg.includes('fill="' + colour + '"'));
    assert.ok(!/<(?:image|script|foreignObject)\b|href=/i.test(svg));
  }
  assert.equal(icon('nodes/Aamio', 'light').replace('#2F2932', '#EBEBEC'), icon('nodes/Aamio', 'dark'));
});

function example(name) {
  const data = JSON.parse(readFileSync(join(dir,'examples',name+'.json'),'utf8'));
  assert.ok(runtime.safeParseWorkflowStructure(data).success);
  assert.equal(data.active,false);
  assert.ok(!data.pinData && !data.staticData);
  assert.equal(new Set(data.nodes.map(n=>n.id)).size,data.nodes.length);
  const nodes = new Map(data.nodes.map(n=>[n.name,n]));
  const edges = n => data.connections[n.name]?.main.map(([v])=>nodes.get(v.node)) || [];
  const start=data.nodes.find(n=>n.type==='n8n-nodes-base.manualTrigger');
  const [action]=edges(start);
  assert.equal(action.type,type);
  assert.equal(action.typeVersion,nodeType.description.version);
  assert.ok(data.nodes.every(n=>!n.credentials && !n.webhookId));
  assert.deepEqual(action.parameters.options,{});
  return {data,action,edges};
}

async function execute(action,answer) {
  const f = await testService();
  await f.peer.presence.publish({w:f.recipient.w});
  f.control.before=async r=>{
    if(r.url.includes('/wait/')) await f.reply(tag=>({text:tag+' '+answer}));
  };
  const [[out]]=await nodeType.execute.call(context(f.creds,action.parameters,f.http));
  assert.ok((await f.question()).text.startsWith(action.parameters.message));
  assert.equal(f.service.threads.size,1);
  return out.json;
}

test('the editor shows each operation name instead of its internal value',()=>{
  const options=nodeType.description.properties.filter(p=>p.name==='operation').flatMap(p=>p.options);
  assert.equal(options.length,9);
  const types={
    getByNameAndVersion(){return nodeType},
    getByName(){return nodeType},
    getKnownTypes(){return {[type]:nodeType}},
  };
  for(const {value,name} of options) {
    const {action}=example('encrypted-alert');
    action.parameters.operation=value;
    const workflow=new runtime.Workflow({name:'Subtitle',nodes:[action],connections:{},nodeTypes:types});
    const input=[{json:{}}];
    const history={resultData:{runData:{}},executionData:{contextData:{},nodeExecutionStack:[]}};
    const current={node:action,source:{main:[]},data:{main:[input]}};
    const label=workflow.expression.getParameterValue(nodeType.description.subtitle,history,0,0,action.name,input,'manual',{},current);
    assert.equal(label,name);
  }
});

test('manual alert example loads in n8n and sends a sealed alert locally',async()=>{
  const {action,edges}=example('encrypted-alert');
  assert.equal(action.parameters.operation,'send');
  assert.equal(edges(action).length,0);
  assert.equal((await execute(action)).status,'sent');
});

test('manual question example uses the n8n expression engine and only routes verified YES to approval',async()=>{
  const {data,action,edges}=example('ask-and-wait');
  const instructions=data.nodes.find(n=>n.type==='n8n-nodes-base.stickyNote').parameters.content;
  assert.doesNotMatch(instructions,/\b\d+\s+seconds\b/i);
  assert.match(instructions,/deadline in the question/i);
  assert.equal(action.parameters.operation,'ask');
  assert.equal(action.parameters.replyType,'decision');
  const [gate]=edges(action);
  assert.equal(gate.type,'n8n-nodes-base.if');
  const ends=edges(gate);
  assert.deepEqual(ends.map(n=>n.name),['Approved for a stock check','No approval']);
  assert.ok(ends.every(n=>n.type==='n8n-nodes-base.noOp' && edges(n).length===0));
  const [condition]=gate.parameters.conditions.conditions;
  assert.deepEqual(condition.operator,{type:'boolean',operation:'true',singleValue:true});
  // Only the expression is evaluated. No n8n server or base nodes run in this harness.
  const types = {
    getByNameAndVersion(name){return name===type ? nodeType : {description:{name,properties:[]}}},
    getByName(name){return this.getByNameAndVersion(name)},
    getKnownTypes(){return {}},
  };
  const workflow=new runtime.Workflow({...structuredClone(data),nodeTypes:types});
  const evaluate=json=>{
    const input=[{json}];
    const history={resultData:{runData:{}},executionData:{contextData:{},nodeExecutionStack:[]}};
    const current={node:gate,source:{main:[]},data:{main:[input]}};
    return workflow.expression.getParameterValue(condition.leftValue,history,0,0,gate.name,input,'manual',{},current);
  };
  const yes=await execute(action,'YES');
  assert.equal(evaluate(yes),true);
  for(const other of [await execute(action,'NO'),{...yes,replyVerified:false},{...yes,approved:'true'},
    {...yes,approved:null},{...yes,status:'timeout'},{status:'error'},{}]) assert.equal(evaluate(other),false);
  // The steps after this one are real, so practice must always take the lower path.
  assert.match(instructions,/PRACTICE/);
  for(const replyType of ['decision','text']){
    const [[out]]=await nodeType.execute.call(context({connectSecret:'PRACTICE'},{...action.parameters,replyType},()=>{throw Error('Nothing may be sent.');}));
    assert.equal(out.json.status,'practice');
    assert.equal(evaluate(out.json),false);
  }
});

test('the local sender helper and Check Identity agree without sending any data', async()=>{
  const f=await testService();
  const {seed,publicKey}=generateSender();
  try {
    const creds={...f.creds,privateKey:seed.toString('hex')};
    const [[out]]=await nodeType.execute.call(context(creds,{operation:'identity'},f.http));
    assert.equal(out.json.senderPublicKey,publicKey);
    assert.equal(f.requests.length,0);
  } finally { seed.fill(0); }
});

test('the offline key helper refuses pipes and build logs',()=>{
  const res=spawnSync(process.execPath,['tools/new-identity.mjs'],{encoding:'utf8'});
  assert.equal(res.status,1);
  assert.equal(res.stdout,'');
  assert.match(res.stderr,/private interactive terminal/);
});
