import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { FreebuffUnavailable } from './resolve.js';

const require = createRequire(import.meta.url);

interface Disposable {
  dispose(): void;
}

/** Sous-ensemble de l'API node-pty utilisé par maestro. */
export interface IPty {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (data: string) => void): Disposable;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): Disposable;
}

interface PtyModule {
  spawn(file: string, args: string[], opts: Record<string, unknown>): IPty;
}

interface HeadlessTerminal {
  cols: number;
  rows: number;
  buffer: { active: { length: number; viewportY: number; getLine(i: number): { translateToString(trim?: boolean): string } | undefined } };
  write(data: string): void;
  onData(cb: (data: string) => void): Disposable;
  dispose(): void;
}

let ptyModule: { mod: PtyModule; name: string } | null = null;

/** ConPTY (Windows) / forkpty (Unix) via node-pty, avec repli sur la variante précompilée de homebridge. */
export function loadPty(): { mod: PtyModule; name: string } {
  if (ptyModule) return ptyModule;
  const errors: string[] = [];
  for (const name of ['node-pty', '@homebridge/node-pty-prebuilt-multiarch']) {
    try {
      ptyModule = { mod: require(name) as PtyModule, name };
      return ptyModule;
    } catch (err) {
      errors.push(`${name} : ${(err as Error).message.split('\n')[0]}`);
    }
  }
  throw new FreebuffUnavailable(
    `Aucune librairie de pseudo-terminal utilisable (${errors.join(' ; ')}). Réinstalle les dépendances de maestro (npm install) ou installe @homebridge/node-pty-prebuilt-multiarch.`,
    'pty',
  );
}

function headless(cols: number, rows: number): HeadlessTerminal {
  const { Terminal } = require('@xterm/headless') as { Terminal: new (o: Record<string, unknown>) => HeadlessTerminal };
  return new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
}

export function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Nom de l'image d'un processus (pour ne jamais tuer un PID réutilisé par autre chose). */
export function processImage(pid: number): string | null {
  if (!processAlive(pid)) return null;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const m = r.stdout.match(/^"([^"]+)"/m);
      return m ? m[1]! : null;
    }
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 10_000 });
    return r.stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Tue un processus et toute sa descendance (taskkill /T /F sous Windows, groupe de processus ailleurs). */
export function killTree(pid: number | undefined): void {
  if (!pid || !processAlive(pid)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15_000 });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* déjà terminé */
    }
  }
}

// Filet de sécurité : aucun pseudo-terminal ne survit au processus maestro.
const live = new Set<number>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const pid of live) killTree(pid);
  });
}

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
}

/**
 * Un programme interactif dans un pseudo-terminal, rendu dans un terminal virtuel (xterm
 * headless) : c'est ce terminal qui répond aux requêtes de capacités du programme et qui
 * fournit le texte de l'écran.
 */
export class PtyProcess {
  readonly pid: number;
  exit: { exitCode: number } | null = null;
  private readonly term: HeadlessTerminal;
  private readonly pty: IPty;
  private readonly exitWaiters: Array<() => void> = [];
  private disposed = false;

  private constructor(command: string, args: string[], o: SpawnOptions) {
    const { mod } = loadPty();
    this.term = headless(o.cols, o.rows);
    this.pty = mod.spawn(command, args, { name: 'xterm-256color', cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env });
    this.pid = this.pty.pid;
    live.add(this.pid);
    installExitHook();
    this.pty.onData((d) => {
      if (!this.disposed) this.term.write(d);
    });
    this.term.onData((d) => {
      if (!this.exit) {
        try {
          this.pty.write(d);
        } catch {
          /* pseudo-terminal fermé */
        }
      }
    });
    this.pty.onExit((e) => {
      this.exit = { exitCode: e.exitCode };
      live.delete(this.pid);
      for (const w of this.exitWaiters.splice(0)) w();
    });
  }

  static spawn(command: string, args: string[], o: SpawnOptions): PtyProcess {
    return new PtyProcess(command, args, o);
  }

  write(data: string): void {
    if (this.exit) return;
    this.pty.write(data);
  }

  /** Texte de la partie visible de l'écran. */
  screen(): string {
    const b = this.term.buffer.active;
    const out: string[] = [];
    for (let i = b.viewportY; i < b.viewportY + this.term.rows; i++) out.push(b.getLine(i)?.translateToString(true) ?? '');
    return out.join('\n');
  }

  waitExit(ms: number): Promise<boolean> {
    if (this.exit) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      this.exitWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Arrêt forcé de tout l'arbre de processus, puis libération du pseudo-terminal. */
  async killTree(): Promise<void> {
    killTree(this.pid);
    if (!(await this.waitExit(5000))) {
      try {
        this.pty.kill();
      } catch {
        /* ConPTY : AttachConsole peut échouer si le processus est déjà parti */
      }
      await this.waitExit(3000);
    }
    live.delete(this.pid);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.term.dispose();
    } catch {
      /* déjà libéré */
    }
  }
}
