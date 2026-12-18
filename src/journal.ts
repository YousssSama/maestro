import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch, diffLines } from 'diff';
import { isSecretPath, looksBinary, type Workspace } from './workspace.js';

export interface FileChange {
  path: string;
  status: 'created' | 'modified' | 'deleted';
  added: number;
  removed: number;
  binary?: boolean;
  /** Fichier sensible (.env, clés…) : jamais de contenu dans les diffs ni les rapports. */
  secret?: boolean;
}

interface Entry {
  /** Le fichier existait-il avant la première modification par la tâche ? */
  existed: boolean;
  blob?: string;
  /** Empreinte du contenu laissé par la tâche (détection des retouches ultérieures). */
  settled?: string | null;
}

function sha(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function readOrNull(abs: string): Buffer | null {
  try {
    return fs.readFileSync(abs);
  } catch {
    return null;
  }
}

/**
 * Journal des fichiers touchés par une tâche : capture l'état d'origine avant la première
 * écriture, ce qui permet diff exact et annulation (revert), sans dépendre de git.
 */
export class Journal {
  private index: Record<string, Entry>;
  private readonly indexFile: string;
  private readonly blobDir: string;

  constructor(
    dir: string,
    private readonly ws: Workspace,
  ) {
    this.blobDir = path.join(dir, 'blobs');
    this.indexFile = path.join(dir, 'journal.json');
    fs.mkdirSync(this.blobDir, { recursive: true });
    this.index = fs.existsSync(this.indexFile) ? (JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as Record<string, Entry>) : {};
  }

  private save(): void {
    const tmp = `${this.indexFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.index, null, 2));
    fs.renameSync(tmp, this.indexFile);
  }

  paths(): string[] {
    return Object.keys(this.index).sort();
  }

  has(rel: string): boolean {
    return rel in this.index;
  }

  /** À appeler juste avant toute écriture / suppression d'un fichier. */
  before(rel: string): void {
    if (this.capture(rel)) this.save();
  }

  /** Capture l'état d'origine de plusieurs fichiers (un seul enregistrement de l'index). */
  beforeMany(rels: Iterable<string>): void {
    let dirty = false;
    for (const rel of rels) dirty = this.capture(rel) || dirty;
    if (dirty) this.save();
  }

  /** Fichiers apparus pendant un tour d'un worker externe : leur état d'origine est « absent ». */
  markCreated(rels: Iterable<string>): void {
    let dirty = false;
    for (const rel of rels) {
      if (rel in this.index) continue;
      this.index[rel] = { existed: false };
      dirty = true;
    }
    if (dirty) this.save();
  }

  private capture(rel: string): boolean {
    if (rel in this.index) return false;
    const abs = path.join(this.ws.root, rel);
    const buf = readOrNull(abs);
    if (buf === null) {
      this.index[rel] = { existed: false };
    } else {
      const blob = sha(buf);
      const blobPath = path.join(this.blobDir, blob);
      if (!fs.existsSync(blobPath)) fs.writeFileSync(blobPath, buf);
      this.index[rel] = { existed: true, blob };
    }
    return true;
  }

  private original(rel: string): Buffer | null {
    const e = this.index[rel];
    if (!e?.existed || !e.blob) return null;
    return fs.readFileSync(path.join(this.blobDir, e.blob));
  }

  changes(): FileChange[] {
    const out: FileChange[] = [];
    for (const rel of this.paths()) {
      const before = this.original(rel);
      const after = readOrNull(path.join(this.ws.root, rel));
      if (before === null && after === null) continue;
      if (before !== null && after !== null && before.equals(after)) continue;
      const status: FileChange['status'] = before === null ? 'created' : after === null ? 'deleted' : 'modified';
      if (isSecretPath(rel)) {
        out.push({ path: rel, status, added: 0, removed: 0, secret: true });
        continue;
      }
      if ((before && looksBinary(before)) || (after && looksBinary(after))) {
        out.push({ path: rel, status, added: 0, removed: 0, binary: true });
        continue;
      }
      let added = 0;
      let removed = 0;
      for (const part of diffLines(normalizeEol(before?.toString('utf8') ?? ''), normalizeEol(after?.toString('utf8') ?? ''))) {
        if (part.added) added += part.count ?? 0;
        else if (part.removed) removed += part.count ?? 0;
      }
      out.push({ path: rel, status, added, removed });
    }
    return out;
  }

  diff(filter?: string): string {
    const chunks: string[] = [];
    for (const change of this.changes()) {
      if (filter && change.path !== filter && !change.path.startsWith(`${filter.replace(/\/$/, '')}/`)) continue;
      if (change.secret) {
        chunks.push(`Fichier sensible ${change.status} : ${change.path} (contenu masqué par maestro)\n`);
        continue;
      }
      if (change.binary) {
        chunks.push(`Fichier binaire ${change.status} : ${change.path}\n`);
        continue;
      }
      const before = this.original(change.path)?.toString('utf8') ?? '';
      const after = readOrNull(path.join(this.ws.root, change.path))?.toString('utf8') ?? '';
      chunks.push(
        createTwoFilesPatch(
          change.status === 'created' ? '/dev/null' : `a/${change.path}`,
          change.status === 'deleted' ? '/dev/null' : `b/${change.path}`,
          normalizeEol(before),
          normalizeEol(after),
          '',
          '',
          { context: 3 },
        ),
      );
    }
    return chunks.join('\n');
  }

  /** Mémorise l'état laissé par la tâche (fin de run). */
  settle(): void {
    for (const rel of this.paths()) {
      const buf = readOrNull(path.join(this.ws.root, rel));
      this.index[rel]!.settled = buf === null ? null : sha(buf);
    }
    this.save();
  }

  /** Fichiers retouchés depuis la fin de la tâche (par l'humain ou une autre tâche). */
  drifted(): string[] {
    const out: string[] = [];
    for (const rel of this.paths()) {
      const e = this.index[rel]!;
      if (e.settled === undefined) continue;
      const buf = readOrNull(path.join(this.ws.root, rel));
      const now = buf === null ? null : sha(buf);
      if (now !== e.settled) out.push(rel);
    }
    return out;
  }

  revert(force = false): { reverted: string[]; skipped: string[] } {
    const drift = new Set(force ? [] : this.drifted());
    const reverted: string[] = [];
    const skipped: string[] = [];
    for (const rel of this.paths()) {
      if (drift.has(rel)) {
        skipped.push(rel);
        continue;
      }
      const abs = path.join(this.ws.root, rel);
      const before = this.original(rel);
      const current = readOrNull(abs);
      if (before === null) {
        if (current !== null) {
          fs.rmSync(abs, { force: true });
          removeEmptyParents(path.dirname(abs), this.ws.root);
          reverted.push(rel);
        }
      } else if (current === null || !before.equals(current)) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, before);
        reverted.push(rel);
      }
    }
    this.settle();
    return { reverted, skipped };
  }
}

function normalizeEol(s: string): string {
  return s.replace(/\r\n/g, '\n');
}

function removeEmptyParents(dir: string, root: string): void {
  let d = dir;
  while (path.resolve(d) !== path.resolve(root) && d.startsWith(root)) {
    try {
      if (fs.readdirSync(d).length > 0) return;
      fs.rmdirSync(d);
    } catch {
      return;
    }
    d = path.dirname(d);
  }
}
