import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import picomatch from 'picomatch';
import type { Journal } from './journal.js';
import { checkCommand } from './policy.js';
import type { ToolSchema } from './provider.js';
import { clipOutput, runShell, type ShellInfo } from './shell.js';
import { looksBinary, SandboxError, type Workspace } from './workspace.js';

export type TaskMode = 'code' | 'readonly';

export class ToolError extends Error {}

export interface ToolContext {
  ws: Workspace;
  journal: Journal;
  mode: TaskMode;
  shell: ShellInfo;
  commandTimeoutSec: number;
  blockedCommands: string[];
  signal: AbortSignal;
}

export interface FinishArgs {
  status: 'done' | 'blocked';
  summary: string;
}

const MAX_TOOL_OUTPUT = 20_000;
const MAX_READ_LINES = 1500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolSchema => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

const READ_TOOLS: ToolSchema[] = [
  fn(
    'list_dir',
    'List files and folders as a tree (respects .gitignore, skips node_modules/.git/build dirs).',
    {
      path: { type: 'string', description: 'Directory relative to the workspace root. Default "."' },
      depth: { type: 'integer', description: 'Tree depth, 1-5. Default 2.' },
    },
    [],
  ),
  fn(
    'find_files',
    'Find files by glob pattern, e.g. "**/*.ts" or "*.test.js" (a pattern without "/" matches file names anywhere).',
    {
      pattern: { type: 'string' },
      path: { type: 'string', description: 'Directory to search in. Default "."' },
    },
    ['pattern'],
  ),
  fn(
    'search',
    'Search file contents with a regular expression (JavaScript syntax). Returns "path:line: text" matches.',
    {
      query: { type: 'string', description: 'Regex (falls back to literal text if invalid).' },
      path: { type: 'string', description: 'File or directory. Default "."' },
      glob: { type: 'string', description: 'Optional file filter, e.g. "*.ts" or "src/**/*.py".' },
      case_sensitive: { type: 'boolean', description: 'Default false.' },
      max_results: { type: 'integer', description: 'Default 80, max 300.' },
    },
    ['query'],
  ),
  fn(
    'read_file',
    `Read a text file with line numbers. Reads at most ${MAX_READ_LINES} lines per call: use start_line/end_line for large files.`,
    {
      path: { type: 'string' },
      start_line: { type: 'integer', description: '1-based, inclusive.' },
      end_line: { type: 'integer', description: '1-based, inclusive.' },
    },
    ['path'],
  ),
];

const WRITE_TOOLS: ToolSchema[] = [
  fn(
    'write_file',
    'Create a file or fully overwrite it with the given content. Parent folders are created. Prefer edit_file for small changes to existing files.',
    { path: { type: 'string' }, content: { type: 'string' } },
    ['path', 'content'],
  ),
  fn(
    'edit_file',
    'Replace an exact snippet in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all=true. Include enough surrounding lines to make it unique. Read the file first.',
    {
      path: { type: 'string' },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence. Default false.' },
    },
    ['path', 'old_string', 'new_string'],
  ),
  fn('delete_file', 'Delete a file.', { path: { type: 'string' } }, ['path']),
  fn(
    'run_command',
    'Run a shell command in the workspace root (non-interactive, no stdin). Use it to build, test, lint, install deps or inspect. Output is truncated if long. git commit/push and destructive commands are blocked.',
    {
      command: { type: 'string' },
      timeout_sec: { type: 'integer', description: 'Default from config (usually 180), max 1200.' },
    },
    ['command'],
  ),
];

const FINISH_TOOL = fn(
  'finish',
  'Call exactly once when the task is complete (status "done") or when you cannot proceed (status "blocked"). The summary goes to the orchestrator who will review your work.',
  {
    status: { type: 'string', enum: ['done', 'blocked'] },
    summary: {
      type: 'string',
      description:
        'Concise report: what you changed (files + why), how you verified it (commands + results), and anything uncertain, skipped or needing a decision. No code dumps.',
    },
  },
  ['status', 'summary'],
);

