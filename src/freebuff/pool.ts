import fs from 'node:fs';
import path from 'node:path';
import type { MaestroConfig } from '../config.js';
import { authStatus } from './auth.js';
import { SessionLedger } from './ledger.js';
import { readHolder, tryAcquireFreebuff } from './lock.js';
import { processAlive } from './pty.js';

export function profile(cfg: MaestroConfig, id: number) {
  const root = id === 1 ? cfg.home : path.join(cfg.home, 'freebuff-workers', String(id));
  return {
    id, root, profileHome: id === 1 ? undefined : root,
    home: id === 1 ? cfg.freebuff.home : path.join(root, '.config', 'manicode'),
    lock: path.join(root, 'locks', 'freebuff.lock'),
    paused: path.join(root, 'locks', 'paused.json'),
    sessions: path.join(root, 'freebuff-sessions.json'),
    marker: path.join(root, 'freebuff-settings.restore.json'),
  };
}

export function ledgerFor(cfg: MaestroConfig, id = 1): SessionLedger {
  // Le plafond est commun, y compris si on réduit le nombre de profils en cours de journée.
  const others = [1, 2, 3, 4].filter((i) => i !== id).map((i) => profile(cfg, i).sessions);
  return new SessionLedger(profile(cfg, id).sessions, cfg.freebuff.sessionMinutes, cfg.freebuff.sessionsPerDay, others);
}

export function workers(cfg: MaestroConfig) {
  return Array.from({ length: cfg.freebuff.workers ?? 2 }, (_, index) => {
    const p = profile(cfg, index + 1);
    const holder = readHolder(p.lock);
    const busy = holder && processAlive(holder.pid) ? holder.taskId : undefined;
    const auth = authStatus(p.home).ok;
    const paused = fs.existsSync(p.paused);
    const st = ledgerFor(cfg, p.id).status();
    const limited = !st.active && st.perDay > 0 && st.usedToday >= st.perDay;
    return {
      id: p.id, auth, paused, taskId: busy, busy: Boolean(busy), limited,
      available: auth && !paused && !busy && !limited,
      remainingSeconds: Math.floor(st.remainingMs / 1000),
      sessionEndsAt: st.active?.end ?? null,
      sessionModel: st.active?.model ?? null,
    };
  });
}

export class PoolBlocked extends Error {}

export async function reserve(cfg: MaestroConfig, taskId: string, signal: AbortSignal, pinned: number | undefined, notify: () => void) {
  let waiting = false;
  while (!signal.aborted) {
    const candidates = workers(cfg).filter((w) => w.auth && (pinned ? w.id === pinned : !w.paused));
    if (!candidates.length) throw new PoolBlocked(pinned
      ? 'Profil Freebuff ' + pinned + ' désactivé ou déconnecté. Réactive-le pour reprendre cette conversation.'
      : 'Tous les profils Freebuff sont en pause ou déconnectés. Vérifie maestro status.');
    // Réutiliser les fenêtres ouvertes avant de dépenser une session supplémentaire.
    candidates.sort((a, b) => Number(a.limited) - Number(b.limited) || b.remainingSeconds - a.remainingSeconds);
    for (const w of candidates) {
      if (w.busy || (w.limited && candidates.some((v) => !v.limited))) continue;
      const p = profile(cfg, w.id);
      const lease = tryAcquireFreebuff(p.lock, taskId);
      if (!lease) continue;
      if (!pinned && fs.existsSync(p.paused)) {
        lease.release();
        continue;
      }
      return { lease, profile: p };
    }
    if (!waiting) notify();
    waiting = true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('cancelled');
}
