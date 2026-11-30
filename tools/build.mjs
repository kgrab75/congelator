import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkBuildOutput } from './check-build-output.mjs';

const app = process.argv[2];
if (app !== 'api' && app !== 'web') {
  throw new Error('Specify api or web.');
}

const cwd = new URL(`../apps/${app}/`, import.meta.url);
const output = checkBuildOutput(app);
const args = app === 'api'
  ? [fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-p', 'tsconfig.json', '--outDir', output]
  : [fileURLToPath(new URL('node_modules/vite/bin/vite.js', cwd)), 'build', '--config', 'vite.config.ts', '--mode', 'production', '--outDir', output];

if (app === 'api') {
  rmSync(output, { recursive: true, force: true });
}

// Keep local shell and dotenv settings out of the cacheable toolchain.
const result = spawnSync(process.execPath, args, {
  cwd,
  env: { NODE_ENV: 'production' },
  stdio: 'inherit',
});
if (result.error) {
  throw result.error;
}
process.exitCode = result.status ?? 1;
