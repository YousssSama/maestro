import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { InvalidCursor } from './activity.js';
import { readChangelog } from './changelog.js';
import { readClaudeUsage } from './claudeusage.js';
import type { MaestroConfig } from './config.js';
import { capabilities } from './capabilities.js';
import { authStatus } from './freebuff/auth.js';
import { describeLedger } from './freebuff/ledger.js';
import { readHolder } from './freebuff/lock.js';
import { processAlive } from './freebuff/pty.js';
import { resolveFreebuff } from './freebuff/resolve.js';
import { ledgerFor } from './freebuff/worker.js';
import { isOpenable, markDashboardSeen, type Opener, openWithSystem } from './opener.js';
import { SandboxError, Workspace } from './workspace.js';
import { workers } from './freebuff/pool.js';
import { ACTIVE_STATUSES, type TaskStore } from './store.js';
import { TaskInputError, type TaskManager } from './tasks.js';
import { redactField, redactSecrets } from './redact.js';
import { VERSION } from './version.js';
import { apiWorkerStatus } from './workerstatus.js';

const PAGE_URL = new URL('../assets/dashboard.html', import.meta.url);

interface DashboardOptions {
  cfg: MaestroConfig;
  store: TaskStore;
  /** Si fourni, les annulations des tâches de ce processus sont immédiates. */
  manager?: TaskManager;
  port: number;
  quiet?: boolean;
  /** Ouverture d'un fichier ou d'un dossier par le système (remplaçable dans les tests). */
  open?: Opener;
}

function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8'): void {
  const payload = typeof body === 'string' ? body : JSON.stringify(body, redactField);
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(payload);
}

/**
 * Tableau de bord local (lecture des tâches de ~/.maestro). Écoute uniquement sur 127.0.0.1,
 * vérifie l'en-tête Host (anti DNS-rebinding) et exige un en-tête personnalisé pour les actions.
 * Renvoie l'URL, ou null si le port est déjà pris (un autre maestro sert déjà le tableau de bord).
 */
