import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const output = 'dist/client/assets';
const pluginOutput = 'integrations/deepseek-harness/dist';
await mkdir(output, { recursive: true });
await mkdir(pluginOutput, { recursive: true });
const shared = { outdir: output, bundle: true, platform: 'browser', target: ['es2022'], metafile: true, minify: true, legalComments: 'eof' };
const browser = await build({ ...shared, entryPoints: { browser: 'src/client/web/bootstrap.mjs', desktop: 'src/client/web/desktop.mjs' }, splitting: true, format: 'esm' });
const xtermDirectory = dirname(require.resolve('@xterm/xterm/package.json'));
const plugin = await build({ ...shared, entryPoints: { dsh: 'integrations/deepseek-harness/client.mjs' }, format: 'iife',
  define: { __LOFIBOT_XTERM_CSS__: JSON.stringify(await readFile(join(xtermDirectory, 'css/xterm.css'), 'utf8')) } });
await copyFile(`${output}/dsh.js`, `${pluginOutput}/dsh.js`);
const files = [];
for (const file of [...Object.keys(browser.metafile.outputs), ...Object.keys(plugin.metafile.outputs)].filter(file => /\.(js|css)$/.test(file)).sort()) {
  files.push({ name: basename(file), sha256: createHash('sha256').update(await readFile(file)).digest('hex') });
}
await writeFile(`${output}/client-assets.json`, JSON.stringify({ version: 1, files }, null, 2) + '\n');
const layoutSource = await readFile('src/client/web/client.mjs', 'utf8');
const layoutNotice = layoutSource.match(/\/\*[\s\S]*?MIT License[\s\S]*?\*\//)?.[0];
if (!layoutNotice) throw new Error('Shared workbench layout license is missing.');
const notices = [layoutNotice, ...await Promise.all(['src/client/web/geist-LICENSE.txt', 'src/client/web/lofi-avatars-LICENSE.txt', join(xtermDirectory, 'LICENSE')].map(file => readFile(file, 'utf8')))];
await writeFile(`${output}/THIRD_PARTY_NOTICES.txt`, notices.join('\n\n'));
await copyFile(`${output}/THIRD_PARTY_NOTICES.txt`, `${pluginOutput}/THIRD_PARTY_NOTICES.txt`);
console.log(`Built ${files.length} shared client assets and the installable Harness adapter.`);
