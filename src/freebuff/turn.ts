import fs from 'node:fs';

/**
 * Suivi d'un tour Freebuff par son journal (log.jsonl du dossier de conversation, format pino).
 * Pas de minuterie fixe, pas de lecture d'écran : le début, les étapes et la fin d'un tour
 * sont des lignes de journal datées.
 */

export type FbEvent =
  | { kind: 'send'; t: number; agent?: string; costMode?: string }
  | { kind: 'step_start'; t: number; step: number; agent: string }
  | { kind: 'step_end'; t: number; step: number }
  | { kind: 'file'; t: number; path: string; action: string }
  | { kind: 'command'; t: number }
  | { kind: 'finished'; t: number; outputType: string }
  | { kind: 'failed'; t: number; error: string }
  | { kind: 'interrupted'; t: number }
  | { kind: 'auth_missing'; t: number }
  | { kind: 'session_over'; t: number }
  | { kind: 'session_resumed'; t: number }
  | { kind: 'session_error'; t: number; message: string }
  | { kind: 'released'; t: number };

interface PinoLine {
  timestamp?: string;
  time?: number;
  msg?: string;
  data?: Record<string, unknown> | null;
}

function errorMessage(data: Record<string, unknown> | null | undefined): string {
  const err = data?.error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') return (err as { message: string }).message;
  return 'erreur inconnue';
}

/** Traduit une ligne du journal en événement utile (null pour le bruit). */
export function parseLogLine(line: string): FbEvent | null {
  const raw = line.trim();
  if (!raw.startsWith('{')) return null;
  let j: PinoLine;
  try {
    j = JSON.parse(raw) as PinoLine;
  } catch {
    return null;
  }
  const msg = typeof j.msg === 'string' ? j.msg : '';
  if (!msg) return null;
  const t = j.timestamp ? Date.parse(j.timestamp) : typeof j.time === 'number' ? j.time : NaN;
  if (!Number.isFinite(t)) return null;
  const data = j.data ?? null;
  let m: RegExpMatchArray | null;

  if (msg.startsWith('[send-message] Sending message')) {
    const rc = (data?.runConfig ?? {}) as { agent?: string; costMode?: string };
    return { kind: 'send', t, agent: rc.agent, costMode: rc.costMode };
  }
  if ((m = msg.match(/^Start agent (\S+) step (\d+)/))) return { kind: 'step_start', t, agent: m[1]!, step: Number(m[2]) };
  if ((m = msg.match(/^End agent (\S+) step (\d+)/))) return { kind: 'step_end', t, step: Number(m[2]) };
  if (msg === 'Main prompt finished') return { kind: 'finished', t, outputType: String(data?.outputType ?? 'unknown') };
  if (msg.startsWith('Agent run cancelled by user')) return { kind: 'interrupted', t };
  if (msg === 'Agent execution failed') return { kind: 'failed', t, error: errorMessage(data) };
  if ((m = msg.match(/^write_file (.+)$/))) return { kind: 'file', t, path: m[1]!.trim(), action: 'write' };
  if ((m = msg.match(/^processFileBlock: (.+?) (?:new )?file (.+)$/i))) return { kind: 'file', t, path: m[2]!.trim(), action: m[1]!.toLowerCase() };
  if (msg === 'Terminal command timing') return { kind: 'command', t };
  if (/No auth token available|No authentication token found|No auth token; skipping/.test(msg)) return { kind: 'auth_missing', t };
  if (msg.startsWith('[chat-runtime] Freebuff session over')) return { kind: 'session_over', t };
  if (msg.startsWith('[freebuff-session] resuming')) return { kind: 'session_resumed', t };
  if (msg.startsWith('[freebuff-session] fetch failed; automatic retry stopped')) return { kind: 'session_error', t, message: msg };
  if (msg.startsWith('[message-queue] Processing lock released')) return { kind: 'released', t };
  return null;
}

/** Lecture incrémentale d'un log.jsonl (lignes partielles conservées, fichier absent toléré). */
export class LogTail {
  private offset: number;
  private partial = Buffer.alloc(0);

  constructor(
    readonly file: string,
    startOffset = 0,
  ) {
    this.offset = startOffset;
  }

  static sizeOf(file: string): number {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  read(): FbEvent[] {
    let size: number;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      // fichier tronqué ou recréé : on repart du début
      this.offset = 0;
      this.partial = Buffer.alloc(0);
    }
    if (size === this.offset) return [];
    const fd = fs.openSync(this.file, 'r');
    let chunk: string;
    try {
      const buf = Buffer.alloc(size - this.offset);
      const count = fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += count;
      const data = Buffer.concat([this.partial, buf.subarray(0, count)]);
      const cut = data.lastIndexOf(10) + 1;
      this.partial = Buffer.from(data.subarray(cut));
      chunk = data.subarray(0, cut).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = chunk.split('\n');
    lines.pop();
    const out: FbEvent[] = [];
    for (const l of lines) {
      const e = parseLogLine(l);
      if (e) out.push(e);
    }
    return out;
  }
}

export type TurnStatus = 'completed' | 'error' | 'interrupted' | 'failed' | 'session_over';

export interface TurnOutcome {
  status: TurnStatus;
  detail?: string;
}

/** Délai laissé après un échec / une interruption pour recevoir la ligne de fin qui suit souvent. */
const SETTLE_MS = 2500;

/**
 * Machine à états d'un tour : ne retient que les événements postérieurs à l'envoi du message,
 * puis décide de l'issue (terminé, erreur, interrompu, session terminée).
 */
export class TurnTracker {
  started = false;
  steps = 0;
  private finished: Extract<FbEvent, { kind: 'finished' }> | null = null;
  private failure: string | null = null;
  private interrupted = false;
  private sessionOverAt: number | null = null;
  private lastTerminalAt = 0;

  constructor(readonly submittedAt: number) {}

  /** Renvoie true si l'événement appartient au tour suivi. */
  push(e: FbEvent): boolean {
    if (e.t < this.submittedAt - 3000) return false;
    switch (e.kind) {
      case 'send':
        this.started = true;
        break;
      case 'step_start':
        this.started = true;
        this.steps++;
        break;
      case 'finished':
        this.finished = e;
        this.lastTerminalAt = Date.now();
        break;
      case 'failed':
        this.failure = e.error;
        if (e.error === 'user-interrupt') this.interrupted = true;
        this.lastTerminalAt = Date.now();
        break;
      case 'interrupted':
        this.interrupted = true;
        this.lastTerminalAt = Date.now();
        break;
      case 'session_over':
        if (this.started) this.sessionOverAt = Date.now();
        break;
      default:
        break;
    }
    return true;
  }

  outcome(now = Date.now()): TurnOutcome | null {
    if (this.finished) {
      if (this.interrupted) return { status: 'interrupted' };
      if (this.failure) return { status: 'failed', detail: this.failure };
      if (this.finished.outputType === 'error') return { status: 'error', detail: 'Freebuff a terminé le tour sur une erreur' };
      return { status: 'completed' };
    }
    if ((this.interrupted || this.failure) && now - this.lastTerminalAt >= SETTLE_MS) {
      return this.interrupted ? { status: 'interrupted' } : { status: 'failed', detail: this.failure ?? undefined };
    }
    if (this.sessionOverAt !== null && now - this.sessionOverAt >= SETTLE_MS) {
      return { status: 'session_over', detail: 'La session Freebuff s\'est terminée pendant le tour' };
    }
    return null;
  }
}
