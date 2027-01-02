import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

// The templates in companion/actions are for the local service aamio-automation, and are not in the npm package.
const runtime = createRequire(import.meta.url)('n8n-workflow');
const folder = fileURLToPath(new URL('../companion/actions/', import.meta.url));
const names = ['send', 'receive', 'send-auto', 'receive-auto', 'send-custom', 'receive-custom', 'local-actions'].map(name => name + '.json');

test('the file templates are what their source writes', () => {
  assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.json')).sort(), [...names].sort());
  const copy = mkdtempSync(join(tmpdir(), 'aamio-templates-'));
  try {
    for (const name of ['build-examples.cjs', 'validate.cjs']) copyFileSync(join(folder, name), join(copy, name));
    execFileSync(process.execPath, [join(copy, 'build-examples.cjs')]);
    for (const name of names) assert.equal(readFileSync(join(folder, name), 'utf8'), readFileSync(join(copy, name), 'utf8'), name);
  } finally {
    rmSync(copy, { recursive: true });
  }
});

test('a file template starts nothing by itself and goes on after a fresh receipt alone', () => {
  let steps = 0;
  for (const name of names) {
    const flow = JSON.parse(readFileSync(join(folder, name), 'utf8'));
    assert.ok(runtime.safeParseWorkflowStructure(flow).success, name);
    assert.equal(flow.active, false);
    assert.equal(new Set(flow.nodes.map(node => node.id)).size, flow.nodes.length);
    assert.ok(flow.nodes.every(node => !node.credentials));
    const nodes = new Map(flow.nodes.map(node => [node.name, node]));
    assert.equal(nodes.size, flow.nodes.length);
    assert.equal(flow.connections['Manual check'], undefined);
    for (const http of flow.nodes.filter(node => node.type === 'n8n-nodes-base.httpRequest')) {
      const { parameters } = http;
      const request = JSON.parse(parameters.jsonBody);
      assert.equal(parameters.url, 'http://127.0.0.1:8734/v1/actions');
      assert.equal(http.retryOnFail, false);
      assert.equal(parameters.options.redirect.redirect.followRedirects, false);
      assert.equal(parameters.options.timeout, request.mode ? 420000 : 240000);
      assert.equal(name === 'local-actions.json' ? undefined : name.split('.')[0].split('-')[1], request.mode);
      const [[next, ...others]] = flow.connections[http.name].main;
      assert.equal(others.length, 0);
      const check = answer => runInNewContext('(function(){' + nodes.get(next.node).parameters.jsCode + '})()', { $json: answer }, { timeout: 1500 }).json;
      const sending = request.action === 'send';
      const route = { auto: 'aisense', custom: 'folder' }[request.mode];
      const fresh = { ...request, ok: true, status: sending ? 'peer_saved' : 'saved_local', replayed: false,
        ...(request.mode ? { route, cleanup: !sending ? 'sender' : request.mode === 'auto' ? 'deleted' : 'manual' } : {}) };
      assert.equal(check(fresh).usable, true, name);
      assert.equal(check(fresh).approved, null);
      const failed = { action: request.action, ok: false, status: 'unknown' };
      for (const [answer, status] of [[{ ...fresh, replayed: true }, 'replayed'], [failed, 'unknown'], [{ ...failed, status: 'refused' }, 'refused'],
        [{ ...fresh, slot: 'field-009' }, 'invalid'], [{ ...fresh, status: sending ? 'saved_local' : 'peer_saved' }, 'invalid'], [{ ...fresh, more: 1 }, 'invalid'],
        [{ ...fresh, action: sending ? 'receive' : 'send' }, 'invalid'], [{ ...fresh, mode: request.mode === 'auto' ? 'custom' : 'auto' }, 'invalid'],
        [{ ...fresh, replayed: undefined }, 'invalid'], ['peer_saved', 'invalid'], [null, 'invalid']]) {
        assert.deepEqual({ ...check(answer) }, { usable: false, approved: null, status }, name + ' ' + JSON.stringify(answer));
      }
      steps++;
    }
  }
  assert.equal(steps, 8);
});
