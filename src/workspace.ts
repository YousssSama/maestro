import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}

/** Dossiers jamais parcourus par les outils de recherche / listing. */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.maestro', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit',
  '.turbo', '.cache', '.parcel-cache', 'coverage', '.venv', 'venv', '__pycache__', '.mypy_cache',
  '.pytest_cache', 'target', '.gradle', '.idea', '.vs', 'bin', 'obj',
]);

const SECRET_EXAMPLES = /\.(example|sample|template|dist)$/i;

/** Fichiers que le worker ne doit ni lire ni écrire (secrets). */
export function isSecretPath(rel: string): boolean {
  const base = path.posix.basename(rel).toLowerCase();
  if (/^\.env(\..+)?$/.test(base) && !SECRET_EXAMPLES.test(base)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore|kdbx)$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(base)) return true;
  if (['.npmrc', '.pypirc', '.netrc', '_netrc', 'credentials.json', '.git-credentials', 'secrets.json'].includes(base)) return true;
  return false;
}

function isGitInternal(rel: string): boolean {
  return rel === '.git' || rel.startsWith('.git/');
}

function sameOrInside(parent: string, child: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Racine de travail confinée : toute résolution de chemin y est vérifiée (y compris via liens symboliques). */
export class Workspace {
  private ig: Ignore | null = null;

  private constructor(
    readonly root: string,
    private readonly realRoot: string,
  ) {}

  static open(dir: string): Workspace {
    const root = path.resolve(dir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(root);
    } catch {
      throw new SandboxError(`Le dossier de travail n'existe pas : ${root}`);
    }
    if (!stat.isDirectory()) throw new SandboxError(`Ce n'est pas un dossier : ${root}`);
    return new Workspace(root, fs.realpathSync.native(root));
  }

  /** Chemin relatif POSIX (forme affichée et journalisée). */
  rel(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/') || '.';
  }

  resolve(p: string, access: 'read' | 'write'): { abs: string; rel: string } {
    if (typeof p !== 'string' || p.trim() === '') throw new SandboxError('Chemin vide');
    const cleaned = p.trim().replace(/^["']|["']$/g, '');
    const abs = path.resolve(this.root, cleaned);
    if (!sameOrInside(this.root, abs)) {
      throw new SandboxError(`Chemin hors du dossier de travail refusé : ${p}`);
    }
    // Vérifie le chemin réel du plus proche ancêtre existant (bloque les liens symboliques sortants).
    let probe = abs;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const real = fs.realpathSync.native(probe);
    if (!sameOrInside(this.realRoot, real)) {
      throw new SandboxError(`Lien symbolique sortant du dossier de travail refusé : ${p}`);
    }
    const rel = this.rel(abs);
    if (isSecretPath(rel)) throw new SandboxError(`Fichier sensible protégé par maestro : ${rel}`);
    if (access === 'write' && isGitInternal(rel)) throw new SandboxError('Écriture dans .git interdite');
    return { abs, rel };
  }

  private ignorer(): Ignore {
    if (this.ig) return this.ig;
    const ig = ignore();
    const gi = path.join(this.root, '.gitignore');
    if (fs.existsSync(gi)) {
      try {
        ig.add(fs.readFileSync(gi, 'utf8'));
      } catch {
        /* .gitignore illisible : ignoré */
      }
    }
    this.ig = ig;
    return ig;
  }

  isIgnored(rel: string, isDir: boolean): boolean {
    const base = path.posix.basename(rel);
    if (isDir && SKIP_DIRS.has(base)) return true;
    if (rel === '.' || rel === '') return false;
    try {
      return this.ignorer().ignores(isDir ? `${rel}/` : rel);
    } catch {
      return false;
    }
  }

  /** Parcours récursif (fichiers seulement), en respectant .gitignore et les dossiers lourds. */
  async *walk(startAbs: string, limit = 50_000): AsyncGenerator<{ abs: string; rel: string; size: number }> {
    const stack = [startAbs];
    let count = 0;
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const subdirs: string[] = [];
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        const rel = this.rel(abs);
        if (e.isDirectory()) {
          if (!this.isIgnored(rel, true)) subdirs.push(abs);
        } else if (e.isFile()) {
          if (this.isIgnored(rel, false) || isSecretPath(rel)) continue;
          let size = 0;
          try {
            size = (await fsp.stat(abs)).size;
          } catch {
            continue;
          }
          yield { abs, rel, size };
          if (++count >= limit) return;
        }
      }
      for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]!);
    }
  }
}

export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}
