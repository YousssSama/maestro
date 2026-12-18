import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface ShellInfo {
  kind: 'bash' | 'sh' | 'powershell' | 'cmd';
  path: string;
}

let cached: ShellInfo | undefined;

function kindOf(p: string): ShellInfo['kind'] {
  const b = path.basename(p).toLowerCase();
  if (b.startsWith('bash')) return 'bash';
  if (b.startsWith('pwsh') || b.startsWith('powershell')) return 'powershell';
  if (b.startsWith('cmd')) return 'cmd';
  return 'sh';
}

function findGitBash(): string | undefined {
  const candidates = [
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  try {
    const out = execFileSync('where', ['git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of out.split(/\r?\n/)) {
      const git = line.trim();
      if (!git) continue;
      // …\Git\cmd\git.exe ou …\Git\bin\git.exe → …\Git\bin\bash.exe
      const bash = path.join(path.dirname(path.dirname(git)), 'bin', 'bash.exe');
      if (fs.existsSync(bash)) return bash;
    }
  } catch {
    /* git absent */
  }
  return undefined;
}

/** Shell utilisé pour run_command et la vérification. Sous Windows : Git Bash si présent, sinon PowerShell. */
export function detectShell(preferred?: string): ShellInfo {
  if (preferred) return { kind: kindOf(preferred), path: preferred };
  if (cached) return cached;
  if (process.platform === 'win32') {
    const bash = findGitBash();
    cached = bash ? { kind: 'bash', path: bash } : { kind: 'powershell', path: 'powershell.exe' };
  } else {
    cached = fs.existsSync('/bin/bash') ? { kind: 'bash', path: '/bin/bash' } : { kind: 'sh', path: '/bin/sh' };
  }
  return cached;
}

function argsFor(shell: ShellInfo, command: string): string[] {
  switch (shell.kind) {
    case 'powershell':
      return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
    case 'cmd':
      return ['/d', '/s', '/c', command];
    default:
      return ['-c', command];
  }
}

/** Variables jamais transmises aux commandes du worker. */
const SECRET_ENV = /^(MAESTRO_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY|CODEBUFF_API_KEY|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)$/i;

function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!SECRET_ENV.test(k)) env[k] = v;
  return {
    ...env,
    CI: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    MAESTRO_WORKER: '1',
  };
}

export interface ShellResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  cancelled: boolean;
  truncatedBytes: number;
  durationMs: number;
}

const HEAD_BYTES = 48 * 1024;
const TAIL_BYTES = 96 * 1024;

function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    /* déjà terminé */
  }
}

export function runShell(
  command: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; shell?: ShellInfo },
): Promise<ShellResult> {
  const shell = opts.shell ?? detectShell();
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(shell.path, argsFor(shell, command), {
      cwd: opts.cwd,
      env: commandEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let head = Buffer.alloc(0);
    const tail: Buffer[] = [];
    let tailLen = 0;
    let total = 0;
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (head.length < HEAD_BYTES) {
        const take = Math.min(HEAD_BYTES - head.length, chunk.length);
        head = Buffer.concat([head, chunk.subarray(0, take)]);
        chunk = chunk.subarray(take);
      }
      if (chunk.length) {
        tail.push(chunk);
        tailLen += chunk.length;
        while (tailLen > TAIL_BYTES && tail.length > 1) tailLen -= tail.shift()!.length;
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    let timedOut = false;
    let cancelled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, opts.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      if (child.pid) killTree(child.pid);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number | null, extra = '') => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      const tailBuf = Buffer.concat(tail);
      const kept = head.length + tailBuf.length;
      const truncatedBytes = Math.max(0, total - kept);
      let output = head.toString('utf8');
      if (truncatedBytes > 0) output += `\n…[${truncatedBytes} octets omis]…\n`;
      output += tailBuf.toString('utf8') + extra;
      resolve({ exitCode, output, timedOut, cancelled, truncatedBytes, durationMs: Date.now() - started });
    };
    child.on('error', (err) => finish(null, `\n[maestro] impossible de lancer le shell ${shell.path} : ${err.message}`));
    child.on('close', (code) => finish(code));
  });
}

/** Réduit une sortie de commande pour le modèle : début + fin, sans dépasser maxChars. */
export function clipOutput(text: string, maxChars: number): string {
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n');
  if (clean.length <= maxChars) return clean;
  const headLen = Math.floor(maxChars * 0.3);
  const tailLen = maxChars - headLen;
  return `${clean.slice(0, headLen)}\n…[${clean.length - maxChars} caractères omis]…\n${clean.slice(-tailLen)}`;
}
