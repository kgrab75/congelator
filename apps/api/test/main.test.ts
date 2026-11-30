import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('starts the compiled API entry point with native Node', async () => {
  const entry = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    cwd: new URL('../../../', import.meta.url),
    env: { CONGELATOR_API_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8_000,
    killSignal: 'SIGKILL',
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });

  try {
    const url = await new Promise<string>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        reject(new Error(`The API exited before reporting its address (${code ?? signal}). ${stderr}`));
      });
      lines.on('line', (line) => {
        const match = /^Congelator API listening at (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
        if (match) {
          resolve(match[1]);
        }
      });
    });
    const response = await fetch(`${url}/api`, { signal: AbortSignal.timeout(3_000) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ service: 'congelator' });
  } finally {
    child.kill('SIGKILL');
    await closed;
    lines.close();
  }
}, 12_000);
