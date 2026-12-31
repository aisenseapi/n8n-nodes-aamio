// Check the actual npm tarball, including any files added only at pack time.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const pkg=JSON.parse(readFileSync('package.json','utf8'));
assert.equal(pkg.name,'n8n-nodes-aamio');
assert.match(pkg.version,/^\d+\.\d+\.\d+$/);
assert.equal(pkg.repository.url,'git+https://github.com/aisenseapi/n8n-nodes-aamio.git');
assert.equal(pkg.license,'MIT');
assert.equal(pkg.n8n.strict,true);
assert.ok(pkg.keywords.includes('n8n-community-node-package'));
assert.deepEqual(pkg.peerDependencies,{'n8n-workflow':'*'});
for(const key of ['dependencies','optionalDependencies','bundledDependencies','bundleDependencies']) {
  assert.equal(pkg[key],undefined);
}
for(const key of ['preinstall','postinstall','install','prepare','prepack','prepublish','prepublishOnly']) {
  assert.equal(pkg.scripts[key],undefined);
}
const file=pkg.name+'-'+pkg.version+'.tgz';
const list=execFileSync('tar',['-tzf',file],{encoding:'utf8'}).trim().split(/\r?\n/);
const expected=[
  'package.json','README.md','LICENSE','LICENSE-TWEETNACL',
  'examples/ask-and-wait.json','examples/encrypted-alert.json','examples/preview-channel.json','examples/preview-tool.json',
  'examples/field-trigger.json','examples/second-opinion.json','examples/board-search.json','examples/scope-search.json','examples/poke-contact.json',
  'dist/credentials/AamioApi.credentials.js','dist/nodes/Aamio/Aamio.node.js',
  'dist/credentials/AamioScopeApi.credentials.js','dist/credentials/AamioTriggerApi.credentials.js',
  'dist/nodes/Aamio/AamioTrigger.node.js','dist/nodes/Aamio/AamioTrigger.node.json',
  'dist/nodes/Aamio/Aamio.node.json',
  ...['dist/credentials','dist/nodes/Aamio'].flatMap(dir=>
    ['light','dark'].map(mode=>dir+'/aamio.'+mode+'.svg')),
];
assert.deepEqual(list.sort(),expected.map(path=>'package/'+path).sort());
for(const path of expected) {
  const actual=execFileSync('tar',['-xOzf',file,'package/'+path]);
  assert.ok(actual.equals(readFileSync(path)),'Unexpected package content in '+path);
  if(path.endsWith('.js')) {
    const js=actual.toString('utf8');
    assert.doesNotMatch(js,/(?:[a-z]:[\\/](?:Users|Dropbox|tmp)[\\/]|\/(?:home|Users|private\/tmp|tmp)\/|^\/\/\s+(?:\.\.[\\/])+|[\\/]AppData[\\/]|[\\/]Dropbox[\\/])/im,
      'Private build path or out-of-tree source in '+path);
    assert.doesNotMatch(js,/sourceMappingURL=|process\.env\b|require\(["'](?:node:)?(?:fs|child_process|net|http|https)["']\)/,'Unexpected runtime access in '+path);
  }
  if(path.startsWith('examples/')) {
    const flow=JSON.parse(actual);
    assert.equal(flow.active,false);
    assert.ok(!flow.pinData && !flow.staticData);
    assert.ok(flow.nodes.every(node=>!node.credentials && !node.webhookId && !node.parameters.pokeConsent && !node.parameters.modelConsent));
  }
}
const sha=createHash('sha256').update(readFileSync(file)).digest('hex');
console.log(expected.length+' files match. SHA-256 '+sha);
