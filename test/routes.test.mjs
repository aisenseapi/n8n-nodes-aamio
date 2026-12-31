import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { context, desc, node } from './fixtures.mjs';

const require = createRequire(import.meta.url);
const { safeParseWorkflowStructure, NodeHelpers }=require('n8n-workflow');
const dir=resolve(process.env.AAMIO_PACKAGE_DIR || '.');
for(const [file,operation] of Object.entries({
  'board-search':'board','scope-search':'scope','second-opinion':'model','poke-contact':'poke','field-trigger':'trigger'
})) {
  test('n8n accepts inactive, credential-free workflow '+file, async()=>{
    const flow=JSON.parse(readFileSync(resolve(dir,'examples',file+'.json'),'utf8'));
    assert.ok(safeParseWorkflowStructure(flow).success);
    assert.equal(flow.active,false);
    assert.ok(!flow.pinData && !flow.staticData);
    const names=new Set(flow.nodes.map(n=>n.name));
    assert.equal(names.size,flow.nodes.length);
    for(const [from,links] of Object.entries(flow.connections)){
      assert.ok(names.has(from));
      for(const edge of links.main.flat()) assert.ok(names.has(edge.node));
    }
    assert.ok(flow.nodes.every(n=>!n.credentials && !n.webhookId && !n.retryOnFail));
    const action=flow.nodes.find(n=>n.type.startsWith('n8n-nodes-aamio.'));
    if(operation==='trigger') {
      assert.equal(action.type,'n8n-nodes-aamio.aamioTrigger');
      assert.equal(flow.nodes.filter(n=>n.type==='n8n-nodes-base.noOp').length,2);
      return;
    }
    const parameters=action.parameters;
    const d=node.description;
    assert.equal(action.type,desc.type);
    assert.equal(parameters.operation,operation);
    assert.deepEqual(NodeHelpers.getNodeParameters(d.properties,parameters,true,false,action,d),parameters);
    if(operation==='model'||operation==='poke') {
      let network=0;
      const ctx=context({},parameters,()=>{network++});
      ctx.getNode=()=>action;
      await assert.rejects(node.execute.call(ctx),/allow/i);
      assert.equal(network,0);
    }
  });
}
