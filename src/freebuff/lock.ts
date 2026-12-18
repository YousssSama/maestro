import fs from 'node:fs';
import path from 'node:path';
import { killTree, processAlive, processImage } from './pty.js';

/**
 * Un seul pseudo-terminal Freebuff à la fois, sur toute la machine : file d'attente dans le
 * processus + verrou fichier entre processus maestro. Le verrou mémorise le PID du Freebuff
 * lancé : si son maestro meurt, le suivant tue ce Freebuff orphelin avant de prendre la place.
 */

export interface LockHolder {
  pid: number;
  taskId: string;
  childPid?: number;
  /** Nom de l'exécutable lancé (freebuff.exe…), vérifié avant de tuer un orphelin. */
  childImage?: string;
  since: string;
}

export interface FreebuffLease {
  setChild(pid: number | undefined, image?: string): void;
  release(): void;
}

let chain: Promise<void> = Promise.resolve();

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

export async function acquireFreebuff(
  lockFile: string,
  taskId: string,
  signal: AbortSignal,
  onWait?: (holder: LockHolder | null) => void,
): Promise<FreebuffLease> {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  // 1) file d'attente locale
  const prev = chain;
  let releaseLocal!: () => void;
  const mine = new Promise<void>((r) => (releaseLocal = r));
  chain = prev.then(() => mine);
  const aborted = new Promise<'aborted'>((r) => {
    if (signal.aborted) r('aborted');
    signal.addEventListener('abort', () => r('aborted'), { once: true });
  });
  let waitingNotified = false;
  const notify = (h: LockHolder | null) => {
    if (waitingNotified) return;
    waitingNotified = true;
    onWait?.(h);
  };
  const ready = prev.then(() => 'ready' as const);
  const first = await Promise.race([ready, new Promise<'pending'>((r) => setTimeout(() => r('pending'), 50))]);
  if (first === 'pending') notify(null);
  if ((await Promise.race([ready, aborted])) === 'aborted') {
    releaseLocal();
    throw new Error('cancelled');
  }
  // 2) verrou inter-processus
  const holderInfo: LockHolder = { pid: process.pid, taskId, since: new Date().toISOString() };
  for (;;) {
    if (signal.aborted) {
      releaseLocal();
      throw new Error('cancelled');
    }
    try {
      fs.writeFileSync(lockFile, JSON.stringify(holderInfo), { flag: 'wx' });
      break;
    } catch {
      const holder = readHolder(lockFile);
      if (!holder || !processAlive(holder.pid) || (holder.pid === process.pid && holder.taskId !== taskId)) {
        if (holder && holder.pid !== process.pid) reapOrphan(holder);
        fs.rmSync(lockFile, { force: true });
        continue;
      }
      notify(holder);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  let released = false;
  return {
    setChild(pid, image) {
      if (released) return;
      holderInfo.childPid = pid;
      holderInfo.childImage = image ? path.basename(image) : undefined;
      fs.writeFileSync(lockFile, JSON.stringify(holderInfo));
    },
    release() {
      if (released) return;
      released = true;
      const h = readHolder(lockFile);
      if (h && h.pid === process.pid && h.taskId === taskId) fs.rmSync(lockFile, { force: true });
      releaseLocal();
    },
  };
}
