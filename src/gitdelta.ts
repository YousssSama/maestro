import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Journal } from './journal.js';
import type { Workspace } from './workspace.js';

// ---------------------------------------------------------------------------
// Détection des fichiers modifiés par des commandes (hors journal), via git.

export type GitSnapshot = { top: string; entries: Map<string, string> } | null;

export function gitSnapshot(root: string): GitSnapshot {
  try {
    const top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    const raw = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    const entries = new Map<string, string>();
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length && entries.size < 5000; i++) {
      const rec = parts[i]!;
      if (rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      const file = rec.slice(3);
      if (xy.includes('R') || xy.includes('C')) i++; // l'ancien nom suit
      const abs = path.resolve(top, file);
      let fp = 'missing';
      try {
        const st = fs.statSync(abs);
        fp = st.size > 5 * 1024 * 1024 ? `big:${st.size}:${st.mtimeMs}` : createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
      } catch {
        /* supprimé */
      }
      entries.set(abs, fp);
    }
    return { top, entries };
  } catch {
    return null;
  }
}

export function gitDelta(before: GitSnapshot, after: GitSnapshot, ws: Workspace, journal: Journal): string[] {
  if (!before || !after) return [];
  const changed = new Set<string>();
  for (const [abs, fp] of after.entries) if (before.entries.get(abs) !== fp) changed.add(abs);
  for (const abs of before.entries.keys()) if (!after.entries.has(abs)) changed.add(abs);
  const out: string[] = [];
  for (const abs of changed) {
    const rel = ws.rel(abs);
    if (rel.startsWith('..') || path.isAbsolute(rel) || journal.has(rel)) continue;
    out.push(rel);
  }
  return out.sort();
}
