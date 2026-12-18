import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeDashboard, startDashboard } from '../src/dashboard.js';
import { dashboardRecentlySeen } from '../src/opener.js';
import { TaskStore } from '../src/store.js';
import { TaskManager } from '../src/tasks.js';
import { makeConfig, startMockProvider, tmpDir, type Brain } from './helpers.js';

/** Actions locales du tableau de bord : ouvrir un fichier produit ou le dossier, supprimer une tâche. */

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function env(brain: Brain) {
  const mock = await startMockProvider(brain);
  closers.push(mock.close);
  const home = tmpDir('dash-home');
  const ws = tmpDir('dash-proj');
  const store = new TaskStore(home);
  const manager = new TaskManager(makeConfig(home, mock.url), store, 'mcp');
  const opened: string[] = [];
  const port = 49300 + Math.floor(Math.random() * 500);
  const url = (await startDashboard({ cfg: manager.cfg, manager, store, port, quiet: true, open: (p) => opened.push(p) }))!;
  return { mock, ws, home, store, manager, opened, port, url };
}

const finish = () => ({ tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'Page prête : http://localhost:3000.' } }] });
const write = (file: string, content: string) => ({ tool_calls: [{ name: 'write_file', args: { path: file, content } }] });

describe('tableau de bord : ouvrir et supprimer', () => {
  it('ouvre le dossier et les fichiers affichables, refuse scripts, chemins extérieurs et requêtes sans en-tête', async () => {
    const { ws, store, manager, opened, url, home } = await env((_req, i) =>
      i === 0 ? write('index.html', '<h1>ok</h1>') : i === 1 ? write('outil.bat', 'echo hi') : finish());
    const t = await manager.wait(manager.start({ task: 'crée la page', workspace: ws }).id, 10_000);
    expect(t.status).toBe('done');
    const base = url + '/api/tasks/' + t.id;
    const post = (name: string, body: Record<string, unknown>, headers: Record<string, string> = { 'x-maestro': '1' }) =>
      fetch(base + '/' + name, { method: 'POST', headers, body: JSON.stringify(body) });

    expect((await post('open', { path: 'index.html' }, {})).status).toBe(403);
    expect((await post('open', { path: '' })).status).toBe(200);
    expect((await post('open', { path: 'index.html' })).status).toBe(200);
    expect(opened).toEqual([path.resolve(ws), path.join(path.resolve(ws), 'index.html')]);
    const refused = await post('open', { path: 'outil.bat' });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toMatch(/pages, images, PDF et textes/);
    expect((await post('open', { path: '../ailleurs.html' })).status).toBe(400);
    expect((await post('open', { path: 'absent.html' })).status).toBe(404);
    expect(opened).toHaveLength(2);

    // La page ouverte interroge la liste : maestro sait qu'un onglet est déjà affiché.
    expect(dashboardRecentlySeen(home)).toBe(false);
    await fetch(url + '/api/tasks');
    expect(dashboardRecentlySeen(home)).toBe(true);
    expect(store.get(t.id)).not.toBeNull();
  });

  it('supprime une tâche arrêtée et tout son suivi, garde les fichiers produits, refuse une tâche en cours', async () => {
    const { ws, store, manager, url, port } = await env((req, i) => {
      const brief = JSON.stringify(req);
      if (brief.includes('lente')) return i % 2 === 0 ? { ...write('lent.txt', 'x'), delayMs: 800 } : finish();
      return i % 2 === 0 ? write('index.html', '<h1>ok</h1>') : finish();
    });
    const t = await manager.wait(manager.start({ task: 'crée la page', workspace: ws }).id, 10_000);
    const base = url + '/api/tasks/' + t.id;
    const del = (body: Record<string, unknown>, headers: Record<string, string> = { 'x-maestro': '1' }) =>
      fetch(base + '/delete', { method: 'POST', headers, body: JSON.stringify(body) });
    expect(fs.existsSync(path.join(store.dir(t.id), 'task.json'))).toBe(true);

    expect((await del({ updatedAt: t.updatedAt }, {})).status).toBe(403);
    expect((await del({ updatedAt: 'périmé' })).status).toBe(409);
    const ok = await del({ updatedAt: t.updatedAt });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ deleted: { id: t.id, workspace: ws } });
    expect(fs.existsSync(store.dir(t.id))).toBe(false);
    expect(store.get(t.id)).toBeNull();
    expect((await fetch(base)).status).toBe(404);
    expect(fs.readFileSync(path.join(ws, 'index.html'), 'utf8')).toBe('<h1>ok</h1>');

    const slow = manager.start({ task: 'tâche lente', workspace: ws });
    expect(() => manager.delete(slow.id)).toThrow(/en cours : annule-la avant de la supprimer/);
    await manager.wait(slow.id, 10_000);
    expect(manager.delete(slow.id).id).toBe(slow.id);

    // Un autre maestro qui trouve le port pris réutilise ce tableau de bord.
    expect(await probeDashboard(port)).toBe(`http://127.0.0.1:${port}`);
    expect(await probeDashboard(port + 1)).toBeNull();
  });
});
