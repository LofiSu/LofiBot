import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';

const output = 'dist/client/assets';
await mkdir(output, { recursive: true });
const result = await build({
  entryPoints: { browser: 'src/client/web/bootstrap.mjs', desktop: 'src/client/web/desktop.mjs', dsh: 'integrations/deepseek-harness/client.mjs' },
  outdir: output, bundle: true, splitting: true, format: 'esm', platform: 'browser',
  target: ['es2022'], metafile: true, minify: true, legalComments: 'eof',
});
const files = [];
for (const file of Object.keys(result.metafile.outputs).filter(file => /\.(js|css)$/.test(file)).sort()) {
  files.push({ name: basename(file), sha256: createHash('sha256').update(await readFile(file)).digest('hex') });
}
await writeFile(`${output}/client-assets.json`, JSON.stringify({ version: 1, files }, null, 2) + '\n');
console.log(`Built ${files.length} shared client assets.`);
