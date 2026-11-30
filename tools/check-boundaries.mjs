import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import ts from 'typescript';

const root = new URL('../', import.meta.url);
const eslint = new ESLint({ cwd: fileURLToPath(root) });
const nxBoundary = ['@nx/enforce-module-boundaries', 'noRelativeOrAbsoluteImportsAcrossLibraries'];
const inlineRestriction = ['no-restricted-syntax', 'restrictedSyntax'];

async function check(label, filePath, code, expected) {
  const [result] = await eslint.lintText(code, { filePath });
  const diagnostics = result.messages.map(({ ruleId, messageId }) => [ruleId, messageId]);
  assert.deepEqual(diagnostics, expected, label);
  console.log(`${label}: ${diagnostics.length ? diagnostics[0].join(' / ') : 'allowed'}`);
}

for (const [direction, source, remoteImport, remotePath, remote, localImport, local] of [
  ['web to API', 'apps/web/src/main.tsx', '../../api/src/app.service.js', 'apps/api/src/app.service.ts', 'AppService', './app.js', 'App'],
  ['API to web', 'apps/api/src/app.controller.ts', '../../web/src/app.js', 'apps/web/src/app.tsx', 'App', './app.service.js', 'AppService'],
]) {
  const from = fileURLToPath(new URL(source, root));
  const { resolvedModule } = ts.resolveModuleName(remoteImport, from, {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  }, ts.sys);
  assert.equal(resolvedModule?.resolvedFileName, fileURLToPath(new URL(remotePath, root)));

  await check(`${direction} value import`, source,
    `import { ${remote} } from '${remoteImport}'; export const value = ${remote};`, [nxBoundary]);
  await check(`${direction} explicit type import`, source,
    `import type { ${remote} } from '${remoteImport}'; export type Value = typeof ${remote};`, [nxBoundary]);
  await check(`${direction} inline import type`, source,
    `export type Value = typeof import('${remoteImport}').${remote};`, [inlineRestriction]);
  await check(`${direction} same-project value and type imports`, source,
    `import { ${local} } from '${localImport}'; import type { ${local} as Local } from '${localImport}'; export const value: typeof Local = ${local};`, []);
}

await check('API test local inline type query', 'apps/api/test/app.test.ts',
  "export type Value = typeof import('../src/app.service.js').AppService;", []);
await check('API test cross-platform inline import type', 'apps/api/test/app.test.ts',
  "export type Value = typeof import('../src/../../web/src/app.js').App;", [inlineRestriction]);
