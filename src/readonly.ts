import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from './workspace.js';

/** Copie indépendante, sans lien ni métadonnées Git. Ce n'est pas une isolation du processus. */
export async function withReadonlyCopy<T>(
  source: Workspace,
  taskId: string,
  signal: AbortSignal,
  run: (copy: Workspace, journalDir: string) => Promise<T>,
): Promise<T> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-readonly-'));
  try {
    // Freebuff retrouve les conversations par nom de dossier, même en cas de reprise.
    const dest = path.join(parent, `review-${taskId}`);
    const fromSource = path.relative(await fs.realpath(source.root), await fs.realpath(parent));
    if (!path.isAbsolute(fromSource) && fromSource.split(path.sep)[0] !== '..') {
      throw new Error('Choisis un dossier temporaire hors de la source pour la copie de lecture seule.');
    }
    await fs.mkdir(dest);
    let count = 0;
    let bytes = 0;
    for await (const { rel, size } of source.walk(source.root, 25_001)) {
      signal.throwIfAborted();
      if (rel.split('/').some((p) => p.toLowerCase() === '.git')) continue;
      bytes += size;
      if (++count > 25_000 || bytes > 512 * 1024 * 1024) {
        throw new Error('Copie de lecture seule trop volumineuse (25 000 fichiers ou 512 Mio). Cible un sous-dossier.');
      }
      const target = path.join(dest, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const { abs } = source.resolve(rel, 'read');
      await fs.copyFile(abs, target, fs.constants.COPYFILE_EXCL);
    }
    signal.throwIfAborted();
    return await run(Workspace.open(dest), path.join(parent, 'journal'));
  } finally {
    await fs.rm(parent, { recursive: true, force: true, maxRetries: 3 });
  }
}
