import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startDashboard } from '../src/dashboard.js';
import { formatReport } from '../src/report.js';
import { TaskStore } from '../src/store.js';
import { TaskManager } from '../src/tasks.js';
import { lastUser, makeConfig, startMockProvider, tmpDir, type Brain } from './helpers.js';

/** Pilotage d'une tâche active (worker API) : consigne au prochain appel, pause, demandes sans effet, routes du tableau. */

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function env(brain: Brain) {
  const mock = await startMockProvider(brain);
  closers.push(mock.close);
  const home = tmpDir('ctl-home');
  const ws = tmpDir('ctl-proj');
  const store = new TaskStore(home);
  const manager = new TaskManager(makeConfig(home, mock.url), store, 'mcp');
  return { mock, ws, store, manager };
}

const finish = (status = 'done') => ({ tool_calls: [{ name: 'finish', args: { status, summary: 'Fini.' } }] });
const write = (file: string, content: string) => ({ tool_calls: [{ name: 'write_file', args: { path: file, content } }] });

/** Attend qu'une requête soit en cours chez le faux fournisseur (l'appel au modèle est alors « pendant le travail »). */
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('délai dépassé');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('pilotage pendant le travail (worker API)', () => {
  it('transmet une consigne au prochain appel au modèle, attribuée à son auteur', async () => {
    const { mock, ws, store, manager } = await env((req, i) => (i === 0 ? { ...write('a.txt', 'A'), delayMs: 600 } : finish()));
    const t = manager.start({ task: 'écris a.txt', workspace: ws });
    await until(() => mock.requests.length === 1);
    manager.steer(t.id, 'Ajoute aussi b.txt', 'dashboard');
    expect(store.pendingControls(t.id)).toMatchObject([{ kind: 'message', actor: 'dashboard', text: 'Ajoute aussi b.txt' }]);
    const final = await manager.wait(t.id, 10_000);
    expect(final.status).toBe('done');
    expect(lastUser(mock.requests[1]!)).toMatch(/New instruction from the user[\s\S]*Ajoute aussi b\.txt/);
    const ev = store.events(t.id);
    expect(ev.find((e) => e.type === 'control' && e.action === 'message')).toMatchObject({ actor: 'dashboard', message: 'Ajoute aussi b.txt' });
    expect(ev.find((e) => e.type === 'control' && e.action === 'delivered')).toMatchObject({ actor: 'maestro', count: 1 });
    expect(store.pendingControls(t.id)).toEqual([]);
  });

  it('relance le worker avant la vérification quand une consigne arrive pendant son dernier appel', async () => {
    const { mock, ws, store, manager } = await env((req, i) => (i === 0 ? { ...finish(), delayMs: 600 } : finish()));
    const t = manager.start({ task: 'tâche', workspace: ws, verify: 'node -v' });
    await until(() => mock.requests.length === 1);
    manager.continue(t.id, 'Vérifie aussi le cas vide');
    const final = await manager.wait(t.id, 10_000);
    expect(final.status).toBe('done');
    expect(mock.requests).toHaveLength(2);
    expect(lastUser(mock.requests[1]!)).toMatch(/from the orchestrator[\s\S]*cas vide/);
    const types = store.events(t.id).map((e) => (e.type === 'control' ? 'control:' + e.action : e.type));
    expect(types.indexOf('control:delivered')).toBeLessThan(types.indexOf('verify_start'));
  });

  it('met en pause avant le prochain appel, puis reprend au même point', async () => {
    const { mock, ws, store, manager } = await env((req, i) => (i === 0 ? { ...write('a.txt', 'A'), delayMs: 600 } : finish()));
    const t = manager.start({ task: 'écris a.txt', workspace: ws });
    await until(() => mock.requests.length === 1);
    manager.pause(t.id, 'dashboard');
    manager.pause(t.id, 'dashboard'); // idempotent
    expect(store.pendingControls(t.id).filter((c) => c.kind === 'pause')).toHaveLength(1);
    const paused = await manager.wait(t.id, 10_000);
    expect(paused.status).toBe('paused');
    expect(paused.apiPhase).toBe('checkpoint');
    expect(mock.requests).toHaveLength(1);
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('A');
    expect(formatReport(paused)).toMatch(/EN PAUSE[\s\S]*accord/);
    expect(() => manager.pause(t.id)).toThrow(/plus en cours/);
    expect(() => manager.steer(t.id, 'x')).toThrow(/plus en cours/);
    const done = await manager.wait(manager.resume(t.id, 'dashboard').id, 10_000);
    expect(done.status).toBe('done');
    expect(mock.requests).toHaveLength(2);
    expect(store.events(t.id).find((e) => e.type === 'resumed')).toMatchObject({ actor: 'dashboard' });
  });

  it('signale une consigne restée sans effet, sans la rejouer à la relance suivante', async () => {
    const { mock, ws, store, manager } = await env((req, i) => (i === 0 ? { ...finish('blocked'), delayMs: 600 } : finish()));
    const t = manager.start({ task: 'tâche', workspace: ws });
    await until(() => mock.requests.length === 1);
    manager.steer(t.id, 'Consigne tardive', 'cli');
    const blocked = await manager.wait(t.id, 10_000);
    expect(blocked.status).toBe('blocked');
    expect(store.events(t.id).find((e) => e.type === 'control' && e.action === 'dropped'))
      .toMatchObject({ request: 'message', requestedBy: 'cli', message: 'Consigne tardive' });
    expect(store.pendingControls(t.id)).toEqual([]);
    await manager.wait(manager.continue(t.id, 'Reprends').id, 10_000);
    expect(lastUser(mock.requests[1]!)).not.toMatch(/Consigne tardive/);
  });

  it('refuse les réglages de relance et les consignes invalides pendant le travail', async () => {
    const { mock, ws, store, manager } = await env((req, i) => (i === 0 ? { ...finish(), delayMs: 600 } : finish()));
    const t = manager.start({ task: 'tâche', workspace: ws });
    await until(() => mock.requests.length === 1);
    expect(() => manager.continue(t.id, 'x', { reasoning: 'max' })).toThrow(/prochaine relance/);
    expect(() => manager.steer(t.id, '   ')).toThrow(/vide/);
    expect(() => manager.steer(t.id, 'x'.repeat(4001))).toThrow(/trop longue/);
    for (let i = 0; i < 10; i++) manager.steer(t.id, 'consigne ' + i);
    expect(() => manager.steer(t.id, 'une de trop')).toThrow(/Trop de consignes/);
    await manager.wait(t.id, 10_000);
    expect(lastUser(mock.requests[1]!)).toMatch(/consigne 0[\s\S]*consigne 9/);
    expect(() => manager.continue(t.id, 'x', { model: 'deepseek/deepseek-v4-flash' })).toThrow(/Freebuff/);
    expect(store.pendingControls(t.id)).toEqual([]);
  });

  it('tableau de bord : pause et consigne sur une tâche active, restauration sans forçage', async () => {
    const { mock, ws, store, manager } = await env((req, i) => (i === 0 ? { ...write('a.txt', 'nouveau'), delayMs: 700 } : finish()));
    fs.writeFileSync(path.join(ws, 'a.txt'), 'ancien');
    const t = manager.start({ task: 'modifie a.txt', workspace: ws });
    const port = 48700 + Math.floor(Math.random() * 500);
    const url = await startDashboard({ cfg: manager.cfg, manager, store, port, quiet: true });
    const base = url + '/api/tasks/' + t.id;
    const post = (name: string, body: Record<string, unknown> = {}, headers: Record<string, string> = { 'x-maestro': '1' }) =>
      fetch(base + '/' + name, { method: 'POST', headers, body: JSON.stringify(body) });
    await until(() => mock.requests.length === 1);
    expect((await post('steer', { message: 'Garde le format' }, {})).status).toBe(403);
    expect((await post('steer', { message: ' ' })).status).toBe(400);
    expect((await post('steer', { message: 'Garde le format' })).status).toBe(202);
    expect((await post('pause')).status).toBe(202);
    const detail = await (await fetch(base)).json() as { controls: Array<{ kind: string; actor: string; text?: string }> };
    expect(detail.controls).toMatchObject([{ kind: 'message', actor: 'dashboard', text: 'Garde le format' }, { kind: 'pause', actor: 'dashboard' }]);
    const paused = await manager.wait(t.id, 10_000);
    expect(paused.status).toBe('paused');
    expect(lastUser(mock.requests.at(-1)!)).not.toMatch(/Garde le format/); // pas encore envoyée : le prochain appel la contiendra
    expect(store.loadMessages(t.id).at(-1)?.content).toMatch(/Garde le format/);
    expect((await post('pause')).status).toBe(409);
    expect((await post('revert', { updatedAt: 'périmé' })).status).toBe(409);
    const restored = await post('revert', { updatedAt: paused.updatedAt });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ reverted: ['a.txt'], skipped: [] });
    expect(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8')).toBe('ancien');
    expect(store.events(t.id).find((e) => e.type === 'reverted')).toMatchObject({ requestedBy: 'dashboard' });
  });
});
