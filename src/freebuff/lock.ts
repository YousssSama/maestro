import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { killTree, processAlive, processImage } from './pty.js';

/** Un verrou par profil, partagé entre processus. */
export interface LockHolder {
  pid: number;
  taskId: string;
  workspace?: string;
  childPid?: number;
  /** Nom de l'exécutable lancé (freebuff.exe…), vérifié avant de tuer un orphelin. */
  childImage?: string;
  since: string;
}

export interface FreebuffLease {
  setChild(pid: number | undefined, image?: string): void;
  release(): void;
}

export function readHolder(lockFile: string): LockHolder | null {
  try {
    return JSON.parse(fs.readFileSync(lockFile, 'utf8')) as LockHolder;
  } catch {
    return null;
  }
}

/** Tue le Freebuff orphelin d'un maestro mort (en vérifiant le nom de l'image, contre la réutilisation de PID). */
function reapOrphan(holder: LockHolder): void {
  if (!holder.childPid || !processAlive(holder.childPid)) return;
  const image = (processImage(holder.childPid) ?? '').toLowerCase();
  const expected = (holder.childImage ?? 'freebuff').toLowerCase().replace(/\.exe$/, '');
  if (image && image.replace(/\.exe$/, '').endsWith(expected)) killTree(holder.childPid);
}

export function tryAcquireFreebuff(lockFile: string, taskId: string, workspace?: string): FreebuffLease | null {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const holderInfo: LockHolder = { pid: process.pid, taskId, workspace, since: new Date().toISOString() };
  const existing = readHolder(lockFile);
  if (existing && processAlive(existing.pid)) return null;
  const tmp = lockFile + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(holderInfo), { flag: 'wx' });
  try {
    if (existing) {
      // Un seul prétendant peut récupérer ce PID mort. Relire sous verrou.
      const guard = lockFile + '.reap';
      fs.linkSync(tmp, guard);
      try {
        const current = readHolder(lockFile);
        if (!current || current.pid !== existing.pid || processAlive(current.pid)) return null;
        reapOrphan(current);
        fs.unlinkSync(lockFile);
      } finally {
        fs.unlinkSync(guard);
      }
    }
    fs.linkSync(tmp, lockFile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      if (fs.existsSync(lockFile) && !readHolder(lockFile) && fs.existsSync(lockFile)) throw new Error('Verrou illisible : ' + lockFile);
      return null;
    }
    throw e;
  } finally {
    fs.unlinkSync(tmp);
  }
  let released = false;
  return {
    setChild(pid, image) {
      if (released) return;
      holderInfo.childPid = pid;
      holderInfo.childImage = image ? path.basename(image) : undefined;
      fs.writeFileSync(tmp, JSON.stringify(holderInfo));
      fs.renameSync(tmp, lockFile);
    },
    release() {
      if (released) return;
      released = true;
      const h = readHolder(lockFile);
      if (h && h.pid === process.pid && h.taskId === taskId) fs.rmSync(lockFile, { force: true });
    },
  };
}

export async function acquireFreebuff(
  lockFile: string, taskId: string, signal: AbortSignal, onWait?: (holder: LockHolder | null) => void,
): Promise<FreebuffLease> {
  while (!signal.aborted) {
    const lease = tryAcquireFreebuff(lockFile, taskId);
    if (lease) return lease;
    onWait?.(readHolder(lockFile));
    onWait = undefined;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('cancelled');
}
