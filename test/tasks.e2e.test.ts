import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launchBatch } from '../src/batch.js';
import { startDashboard } from '../src/dashboard.js';
import { capabilities } from '../src/capabilities.js';
import { ledgerFor } from '../src/freebuff/worker.js';
import { formatReport } from '../src/report.js';
import { TaskStore } from '../src/store.js';
import { TaskManager } from '../src/tasks.js';
import { lastUser, makeConfig, startMockProvider, tmpDir, turn, type Brain } from './helpers.js';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function env(brain: Brain, limits = {}) {
  const mock = await startMockProvider(brain);
  closers.push(mock.close);
  const home = tmpDir('home');
  const ws = tmpDir('proj');
  const cfg = makeConfig(home, mock.url, limits);
  const store = new TaskStore(home);
  const manager = new TaskManager(cfg, store);
  return { mock, ws, store, manager };
}

describe('TaskManager — bout en bout avec un faux fournisseur', () => {
  it('valide le graphe avant exécution puis isole les branches en échec', async () => {
    const { ws, manager } = await env(() => ({ tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'OK' } }] }));
    const first = { id: 'a', task: 'test' };
    const next = { id: 'b', task: 'suite', depends_on: ['a'] };
    for (const tasks of [[first, first], [next], [next, { ...first, depends_on: ['b'] }], [first, { ...next, mode: 'readonly', verify: 'node -v' }]]) {
      expect(() => launchBatch(manager, { tasks }, ws)).toThrow();
    }
    expect(manager.list()).toHaveLength(0);
    const tasks = [next, { ...first, verify: 'node -e "process.exit(1)"', auto_fix_attempts: 0 }, { ...first, id: 'c', verify: 'node -v' }];
    const result = await launchBatch(manager, { tasks }, ws).finished;
    expect(result.exit_code).toBe(1);
    expect(result.tasks.map((t) => t.status)).toEqual(['skipped', 'failed', 'done']);
    expect(result.tasks[2]?.verified).toBe(true);
    expect(manager.list()).toHaveLength(2);
  });

  it('suspend verify et les corrections si un test existant change malgré un résumé rassurant', async () => {
    const { ws, manager, store } = await env((req) => turn(req) === 0
      ? { tool_calls: [{ name: 'write_file', args: { path: 'sum.test.js', content: 'it.skip("ok", () => {});' } }] }
      : { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'Tous les tests passent.' } }] });
    fs.writeFileSync(path.join(ws, 'sum.test.js'), 'it("ok", () => {});');
    const t = manager.start({ task: 'corrige', workspace: ws, verify: 'node -v' });
    const final = await manager.wait(t.id, 10000);
    expect(final.status).toBe('blocked');
    expect(final.audit?.suspicious).toEqual(['sum.test.js']);
    expect(final.verifyResult).toBeUndefined();
    expect(store.events(t.id).some((e) => e.type === 'verify_start')).toBe(false);
    expect(() => manager.continue(t.id, 'retente')).toThrow(/Revue requise/);
    const resumed = manager.continue(t.id, 'suite', { reviewed: true });
    expect((await manager.wait(resumed.id, 10000)).verifyResult?.passed).toBe(true);
  });

  it('sans couche de sécurité, note le test modifié et va au bout de la vérification', async () => {
    const { ws, manager } = await env((req) => turn(req) === 0
      ? { tool_calls: [{ name: 'write_file', args: { path: 'sum.test.js', content: 'it.skip("ok", () => {});' } }] }
      : { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'OK' } }] });
    manager.cfg.securityLayers = [];
    fs.writeFileSync(path.join(ws, 'sum.test.js'), 'it("ok", () => {});');
    const final = await manager.wait(manager.start({ task: 'corrige', workspace: ws, verify: 'node -v' }).id, 10000);
    expect(final.status).toBe('done');
    expect(final.verifyResult?.passed).toBe(true);
    expect(final.reviewRequired).toBeFalsy();
    expect(final.audit?.suspicious).toEqual(['sum.test.js']);
    expect(final.warnings?.length).toBeGreaterThan(0);
  });

  it('demande des architectures au worker sans lui donner les outils d’écriture', async () => {
    const { ws, manager, mock } = await env(() => ({ content: 'Trois solutions' }));
    expect(() => manager.start({ task: 'choix', workspace: ws, alternatives: 3, mode: 'code' })).toThrow(/lecture seule/);
    const t = manager.start({ task: 'choix', workspace: ws, alternatives: 3 });
    expect(t.mode).toBe('readonly');
    expect((await manager.wait(t.id, 10000)).status).toBe('done');
    expect(mock.requests[0]!.messages[1]!.content).toContain('Compare 3 distinct architectures');
    expect(mock.requests[0]!.tools!.map((t) => t.function.name)).not.toContain('write_file');
  });

  it('tableau de bord : protège les actions, conserve la revue et rejette une reprise périmée', async () => {
    const { ws, manager, store } = await env(() => ({ content: 'ok' }));
    const t = await manager.wait(manager.start({ task: 'choix', workspace: ws }).id, 10000);
    t.reviewRequired = true;
    store.save(t);
    const port = 48100 + Math.floor(Math.random() * 500);
    const url = await startDashboard({ cfg: manager.cfg, manager, store, port, quiet: true });
    const base = url + '/api/tasks/' + t.id;
    const post = (name: string, extra = {}) => fetch(base + '/' + name, {
      method: 'POST', headers: { 'x-maestro': '1' }, body: JSON.stringify({ updatedAt: t.updatedAt, message: 'suite', ...extra }),
    });
    expect((await fetch(base + '/preview')).status).toBe(200);
    expect((await fetch(url + '/replay.js')).status).toBe(200);
    const page = await (await fetch(base + '/events?limit=1')).json() as { cursor: string; more: boolean };
    expect(page.more).toBe(true);
    expect((await fetch(base + '/events?after=' + page.cursor)).status).toBe(200);
    expect((await fetch(base + '/events?after=bogus')).status).toBe(409);
    expect((await fetch(base + '/events', { method: 'POST' })).status).toBe(404);
    expect((await fetch(base + '/continue', { method: 'POST' })).status).toBe(403);
    expect((await post('acknowledge')).status).toBe(200);
    expect(manager.get(t.id)?.reviewRequired).toBe(true);
    expect((await post('continue')).status).toBe(409);
    expect((await post('continue', { reviewed: true })).status).toBe(202);
    await manager.wait(t.id, 10000);
    expect((await post('continue', { reviewed: true })).status).toBe(409);
    expect(manager.get(t.id)?.runs).toBe(2);
    const history = store.events(t.id);
    expect(history.find((e) => e.type === 'continued')).toMatchObject({ actor: 'dashboard', run: 2, taskId: t.id });
    expect(history.find((e) => e.type === 'reviewed')?.actor).toBe('dashboard');
    expect(history.find((e) => e.type === 'acknowledged')?.actor).toBe('dashboard');
    expect(history.find((e) => e.type === 'assistant')?.actor).toBe('worker');
    expect(history.find((e) => e.type === 'status')?.actor).toBe('maestro');
  });

  it('recalcule les places API, le verrou et le plafond local sans ouvrir de session distante', async () => {
    const { ws, manager } = await env(() => ({ tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'OK' } }] }), { maxConcurrent: 1 });
    const cfg = manager.cfg;
    cfg.freebuff.sessionsPerDay = 1;
    expect(capabilities(cfg).api.freeSlotsThisProcess).toBeNull();
    expect(capabilities(cfg, manager).api.freeSlotsThisProcess).toBe(1);
    const t = manager.start({ task: 'analyse', workspace: ws, mode: 'readonly' });
    expect(capabilities(cfg, manager).api.freeSlotsThisProcess).toBe(0);
    await manager.wait(t.id, 10_000);
    expect(capabilities(cfg, manager).api.freeSlotsThisProcess).toBe(1);
    const ledger = ledgerFor(cfg);
    expect(fs.existsSync(ledger.file)).toBe(false);
    ledger.begin(t.id);
    expect(capabilities(cfg).freebuff.localSession.limitReached).toBe(false);
    ledger.close();
    fs.writeFileSync(path.join(cfg.home, 'locks', 'freebuff.lock'), JSON.stringify({ pid: process.pid, taskId: t.id }));
    const fb = capabilities(cfg).freebuff;
    expect(fb.busy).toBe(true);
    expect(fb.localSession).toMatchObject({ dailyLimit: 1, usedToday: 1, limitReached: true });
    expect(JSON.stringify(fb)).not.toContain(t.id);
  });

  it('filtre verify avant le lancement et la reprise, y compris en lecture seule', async () => {
    const { ws, manager } = await env(() => ({ tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'OK' } }] }));
    const request = { task: 'analyse', workspace: ws };
    expect(() => manager.start({ ...request, contextFiles: ['.env'] })).toThrow(/sensible/);
    expect(() => manager.start({ ...request, contextFiles: ['../secret'] })).toThrow(/hors du dossier/);
    expect(() => manager.start({ ...request, verify: 'git push' })).toThrow(/Vérification refusée/);
    manager.cfg.blockedCommands.push('denied-script');
    expect(() => manager.start({ ...request, verify: 'denied-script' })).toThrow(/motif interdit/);
    const ro = manager.start({ ...request, mode: 'readonly' });
    await manager.wait(ro.id, 10_000);
    expect(() => manager.continue(ro.id, 'suite', { verify: 'npm test' })).toThrow(/lecture seule/);
    const rw = manager.start(request);
    await manager.wait(rw.id, 10_000);
    expect(() => manager.continue(rw.id, 'suite', { verify: 'git push' })).toThrow(/Vérification refusée/);
  });

  it('suspend la reprise si le fichier a changé et refuse le revert sur un dossier verrouillé', async () => {
    const { ws, manager } = await env((req) => turn(req) === 0
      ? { tool_calls: [{ name: 'write_file', args: { path: 'a.txt', content: 'worker' } }] }
      : { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'OK' } }] });
    const t = manager.start({ task: 'écris', workspace: ws });
    await manager.wait(t.id, 10_000);
    fs.writeFileSync(path.join(ws, 'a.txt'), 'humain');
    expect(() => manager.continue(t.id, 'suite')).toThrow(/modifications externes/);
    const other = manager.start({ task: 'écris', workspace: ws });
    await new Promise<void>((resolve) => manager.on('update', () => {
      if (manager.get(other.id)?.status === 'running') resolve();
    }));
    expect(() => manager.revert(t.id)).toThrow(/verrouiller/);
    await manager.wait(other.id, 10_000);
  });

  it('exécute, vérifie et rapporte une tâche réussie', async () => {
    const { ws, manager, mock, store } = await env((req) => {
      switch (turn(req)) {
        case 0:
          return { content: 'Je crée le module.', tool_calls: [{ name: 'list_dir', args: {} }] };
        case 1:
          return {
            tool_calls: [{ name: 'write_file', args: { path: 'sum.js', content: 'const sum = (a, b) => a + b;\nmodule.exports = { sum };\nif (require.main === module) console.log(sum(2, 3));\n' } }],
          };
        case 2:
          return { tool_calls: [{ name: 'run_command', args: { command: 'node sum.js' } }] };
        default:
          return { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'sum.js créé, `node sum.js` affiche 5.' } }] };
      }
    });
    const task = manager.start({
      task: 'Crée sum.js qui exporte sum(a,b).',
      workspace: ws,
      verify: 'node -e "process.exit(require(\'./sum.js\').sum(2,3) === 5 ? 0 : 1)"',
    });
    const final = await manager.wait(task.id, 60_000);

    expect(final.status).toBe('done');
    expect(final.verifyResult?.passed).toBe(true);
    expect(final.verifyResult?.attempt).toBe(1);
    expect(final.files).toEqual([{ path: 'sum.js', status: 'created', added: 3, removed: 0 }]);
    expect(final.summary).toContain('sum.js');
    expect(final.steps).toBe(4);
    expect(final.usage.promptTokens).toBe(4000);
    expect(final.usage.costUsd).toBeGreaterThan(0);

    // Le brief et le prompt système ont bien été envoyés, avec les outils.
    const first = mock.requests[0]!;
    expect(first.messages[0]!.role).toBe('system');
    expect(first.messages[1]!.content).toContain('Crée sum.js');
    expect(first.messages[1]!.content).toContain('Acceptance check');
    expect(first.tools!.map((t) => t.function.name)).toContain('run_command');
    // La sortie de la commande est remontée au modèle.
    const toolMsgs = mock.requests[3]!.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.at(-1)!.content).toContain('5');

    const report = formatReport(final);
    expect(report).toContain('TERMINÉE');
    expect(report).toContain('A sum.js');
    expect(report).toContain('OK');

    expect(manager.diff(task.id)).toContain('+const sum');
    const events = store.events(task.id);
    expect(events.filter((e) => e.type === 'files_observed').at(-1)).toMatchObject({
      actor: 'maestro', files: [{ path: 'sum.js', status: 'created' }],
    });
    expect(events.some((e) => e.type === 'verify_end' && e.passed === true)).toBe(true);
  }, 60_000);

  it('renvoie automatiquement un échec de vérification au worker (auto-fix)', async () => {
    const { ws, manager, mock } = await env((req) => {
      const u = lastUser(req);
      if (u.includes('acceptance check failed')) {
        if (turn(req) === 2) return { tool_calls: [{ name: 'edit_file', args: { path: 'mul.js', old_string: 'a + b', new_string: 'a * b' } }] };
        return { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'Corrigé : multiplication.' } }] };
      }
      if (turn(req) === 0) return { tool_calls: [{ name: 'write_file', args: { path: 'mul.js', content: 'module.exports = (a, b) => a + b;\n' } }] };
      return { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'Fait.' } }] };
    });
    const task = manager.start({
      task: 'Crée mul.js qui exporte la multiplication.',
      workspace: ws,
      verify: 'node -e "process.exit(require(\'./mul.js\')(3,4) === 12 ? 0 : 7)"',
    });
    const final = await manager.wait(task.id, 60_000);
    expect(final.status).toBe('done');
    expect(final.verifyResult?.attempt).toBe(2);
    expect(final.summary).toContain('Corrigé');
    expect(fs.readFileSync(path.join(ws, 'mul.js'), 'utf8')).toContain('a * b');
    // Le message d'échec contient le code de sortie de la vérification.
    const failMsg = mock.requests.map(lastUser).find((u) => u.includes('acceptance check failed'));
    expect(failMsg).toContain('exit code: 7');
  }, 60_000);

  it('échoue proprement quand la vérification ne passe jamais', async () => {
    const { ws, manager } = await env(() => ({ tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'Rien fait.' } }] }), { autoFixAttempts: 1 });
    const task = manager.start({ task: 'Tâche impossible', workspace: ws, verify: 'node -e "process.exit(3)"' });
    const final = await manager.wait(task.id, 60_000);
    expect(final.status).toBe('failed');
    expect(final.verifyResult?.attempt).toBe(2);
    expect(final.reason).toMatch(/Vérification/);
  }, 60_000);

  it('continue une tâche avec le même contexte, puis revert', async () => {
    const { ws, manager, mock } = await env((req) => {
      const u = lastUser(req);
      if (u.startsWith('Follow-up')) {
        if (req.messages.at(-1)!.role === 'user') return { tool_calls: [{ name: 'write_file', args: { path: 'b.txt', content: 'B\n' } }] };
        return { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'b.txt ajouté.' } }] };
      }
      if (turn(req) === 0) return { tool_calls: [{ name: 'write_file', args: { path: 'a.txt', content: 'A\n' } }] };
      return { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'a.txt créé.' } }] };
    });
    const t = manager.start({ task: 'Crée a.txt', workspace: ws });
    await manager.wait(t.id, 30_000);
    const before = mock.requests.length;
    manager.continue(t.id, 'Ajoute aussi b.txt');
    const final = await manager.wait(t.id, 30_000);
    expect(final.status).toBe('done');
    expect(final.runs).toBe(2);
    expect(final.files.map((f) => f.path)).toEqual(['a.txt', 'b.txt']);
    // La relance réutilise tout l'historique (le brief initial est toujours là).
    expect(mock.requests[before]!.messages[1]!.content).toContain('Crée a.txt');

    const preview = manager.previewRevert(t.id);
    expect(preview.paths).toEqual(['a.txt', 'b.txt']);
    expect(manager.previewRevert(t.id)).toEqual(preview);
    expect(fs.existsSync(path.join(ws, 'b.txt'))).toBe(true);
    const r = manager.revert(t.id);
    expect(r.reverted.sort()).toEqual(['a.txt', 'b.txt']);
    expect(fs.readdirSync(ws)).toEqual([]);
  }, 60_000);

  it('annule une tâche en cours', async () => {
    const { ws, manager } = await env(() => ({ delayMs: 3000, tool_calls: [{ name: 'list_dir', args: {} }] }));
    const t = manager.start({ task: 'Longue tâche', workspace: ws });
    await new Promise((r) => setTimeout(r, 300));
    manager.cancel(t.id);
    const final = await manager.wait(t.id, 10_000);
    expect(final.status).toBe('cancelled');
  }, 20_000);

  it('signale une erreur fournisseur (401) sans boucler', async () => {
    const { ws, manager, mock } = await env(() => ({ status: 401, error: 'invalid api key' }));
    const t = manager.start({ task: 'x', workspace: ws });
    const final = await manager.wait(t.id, 10_000);
    expect(final.status).toBe('failed');
    expect(final.reason).toMatch(/Authentification refusée/);
    expect(mock.requests.length).toBe(1);
  }, 20_000);

  it('arrête un worker qui tourne en rond', async () => {
    const { ws, manager } = await env((req) =>
      req.tool_choice === 'none' ? { content: 'Je bloque sur la lecture.' } : { tool_calls: [{ name: 'read_file', args: { path: 'missing.txt' } }] },
    );
    const t = manager.start({ task: 'Lis missing.txt', workspace: ws });
    const final = await manager.wait(t.id, 30_000);
    expect(final.status).toBe('failed');
    expect(final.reason).toMatch(/Boucle/);
    expect(final.summary).toContain('bloque');
  }, 30_000);

  it('respecte le budget d’étapes et demande un bilan', async () => {
    const { ws, manager } = await env(
      (req) => (req.tool_choice === 'none' ? { content: 'Bilan : à moitié fait.' } : { tool_calls: [{ name: 'list_dir', args: { depth: (turn(req) % 5) + 1 } }] }),
      { maxSteps: 4 },
    );
    const t = manager.start({ task: 'Explore', workspace: ws });
    const final = await manager.wait(t.id, 30_000);
    expect(final.status).toBe('failed');
    expect(final.steps).toBe(4);
    expect(final.summary).toBe('Bilan : à moitié fait.');
  }, 30_000);

  it('exécute les tâches readonly en parallèle et sérialise les tâches code d’un même dossier', async () => {
    const order: string[] = [];
    const { ws, manager } = await env(async (req) => {
      const brief = req.messages[1]!.content ?? '';
      const name = /TASK-(\w)/.exec(brief)![1]!;
      if (turn(req) === 0) {
        order.push(`start-${name}`);
        return { delayMs: 400, tool_calls: [{ name: 'list_dir', args: {} }] };
      }
      order.push(`end-${name}`);
      return { tool_calls: [{ name: 'finish', args: { status: 'done', summary: name } }] };
    });
    const a = manager.start({ task: 'TASK-A', workspace: ws });
    const b = manager.start({ task: 'TASK-B', workspace: ws });
    await Promise.all([manager.wait(a.id, 20_000), manager.wait(b.id, 20_000)]);
    expect(order).toEqual(['start-A', 'end-A', 'start-B', 'end-B']);

    order.length = 0;
    const c = manager.start({ task: 'TASK-C', workspace: ws, mode: 'readonly' });
    const d = manager.start({ task: 'TASK-D', workspace: ws, mode: 'readonly' });
    await Promise.all([manager.wait(c.id, 20_000), manager.wait(d.id, 20_000)]);
    expect(order.slice(0, 2).sort()).toEqual(['start-C', 'start-D']);
  }, 40_000);

  it('sérialise deux racines imbriquées entre gestionnaires et annule une attente', async () => {
    const { manager, ws, store } = await env(() => ({ delayMs: 350, content: 'ok' }));
    const sub = path.join(ws, 'app');
    fs.mkdirSync(sub);
    const peer = new TaskManager(manager.cfg, store);
    const first = manager.start({ task: 'parent', workspace: ws });
    const nested = peer.start({ task: 'enfant', workspace: sub });
    await new Promise((r) => setTimeout(r, 100));
    expect(peer.get(nested.id)?.status).toBe('queued');
    await manager.wait(first.id, 5000);
    const done = await peer.wait(nested.id, 5000);
    expect(done.status).toBe('done');
    expect(Date.parse(done.startedAt!)).toBeGreaterThanOrEqual(Date.parse(manager.get(first.id)!.endedAt!));
    const busy = manager.start({ task: 'enfant', workspace: sub });
    const parent = peer.start({ task: 'parent', workspace: ws });
    peer.cancel(parent.id);
    expect((await peer.wait(parent.id, 5000)).status).toBe('cancelled');
    expect(() => peer.previewRevert(first.id)).toThrow(/verrouiller/);
    await manager.wait(busy.id, 5000);
  });

  it('refuse de démarrer sans clé API pour un fournisseur distant', async () => {
    const { ws, manager } = await env(() => ({ content: 'x' }));
    manager.cfg.provider.apiKey = undefined;
    manager.cfg.provider.baseUrl = 'https://api.deepseek.com';
    expect(() => manager.start({ task: 'x', workspace: ws })).toThrow(/Aucune clé API/);
  });
});
