import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Détection des écritures hors du dossier de travail pendant un tour d'un worker externe.
 * Deux sources : les chemins visés par ses outils d'écriture (certain), et un balayage borné
 * des dates de modification autour du dossier et dans le dossier personnel (indice).
 */

export interface PerimeterOptions {
  roots: string[];
  exclude: string[];
  since: number;
  depth: number;
  maxEntries: number;
  timeBudgetMs: number;
}

const NOISY_FILES = /^(.*\.(sqlite3?|db)-(wal|shm|journal)|\.claude\.json.*|\.bash_history|\.zsh_history|\.node_repl_history|\.python_history|\.lesshst|\.viminfo|\.wget-hsts|ntuser\.dat.*|ntuser\.ini|\.DS_Store|desktop\.ini)$/i;
const NOISY_DIRS = /^(AppData|Library|\.cache|\.npm|\.bun|\.yarn|\.pnpm-store|\.vscode|\.cursor|\.claude|\.codex|\.gemini|\.copilot|\.continue|\.aider[\w.-]*|\.local|\.gradle|\.m2|\.cargo|\.rustup|\.nuget|\.dotnet|\.docker|\.ollama|node_modules|\.git|\$Recycle\.Bin)$/i;

function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function isInside(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** Chemins visés par les outils d'écriture qui sortent du dossier de travail. */
export function outsideToolWrites(paths: string[], wsRoot: string): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const abs = path.isAbsolute(p) ? p : path.resolve(wsRoot, p);
    if (!isInside(abs, wsRoot)) out.add(abs);
  }
  return [...out].sort();
}

export function defaultPerimeter(wsRoot: string, excludes: string[]): Pick<PerimeterOptions, 'roots' | 'exclude'> {
  // Autour du dossier (dossiers voisins) et dans le dossier personnel ; le dossier lui-même est exclu.
  // Le dossier temporaire du système, partagé par tous les programmes, n'est jamais balayé (trop bruyant).
  const tmp = path.resolve(os.tmpdir());
  const parent = path.dirname(path.resolve(wsRoot));
  const roots = [...new Set([parent, os.homedir()].map((r) => path.resolve(r)))].filter((r) => norm(r) !== norm(tmp));
  return { roots, exclude: [path.resolve(wsRoot), tmp, ...excludes.map((e) => path.resolve(e))] };
}

/** Fichiers modifiés depuis `since` sous les racines (profondeur et temps bornés). */
export function scanOutside(o: PerimeterOptions): string[] {
  const found = new Set<string>();
  const started = Date.now();
  const excluded = o.exclude.map(norm);
  let seen = 0;
  for (const root of o.roots) {
    const stack: Array<[string, number]> = [[path.resolve(root), 0]];
    while (stack.length) {
      if (Date.now() - started > o.timeBudgetMs || seen > o.maxEntries) return [...found].sort();
      const [dir, depth] = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        seen++;
        const abs = path.join(dir, e.name);
        const n = norm(abs);
        if (excluded.some((x) => n === x || n.startsWith(x + path.sep))) continue;
        if (e.isDirectory()) {
          if (NOISY_DIRS.test(e.name)) continue;
          if (depth + 1 < o.depth) stack.push([abs, depth + 1]);
          continue;
        }
        if (!e.isFile() || NOISY_FILES.test(e.name)) continue;
        try {
          const st = fs.statSync(abs);
          if (st.mtimeMs >= o.since || st.birthtimeMs >= o.since) found.add(abs);
        } catch {
          /* disparu entre-temps */
        }
      }
    }
  }
  return [...found].sort();
}
