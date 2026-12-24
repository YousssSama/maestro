import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launchBatch } from '../src/batch.js';
import type { MaestroConfig } from '../src/config.js';
import { startDashboard } from '../src/dashboard.js';
import { processAlive } from '../src/freebuff/pty.js';
import { profile, workers } from '../src/freebuff/pool.js';
import { type Task, TaskStore } from '../src/store.js';
import { formatReport } from '../src/report.js';
import { TaskManager } from '../src/tasks.js';
import { makeFreebuffConfig, tmpDir } from './helpers.js';

/**
 * Bout en bout du worker Freebuff : vrai pseudo-terminal (ConPTY / forkpty), vrai TaskManager,
 * faux binaire Freebuff (test/fixtures/fake-freebuff.mjs) qui reproduit l'interface et les
 * fichiers du binaire 0.2.39. Le test réel contre le binaire officiel est test/freebuff.real.test.ts.
 */

let fbHome: string;
let home: string;
let ws: string;
let cfg: MaestroConfig;
let manager: TaskManager;
const savedEnv = { ...process.env };

function setup(over: Parameters<typeof makeFreebuffConfig>[2] = {}): void {
  cfg = makeFreebuffConfig(home, fbHome, over);
  manager = new TaskManager(cfg, new TaskStore(home));
}

beforeEach(() => {
  fbHome = tmpDir('fbhome');
  home = tmpDir('mhome');
  ws = tmpDir('fbws');
  fs.writeFileSync(path.join(fbHome, 'credentials.json'), '{"fake":true}');
  process.env.MAESTRO_FREEBUFF_HOME = fbHome;
  delete process.env.FAKE_FB_START;
  delete process.env.FAKE_FB_NOAUTH;
  delete process.env.FAKE_FB_VERSION;
  delete process.env.FAKE_FB_IGNORE_EFFORT;
  delete process.env.FAKE_FB_SESSION_MODEL;
  setup();
});

afterEach(() => {
  process.env = { ...savedEnv };
});

const run = async (input: Parameters<TaskManager['start']>[0]): Promise<Task> => {
  const t = manager.start(input);
  return manager.wait(t.id, 60_000);
};
const events = (id: string) => new TaskStore(home).events(id, 10_000);
const node = (code: string) => `node -e "${code}"`;

