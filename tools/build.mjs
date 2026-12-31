import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

// The published JS must be self-contained except for n8n and native crypto.
// Keep the output readable for verification. Never run code from a remote URL.
const out = 'dist/nodes/Aamio';
await mkdir(out, { recursive: true });
const { metafile } = await build({
  entryPoints: ['nodes/Aamio/Aamio.node.ts', 'nodes/Aamio/AamioTrigger.node.ts',
    'credentials/AamioApi.credentials.ts', 'credentials/AamioTriggerApi.credentials.ts',
    'credentials/AamioScopeApi.credentials.ts'],
  platform: 'node',
  target: 'node22',
  outdir: 'dist',
  format: 'cjs',
  bundle: true,
  metafile: true,
  external: ['n8n-workflow'],
  legalComments: 'inline',
  banner: { js: '// AI SENSE AS. Includes aamio (MIT) and TweetNaCl.js (public domain). See LICENSE and LICENSE-TWEETNACL.' },
});
for (const output of Object.values(metafile.outputs)) {
  for (const dep of output.imports) {
    if (!['n8n-workflow', 'crypto', 'node:crypto'].includes(dep.path)) throw Error('Unexpected import ' + dep.path);
  }
}
for (const folder of ['nodes/Aamio', 'credentials']) {
  for (const name of ['aamio.light.svg', 'aamio.dark.svg']) {
    await copyFile(folder + '/' + name, 'dist/' + folder + '/' + name);
  }
}
await copyFile('nodes/Aamio/Aamio.node.json', out + '/Aamio.node.json');
await copyFile('nodes/Aamio/AamioTrigger.node.json', out + '/AamioTrigger.node.json');
