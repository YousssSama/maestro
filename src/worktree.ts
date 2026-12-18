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

export function removeWorktree(info: WorktreeInfo): void {
  try {
    git(['worktree', 'remove', '--force', info.root], info.repoTop);
  } catch {
    fs.rmSync(info.root, { recursive: true, force: true });
    try {
      git(['worktree', 'prune'], info.repoTop);
    } catch {
      /* rien à nettoyer */
    }
  }
}
