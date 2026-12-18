import fs from 'node:fs';
import path from 'node:path';
import type { Journal } from './journal.js';
import type { Workspace } from './workspace.js';

/**
 * Instantané du dossier de travail autour de chaque tour d'un worker externe (Freebuff écrit
 * lui-même les fichiers : maestro ne voit pas passer les écritures). Avant le tour, l'état
 * d'origine de chaque fichier encore inconnu est capturé dans le journal ; après le tour, les
 * fichiers apparus y sont déclarés « créés ». Diff et revert du journal restent inchangés.
 */

export interface SnapshotOptions {
  /** Au-delà, le fichier n'est pas copié : sa modification est signalée comme non annulable. */
  maxFileBytes: number;
  maxFiles: number;
}

const DEFAULTS: SnapshotOptions = { maxFileBytes: 5 * 1024 * 1024, maxFiles: 25_000 };

interface FileSig {
  size: number;
  mtimeMs: number;
}

export interface TurnDelta {
  /** Fichiers créés, modifiés ou supprimés pendant le tour. */
  changed: string[];
  /** Fichiers trop gros pour être capturés, modifiés pendant le tour (non annulables). */
  uncaptured: string[];
}

export class TurnSnapshot {
  private index = new Map<string, FileSig>();
  private readonly opts: SnapshotOptions;
  truncated = false;

  constructor(
    private readonly ws: Workspace,
    private readonly journal: Journal,
    opts: Partial<SnapshotOptions> = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  /** Parcourt le dossier (y compris les fichiers sensibles, jamais affichés) hors dossiers ignorés. */
  private scan(): Map<string, FileSig> {
    const out = new Map<string, FileSig>();
    const stack = [this.ws.root];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        this.truncated = true;
        continue;
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        const rel = this.ws.rel(abs);
        if (e.name.toLowerCase() === '.git') continue;
        if (e.isDirectory()) {
          if (e.name === '.git' || this.ws.isIgnored(rel, true)) continue;
          stack.push(abs);
        } else if (e.isFile()) {
          if (this.ws.isIgnored(rel, false)) continue;
          try {
            const st = fs.statSync(abs);
            out.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
          } catch {
            this.truncated = true;
            continue;
          }
          if (out.size >= this.opts.maxFiles) {
            this.truncated = true;
            return out;
          }
        }
      }
    }
    return out;
  }

  /** Avant un tour. Renvoie le nombre de fichiers suivis. */
  beforeTurn(): number {
    this.index = this.scan();
    const capture: string[] = [];
    for (const [rel, sig] of this.index) if (sig.size <= this.opts.maxFileBytes && !this.journal.has(rel)) capture.push(rel);
    this.journal.beforeMany(capture);
    return this.index.size;
  }

  /** Après un tour : déclare les fichiers créés et renvoie ce qui a bougé pendant le tour. */
  afterTurn(): TurnDelta {
    const now = this.scan();
    const created: string[] = [];
    const changed: string[] = [];
    const uncaptured: string[] = [];
    for (const [rel, sig] of now) {
      const prev = this.index.get(rel);
      const moved = !prev || prev.size !== sig.size || prev.mtimeMs !== sig.mtimeMs;
      if (!moved) continue;
      changed.push(rel);
      if (!prev && !this.journal.has(rel)) {
        if (!this.truncated && sig.size <= this.opts.maxFileBytes) created.push(rel);
        else uncaptured.push(rel);
      } else if (prev && !this.journal.has(rel)) {
        uncaptured.push(rel);
      }
    }
    for (const rel of this.index.keys()) {
      if (now.has(rel)) continue;
      changed.push(rel);
      if (!this.journal.has(rel)) uncaptured.push(rel);
    }
    this.journal.markCreated(created);
    this.index = now;
    return { changed: changed.sort(), uncaptured: uncaptured.sort() };
  }
}
