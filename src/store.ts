import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FileChange } from './journal.js';
import { appendActivity, readActivity } from './activity.js';
import type { ChatMessage, Usage } from './provider.js';
import type { TaskMode } from './tools.js';
import type { WorktreeInfo } from './worktree.js';

export type TaskStatus = 'queued' | 'running' | 'verifying' | 'done' | 'failed' | 'blocked' | 'cancelled' | 'interrupted' | 'paused';

export const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set(['queued', 'running', 'verifying']);

export interface VerifyResult {
  command: string;
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  attempt: number;
  durationMs: number;
  outputTail: string;
}

/** État propre au worker Freebuff. */
export interface FreebuffTaskState {
  workerId?: number;
  blockKind?: string;
  submission?: { phase: 'prepared' | 'sending' | 'sent' | 'answered'; turn: number; usersBefore?: number; hash?: string };
  /** Conversation Freebuff (reprise par freebuff --continue <chatId>). */
  chatId?: string;
  version?: string;
  /** Modèle réellement affiché par Freebuff. */
  model?: string;
  /** Niveau de réflexion réellement affiché par Freebuff (« Max », « Balanced »…). */
  effort?: string;
  /** Explication quand Freebuff n'a pas utilisé le modèle demandé pour cette passe. */
  modelNotApplied?: string;
  turns: number;
  latenciesMs: number[];
  credits: number;
  /** Message du prochain tour (brief, ou suivi de task_continue). */
  pendingPrompt?: string;
  pendingKind?: 'brief' | 'followup' | 'fix' | 'steer';
}

export interface Task {
  alternatives?: number;
  quotaLevel?: string;
  selectedEffort?: string;
  apiPhase?: 'prepared' | 'tool' | 'checkpoint' | 'answered';
  batch?: { id: string; key: string; dependsOn: string[] };
  id: string;
  title: string;
  brief: string;
  workspace: string;
  mode: TaskMode;
  provider: string;
  model: string;
  verify?: string;
  autoFixAttempts: number;
  maxSteps: number;
  contextFiles: string[];
  status: TaskStatus;
  /** Raison technique d'un échec (budget, erreur fournisseur, vérification…). */
  reason?: string;
  summary?: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  updatedAt: string;
  /** Nombre de passes (1 + nombre de task_continue). */
  runs: number;
  steps: number;
  usage: Usage;
  verifyResult?: VerifyResult;
  files: FileChange[];
  /** Fichiers modifiés hors journal (par des commandes), détectés via git. Non annulables par maestro. */
  otherChanges: string[];
  ownerPid?: number;
  freebuff?: FreebuffTaskState;
  /** Délai par tour (Freebuff). */
  turnTimeoutSec?: number;
  /** Niveau de réflexion demandé pour le worker Freebuff (auto, instant, balanced, high, max, ultra). */
  reasoning?: string;
  /** Alertes de sécurité : écritures hors dossier, commandes normalement interdites, fichiers non annulables. */
  warnings?: string[];
  /** Incident observé indépendamment du statut technique du worker. */
  reviewRequired?: boolean;
  audit?: { changed: number; suspicious: string[]; incomplete: boolean };
  /** Tâche isolée dans un worktree git jetable. */
  worktree?: WorktreeInfo;
}

export type RequestOrigin = 'cli' | 'mcp' | 'dashboard' | 'local';
export type Actor = RequestOrigin | 'maestro' | 'worker' | 'unknown';

/** Demande de pilotage d'une tâche active : pause avant le prochain envoi au worker, ou consigne à lui transmettre. */
export interface ControlRequest {
  id: string;
  kind: 'pause' | 'message';
  text?: string;
  actor: RequestOrigin;
  at: string;
}

export interface StoredEvent {
  eventId?: string;
  actor?: Actor;
  taskId?: string;
  provider?: string;
  workerId?: number;
  workerModel?: string;
  run?: number;
  turn?: number;
  t: string;
  type: string;
  [k: string]: unknown;
}