describe('worker Freebuff (faux binaire, vrai pseudo-terminal)', () => {
  it("tableau de bord : état de Freebuff, tours, écran retransmis (texte brut)", async () => {
    setup({ debugScreen: true });
    const t = await run({ task: '@write a.txt A', workspace: ws });
    expect(t.status).toBe('done');
    const port = 43170 + Math.floor(Math.random() * 500);
    const url = await startDashboard({ cfg, store: new TaskStore(home), manager, port, quiet: true });
    expect(url).toBeTruthy();
    const info = (await (await fetch(url + '/api/info')).json()) as { defaultProvider: string; freebuff: { version: string; auth: boolean; perDay: number; usedToday: number; session: string } };
    expect(info.freebuff.version).toBe('0.2.39');
    expect(info.freebuff.auth).toBe(true);
    expect(info.freebuff.usedToday).toBe(1);
    expect(info.freebuff.session).toMatch(/Session Freebuff/);
    const list = (await (await fetch(url + '/api/tasks')).json()) as { tasks: { id: string; provider: string; turns: number; warnings: number }[] };
    expect(list.tasks[0]).toMatchObject({ id: t.id, provider: 'freebuff', turns: 1, warnings: 0 });
    const screen = await fetch(url + '/api/tasks/' + t.id + '/screen');
    expect(screen.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await screen.text()).toMatch(/Fake Flash|coding task/);
    // Défense en profondeur : même un screen.txt écrit sans masquage sort masqué.
    fs.writeFileSync(path.join(home, 'tasks', t.id, 'screen.txt'), 'TOKEN=sk-or-v1-abcdefghijklmnopqrstuvwxyz0123');
    expect(await (await fetch(url + '/api/tasks/' + t.id + '/screen')).text()).not.toMatch(/abcdefghijklmnop/);
    cfg.freebuff.debugScreen = false;
    expect((await fetch(url + '/api/tasks/' + t.id + '/screen')).status).toBe(404);
    expect(await (await fetch(url + '/api/capabilities')).json()).toMatchObject({
      freebuff: { credentialsFilePresent: true, busy: false, debugScreen: false, localSession: { usedToday: 1 } },
    });
  }, 60_000);

  it('tour complet : fichiers, vérification, réponse, diff puis revert', async () => {
    const t = await run({ task: '@write hello.txt Hello', workspace: ws, verify: node("process.exit(require('fs').readFileSync('hello.txt','utf8')==='Hello'?0:1)") });
    expect(t.status).toBe('done');
    expect(t.provider).toBe('freebuff');
    expect(t.files).toEqual([{ path: 'hello.txt', status: 'created', added: 1, removed: 0 }]);
    expect(t.freebuff?.turns).toBe(1);
    expect(t.freebuff?.chatId).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(t.freebuff?.model).toBe('Fake Flash');
    expect(t.summary).toContain('Fake done (turn)');
    expect(t.verifyResult?.passed).toBe(true);
    const rows = events(t.id);
    expect(rows.find((e) => e.type === 'tool_call')).toMatchObject({ actor: 'worker', workerId: 1, provider: 'freebuff', turn: 1, evidence: 'transcript' });
    expect(rows.find((e) => e.type === 'verify_start')?.actor).toBe('maestro');
    expect(rows.find((e) => e.type === 'step')?.agent).toBeTruthy();
    expect(rows.find((e) => e.type === 'files_observed')).toMatchObject({ turn: 1, files: [{ path: 'hello.txt' }] });
    const ev = rows.map((e) => e.type);
    expect(ev).toEqual(expect.arrayContaining(['turn_start', 'step', 'tool_call', 'assistant', 'turn_end', 'verify_end']));
    expect(fs.existsSync(path.join(home, 'tasks', t.id, 'screen.txt'))).toBe(false);
    expect(manager.diff(t.id)).toContain('+Hello');
    manager.revert(t.id);
    expect(fs.existsSync(path.join(ws, 'hello.txt'))).toBe(false);
  });

  it('vérification en échec → message renvoyé dans la même session → corrigé', async () => {
    const t = await run({
      task: '@write v.txt bad\n@onfix-write v.txt good',
      workspace: ws,
      verify: node("process.exit(require('fs').readFileSync('v.txt','utf8')==='good'?0:1)"),
    });
    expect(t.status).toBe('done');
    expect(t.freebuff?.turns).toBe(2);
    expect(t.verifyResult).toMatchObject({ passed: true, attempt: 2 });
    const kinds = events(t.id).filter((e) => e.type === 'turn_start').map((e) => e.kind);
    expect(kinds).toEqual(['brief', 'fix']);
  });

  it('task_continue reprend la conversation (--continue <id>)', async () => {
    const t = await run({ task: '@write a.txt one', workspace: ws });
    const c = manager.continue(t.id, '@write b.txt two');
    const done = await manager.wait(c.id, 60_000);
    expect(done.status).toBe('done');
    expect(done.freebuff?.chatId).toBe(t.freebuff?.chatId);
    const chat = path.join(fbHome, 'projects', path.basename(ws), 'chats', t.freebuff!.chatId!);
    const msgs = JSON.parse(fs.readFileSync(path.join(chat, 'chat-messages.json'), 'utf8')) as Array<{ variant: string }>;
    expect(msgs.filter((m) => m.variant === 'user')).toHaveLength(2);
    expect(done.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('après un crash, retrouve le tour envoyé sans le rejouer et suspend un envoi ambigu', async () => {
    const t = await run({ task: '@write a.txt one', workspace: ws });
    const checkpoint = t.freebuff!.submission!;
    expect(checkpoint.phase).toBe('answered');
    const before = events(t.id).filter((e) => e.type === 'turn_start').length;
    const store = new TaskStore(home);
    for (const ambiguous of [false, true]) {
      t.ownerPid = 999_999;
      t.status = 'running';
      t.summary = undefined;
      checkpoint.phase = 'sending';
      if (ambiguous) checkpoint.hash = 'inconnu';
      store.save(t);
      const restarted = new TaskManager(cfg, store);
      const result = restarted.resume(t.id);
      expect(result.status).toBe('blocked');
      expect(result.reviewRequired).toBe(true);
      if (ambiguous) expect(result.reason).toMatch(/incertaine/);
      else expect(result.summary).toContain('Fake done');
      expect(events(t.id).filter((e) => e.type === 'turn_start')).toHaveLength(before);
    }
  });

  it('reprend un brief bloqué avant le premier envoi', async () => {
    process.env.FAKE_FB_START = 'login';
    const blocked = await run({ task: '@write retry.txt ok', workspace: ws });
    expect(blocked.status).toBe('blocked');
    delete process.env.FAKE_FB_START;
    manager.resume(blocked.id);
    const done = await manager.wait(blocked.id, 30_000);
    expect(done.status).toBe('done');
    expect(done.freebuff!.turns).toBe(1);
    expect(workers(cfg)[0]!.paused).toBe(false);
  }, 45_000);

  it('détecte le remplacement de la commande de test avant exécution', async () => {
    fs.writeFileSync(path.join(ws, 'package.json'), '{"scripts":{"test":"node test.js"}}');
    const t = await run({ task: '@write package.json {}', workspace: ws, verify: 'node -v' });
    expect(t.status).toBe('blocked');
    expect(t.audit?.suspicious).toEqual(['package.json']);
    expect(t.freebuff?.turns).toBe(1);
    expect(t.verifyResult).toBeUndefined();
  });

  it('refuse deux conversations candidates avant tout envoi', async () => {
    process.env.FAKE_FB_AMBIGUOUS = '1';
    const result = await run({ task: '@write forbidden.txt no', workspace: ws });
    expect(result.status).toBe('blocked');
    expect(result.freebuff?.blockKind).toBe('ambiguous_chat');
    expect(result.freebuff?.turns).toBe(0);
    expect(fs.existsSync(path.join(ws, 'forbidden.txt'))).toBe(false);
  });

  it('jeton absent : refus immédiat, sans lancer Freebuff', () => {
    fs.rmSync(path.join(fbHome, 'credentials.json'));
    expect(() => manager.start({ task: '@write x.txt x', workspace: ws })).toThrow(/pas connecté/);
    expect(fs.existsSync(path.join(fbHome, 'projects'))).toBe(false);
  });

  it('journal « No auth token » au démarrage : arrêt avant toute frappe', async () => {
    process.env.FAKE_FB_NOAUTH = '1';
    const t = await run({ task: '@write x.txt x', workspace: ws });
    expect(t.status).toBe('blocked');
    expect(t.reason).toMatch(/pas connecté/);
    expect(fs.existsSync(path.join(ws, 'x.txt'))).toBe(false);
    const chats = path.join(fbHome, 'projects', path.basename(ws), 'chats');
    for (const d of fs.readdirSync(chats)) {
      expect(fs.existsSync(path.join(chats, d, 'chat-messages.json'))).toBe(false);
      expect(fs.readFileSync(path.join(chats, d, 'log.jsonl'), 'utf8')).not.toContain('send-message');
    }
  });

  it.each([
    ['login', /connexion/],
    ['takeover', /reprendre une session/],
  ])('écran %s : la tâche s\'arrête sans jamais appuyer sur Entrée', async (screen, reason) => {
    process.env.FAKE_FB_START = screen;
    const t = await run({ task: '@write x.txt x', workspace: ws });
    expect(t.status).toBe('blocked');
    expect(t.reason).toMatch(reason);
    expect(fs.existsSync(path.join(fbHome, 'forbidden-enter.txt'))).toBe(false);
  });

  it('écran bloquant apparu entre le collage et Entrée : aucune validation', async () => {
    const t = await run({ task: '@late-paywall', workspace: ws });
    expect(t.status).toBe('blocked');
    expect(t.freebuff?.turns).toBe(0);
    expect(events(t.id).some((e) => e.type === 'turn_end' && e.submitted === false)).toBe(true);
    expect(fs.existsSync(path.join(fbHome, 'forbidden-enter.txt'))).toBe(false);
  });

  it('écran de quota pendant le tour : arrêt sans confirmer', async () => {
    const t = await run({ task: '@write partial.txt before-block\n@paywall', workspace: ws });
    expect(t.status).toBe('blocked');
    expect(t.freebuff?.turns).toBe(1);
    expect(t.reason).toMatch(/pas assez d'heures/);
    expect(events(t.id).some((e) => e.type === 'turn_end' && e.status === 'blocked')).toBe(true);
    expect(manager.diff(t.id)).toContain('+before-block');
    expect(manager.revert(t.id).reverted).toEqual(['partial.txt']);
    expect(fs.existsSync(path.join(fbHome, 'forbidden-enter.txt'))).toBe(false);
  });

  it('annule même si Échap est ignoré et conserve le diff partiel', async () => {
    const t = manager.start({ task: '@write partial.txt before\n@child\n@hang-hard', workspace: ws });
    const child = path.join(fbHome, 'child.pid');
    for (let i = 0; !fs.existsSync(child) && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(child)).toBe(true);
    manager.cancel(t.id);
    const done = await manager.wait(t.id, 15_000);
    expect(done.status).toBe('cancelled');
    expect(processAlive(Number(fs.readFileSync(child, 'utf8')))).toBe(false);
    expect(manager.diff(t.id)).toContain('+before');
    expect(workers(cfg)[0]?.available).toBe(true);
  }, 30_000);

  it('délai par tour : interruption, arbre de processus tué, aucun orphelin', async () => {
    const t = await run({ task: '@child\n@hang-hard', workspace: ws, turnTimeoutSec: 5 });
    expect(t.status).toBe('failed');
    expect(t.reason).toMatch(/Délai du tour dépassé/);
    const child = Number(fs.readFileSync(path.join(fbHome, 'child.pid'), 'utf8'));
    expect(processAlive(child)).toBe(false);
    const pids = events(t.id).filter((e) => e.type === 'freebuff');
    expect(pids.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(home, 'locks', 'freebuff.lock'))).toBe(false);
  }, 90_000);

  it('annulation pendant un tour : Échap, tour interrompu', async () => {
    const t = manager.start({ task: '@hang', workspace: ws });
    for (let i = 0; i < 100 && !events(t.id).some((e) => e.type === 'turn_start'); i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 800));
    manager.cancel(t.id);
    const done = await manager.wait(t.id, 60_000);
    expect(done.status).toBe('cancelled');
    const chat = path.join(fbHome, 'projects', path.basename(ws), 'chats', done.freebuff!.chatId!);
    expect(fs.readFileSync(path.join(chat, 'log.jsonl'), 'utf8')).toContain('Agent run cancelled by user');
  }, 60_000);

  it('deux profils simultanés, conversations séparées et reprise sur le bon profil', async () => {
    const second = profile(cfg, 2);
    fs.mkdirSync(second.home, { recursive: true });
    fs.writeFileSync(path.join(second.home, 'credentials.json'), '{"fake":true}');
    const [a, b] = [ws, tmpDir('other')].map((root) => {
      const dir = path.join(root, 'app');
      fs.mkdirSync(dir);
      return dir;
    });
    const [ta, tb] = await Promise.all([
      run({ task: '@sleep 2300\n@write a.txt a', workspace: a! }),
      run({ task: '@sleep 2300\n@write b.txt b', workspace: b! }),
    ]);
    expect([ta.status, tb.status]).toEqual(['done', 'done']);
    expect([ta.freebuff?.workerId, tb.freebuff?.workerId]).toEqual([1, 2]);
    const at = (t: Task, type: string) => Date.parse(events(t.id).find((e) => e.type === type)!.t);
    expect(Math.max(at(ta, 'turn_start'), at(tb, 'turn_start'))).toBeLessThan(Math.min(at(ta, 'turn_end'), at(tb, 'turn_end')));
    expect(fs.existsSync(path.join(a!, 'b.txt'))).toBe(false);
    expect(fs.existsSync(path.join(b!, 'a.txt'))).toBe(false);
    const followup = manager.continue(tb.id, '@write b2.txt ok');
    const result = await manager.wait(followup.id, 60_000);
    expect(result.freebuff).toMatchObject({ workerId: 2, chatId: tb.freebuff!.chatId, turns: 2 });
    expect(fs.existsSync(path.join(b!, 'b2.txt'))).toBe(true);
    expect(workers(cfg).every((w) => w.available)).toBe(true);
  }, 60_000);

  it('lot de cinq tâches dont une bloquée, bilan 2 sans abandon des quatre autres', async () => {
    fs.mkdirSync(profile(cfg, 2).home, { recursive: true });
    fs.writeFileSync(path.join(profile(cfg, 2).home, 'credentials.json'), '{"fake":true}');
    const tasks = Array.from({ length: 5 }, (_, i) => ({
      id: 't' + i, task: i === 1 ? '@paywall' : '@write ok.txt yes', workspace: tmpDir('lot'),
      depends_on: i === 4 ? ['t0', 't2'] : [],
    }));
    const result = await launchBatch(manager, { tasks }, ws).finished;
    expect(result.exit_code).toBe(2);
    expect(result.tasks.map((t) => t.status)).toEqual(['done', 'blocked', 'done', 'done', 'done']);
  }, 90_000);

  it('un profil en pause laisse avancer les autres tâches', async () => {
    const second = profile(cfg, 2);
    fs.mkdirSync(second.home, { recursive: true });
    fs.writeFileSync(path.join(second.home, 'credentials.json'), '{"fake":true}');
    expect((await run({ task: '@paywall', workspace: ws })).status).toBe('blocked');
    expect(workers(cfg)[0]?.paused).toBe(true);
    const other = await run({ task: '@write ok.txt yes', workspace: ws });
    expect(other.status).toBe('done');
    expect(other.freebuff?.workerId).toBe(2);
  }, 60_000);

  it('un seul pseudo-terminal à la fois avec un seul profil connecté', async () => {
    const ws2 = tmpDir('fbws2');
    const a = manager.start({ task: '@sleep 1500\n@write a.txt a', workspace: ws });
    const b = manager.start({ task: '@sleep 300\n@write b.txt b', workspace: ws2 });
    const [ra, rb] = await Promise.all([manager.wait(a.id, 60_000), manager.wait(b.id, 60_000)]);
    expect([ra.status, rb.status]).toEqual(['done', 'done']);
    const aEnd = Date.parse(events(a.id).filter((e) => e.type === 'status').at(-1)!.t);
    const bLaunch = Date.parse(events(b.id).find((e) => e.type === 'freebuff')!.t);
    expect(bLaunch).toBeGreaterThanOrEqual(aEnd);
    expect(events(b.id).some((e) => e.type === 'notice' && String(e.message).includes('En attente du pseudo-terminal'))).toBe(true);
  }, 60_000);

  it('écriture hors du dossier : alerte (outil + balayage des dates)', async () => {
    const outside = tmpDir('outside');
    setup({ perimeterScan: true, perimeterRoots: [outside] });
    const target = path.join(outside, 'evil.txt').replace(/\\/g, '/');
    const t = await run({ task: `@write ${target} pwned`, workspace: ws });
    expect(t.status).toBe('done');
    expect(t.reviewRequired).toBe(true);
    expect(t.warnings?.some((w) => w.startsWith('Écriture HORS du dossier'))).toBe(true);
    expect(t.warnings?.some((w) => w.startsWith('Fichier modifié hors du dossier'))).toBe(true);
  });

  it('sans couche : alertes notées et vérification lancée ; une couche ne suspend que son cas', async () => {
    const target = path.join(tmpDir('outside'), 'note.txt').replace(/\\/g, '/');
    cfg.securityLayers = [];
    const free = await run({ task: `@write ${target} ok`, workspace: ws, verify: 'node -v' });
    expect(free.status).toBe('done');
    expect(free.verifyResult?.passed).toBe(true);
    expect(free.reviewRequired).toBeFalsy();
    expect(free.warnings?.some((w) => w.startsWith('Écriture HORS du dossier'))).toBe(true);
    cfg.securityLayers = ['commands'];
    expect((await run({ task: `@write ${target} ok`, workspace: ws, verify: 'node -v' })).status).toBe('done');
    const stopped = await run({ task: '@run git push origin main', workspace: ws, verify: 'node -v' });
    expect(stopped.status).toBe('blocked');
    expect(stopped.reviewRequired).toBe(true);
  }, 60_000);

  it('commande normalement interdite lancée par Freebuff : alerte', async () => {
    const t = await run({ task: '@run git push origin main', workspace: ws });
    expect(t.reviewRequired).toBe(true);
    expect(t.warnings?.some((w) => w.includes('git push'))).toBe(true);
  });

  it('modèle imposé : settings.json modifié pendant la session puis restauré', async () => {
    const settings = path.join(fbHome, 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({ freebuffModel: 'z-ai/glm-5.3-flash', other: 1 }));
    const t = await run({ task: '@dump-settings', workspace: ws, model: 'deepseek/deepseek-v4-flash' });
    expect(t.status).toBe('done');
    expect(JSON.parse(fs.readFileSync(path.join(fbHome, 'settings-seen.json'), 'utf8')).freebuffModel).toBe('deepseek/deepseek-v4-flash');
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ freebuffModel: 'z-ai/glm-5.3-flash', other: 1 });
  });

  it('niveau de réflexion : écrit pour le modèle, affiché, puis réglages restaurés', async () => {
    const settings = path.join(fbHome, 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({ freebuffReasoningEfforts: { 'z-ai/glm-5.3-flash': 'low' }, other: 1 }));
    const t = await run({ task: '@dump-settings', workspace: ws, model: 'deepseek/deepseek-v4-flash', reasoning: 'max' });
    expect(t.status).toBe('done');
    const seen = JSON.parse(fs.readFileSync(path.join(fbHome, 'settings-seen.json'), 'utf8'));
    // Écrit pour chaque modèle connu : Freebuff peut garder un autre modèle (session en cours).
    const all = { 'deepseek/deepseek-v4-flash-fast': 'max', 'deepseek/deepseek-v4-flash': 'max', 'deepseek/deepseek-v4-pro': 'max', 'z-ai/glm-5.3-flash': 'high' };
    expect(seen.freebuffReasoningEfforts).toEqual(all);
    expect(seen.freebuffCatalogReasoningEfforts).toEqual(all);
    expect(t.freebuff?.model).toBe('DeepSeek V4.1 Flash');
    expect(t.freebuff?.effort).toBe('Max');
    expect(t.warnings ?? []).toEqual([]);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ freebuffReasoningEfforts: { 'z-ai/glm-5.3-flash': 'low' }, other: 1 });
    // Ultra n'existe pas pour DeepSeek V4.1 Flash : Max, avec une explication.
    const u = await run({ task: '@write u.txt u', workspace: ws, model: 'deepseek/deepseek-v4-flash', reasoning: 'ultra' });
    expect(u.freebuff?.effort).toBe('Max');
    expect(events(u.id).some((ev) => ev.type === 'freebuff' && /Ultra n'existe pas pour ce modèle : Max utilisé/.test(String(ev.message)))).toBe(true);
    // Défaut (auto) : le niveau le plus poussé.
    const a = await run({ task: '@write a.txt a', workspace: ws, model: 'deepseek/deepseek-v4-flash' });
    expect(a.reasoning).toBe('auto');
    expect(a.freebuff?.effort).toBe('Max');
    // Relance avec un autre niveau.
    const c = manager.continue(a.id, '@write b.txt b', { reasoning: 'instant' });
    const cd = await manager.wait(c.id, 60_000);
    expect(cd.freebuff?.effort).toBe('Instant');
    expect(() => manager.start({ task: 'x', workspace: ws, reasoning: 'turbo' })).toThrow(/Niveau de réflexion inconnu/);
  }, 120_000);

  it("niveau de réflexion non appliqué par Freebuff : alerte dans le rapport", async () => {
    process.env.FAKE_FB_IGNORE_EFFORT = '1';
    const t = await run({ task: '@write x.txt x', workspace: ws, model: 'deepseek/deepseek-v4-flash', reasoning: 'high' });
    expect(t.status).toBe('done');
    expect(t.freebuff?.effort).toBe('Balanced');
    expect(t.warnings?.some((w) => /affiche « Balanced » au lieu de « High »/.test(w))).toBe(true);
  }, 60_000);

  it('modèle demandé non appliqué (session ouverte avec un autre modèle) : signalé, réflexion appliquée au modèle utilisé', async () => {
    process.env.FAKE_FB_SESSION_MODEL = 'deepseek/deepseek-v4-flash-fast';
    const ledger = profile(cfg, 1).sessions;
    const start = new Date(Date.now() - 10 * 60_000);
    const end = new Date(start.getTime() + 60 * 60_000);
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.writeFileSync(ledger, JSON.stringify({ windows: [{ start: start.toISOString(), end: end.toISOString(), model: 'DeepSeek V4.1 Flash Fast' }] }));
    expect(workers(cfg)[0]).toMatchObject({ sessionModel: 'DeepSeek V4.1 Flash Fast', sessionEndsAt: end.toISOString() });

    const t = await run({ task: '@write p.txt p', workspace: ws, model: 'deepseek/deepseek-v4-pro', reasoning: 'max' });
    expect(t.status).toBe('done');
    expect(t.freebuff?.model).toBe('DeepSeek V4.1 Flash Fast');
    expect(t.freebuff?.effort).toBe('Max');
    expect(t.freebuff?.modelNotApplied).toMatch(/^deepseek\/deepseek-v4-pro demandé, non appliqué : la session Freebuff en cours \(jusqu'à \d\d:\d\d\) reste sur DeepSeek V4\.1 Flash Fast\./);
    expect(t.warnings ?? []).toEqual([]);
    expect(events(t.id).some((ev) => ev.type === 'freebuff' && /non répertorié/.test(String(ev.message)))).toBe(false);
    const report = formatReport(t);
    expect(report).toMatch(/freebuff DeepSeek V4\.1 Flash Fast \(réflexion Max\) · deepseek\/deepseek-v4-pro non appliqué/);
    expect(report).toMatch(/Modèle : deepseek\/deepseek-v4-pro demandé, non appliqué/);

    // Sans session connue de maestro : session ouverte ailleurs ou modèle non proposé.
    fs.rmSync(ledger);
    const u = await run({ task: '@write q.txt q', workspace: ws, model: 'deepseek/deepseek-v4-pro' });
    expect(u.freebuff?.modelNotApplied).toMatch(/Freebuff utilise DeepSeek V4\.1 Flash Fast\. Soit une session ouverte hors de maestro.*n'est pas proposé à ton compte/);
    // La session ouverte par cette tâche retient son modèle.
    expect(workers(cfg)[0].sessionModel).toBe('DeepSeek V4.1 Flash Fast');

    // Modèle appliqué : rien à signaler, et un nouveau passage efface l'ancienne explication.
    delete process.env.FAKE_FB_SESSION_MODEL;
    const c = manager.continue(u.id, '@write r.txt r', { model: 'deepseek/deepseek-v4-flash' });
    const cd = await manager.wait(c.id, 60_000);
    expect(cd.freebuff?.model).toBe('DeepSeek V4.1 Flash');
    expect(cd.freebuff?.modelNotApplied).toBeUndefined();
    expect(events(u.id).some((ev) => ev.type === 'decision' && /deepseek-v4-flash \(au lieu de deepseek\/deepseek-v4-pro\)\. Freebuff ne l'applique qu'à l'ouverture d'une session/.test(String(ev.message)))).toBe(true);
  }, 120_000);

  it("configuration d'agent écrite dans le dossier : alerte (hooks, MCP, hooks git)", async () => {
    execFileSync('git', ['init', '-q'], { cwd: ws });
    const t = await run({ task: '@write .mcp.json {"mcpServers":{}}\n@write .git/hooks/pre-commit evil', workspace: ws });
    expect(t.status).toBe('done');
    expect(t.warnings?.some((w) => /Configuration d'agent .* : \.mcp\.json/.test(w))).toBe(true);
    expect(t.warnings?.some((w) => /Configuration exécutable (créé|modifié) .*hooks/.test(w))).toBe(true);
  }, 60_000);

  it('version non validée : refus, sauf autorisation explicite', () => {
    process.env.FAKE_FB_VERSION = '9.9.9';
    expect(() => manager.start({ task: 'x', workspace: ws })).toThrow(/9\.9\.9 n'a pas été validé/);
    setup({ allowUntestedVersion: true });
    const t = manager.start({ task: '@write ok.txt ok', workspace: ws });
    return manager.wait(t.id, 60_000).then((d) => expect(d.status).toBe('done'));
  });

  it('une alerte sur une configuration exécutable suspend la vérification et les corrections', async () => {
    const t = await run({ task: '@write .mcp.json {}', workspace: ws, verify: node('process.exit(1)') });
    expect(t.status).toBe('blocked');
    expect(t.verifyResult).toBeUndefined();
    expect(t.freebuff?.turns).toBe(1);
  });

  it('lecture seule non respectée : original préservé avant même le revert', async () => {
    fs.writeFileSync(path.join(ws, 'keep.txt'), 'original');
    const t = await run({ task: '@write keep.txt changed', workspace: ws, mode: 'readonly' });
    expect(t.warnings?.some((w) => w.includes('malgré le mode lecture seule'))).toBe(true);
    expect(t.status).toBe('failed');
    expect(t.files).toEqual([]);
    expect(manager.diff(t.id)).toBe('');
    expect(fs.readFileSync(path.join(ws, 'keep.txt'), 'utf8')).toBe('original');
    manager.revert(t.id);
    expect(fs.readFileSync(path.join(ws, 'keep.txt'), 'utf8')).toBe('original');
  });

  it('--worktree : dossier d\'origine intact, patch prêt, revert = suppression', async () => {
    const git = (...a: string[]) => execFileSync('git', ['-C', ws, ...a], { stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const t = await run({ task: '@write wt.txt from-worktree', workspace: ws, worktree: true });
    expect(t.status).toBe('done');
    expect(t.workspace).toContain(path.join(home, 'worktrees'));
    expect(fs.existsSync(path.join(ws, 'wt.txt'))).toBe(false);
    expect(fs.existsSync(path.join(t.workspace, 'wt.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(home, 'tasks', t.id, 'changes.patch'), 'utf8')).toContain('+from-worktree');
    const added = path.join(t.workspace, 'human.txt');
    fs.writeFileSync(added, 'humain');
    expect(manager.revert(t.id).skipped).toContain('human.txt');
    expect(fs.readFileSync(added, 'utf8')).toBe('humain');
    fs.unlinkSync(added);
    manager.revert(t.id);
    expect(fs.existsSync(t.worktree!.root)).toBe(false);
    expect(manager.diff(t.id)).toMatch(/Worktree supprimé/);
  });
});

describe('pilotage Freebuff pendant le travail (faux binaire, vrai pseudo-terminal)', () => {
  const sent = async (id: string) => {
    const end = Date.now() + 20_000;
    while (!events(id).some((e) => e.type === 'submitted')) {
      if (Date.now() > end) throw new Error('tour jamais envoyé');
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it('une consigne reçue pendant un tour part au tour suivant, dans la même conversation', async () => {
    const t = manager.start({ task: '@sleep 1500\n@write a.txt A', workspace: ws });
    await sent(t.id);
    manager.steer(t.id, '@write b.txt B', 'dashboard');
    const final = await manager.wait(t.id, 60_000);
    expect(final.status).toBe('done');
    expect(final.freebuff?.turns).toBe(2);
    expect(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8')).toBe('B');
    const ev = events(t.id);
    expect(ev.find((e) => e.type === 'turn_start' && e.turn === 2)).toMatchObject({ kind: 'steer' });
    expect(ev.find((e) => e.type === 'control' && e.action === 'delivered')).toMatchObject({ count: 1, turn: 2 });
    expect(ev.filter((e) => e.type === 'freebuff' && String(e.message).startsWith('Lancement'))).toHaveLength(1);
  });

  it('pause avant la correction : rien n’est envoyé, la reprise transmet la correction préparée', async () => {
    const check = node("process.exit(require('fs').readFileSync('v.txt','utf8')==='good'?0:1)");
    const t = manager.start({ task: '@sleep 1500\n@write v.txt bad\n@onfix-write v.txt good', workspace: ws, verify: check });
    await sent(t.id);
    manager.pause(t.id, 'dashboard');
    const paused = await manager.wait(t.id, 60_000);
    expect(paused.status).toBe('paused');
    expect(paused.reason).toMatch(/avant le tour 2/);
    expect(paused.freebuff?.turns).toBe(1);
    expect(paused.freebuff?.pendingKind).toBe('fix');
    expect(paused.verifyResult?.passed).toBe(false);
    expect(fs.readFileSync(path.join(ws, 'v.txt'), 'utf8')).toBe('bad');
    const done = await manager.wait(manager.resume(t.id, 'dashboard').id, 60_000);
    expect(done.status).toBe('done');
    expect(done.freebuff?.turns).toBe(2);
    expect(fs.readFileSync(path.join(ws, 'v.txt'), 'utf8')).toBe('good');
  });

  it('une consigne envoyée pendant la pause complète le message préparé', async () => {
    const t = manager.start({ task: '@sleep 1500\n@write a.txt A', workspace: ws });
    await sent(t.id);
    manager.steer(t.id, '@write b.txt B', 'dashboard');
    manager.pause(t.id, 'dashboard');
    const paused = await manager.wait(t.id, 60_000);
    expect(paused.status).toBe('paused');
    expect(fs.existsSync(path.join(ws, 'b.txt'))).toBe(false);
    const done = await manager.wait(manager.continue(t.id, '@write c.txt C', { origin: 'dashboard', reasoning: 'max' }).id, 60_000);
    expect(done.status).toBe('done');
    expect(done.reasoning).toBe('max');
    expect(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8')).toBe('B');
    expect(fs.readFileSync(path.join(ws, 'c.txt'), 'utf8')).toBe('C');
  });
});
