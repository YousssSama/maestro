import fs from 'node:fs';
import http from 'node:http';
import type { MaestroConfig } from './config.js';
import { ACTIVE_STATUSES, type TaskStore } from './store.js';
import type { TaskManager } from './tasks.js';
import { VERSION } from './version.js';

const PAGE_URL = new URL('../assets/dashboard.html', import.meta.url);

interface DashboardOptions {
  cfg: MaestroConfig;
  store: TaskStore;
  /** Si fourni, les annulations des tâches de ce processus sont immédiates. */
  manager?: TaskManager;
  port: number;
  quiet?: boolean;
}

function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8'): void {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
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

  const server = http.createServer((req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host ?? '')) return send(res, 403, { error: 'host refusé' });
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${o.port}`);
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(PAGE_URL, 'utf8');
        res.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
        return send(res, 200, html, 'text/html; charset=utf-8');
      }

      if (parts[0] !== 'api') return send(res, 404, { error: 'introuvable' });

      if (req.method === 'GET' && parts[1] === 'info') {
        return send(res, 200, {
          version: VERSION,
          provider: o.cfg.provider.name,
          model: o.cfg.provider.model,
          baseUrl: o.cfg.provider.baseUrl,
          keyConfigured: Boolean(o.cfg.provider.apiKey),
          home: o.cfg.home,
        });
      }

      if (req.method === 'GET' && parts[1] === 'tasks' && parts.length === 2) {
        const tasks = o.store.list().map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          mode: t.mode,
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
          return send(res, 200, { task, events: o.store.events(id, 600) });
        }
        if (req.method === 'GET' && parts[3] === 'diff') {
          let diff = '';
          try {
            diff = o.manager ? o.manager.diff(id) : '';
          } catch (err) {
            diff = `Diff indisponible : ${(err as Error).message}`;
          }
          return send(res, 200, diff, 'text/plain; charset=utf-8');
        }
        if (req.method === 'POST' && parts[3] === 'cancel') {
          if (req.headers['x-maestro'] !== '1') return send(res, 403, { error: 'en-tête x-maestro requis' });
          if (!ACTIVE_STATUSES.has(task.status)) return send(res, 409, { error: 'tâche déjà terminée' });
          if (o.manager) o.manager.cancel(id);
          else o.store.requestCancel(id);
          return send(res, 202, { ok: true });
        }
      }
      return send(res, 404, { error: 'introuvable' });
    } catch (err) {
      return send(res, 500, { error: (err as Error).message });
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