export function startDashboard(o: DashboardOptions): Promise<string | null> {
  const allowedHosts = new Set([`127.0.0.1:${o.port}`, `localhost:${o.port}`]);
  const open = o.open ?? openWithSystem;
  let seenAt = 0;
  const readBody = async (req: http.IncomingMessage): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 16_384) return { ok: false, status: 413, error: 'Message trop long.' };
      chunks.push(chunk as Buffer);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
      return { ok: true, body: body && typeof body === 'object' ? (body as Record<string, unknown>) : {} };
    } catch {
      return { ok: false, status: 400, error: 'Message JSON invalide.' };
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host ?? '')) return send(res, 403, { error: 'host refusé' });
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${o.port}`);
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(PAGE_URL, 'utf8');
        res.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
        return send(res, 200, html, 'text/html; charset=utf-8');
      }

      if (req.method === 'GET' && url.pathname === '/replay.js') {
        return send(res, 200, fs.readFileSync(new URL('../assets/replay.js', import.meta.url), 'utf8'), 'text/javascript; charset=utf-8');
      }

      if (parts[0] !== 'api') return send(res, 404, { error: 'introuvable' });

      if (req.method === 'GET' && url.pathname === '/api/capabilities') {
        return send(res, 200, capabilities(o.cfg, o.manager));
      }

      if (req.method === 'GET' && url.pathname === '/api/claude-usage') {
        // Limites Claude (5 h, semaine) relevées par la barre d'état de Claude Code (dist/statusline.js).
        return send(res, 200, readClaudeUsage(o.cfg.home));
      }

      if (req.method === 'GET' && url.pathname === '/api/changelog') {
        // Nouveautés (NOUVEAUTES.md), relues à chaque appel : une entrée ajoutée s'affiche sans redémarrer.
        return send(res, 200, readChangelog());
      }

      if (req.method === 'GET' && parts[1] === 'info') {
        let fbVersion: string | null = null;
        let fbError: string | null = null;
        try {
          fbVersion = resolveFreebuff(o.cfg.freebuff).version;
        } catch (err) {
          fbError = (err as Error).message;
        }
        const st = ledgerFor(o.cfg).status();
        const holder = readHolder(path.join(o.cfg.home, 'locks', 'freebuff.lock'));
        return send(res, 200, {
          version: VERSION,
          defaultProvider: o.cfg.defaultProvider,
          freebuff: {
            debugScreen: o.cfg.freebuff.debugScreen,
            version: fbVersion,
            error: fbError,
            auth: authStatus(o.cfg.freebuff.home).ok,
            workers: workers(o.cfg),
            session: describeLedger(st),
            remainingMs: st.remainingMs,
            usedToday: st.usedToday,
            perDay: st.perDay,
            busyWith: holder && processAlive(holder.pid) ? holder.taskId : null,
          },
          // Workers API joignables : sonde locale pour un serveur sur la machine, présence de clé sinon.
          apiWorkers: await apiWorkerStatus(o.cfg),
          provider: o.cfg.provider.name,
          model: o.cfg.provider.model,
          baseUrl: o.cfg.provider.baseUrl,
          keyConfigured: Boolean(o.cfg.provider.apiKey),
          home: o.cfg.home,
        });
      }

      if (req.method === 'GET' && parts[1] === 'tasks' && parts.length === 2) {
        // Une page ouverte interroge la liste toutes les 2 s : maestro évite alors d'en ouvrir une autre.
        if (Date.now() - seenAt > 5000) {
          seenAt = Date.now();
          markDashboardSeen(o.cfg.home);
        }
        const tasks = o.store.list().map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          mode: t.mode,
          provider: t.provider,
          workerId: t.freebuff?.workerId,
          batch: t.batch,
          turns: t.freebuff?.turns ?? 0,
          warnings: t.warnings?.length ?? 0,
          reviewRequired: t.reviewRequired ?? false,
          workspace: t.workspace,
          model: t.model,
          createdAt: t.createdAt,
          startedAt: t.startedAt,
          endedAt: t.endedAt,
          updatedAt: t.updatedAt,
          steps: t.steps,
          maxSteps: t.maxSteps,
          runs: t.runs,
          usage: t.usage,
          files: t.files.length,
          added: t.files.reduce((s, f) => s + f.added, 0),
          removed: t.files.reduce((s, f) => s + f.removed, 0),
          verify: t.verifyResult ? { passed: t.verifyResult.passed, attempt: t.verifyResult.attempt } : null,
        }));
        return send(res, 200, { tasks, active: tasks.filter((t) => ACTIVE_STATUSES.has(t.status)).length });
      }

      if (parts[1] === 'tasks' && parts[2]) {
        const id = o.store.resolveId(decodeURIComponent(parts[2]));
        const task = id ? o.store.get(id) : null;
        if (!task || !id) return send(res, 404, { error: 'tâche introuvable' });

        if (req.method === 'GET' && parts.length === 3) {
          const activity = o.store.activity(id, '0', 600, true);
          const { freebuff, ...publicTask } = task;
          const { pendingPrompt, submission, ...publicWorker } = freebuff ?? {};
          return send(res, 200, {
            task: { ...publicTask, freebuff: freebuff ? { ...publicWorker, phase: submission?.phase } : undefined },
            events: activity.events, activityCursor: activity.cursor, incomplete: activity.incomplete || activity.partial,
            controls: o.store.pendingControls(id).map(({ kind, actor, at, text }) => ({ kind, actor, at, text })),
          });
        }
        if (req.method === 'GET' && parts[3] === 'events') {
          return send(res, 200, o.store.activity(id, url.searchParams.get('after') ?? '0', Number(url.searchParams.get('limit') ?? 200)));
        }
        if (req.method === 'GET' && parts[3] === 'screen') {
          if (!o.cfg.freebuff.debugScreen) return send(res, 404, { error: 'Écran de diagnostic désactivé' });
          let screen = '';
          try {
            screen = fs.readFileSync(path.join(o.store.dir(id), 'screen.txt'), 'utf8');
          } catch {
            screen = '';
          }
          return send(res, 200, redactSecrets(screen), 'text/plain; charset=utf-8');
        }
        if (req.method === 'GET' && parts[3] === 'diff') {
          let diff = '';
          try {
            diff = o.manager ? o.manager.diff(id) : '';
          } catch (err) {
            diff = `Diff indisponible : ${(err as Error).message}`;
          }
          return send(res, 200, redactSecrets(diff), 'text/plain; charset=utf-8');
        }
        if (req.method === 'GET' && parts[3] === 'preview') {
          if (!o.manager) return send(res, 503, { error: 'Gestionnaire indisponible.' });
          return send(res, 200, o.manager.previewRevert(id));
        }
        if (req.method === 'POST' && parts.length === 4 && ['resume', 'continue', 'acknowledge', 'pause', 'steer', 'revert'].includes(parts[3]!)) {
          if (req.headers['x-maestro'] !== '1') return send(res, 403, { error: 'en-tête x-maestro requis' });
          if (!o.manager) return send(res, 503, { error: 'Gestionnaire indisponible.' });
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req) {
            if ((size += chunk.length) > 16_384) return send(res, 413, { error: 'Message trop long.' });
            chunks.push(chunk);
          }
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch { return send(res, 400, { error: 'Message JSON invalide.' }); }
          const current = o.store.get(id);
          const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
          // Pilotage d'une tâche active : la date de mise à jour change sans cesse, seul le statut est contrôlé.
          if (parts[3] === 'pause' || parts[3] === 'steer') {
            if (!current || !ACTIVE_STATUSES.has(current.status)) return send(res, 409, { error: 'La tâche n’est plus en cours. Actualise le détail.' });
            if (parts[3] === 'steer' && !text(body?.message)) return send(res, 400, { error: 'Ajoute une consigne.' });
            const t = parts[3] === 'pause' ? o.manager.pause(id, 'dashboard') : o.manager.steer(id, body.message, 'dashboard');
            return send(res, 202, { id, status: t.status });
          }
          if (!current || body?.updatedAt !== current.updatedAt || ACTIVE_STATUSES.has(current.status)) {
            return send(res, 409, { error: 'La tâche a changé. Actualise le détail.' });
          }
          if (parts[3] === 'acknowledge') {
            o.store.appendEvent(id, { type: 'acknowledged', actor: 'dashboard', run: current.runs, message: 'Incident lu. La revue reste indépendante.' });
            return send(res, 200, { ok: true });
          }
          if (parts[3] === 'revert') {
            // Jamais forcée depuis le tableau : les retouches extérieures sont préservées.
            const r = o.manager.revert(id, false, false, 'dashboard');
            return send(res, 200, { reverted: r.reverted, skipped: r.skipped, uncovered: r.task.otherChanges });
          }
          if (parts[3] === 'continue' && !text(body.message)) {
            return send(res, 400, { error: 'Ajoute une consigne de reprise.' });
          }
          const result = parts[3] === 'resume' ? o.manager.resume(id, 'dashboard')
            : o.manager.continue(id, body.message, { origin: 'dashboard', reviewed: body.reviewed === true, reasoning: text(body.reasoning), model: text(body.model) });
          return send(res, 202, { id, status: result.status, reason: result.reason });
        }
        if (req.method === 'POST' && parts.length === 4 && (parts[3] === 'open' || parts[3] === 'delete')) {
          if (req.headers['x-maestro'] !== '1') return send(res, 403, { error: 'en-tête x-maestro requis' });
          const read = await readBody(req);
          if (!read.ok) return send(res, read.status, { error: read.error });
          if (parts[3] === 'open') {
            // Dossier de la tâche, ou un fichier affichable qu'elle contient (jamais un exécutable ni un script).
            const rel = typeof read.body.path === 'string' ? read.body.path.trim() : '';
            const ws = Workspace.open(task.workspace);
            if (!rel) {
              open(ws.root);
              return send(res, 200, { opened: ws.root });
            }
            if (!isOpenable(rel)) return send(res, 400, { error: 'Ce type de fichier ne s’ouvre pas depuis le tableau de bord (pages, images, PDF et textes seulement).' });
            const { abs } = ws.resolve(rel, 'read');
            if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(res, 404, { error: `Fichier introuvable : ${rel}` });
            open(abs);
            return send(res, 200, { opened: abs });
          }
          if (!o.manager) return send(res, 503, { error: 'Gestionnaire indisponible.' });
          if (read.body.updatedAt !== task.updatedAt) return send(res, 409, { error: 'La tâche a changé. Actualise le détail.' });
          return send(res, 200, { deleted: o.manager.delete(id) });
        }
        if (req.method === 'POST' && parts[3] === 'cancel') {
          if (req.headers['x-maestro'] !== '1') return send(res, 403, { error: 'en-tête x-maestro requis' });
          if (!ACTIVE_STATUSES.has(task.status)) return send(res, 409, { error: 'tâche déjà terminée' });
          if (o.manager) o.manager.cancel(id, 'dashboard');
          else {
            o.store.requestCancel(id);
            o.store.appendEvent(id, { type: 'cancel_requested', actor: 'dashboard' });
          }
          return send(res, 202, { ok: true });
        }
      }
      return send(res, 404, { error: 'introuvable' });
    } catch (err) {
      const status = err instanceof SandboxError ? 400 : err instanceof TaskInputError || err instanceof InvalidCursor ? 409 : 500;
      return send(res, status, { error: (err as Error).message });
    }
  });

  return new Promise((resolve) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (!o.quiet) process.stderr.write(`[maestro] tableau de bord non démarré : ${err.code === 'EADDRINUSE' ? `port ${o.port} déjà utilisé` : err.message}\n`);
      resolve(null);
    });
    server.listen(o.port, '127.0.0.1', () => {
      // En mode MCP, le tableau de bord ne doit pas empêcher le processus de s'arrêter.
      if (o.quiet) server.unref();
      resolve(`http://127.0.0.1:${o.port}`);
    });
  });
}

/** Tableau de bord déjà servi par un autre processus maestro sur ce port (session Claude voisine). */
export function probeDashboard(port: number, timeoutMs = 1500): Promise<string | null> {
  const url = `http://127.0.0.1:${port}`;
  return new Promise((resolve) => {
    const req = http.get(`${url}/api/capabilities`, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { if (data.length < 200_000) data += c; });
      res.on('end', () => {
        try {
          const v = JSON.parse(data) as { freebuff?: unknown; dashboard?: unknown };
          resolve(res.statusCode === 200 && v.freebuff ? url : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}
