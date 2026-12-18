import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FreebuffConfig } from '../config.js';

/** Raison pour laquelle Freebuff ne peut pas servir de worker (message destiné à l'orchestrateur). */
export type UnavailableCode = 'missing' | 'not_downloaded' | 'version' | 'untested' | 'auth' | 'pty';

export class FreebuffUnavailable extends Error {
  constructor(
    message: string,
    readonly code: UnavailableCode,
  ) {
    super(message);
  }
}

export interface FreebuffBinary {
  /** Exécutable lancé dans le pseudo-terminal. */
  command: string;
  /** Arguments placés avant ceux de maestro. */
  args: string[];
  version: string;
  /** La version fait partie de celles validées de bout en bout avec maestro. */
  tested: boolean;
  source: 'config' | 'manicode';
}

export function binaryName(): string {
  return process.platform === 'win32' ? 'freebuff.exe' : 'freebuff';
}

/** Freebuff range ses conversations par nom (basename) du dossier de travail. */
export function chatsDir(home: string, cwd: string): string {
  return path.join(home, 'projects', path.basename(path.resolve(cwd)), 'chats');
}

/** Le lanceur npm (`freebuff` dans le PATH), s'il est installé. */
export function whereLauncher(): string | null {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['freebuff'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    });
    return out.split(/\r?\n/).find((l) => l.trim())?.trim() ?? null;
  } catch {
    return null;
  }
}

const versionCache = new Map<string, string>();

function readVersion(command: string, args: string[], home: string, source: FreebuffBinary['source']): string {
  let stamp = '';
  try {
    stamp = String(fs.statSync(command).mtimeMs);
  } catch {
    /* commande du PATH */
  }
  const key = `${command}|${args.join(' ')}|${stamp}`;
  const cached = source === 'manicode' ? versionCache.get(key) : undefined;
  if (cached) return cached;
  let version = '';
  try {
    const out = execFileSync(command, [...args, '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      windowsHide: true,
    });
    version = out.match(/\d+\.\d+\.\d+(?:[-+][\w.]+)?/)?.[0] ?? '';
  } catch {
    /* repli sur les métadonnées du lanceur */
  }
  if (!version && source === 'manicode') {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(home, 'freebuff-metadata.json'), 'utf8')) as { version?: string };
      version = meta.version ?? '';
    } catch {
      /* absent */
    }
  }
  if (!version) throw new FreebuffUnavailable(`Impossible de lire la version de Freebuff (${command} --version).`, 'version');
  versionCache.set(key, version);
  return version;
}

/**
 * Localise le binaire officiel (celui que le lanceur npm télécharge dans ~/.config/manicode) et
 * vérifie sa version. On lance le binaire directement, sans le lanceur : celui-ci peut se
 * mettre à jour au démarrage et changer la version sous nos pieds.
 */
export function resolveFreebuff(fb: FreebuffConfig): FreebuffBinary {
  let command: string;
  let source: FreebuffBinary['source'];
  if (fb.bin) {
    command = fb.bin;
    source = 'config';
  } else {
    command = path.join(fb.home, binaryName());
    source = 'manicode';
    if (!fs.existsSync(command)) {
      const launcher = whereLauncher();
      if (launcher) {
        throw new FreebuffUnavailable(
          `Le lanceur Freebuff est installé (${launcher}) mais son binaire n'est pas encore téléchargé dans ${fb.home}. Lance \`freebuff\` une fois dans un terminal (il se télécharge, puis connecte-toi).`,
          'not_downloaded',
        );
      }
      throw new FreebuffUnavailable(
        'Freebuff est introuvable. Installe-le (`npm install -g freebuff`), lance `freebuff` une fois et connecte-toi, puis réessaie. Sinon, choisis explicitement un autre worker (provider: "deepseek").',
        'missing',
      );
    }
  }
  const version = readVersion(command, fb.binArgs, fb.home, source);
  const tested = fb.testedVersions.includes(version);
  if (!tested && !fb.allowUntestedVersion) {
    throw new FreebuffUnavailable(
      `Freebuff ${version} n'a pas été validé avec maestro (versions validées : ${fb.testedVersions.join(', ')}). Le format de ses journaux ou de son écran peut avoir changé : refus par prudence. Pour essayer quand même : MAESTRO_FREEBUFF_ALLOW_UNTESTED=1 (ou "freebuff": {"allowUntestedVersion": true} dans la config).`,
      'untested',
    );
  }
  return { command, args: fb.binArgs, version, tested, source };
}
