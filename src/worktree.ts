import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Option --worktree : la tâche travaille dans un worktree git jetable (HEAD détaché) au lieu du
 * dossier de l'utilisateur. Rien ne touche son dossier ; le diff de la tâche s'applique ensuite
 * avec `git apply`, ou s'oublie en supprimant le worktree (task_revert).
 */

export interface WorktreeInfo {
  /** Dossier de travail de la tâche dans le worktree. */
  path: string;
  /** Racine du worktree. */
  root: string;
  /** Dossier d'origine demandé. */
  source: string;
  repoTop: string;
  head: string;
  /** Le dossier d'origine avait des modifications non commitées (absentes du worktree). */
  dirtySource: boolean;
}

export class WorktreeError extends Error {}

function git(args: string[], cwd: string): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    windowsHide: true,
  }).trim();
}

export function createWorktree(source: string, home: string, taskId: string): WorktreeInfo {
  let repoTop: string;
  let head: string;
  try {
    repoTop = path.resolve(git(['rev-parse', '--show-toplevel'], source));
    head = git(['rev-parse', 'HEAD'], source);
  } catch {
    throw new WorktreeError(`--worktree demande un dépôt git avec au moins un commit : ${source} n'en est pas un.`);
  }
  const root = path.join(home, 'worktrees', taskId);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  try {
    git(['worktree', 'add', '--detach', root, head], repoTop);
  } catch (err) {
    throw new WorktreeError(`Création du worktree impossible : ${(err as Error).message.split('\n')[0]}`);
  }
  const relInRepo = path.relative(repoTop, path.resolve(source));
  let dirtySource = false;
  try {
    dirtySource = git(['status', '--porcelain', '--untracked-files=no'], source).length > 0;
  } catch {
    /* sans importance */
  }
  return { path: path.join(root, relInRepo), root, source: path.resolve(source), repoTop, head, dirtySource };
}

/** Le worktree entier disparaîtra. Refuser les chemins hors journal, même ignorés par Git. */
export function worktreeDrift(info: WorktreeInfo, paths: string[]): string[] {
  const known = new Set(paths.map((p) => path.resolve(info.path, p)));
  const drift: string[] = [];
  if (git(['rev-parse', 'HEAD'], info.root) !== info.head) drift.push('HEAD');
  const status = execFileSync('git', ['-C', info.root, 'status', '--porcelain=v1', '-z', '--no-renames', '--ignored', '--untracked-files=all'], {
    encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  for (const row of status.split('\0')) {
    if (!row) continue;
    const rel = row.slice(3);
    if (![' ', '?', '!'].includes(row[0]!) || !known.has(path.resolve(info.root, rel))) drift.push(rel);
  }
  return drift;
}

export function removeWorktree(info: WorktreeInfo): void {
  // Un refus de Git (verrou, dossier remplacé…) doit préserver le répertoire.
  git(['worktree', 'remove', '--force', info.root], info.repoTop);
}
