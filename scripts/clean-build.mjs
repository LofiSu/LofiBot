import { rm } from 'node:fs/promises';
for (const directory of ['dist', 'integrations/deepseek-harness/dist']) await rm(new URL('../' + directory, import.meta.url), { recursive: true, force: true });