export function toolSchemas(mode: TaskMode): ToolSchema[] {
  return mode === 'code' ? [...READ_TOOLS, ...WRITE_TOOLS, FINISH_TOOL] : [...READ_TOOLS, FINISH_TOOL];
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string') throw new ToolError(`Paramètre "${name}" manquant ou non textuel`);
  return v;
}

function int(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function countLines(s: string): number {
  if (!s) return 0;
  return s.split('\n').length - (s.endsWith('\n') ? 1 : 0);
}

function readText(abs: string, rel: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new ToolError(`Fichier introuvable : ${rel}`);
  }
  if (stat.isDirectory()) throw new ToolError(`${rel} est un dossier (utilise list_dir)`);
  if (stat.size > MAX_FILE_BYTES) throw new ToolError(`${rel} est trop gros (${stat.size} octets) : utilise search ou des plages de lignes`);
  const buf = fs.readFileSync(abs);
  if (looksBinary(buf)) throw new ToolError(`${rel} est un fichier binaire (${stat.size} octets)`);
  return buf.toString('utf8');
}

export class ToolRuntime {
  readonly schemas: ToolSchema[];

  constructor(private readonly ctx: ToolContext) {
    this.schemas = toolSchemas(ctx.mode);
  }

  /** Exécute un appel d'outil ; renvoie toujours un texte (erreurs comprises) destiné au modèle. */
  async execute(name: string, args: Record<string, unknown>): Promise<{ output: string; ok: boolean }> {
    try {
      const allowed = this.schemas.some((s) => s.function.name === name);
      if (!allowed) throw new ToolError(`Outil inconnu ou non autorisé dans ce mode : ${name}`);
      const output = await this.dispatch(name, args);
      return { output: clipOutput(output, MAX_TOOL_OUTPUT), ok: true };
    } catch (err) {
      const msg = err instanceof ToolError || err instanceof SandboxError ? err.message : `${(err as Error).name}: ${(err as Error).message}`;
      return { output: `ERROR: ${msg}`, ok: false };
    }
  }

  private dispatch(name: string, a: Record<string, unknown>): Promise<string> | string {
    switch (name) {
      case 'list_dir':
        return this.listDir(typeof a.path === 'string' ? a.path : '.', int(a.depth, 2, 1, 5));
      case 'find_files':
        return this.findFiles(str(a.pattern, 'pattern'), typeof a.path === 'string' ? a.path : '.');
      case 'search':
        return this.search(a);
      case 'read_file':
        return this.readFile(str(a.path, 'path'), a.start_line, a.end_line);
      case 'write_file':
        return this.writeFile(str(a.path, 'path'), str(a.content, 'content'));
      case 'edit_file':
        return this.editFile(str(a.path, 'path'), str(a.old_string, 'old_string'), str(a.new_string, 'new_string'), a.replace_all === true);
      case 'delete_file':
        return this.deleteFile(str(a.path, 'path'));
      case 'run_command':
        return this.runCommand(str(a.command, 'command'), a.timeout_sec);
      default:
        throw new ToolError(`Outil inconnu : ${name}`);
    }
  }

  private async listDir(p: string, depth: number): Promise<string> {
    const { abs, rel } = this.ctx.ws.resolve(p, 'read');
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new ToolError(`Dossier introuvable : ${rel}`);
    const lines: string[] = [];
    let count = 0;
    const LIMIT = 500;
    const visit = async (dir: string, level: number, indent: string): Promise<void> => {
      if (count >= LIMIT) return;
      let entries = await fsp.readdir(dir, { withFileTypes: true });
      entries = entries
        .filter((e) => !this.ctx.ws.isIgnored(this.ctx.ws.rel(path.join(dir, e.name)), e.isDirectory()))
        .sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
      for (const e of entries) {
        if (count++ >= LIMIT) {
          lines.push(`${indent}… (liste tronquée à ${LIMIT} entrées)`);
          return;
        }
        if (e.isDirectory()) {
          lines.push(`${indent}${e.name}/`);
          if (level < depth) await visit(path.join(dir, e.name), level + 1, `${indent}  `);
        } else {
          lines.push(`${indent}${e.name}`);
        }
      }
    };
    await visit(abs, 1, '');
    return lines.length ? `${rel}/\n${lines.map((l) => `  ${l}`).join('\n')}` : `${rel}/ (vide)`;
  }

