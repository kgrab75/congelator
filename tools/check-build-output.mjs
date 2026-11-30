import { lstatSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const outputs = new Map([
  ['api', 'apps/api/dist'],
  ['api-dev', 'apps/api/dist-dev'],
  ['web', 'dist/apps/web'],
]);

function unsafeOutput(output, entry, reason) {
  throw new Error(`Unsafe build output "${output}": "${relative(workspace, entry)}" ${reason}. Move the entry aside, then retry with real directories.`);
}

function checkContents(directory, output) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      unsafeOutput(output, path, 'is a symbolic link');
    }
    if (entry.isDirectory()) {
      checkContents(path, output);
    }
  }
}

export function checkBuildOutput(name) {
  const output = outputs.get(name);
  if (!output) {
    throw new Error('Specify the api, api-dev, or web build output.');
  }

  let path = workspace;
  for (const part of output.split('/')) {
    path = join(path, part);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) {
      return join(workspace, output);
    }
    if (entry.isSymbolicLink()) {
      unsafeOutput(output, path, 'is a symbolic link');
    }
    if (!entry.isDirectory()) {
      unsafeOutput(output, path, 'is not a directory');
    }
  }
  checkContents(path, output);
  return path;
}

export function preTasksExecution() {
  // Nx can restore outputs without executing the build command.
  checkBuildOutput('api');
  checkBuildOutput('web');
}

if (import.meta.main) {
  checkBuildOutput(process.argv[2]);
}
