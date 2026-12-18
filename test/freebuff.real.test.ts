import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { formatReport } from '../src/report.js';
import { TaskStore } from '../src/store.js';
import { TaskManager } from '../src/tasks.js';
import { tmpDir } from './helpers.js';

/**
 * Bout en bout avec le VRAI binaire Freebuff (aucune simulation). Consomme des tours de ta
 * session Freebuff : ne s'exécute que sur demande explicite.
 *   MAESTRO_E2E_FREEBUFF=1 npx vitest run test/freebuff.real.test.ts
 * Pré-requis : Freebuff installé et connecté (maestro freebuff status), gcc dans le PATH.
 */
const enabled = process.env.MAESTRO_E2E_FREEBUFF === '1';

describe.skipIf(!enabled)('Freebuff réel', () => {
  it('hello.c : brief multi-lignes, vérification, puis task_continue (--continue)', async () => {
    const cfg = loadConfig();
    cfg.home = tmpDir('maestro-real-home');
    cfg.defaultProvider = 'freebuff';
    cfg.dashboard.enabled = false;
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fbreal-'));
    const manager = new TaskManager(cfg, new TaskStore(cfg.home));

    const t = manager.start({
      task: 'Crée hello.c : un programme C qui affiche exactement "Hello, world!" suivi d\'un saut de ligne.\nCompile-le avec gcc en un exécutable nommé hello, puis exécute-le.\nNe crée aucun autre fichier source.',
      workspace: ws,
      verify: 'gcc hello.c -o hello && ./hello | grep -qx "Hello, world!"',
    });
    const done = await manager.wait(t.id, 10 * 60_000);
    process.stdout.write(`\n${formatReport(done)}\n`);
    expect(done.status).toBe('done');
    expect(done.files.some((f) => f.path === 'hello.c' && f.status === 'created')).toBe(true);
    expect(done.freebuff?.turns).toBeGreaterThanOrEqual(1);
    expect(done.freebuff?.chatId).toBeTruthy();
    expect(fs.readFileSync(path.join(ws, 'hello.c'), 'utf8')).toContain('Hello, world!');

    const c = manager.continue(t.id, 'Ajoute README.txt : une seule ligne qui explique comment compiler hello.c.', { verify: 'test -s README.txt' });
    const done2 = await manager.wait(c.id, 10 * 60_000);
    process.stdout.write(`\n${formatReport(done2)}\n`);
    expect(done2.status).toBe('done');
    expect(done2.freebuff?.chatId).toBe(done.freebuff?.chatId);
    expect(fs.existsSync(path.join(ws, 'README.txt'))).toBe(true);
    const lat = done2.freebuff!.latenciesMs;
    process.stdout.write(`Latences par tour : ${lat.map((ms) => `${(ms / 1000).toFixed(1)}s`).join(', ')}\n`);
  }, 25 * 60_000);
});
