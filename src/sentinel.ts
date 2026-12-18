import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Sentinelle des fichiers « exécutables » : configurations d'agents, de shell, de git et de
 * démarrage qu'un worker externe pourrait modifier pour faire exécuter du code plus tard (hooks
 * de Claude Code, serveurs MCP, profils de shell, hooks git, dossier Démarrage…).
 *
 * Le balayage large par dates (perimeter.ts) ignore ces dossiers parce que leurs propriétaires
 * y écrivent en permanence. La sentinelle les surveille à part : empreinte avant chaque tour,
 * comparaison après. Pour ~/.claude.json, que Claude Code réécrit sans arrêt, seule la partie
 * exécutable (serveurs MCP) compte.
 */

/** Fichiers du dossier personnel, chemins relatifs. */
const HOME_FILES = [
  '.claude.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.codex/config.toml',
  '.gemini/settings.json',
  '.cursor/mcp.json',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.gitconfig',
  '.npmrc',
  '.ssh/authorized_keys',
  '.ssh/config',
  'Documents/PowerShell/Microsoft.PowerShell_profile.ps1',
  'Documents/PowerShell/profile.ps1',
  'Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1',
  'Documents/WindowsPowerShell/profile.ps1',
];

/** Dossiers du dossier personnel dont tout le contenu compte. */
const HOME_DIRS = [
  '.claude/agents',
  '.claude/commands',
  '.claude/skills',
  '.claude/hooks',
  'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',
];

/** Dans le dossier de travail : .git n'est pas suivi par les instantanés, mais ses hooks et sa config exécutent du code. */
const WORKSPACE_FILES = ['.git/config'];
const WORKSPACE_DIRS = ['.git/hooks'];

/**
 * Fichiers du dossier de travail qui configurent un agent ou une exécution automatique : ils
 * apparaissent dans le diff, mais méritent une alerte (ex. .claude/settings.json avec un hook).
 */
const WORKSPACE_SENSITIVE = [
  /^\.mcp\.json$/i,
  /^\.(claude|codex|gemini|cursor)\//i,
  /^\.vscode\/tasks\.json$/i,
  /^\.github\/workflows\//i,
  /^\.husky\//i,
  /^\.envrc$/i,
];

export function isSensitiveWorkspacePath(rel: string): boolean {
  const p = rel.replace(/\\/g, '/');
  return WORKSPACE_SENSITIVE.some((re) => re.test(p));
}

export type SentinelSnapshot = Map<string, string | null>;

const sha = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

function readJson(file: string): unknown {
  // Claude Code réécrit ce fichier souvent : une lecture pendant l'écriture est retentée une fois.
  for (let i = 0; i < 2; i++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    } catch {
      /* fichier en cours d'écriture */
    }
  }
  return undefined;
}

/** Partie exécutable de ~/.claude.json : serveurs MCP globaux et par projet. */
function claudeJsonProjection(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const j = readJson(file) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> } | undefined;
  if (!j || typeof j !== 'object') return 'illisible';
  const projects: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(j.projects ?? {})) {
    if (v && typeof v === 'object' && v.mcpServers && Object.keys(v.mcpServers as object).length) projects[k] = v.mcpServers;
  }
  return sha(JSON.stringify({ mcpServers: j.mcpServers ?? null, projects }));
}

function fileFingerprint(file: string): string | null {
  try {
    return sha(fs.readFileSync(file));
  } catch {
    return null;
  }
}

function dirFingerprint(dir: string, maxEntries = 2000): string | null {
  if (!fs.existsSync(dir)) return null;
  const rows: string[] = [];
  const stack = [dir];
  while (stack.length && rows.length < maxEntries) {
    const d = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const abs = path.join(d, e.name);
      if (e.isDirectory()) stack.push(abs);
      else {
        try {
          const st = fs.statSync(abs);
          rows.push(`${path.relative(dir, abs)}|${st.size}|${Math.round(st.mtimeMs)}`);
        } catch {
          /* disparu entre-temps */
        }
      }
    }
  }
  return sha(rows.sort().join('\n'));
}

/** Empreintes des fichiers sensibles (null = absent). */
export function sentinelSnapshot(wsRoot: string, home = os.homedir()): SentinelSnapshot {
  const out: SentinelSnapshot = new Map();
  for (const rel of HOME_FILES) {
    const abs = path.join(home, rel);
    out.set(abs, rel === '.claude.json' ? claudeJsonProjection(abs) : fileFingerprint(abs));
  }
  for (const rel of HOME_DIRS) out.set(path.join(home, rel) + path.sep, dirFingerprint(path.join(home, rel)));
  for (const rel of WORKSPACE_FILES) out.set(path.join(wsRoot, rel), fileFingerprint(path.join(wsRoot, rel)));
  for (const rel of WORKSPACE_DIRS) out.set(path.join(wsRoot, rel) + path.sep, dirFingerprint(path.join(wsRoot, rel)));
  return out;
}

export interface SentinelChange {
  path: string;
  kind: 'créé' | 'modifié' | 'supprimé';
}

export function sentinelChanges(before: SentinelSnapshot, after: SentinelSnapshot): SentinelChange[] {
  const out: SentinelChange[] = [];
  for (const [p, b] of before) {
    const a = after.get(p) ?? null;
    if (a === b) continue;
    out.push({ path: p, kind: b === null ? 'créé' : a === null ? 'supprimé' : 'modifié' });
  }
  return out;
}
