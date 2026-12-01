import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const sentinel = 'synthetic file outside the workspace\n';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'congelator-build-output-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'workspace');
  for (const path of [
    '.gitignore', '.nvmrc', 'nx.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json',
    'apps/api/package.json', 'apps/api/project.json', 'apps/api/tsconfig.json', 'apps/api/tsconfig.dev.json',
    'apps/web/package.json', 'apps/web/project.json', 'apps/web/index.html', 'apps/web/vite.config.ts',
    'apps/web/src/assets/icon-192.png', 'apps/web/src/assets/icon-512.png',
    'tools/build.mjs', 'tools/check-build-output.mjs',
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(workspace, path), join(root, path));
  }

  for (const pkg of ['.', 'apps/api', 'apps/web']) {
    const manifest = JSON.parse(readFileSync(join(root, pkg, 'package.json'), 'utf8'));
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
      const link = join(root, pkg, 'node_modules', name);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(workspace, pkg, 'node_modules', name), link, 'dir');
    }
  }
  copyFileSync(join(workspace, 'node_modules/.modules.yaml'), join(root, 'node_modules/.modules.yaml'));

  mkdirSync(join(root, 'apps/api/src'));
  mkdirSync(join(root, 'apps/web/src'), { recursive: true });
  writeFileSync(join(root, 'apps/api/src/main.ts'), 'export const fixture = "api build fixture";\n');
  writeFileSync(join(root, 'apps/web/src/main.tsx'), 'document.body.textContent = "web build fixture";\n');

  function node(...args) {
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
        CI: 'true', NX_DAEMON: 'false', NX_NO_CLOUD: 'true',
        NX_SKIP_NX_CACHE: 'false', NX_DISABLE_NX_CACHE: 'false',
        NX_CACHE_DIRECTORY: join(root, '.nx/cache'), NX_WORKSPACE_DATA_DIRECTORY: join(root, '.nx/workspace-data'),
      },
    });
    assert.ifError(result.error);
    return { status: result.status, log: `${result.stdout}\n${result.stderr}` };
  }

  return {
    directory, root, node,
    nx: (...args) => node('node_modules/nx/dist/bin/nx.js', ...args, '--output-style=static'),
  };
}

function blocked({ status, log }, link) {
  assert.equal(status, 1, log);
  assert.ok(log.includes(`"${link}" is a symbolic link`), log);
  assert.match(log, /Move the entry aside/);
  assert.doesNotMatch(log, /\[local cache\]/);
}

function blockedByNx(result, link) {
  blocked(result, link);
  assert.doesNotMatch(result.log, /> node tools\/build\.mjs/);
}

for (const [app, path, parent, artifact] of [
  ['api', 'apps/api/dist', 'apps/api', 'main.js'],
  ['web', 'dist/apps/web', 'dist/apps', 'index.html'],
]) {
  test(`${app} builds guard cleanup and local cache restoration`, async (t) => {
    const { directory, root, node, nx } = fixture(t);
    const output = join(root, path);
    const entry = join(output, artifact);
    const build = (...args) => nx('build', `@congelator/${app}`, ...args);
    const direct = () => node('tools/build.mjs', app);

    await t.test('missing and existing real output directories', () => {
      assert.equal(lstatSync(output, { throwIfNoEntry: false }), undefined);
      const missing = direct();
      assert.equal(missing.status, 0, missing.log);
      assert.ok(lstatSync(entry).isFile());

      const stale = join(output, 'stale.txt');
      writeFileSync(stale, 'old output');
      const first = build();
      assert.equal(first.status, 0, first.log);
      assert.match(first.log, /Cache:\s+0\/1 hit/);
      assert.equal(lstatSync(stale, { throwIfNoEntry: false }), undefined);
      const compiled = readFileSync(entry);
      renameSync(output, join(directory, 'first-build'));
      const replay = build('--excludeTaskDependencies');
      assert.equal(replay.status, 0, replay.log);
      assert.match(replay.log, /\[local cache\]/);
      assert.deepEqual(readFileSync(entry), compiled);
    });

    await t.test('output symlinks block direct builds, cache misses and warm-cache requests', () => {
      const outside = join(directory, 'outside-output');
      mkdirSync(outside);
      writeFileSync(join(outside, artifact), sentinel);
      renameSync(output, join(directory, 'restored-build'));
      symlinkSync(outside, output, 'dir');

      blocked(direct(), path);
      blockedByNx(build('--skip-nx-cache'), path);
      blockedByNx(build('--excludeTaskDependencies'), path);
      assert.ok(lstatSync(output).isSymbolicLink());
      assert.deepEqual(readdirSync(outside), [artifact]);
      assert.equal(readFileSync(join(outside, artifact), 'utf8'), sentinel);
      unlinkSync(output);
    });

    await t.test('links inside the output also block warm-cache requests', () => {
      const outsideFile = join(directory, 'outside-file');
      writeFileSync(outsideFile, sentinel);
      mkdirSync(output);
      symlinkSync(outsideFile, entry, 'file');

      blocked(direct(), `${path}/${artifact}`);
      blockedByNx(build(), `${path}/${artifact}`);
      assert.ok(lstatSync(entry).isSymbolicLink());
      assert.equal(readFileSync(outsideFile, 'utf8'), sentinel);
    });

    await t.test('symlinked parents leave external files untouched', () => {
      const outside = join(directory, 'outside-parent');
      const outsideOutput = join(outside, basename(path));
      mkdirSync(outsideOutput, { recursive: true });
      writeFileSync(join(outsideOutput, artifact), sentinel);
      renameSync(join(root, parent), join(directory, 'original-parent'));
      symlinkSync(outside, join(root, parent), 'dir');

      blocked(direct(), parent);
      if (app === 'web') {
        blockedByNx(build('--excludeTaskDependencies'), parent);
      }
      assert.ok(lstatSync(join(root, parent)).isSymbolicLink());
      assert.deepEqual(readdirSync(outsideOutput), [artifact]);
      assert.equal(readFileSync(join(outsideOutput, artifact), 'utf8'), sentinel);
    });
  });
}

test('API development compile rejects a linked output directory', (t) => {
  const { directory, root, nx } = fixture(t);
  const outside = join(directory, 'outside-dev');
  const path = 'apps/api/dist-dev';
  mkdirSync(outside);
  writeFileSync(join(outside, 'main.js'), sentinel);
  symlinkSync(outside, join(root, path), 'dir');

  blocked(nx('build-dev', '@congelator/api'), path);
  assert.ok(lstatSync(join(root, path)).isSymbolicLink());
  assert.deepEqual(readdirSync(outside), ['main.js']);
  assert.equal(readFileSync(join(outside, 'main.js'), 'utf8'), sentinel);
});