  private async findFiles(pattern: string, p: string): Promise<string> {
    const { abs } = this.ctx.ws.resolve(p, 'read');
    const isMatch = picomatch(pattern, { dot: true, basename: !pattern.includes('/') });
    const out: string[] = [];
    for await (const f of this.ctx.ws.walk(abs)) {
      const relFromStart = path.relative(abs, f.abs).split(path.sep).join('/');
      if (isMatch(relFromStart) || isMatch(f.rel)) {
        out.push(f.rel);
        if (out.length >= 300) {
          out.push('… (300 résultats max)');
          break;
        }
      }
    }
    return out.length ? out.join('\n') : 'Aucun fichier trouvé.';
  }

  private async search(a: Record<string, unknown>): Promise<string> {
    const query = str(a.query, 'query');
    const { abs } = this.ctx.ws.resolve(typeof a.path === 'string' ? a.path : '.', 'read');
    const flags = a.case_sensitive === true ? 'g' : 'gi';
    let re: RegExp;
    try {
      re = new RegExp(query, flags);
    } catch {
      re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    }
    const max = int(a.max_results, 80, 1, 300);
    const globFilter = typeof a.glob === 'string' && a.glob ? picomatch(a.glob, { dot: true, basename: !a.glob.includes('/') }) : null;
    const results: string[] = [];
    let filesScanned = 0;

    const scan = (rel: string, text: string): boolean => {
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i]!)) {
          const line = lines[i]!.trim();
          results.push(`${rel}:${i + 1}: ${line.length > 240 ? `${line.slice(0, 240)}…` : line}`);
          if (results.length >= max) return true;
        }
      }
      return false;
    };

    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (!stat) throw new ToolError('Chemin introuvable');
    if (stat.isFile()) {
      scan(this.ctx.ws.rel(abs), readText(abs, this.ctx.ws.rel(abs)));
    } else {
      for await (const f of this.ctx.ws.walk(abs)) {
        if (f.size > MAX_FILE_BYTES) continue;
        if (globFilter && !globFilter(f.rel)) continue;
        let buf: Buffer;
        try {
          buf = await fsp.readFile(f.abs);
        } catch {
          continue;
        }
        if (looksBinary(buf)) continue;
        filesScanned++;
        if (scan(f.rel, buf.toString('utf8'))) break;
      }
    }
    if (!results.length) return `Aucune correspondance (${filesScanned} fichiers parcourus).`;
    const more = results.length >= max ? `\n… (limite de ${max} résultats atteinte, affine la recherche)` : '';
    return results.join('\n') + more;
  }

  private readFile(p: string, start: unknown, end: unknown): string {
    const { abs, rel } = this.ctx.ws.resolve(p, 'read');
    const text = readText(abs, rel);
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    if (total === 0) return `${rel} (fichier vide)`;
    const from = int(start, 1, 1, Math.max(1, total));
    const to = Math.min(int(end, from + MAX_READ_LINES - 1, from, total), from + MAX_READ_LINES - 1);
    const width = String(to).length;
    const body = lines
      .slice(from - 1, to)
      .map((l, i) => `${String(from + i).padStart(width)}\t${l.length > 2000 ? `${l.slice(0, 2000)}…[ligne tronquée]` : l}`)
      .join('\n');
    const header = `${rel} — lignes ${from}-${to} sur ${total}`;
    const footer = to < total ? `\n… (${total - to} lignes restantes : relis avec start_line=${to + 1})` : '';
    return `${header}\n${body}${footer}`;
  }

  private writeFile(p: string, content: string): string {
    const { abs, rel } = this.ctx.ws.resolve(p, 'write');
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) throw new ToolError(`${rel} est un dossier`);
    const existed = fs.existsSync(abs);
    this.ctx.journal.before(rel);
    let data = content;
    // Conserve la convention de fin de ligne d'un fichier existant en CRLF.
    if (existed) {
      const prev = fs.readFileSync(abs, 'utf8');
      if (prev.includes('\r\n') && !content.includes('\r\n')) data = content.replace(/\n/g, '\r\n');
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data, 'utf8');
    return `${existed ? 'Réécrit' : 'Créé'} : ${rel} (${countLines(content)} lignes)`;
  }

  private editFile(p: string, oldStr: string, newStr: string, replaceAll: boolean): string {
    const { abs, rel } = this.ctx.ws.resolve(p, 'write');
    const text = readText(abs, rel);
    if (oldStr === '') throw new ToolError('old_string vide : utilise write_file pour créer un fichier');
    if (oldStr === newStr) throw new ToolError('old_string et new_string sont identiques');

    let target = oldStr;
    let replacement = newStr;
    let occurrences = text.split(target).length - 1;
    if (occurrences === 0 && text.includes('\r\n')) {
      // Le modèle envoie du LF alors que le fichier est en CRLF.
      target = oldStr.replace(/\r?\n/g, '\r\n');
      replacement = newStr.replace(/\r?\n/g, '\r\n');
      occurrences = text.split(target).length - 1;
    }
    if (occurrences === 0) throw new ToolError(`old_string introuvable dans ${rel}.${closestHint(text, oldStr)}`);
    if (occurrences > 1 && !replaceAll) {
      throw new ToolError(`old_string apparaît ${occurrences} fois dans ${rel} : ajoute du contexte pour le rendre unique, ou replace_all=true`);
    }
    this.ctx.journal.before(rel);
    const updated = replaceAll ? text.split(target).join(replacement) : text.replace(target, () => replacement);
    fs.writeFileSync(abs, updated, 'utf8');
    const delta = countLines(newStr) - countLines(oldStr);
    return `Modifié : ${rel} (${replaceAll ? `${occurrences} occurrences` : '1 occurrence'}, ${delta >= 0 ? '+' : ''}${delta} lignes)`;
  }

  private deleteFile(p: string): string {
    const { abs, rel } = this.ctx.ws.resolve(p, 'write');
    if (!fs.existsSync(abs)) throw new ToolError(`Fichier introuvable : ${rel}`);
    if (fs.statSync(abs).isDirectory()) throw new ToolError(`${rel} est un dossier : supprime les fichiers un par un`);
    this.ctx.journal.before(rel);
    fs.rmSync(abs);
    return `Supprimé : ${rel}`;
  }

  private async runCommand(command: string, timeout: unknown): Promise<string> {
    const blocked = checkCommand(command, this.ctx.blockedCommands);
    if (blocked) throw new ToolError(`Commande bloquée par maestro : ${blocked}. Si elle est vraiment nécessaire, signale-le dans le résumé de finish.`);
    const timeoutSec = int(timeout, this.ctx.commandTimeoutSec, 5, 1200);
    const res = await runShell(command, {
      cwd: this.ctx.ws.root,
      timeoutMs: timeoutSec * 1000,
      signal: this.ctx.signal,
      shell: this.ctx.shell,
    });
    const status = res.cancelled
      ? 'ANNULÉE'
      : res.timedOut
        ? `DÉLAI DÉPASSÉ après ${timeoutSec}s (processus tué ; les commandes interactives ou les serveurs qui ne s'arrêtent pas sont à éviter)`
        : `code de sortie ${res.exitCode}`;
    const out = clipOutput(res.output.trim(), 14_000);
    return `$ ${command}\n[${status} · ${(res.durationMs / 1000).toFixed(1)}s]\n${out || '(aucune sortie)'}`;
  }
}

function closestHint(text: string, oldStr: string): string {
  const first = oldStr.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 3);
  if (!first) return ' Relis le fichier avec read_file.';
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.trim() === first) + 1 || lines.findIndex((l) => l.includes(first)) + 1;
  return idx > 0
    ? ` La première ligne du motif apparaît ligne ${idx} : relis ce passage avec read_file (indentation ou lignes voisines différentes).`
    : ' Relis le fichier avec read_file pour copier le texte exact.';
}