export function newTaskId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(2).toString('hex')}`;
}

export function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows : rename peut échouer si un lecteur tient le fichier ; repli non atomique.
    fs.writeFileSync(file, data);
    fs.rmSync(tmp, { force: true });
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function isPidAlive(pid?: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Persistance fichier des tâches : ~/.maestro/tasks/<id>/{task.json, messages.json, events.jsonl, journal}. */
export class TaskStore {
  readonly tasksDir: string;

  constructor(readonly home: string) {
    this.tasksDir = path.join(home, 'tasks');
    fs.mkdirSync(this.tasksDir, { recursive: true });
  }

  dir(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`Identifiant de tâche invalide : ${id}`);
    return path.join(this.tasksDir, id);
  }

  exists(id: string): boolean {
    return /^[\w-]+$/.test(id) && fs.existsSync(path.join(this.dir(id), 'task.json'));
  }

  save(task: Task): void {
    task.updatedAt = new Date().toISOString();
    fs.mkdirSync(this.dir(task.id), { recursive: true });
    writeAtomic(path.join(this.dir(task.id), 'task.json'), JSON.stringify(task, null, 2));
  }

  /** Supprime le dossier de la tâche : état, activité, journal, instantanés, demandes de pilotage. */
  remove(id: string): void {
    fs.rmSync(this.dir(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  get(id: string): Task | null {
    if (!/^[\w-]+$/.test(id)) return null;
    return readJson<Task>(path.join(this.dir(id), 'task.json'));
  }

  list(): Task[] {
    let ids: string[] = [];
    try {
      ids = fs.readdirSync(this.tasksDir);
    } catch {
      return [];
    }
    const tasks: Task[] = [];
    for (const id of ids) {
      const t = readJson<Task>(path.join(this.tasksDir, id, 'task.json'));
      if (t) tasks.push(t);
    }
    return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Résolution tolérante : identifiant complet, ou suffixe unique (ex. les 4 derniers caractères). */
  resolveId(idOrSuffix: string): string | null {
    const q = idOrSuffix.trim();
    if (this.exists(q)) return q;
    const matches = this.list().filter((t) => t.id.endsWith(q));
    return matches.length === 1 ? matches[0]!.id : null;
  }

  saveMessages(id: string, messages: ChatMessage[]): void {
    writeAtomic(path.join(this.dir(id), 'messages.json'), JSON.stringify(messages));
  }

  loadMessages(id: string): ChatMessage[] {
    return readJson<ChatMessage[]>(path.join(this.dir(id), 'messages.json')) ?? [];
  }

  appendEvent(id: string, event: Omit<StoredEvent, 't'>): void {
    const task = this.get(id);
    const fb = task?.freebuff;
    const workerEvent = ['assistant', 'tool_call', 'step', 'worker_file', 'worker_command', 'worker_send'].includes(String(event.type))
      || (event.type === 'tool_result' && fb);
    const data = {
      ...event, t: new Date().toISOString(), taskId: id,
      actor: event.actor ?? (workerEvent ? 'worker' : 'maestro'),
      provider: task?.provider, workerId: fb?.workerId, workerModel: fb ? fb.model : task?.model,
      run: event.run ?? task?.runs, turn: event.turn ?? (workerEvent && fb ? fb.turns : undefined),
    };
    try {
      appendActivity(this.dir(id), data);
    } catch (error) {
      // Le suivi du worker et son arrêt restent possibles même en cas de panne du journal.
      process.stderr.write('Maestro · journal incomplet pour ' + id + '\n');
      try { fs.writeFileSync(path.join(this.dir(id), 'activity-error'), data.t); }
      catch { /* disque indisponible, le diagnostic est déjà envoyé sur stderr */ }
      this.errors.add(id);
    }
  }

  private errors = new Set<string>();

  activity(id: string, after = '0', limit = 100, tail = false) {
    const page = readActivity(this.dir(id), id, after, limit, tail);
    if (this.errors.has(id)) page.incomplete = true;
    return page;
  }

  events(id: string, limit = 400): StoredEvent[] {
    return this.activity(id, '0', limit, true).events;
  }

  /** Demande d'annulation inter-processus (posée par le tableau de bord ou la CLI). */
  requestCancel(id: string): void {
    fs.writeFileSync(path.join(this.dir(id), 'cancel.request'), new Date().toISOString());
  }

  cancelRequested(id: string): boolean {
    return fs.existsSync(path.join(this.dir(id), 'cancel.request'));
  }

  clearCancel(id: string): void {
    fs.rmSync(path.join(this.dir(id), 'cancel.request'), { force: true });
  }

  /**
   * Pilotage inter-processus (tableau de bord, CLI ou client MCP vers le processus qui exécute la tâche) :
   * un fichier par demande, écrit atomiquement, lu aux points d'arrêt du worker.
   */
  requestControl(id: string, kind: ControlRequest['kind'], actor: RequestOrigin, text?: string): ControlRequest {
    const dir = path.join(this.dir(id), 'control');
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const request: ControlRequest = { id: at.replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex'), kind, actor, at, ...(text ? { text } : {}) };
    writeAtomic(path.join(dir, request.id + '.json'), JSON.stringify(request));
    return request;
  }

  pendingControls(id: string): ControlRequest[] {
    const dir = path.join(this.dir(id), 'control');
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    } catch {
      return [];
    }
    return names.flatMap((n) => {
      const r = readJson<ControlRequest>(path.join(dir, n));
      return r && (r.kind === 'pause' || r.kind === 'message') ? [r] : [];
    });
  }

  /** Retire une demande précise ; faux si elle avait déjà été prise. */
  removeControl(id: string, requestId: string): boolean {
    const file = path.join(this.dir(id), 'control', requestId + '.json');
    if (!/^[\w-]+$/.test(requestId) || !fs.existsSync(file)) return false;
    fs.rmSync(file, { force: true });
    return true;
  }

  /** Retire et renvoie les demandes en attente, dans l'ordre d'arrivée. */
  takeControls(id: string): ControlRequest[] {
    const requests = this.pendingControls(id);
    for (const r of requests) fs.rmSync(path.join(this.dir(id), 'control', r.id + '.json'), { force: true });
    return requests;
  }

  /** Marque comme interrompues les tâches actives dont le processus propriétaire est mort. */
  reapOrphans(): number {
    let n = 0;
    for (const t of this.list()) {
      if (ACTIVE_STATUSES.has(t.status) && !isPidAlive(t.ownerPid)) {
        t.status = 'interrupted';
        t.reason = "Le processus maestro qui exécutait la tâche s'est arrêté";
        t.endedAt = t.endedAt ?? new Date().toISOString();
        this.save(t);
        this.appendEvent(t.id, { type: 'status', status: t.status, reason: t.reason });
        n++;
      }
    }
    return n;
  }
}
