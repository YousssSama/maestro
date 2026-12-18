import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { TaskStore } from '../src/store.js';
import { startMockProvider, tmpDir } from './helpers.js';

it('deux processus Maestro coordonnent des racines imbriquées et confirment une annulation par le code 3', async () => {
  const mock = await startMockProvider(() => ({ delayMs: 1800, content: 'ok' }));
  const home = tmpDir('multi-home');
  const ws = tmpDir('multi-project');
  const sub = path.join(ws, 'app');
  fs.mkdirSync(sub);
  const store = new TaskStore(home);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (dir: string) => new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'run', 'Projet', '-w', dir], {
      env: { ...process.env, MAESTRO_HOME: home, MAESTRO_DEFAULT_PROVIDER: 'custom',
        MAESTRO_PROVIDER: 'custom', MAESTRO_BASE_URL: mock.url, MAESTRO_API_KEY: 'test-key' },
      stdio: 'ignore', windowsHide: true,
    });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  const waitFor = async (condition: () => boolean) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(condition()).toBe(true);
  };
  try {
    const parent = run(ws);
    await waitFor(() => mock.requests.length === 1);
    const nested = run(sub);
    await waitFor(() => store.list().length === 2);
    const tasks = store.list();
    expect(tasks.find((t) => t.workspace === sub)?.status).toBe('queued');
    store.requestCancel(tasks.find((t) => t.workspace === ws)!.id);
    expect(await Promise.all([parent, nested])).toEqual([3, 0]);
    const [a, b] = [ws, sub].map((dir) => store.list().find((t) => t.workspace === dir)!);
    expect(Date.parse(b!.startedAt!)).toBeGreaterThanOrEqual(Date.parse(a!.endedAt!));
  } finally { await mock.close(); }
}, 30_000);
