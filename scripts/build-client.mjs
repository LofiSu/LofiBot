import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';

await mkdir('dist/client', { recursive: true });
await build({
  entryPoints: { desktop: 'src/client/web/desktop.mjs', dsh: 'integrations/deepseek-harness/client.mjs' },
  outdir: 'dist/client', bundle: true, splitting: true, format: 'esm', platform: 'browser',
  target: ['es2022'], sourcemap: true, legalComments: 'eof',
});
