import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { repairHistory, runWorker, type WorkerEvent, type WorkerOutcome } from './agent.js';
import { type MaestroConfig, PROVIDER_CHOICES, type ProviderConfig, providerFor } from './config.js';
import { authStatus } from './freebuff/auth.js';
import { PoolBlocked, reserve, workers } from './freebuff/pool.js';
import { readHolder, tryAcquireFreebuff, type FreebuffLease } from './freebuff/lock.js';
import { isModelId } from './freebuff/model.js';
import { isReasoningChoice, REASONING_CHOICES } from './freebuff/reasoning.js';
import { freebuffBrief, freebuffFollowUp } from './freebuff/prompts.js';
import { FreebuffUnavailable, resolveFreebuff } from './freebuff/resolve.js';
import { emptyFreebuffState, runFreebuffRun } from './freebuff/worker.js';
import { gitDelta, gitSnapshot } from './gitdelta.js';
import { recoverAnswer } from './recovery.js';
import { readClaudeUsage } from './claudeusage.js';
import { delegationPolicy, strategyBrief } from './strategy.js';
import { fileObservation } from './activity.js';
import { ChangeAudit } from './changeaudit.js';
import { Journal } from './journal.js';
import { checkCommand } from './policy.js';
import { buildBrief, systemPrompt, verifyFailedMessage } from './prompts.js';
import { addUsage, ChatClient, type ChatMessage, emptyUsage } from './provider.js';
import { clipOutput, detectShell } from './shell.js';
import { type RequestOrigin, ACTIVE_STATUSES, isPidAlive, newTaskId, type Task, type TaskStore } from './store.js';
import { ToolRuntime, type TaskMode } from './tools.js';
import { runVerification } from './verify.js';
import { Workspace } from './workspace.js';
import { createWorktree, removeWorktree, worktreeDrift, WorktreeError } from './worktree.js';

export interface DelegateInput {
  batch?: Task['batch'];
  task: string;
  alternatives?: number;
  workspace: string;
  title?: string;
  mode?: TaskMode;
  verify?: string;
  autoFixAttempts?: number;
  contextFiles?: string[];
  model?: string;
  maxSteps?: number;
  /** "freebuff" ou un fournisseur d'API ; défaut : cfg.defaultProvider. Jamais de bascule automatique. */
  provider?: string;
  /** Travailler dans un worktree git jetable plutôt que dans le dossier. */
  worktree?: boolean;
  /** Délai par tour Freebuff (secondes). */
  turnTimeoutSec?: number;
  /** Niveau de réflexion Freebuff : adaptive, auto, instant, balanced, high, max, ultra (défaut : config). */
  reasoning?: string;
}

export class TaskInputError extends Error {
  constructor(message: string, readonly exitCode = 4) { super(message); }
}

type Job = { kind: 'api'; messages: ChatMessage[] } | { kind: 'freebuff' };

function deriveTitle(brief: string): string {
  const first = brief.trim().split(/\r?\n/).find((l) => l.trim()) ?? 'Tâche';
  const clean = first.replace(/^#+\s*/, '').trim();
  return clean.length > 90 ? `${clean.slice(0, 87)}…` : clean;
}

function isLocalUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function needsApiKey(p: ProviderConfig): boolean {
  return !p.apiKey && Boolean(p.apiKeyEnv) && !isLocalUrl(p.baseUrl);
}

interface Slot {
  release: () => void;
}

export class TaskManager extends EventEmitter {
  private readonly running = new Map<string, AbortController>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly locksDir: string;

  constructor(
    readonly cfg: MaestroConfig,
    readonly store: TaskStore,
    private readonly origin: RequestOrigin = 'local',
  ) {
    super();
    this.setMaxListeners(100);
    this.locksDir = path.join(cfg.home, 'locks');
    fs.mkdirSync(this.locksDir, { recursive: true });
    store.reapOrphans();
  }

  // ---- API publique ------------------------------------------------------

  get availableApiSlots(): number {
    return Math.max(0, this.cfg.limits.maxConcurrent - this.active);
  }

  validate(input: DelegateInput) {
    if (!input.task?.trim()) throw new TaskInputError('Le brief (task) est vide.');
    const providerName = (input.provider?.trim() || this.cfg.defaultProvider).toLowerCase();
    if (!(PROVIDER_CHOICES as readonly string[]).includes(providerName)) {
      throw new TaskInputError(`Worker inconnu : "${input.provider}". Choix : ${PROVIDER_CHOICES.join(', ')}.`);
    }
    const isFreebuff = providerName === 'freebuff';
    const api = isFreebuff ? null : providerFor(this.cfg, providerName);
    if (api) this.assertProviderReady(api);
    else this.assertFreebuffReady();
    const ws = Workspace.open(input.workspace);
    if (input.alternatives !== undefined && (!Number.isInteger(input.alternatives) || input.alternatives < 2 || input.alternatives > 4 || input.mode === 'code')) {
      throw new TaskInputError('alternatives attend de 2 à 4 architectures en lecture seule.');
    }
    const mode: TaskMode = input.mode ?? (input.alternatives ? 'readonly' : 'code');
    const contextFiles = (input.contextFiles ?? []).map((p) => {
      if (path.isAbsolute(p)) throw new TaskInputError('Les fichiers de contexte doivent être relatifs au dossier de travail.');
      return ws.resolve(p, 'read').rel;
    });
    const id = newTaskId();
    const verify = this.checkVerification(mode, input.verify);
    const requestedModel = input.model?.trim();
    if (isFreebuff && requestedModel && !isModelId(requestedModel)) {
      throw new TaskInputError(`Modèle Freebuff invalide : "${requestedModel}" (attendu : fournisseur/modèle, ex. deepseek/deepseek-v4-flash — voir \`maestro freebuff models\`).`);
    }
    const reasoning = input.reasoning?.trim().toLowerCase();
    if (reasoning && !isReasoningChoice(reasoning)) {
      throw new TaskInputError(`Niveau de réflexion inconnu : "${input.reasoning}" (attendu : ${REASONING_CHOICES.join(', ')}).`);
    }
    return { ws, id, providerName, api, isFreebuff, contextFiles, mode, verify, requestedModel, reasoning };
  }

  start(input: DelegateInput): Task {
    const checked = this.validate(input);
    let { ws } = checked;
    const { id, providerName, api, isFreebuff, contextFiles, mode, verify, requestedModel, reasoning } = checked;
    let worktree: Task['worktree'];
    if (input.worktree) {
      try {
        worktree = createWorktree(ws.root, this.cfg.home, id);
      } catch (err) {
        throw new TaskInputError((err as WorktreeError).message);
      }
      ws = Workspace.open(worktree.path);
    }
    const now = new Date().toISOString();
    const policy = delegationPolicy(readClaudeUsage(this.cfg.home));
    const task: Task = {
      id,
      alternatives: input.alternatives,
      quotaLevel: policy.level,
      title: input.title?.trim() || deriveTitle(input.task),
      batch: input.batch,
      brief: strategyBrief(input.task.trim(), input.alternatives, policy.compact),
      workspace: ws.root,
      mode,
      provider: providerName,
      model: isFreebuff ? requestedModel || this.cfg.freebuff.model || 'freebuff' : requestedModel || api!.model,
      verify,
      autoFixAttempts: Math.max(0, Math.min(5, input.autoFixAttempts ?? (isFreebuff ? this.cfg.freebuff.autoFixAttempts : this.cfg.limits.autoFixAttempts))),
      maxSteps: isFreebuff ? 0 : Math.max(3, Math.min(300, input.maxSteps ?? this.cfg.limits.maxSteps)),
      contextFiles,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      runs: 1,
      steps: 0,
      usage: emptyUsage(),
      files: [],
      otherChanges: [],
      ownerPid: process.pid,
      worktree,
    };
    if (isFreebuff) {
      task.turnTimeoutSec = Math.max(5, Math.min(7200, input.turnTimeoutSec ?? this.cfg.freebuff.turnTimeoutSec));
      task.reasoning = reasoning || this.cfg.freebuff.reasoning;
      task.freebuff = {
        ...emptyFreebuffState(),
        submission: { phase: 'prepared', turn: 1 },
        pendingKind: 'brief',
        pendingPrompt: freebuffBrief({ task: task.brief, mode, verify: task.verify, contextFiles, workspace: ws.root }),
      };
      this.store.save(task);
      this.event(task.id, { type: 'created', actor: this.origin, title: task.title, mode, model: `freebuff · ${task.model}` });
      if (worktree) this.event(task.id, { type: 'notice', message: `Worktree jetable : ${worktree.path} (HEAD ${worktree.head.slice(0, 10)})` });
      void this.execute(task.id, { kind: 'freebuff' });
      return task;
    }
    const shell = detectShell(this.cfg.shell);
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt({ mode, shell, workspace: ws.root }) },
      { role: 'user', content: buildBrief({ task: task.brief, verify: task.verify, contextFiles: task.contextFiles, ws }) },
    ];
    task.apiPhase = 'prepared';
    this.store.save(task);
    this.store.saveMessages(task.id, messages);
    this.event(task.id, { type: 'created', actor: this.origin, title: task.title, mode, model: task.model });
    if (worktree) this.event(task.id, { type: 'notice', message: `Worktree jetable : ${worktree.path} (HEAD ${worktree.head.slice(0, 10)})` });
    void this.execute(task.id, { kind: 'api', messages });
    return task;
  }

  private transition<T>(id: string, fn: (t: Task) => T): T {
    const full = this.mustGet(id).id;
    const lease = tryAcquireFreebuff(path.join(this.locksDir, 'transition-' + full + '.lock'), full);
    if (!lease) throw new TaskInputError('Reprise déjà en cours.');
    try { return fn(this.mustGet(full)); } finally { lease.release(); }
  }

  resume(id: string, origin = this.origin): Task {
    this.store.reapOrphans();
    return this.transition(id, (task) => {
      if (!['interrupted', 'blocked'].includes(task.status) || this.running.has(task.id)) {
        throw new TaskInputError('La reprise sans consigne nécessite une tâche interrompue ou bloquée.');
      }
      const st = task.freebuff;
      const phase = st?.submission?.phase ?? task.apiPhase;
      const prepared = phase === 'prepared' || (task.provider !== 'freebuff' && phase === 'checkpoint');
      if (!prepared) {
        const answered = phase === 'answered' || recoverAnswer(this.cfg, task);
        task.status = 'blocked';
        task.reviewRequired = true;
        task.reason = answered
          ? 'Réponse récupérée sans nouvel envoi. Bilan à vérifier avant de poursuivre.'
          : 'Exécution incertaine. Aucun renvoi automatique. Examine le diff et donne une consigne explicite.';
        if (task.mode === 'code') {
          const journal = new Journal(this.store.dir(task.id), Workspace.open(task.workspace));
          task.files = journal.changes();
        }
        this.update(task);
        this.event(task.id, { type: 'recovery', requestedBy: origin, answered, message: task.reason });
        return task;
      }
      this.assertNoDrift(task);
      if (task.reviewRequired) throw new TaskInputError('Examine les alertes et donne une consigne explicite.');
      let job: Job;
      if (task.provider === 'freebuff') {
        this.assertFreebuffReady();
        if (!st?.pendingPrompt) throw new TaskInputError('Aucun message à reprendre.');
        job = { kind: 'freebuff' };
      } else {
        this.assertProviderReady(providerFor(this.cfg, task.provider));
        const messages = this.store.loadMessages(task.id);
        if (!messages.length) throw new TaskInputError('Historique indisponible.');
        job = { kind: 'api', messages: repairHistory(messages) };
      }
      task.runs++;
      task.ownerPid = process.pid;
      task.status = 'queued';
      task.reason = task.endedAt = undefined;
      this.store.save(task);
      this.event(task.id, { type: 'resumed', actor: origin, run: task.runs });
      void this.execute(task.id, job);
      return task;
    });
  }

  continue(id: string, message: string, opts: { verify?: string | null; maxSteps?: number; reasoning?: string; reviewed?: boolean; origin?: RequestOrigin } = {}): Task {
    return this.transition(id, () => this.continueLocked(id, message, opts));
  }

  private continueLocked(id: string, message: string, opts: { verify?: string | null; maxSteps?: number; reasoning?: string; reviewed?: boolean; origin?: RequestOrigin } = {}): Task {
    const reasoning = opts.reasoning?.trim().toLowerCase();
    if (reasoning && !isReasoningChoice(reasoning)) {
      throw new TaskInputError(`Niveau de réflexion inconnu : "${opts.reasoning}" (attendu : ${REASONING_CHOICES.join(', ')}).`);
    }
    const task = this.mustGet(id);
    if (ACTIVE_STATUSES.has(task.status) || this.running.has(task.id)) throw new TaskInputError(`La tâche ${id} est encore en cours (${task.status}) : attends-la ou annule-la.`);
    if (!message?.trim()) throw new TaskInputError('Le message de suivi est vide.');
    if (task.worktree && !fs.existsSync(task.workspace)) throw new TaskInputError(`Le worktree de la tâche ${task.id} a été supprimé : relance une nouvelle tâche.`);
    if (task.provider === 'freebuff') this.assertFreebuffReady();
    else this.assertProviderReady(providerFor(this.cfg, task.provider));
    task.verify = this.checkVerification(task.mode, opts.verify === undefined ? task.verify : opts.verify);
    this.assertNoDrift(task);
    if (task.reviewRequired && !opts.reviewed) throw new TaskInputError('Revue requise avant la reprise. Confirme reviewed après examen du diff et des alertes.');
    if (task.reviewRequired) {
      task.reviewRequired = false;
      this.event(task.id, { type: 'reviewed', actor: opts.origin ?? this.origin, message: 'Alertes examinées avant reprise.' });
    }
    if (opts.maxSteps) task.maxSteps = Math.max(3, Math.min(300, opts.maxSteps));
    if (reasoning && task.provider === 'freebuff') task.reasoning = reasoning;
    task.status = 'queued';
    task.reason = undefined;
    task.verifyResult = undefined;
    task.runs += 1;
    task.ownerPid = process.pid;
    task.endedAt = undefined;
    if (task.provider === 'freebuff') {
      const st = (task.freebuff ??= emptyFreebuffState());
      const followUp = freebuffFollowUp(message.trim(), task.verify);
      // Brief jamais parvenu à Freebuff (blocage au démarrage) : on le renvoie avec le suivi.
      const unsent = st.turns === 0 && st.submission?.phase === 'prepared';
      st.pendingPrompt =
        unsent
          ? `${freebuffBrief({ task: task.brief, mode: task.mode, verify: task.verify, contextFiles: task.contextFiles, workspace: task.workspace })}\n\n${followUp}`
          : followUp;
      st.pendingKind = unsent ? 'brief' : 'followup';
      st.submission = { phase: 'prepared', turn: st.turns + 1 };
      this.store.save(task);
      this.event(task.id, { type: 'continued', actor: opts.origin ?? this.origin, message: message.trim().slice(0, 2000), run: task.runs });
      void this.execute(task.id, { kind: 'freebuff' });
      return task;
    }
    const messages = repairHistory(this.store.loadMessages(task.id));
    let content = `Follow-up from the orchestrator after reviewing your work:\n\n${message.trim()}`;
    if (task.verify) content += `\n\nAcceptance check (run automatically when you call finish): ${task.verify}`;
    messages.push({ role: 'user', content });
    task.apiPhase = 'prepared';
    this.store.save(task);
    this.store.saveMessages(task.id, messages);
    this.event(task.id, { type: 'continued', actor: opts.origin ?? this.origin, message: message.trim().slice(0, 2000), run: task.runs });
    void this.execute(task.id, { kind: 'api', messages });
    return task;
  }

  cancel(id: string, origin = this.origin): Task {
    const task = this.mustGet(id);
    id = task.id;
    if (!ACTIVE_STATUSES.has(task.status)) return task;
    const ctrl = this.running.get(id);
    if (ctrl) ctrl.abort(new Error('cancelled'));
    else this.store.requestCancel(id); // tâche détenue par un autre processus maestro
    this.event(id, { type: 'cancel_requested', actor: origin });
    return this.store.get(id) ?? task;
  }

  /** Attend la fin d'une tâche (ou l'expiration du délai) ; onProgress reçoit chaque mise à jour locale. */
  wait(id: string, timeoutMs: number, onProgress?: (t: Task) => void): Promise<Task> {
    const initial = this.mustGet(id);
    id = initial.id;
    // Un état terminal peut être publié juste avant la libération des verrous et le nettoyage.
    const finished = (t: Task) => !ACTIVE_STATUSES.has(t.status) && !this.running.has(id);
    if (finished(initial) || timeoutMs <= 0) return Promise.resolve(initial);
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.off('update', listener);
        clearInterval(poll);
        clearTimeout(timer);
        resolve(this.store.get(id) ?? initial);
      };
      const check = () => {
        const t = this.store.get(id);
        if (!t || finished(t)) done();
        else if (!this.running.has(id) && !isPidAlive(t.ownerPid)) {
          this.store.reapOrphans();
          done();
        }
      };
      const listener = (tid: string) => {
        if (tid !== id) return;
        const t = this.store.get(id);
        if (t && onProgress) onProgress(t);
        check();
      };
      this.on('update', listener);
      const poll = setInterval(check, 1500);
      const timer = setTimeout(done, timeoutMs);
    });
  }

  get(id: string): Task | null {
    const full = this.store.resolveId(id);
    return full ? this.store.get(full) : null;
  }

  list(filter: { workspace?: string; status?: string; limit?: number } = {}): Task[] {
    let tasks = this.store.list();
    if (filter.workspace) {
      const w = path.resolve(filter.workspace).toLowerCase();
      tasks = tasks.filter((t) => t.workspace.toLowerCase() === w);
    }
    if (filter.status) tasks = tasks.filter((t) => t.status === filter.status);
    return tasks.slice(0, filter.limit ?? 20);
  }

  diff(id: string, file?: string): string {
    const task = this.mustGet(id);
    if (task.worktree && !fs.existsSync(task.workspace)) return `Worktree supprimé (tâche annulée par task_revert) : ${task.worktree.root}`;
    const ws = Workspace.open(task.workspace);
    const journal = new Journal(this.store.dir(task.id), ws);
    return journal.diff(file?.trim() ? file.trim().replace(/\\/g, '/').replace(/^\.\//, '') : undefined);
  }

  previewRevert(id: string, force = false) {
    const { task, reverted, skipped } = this.revert(id, force, true);
    return { taskId: task.id, paths: reverted, skipped, uncovered: task.otherChanges,
      removeWorktree: task.worktree && !skipped.length ? task.worktree.root : undefined };
  }

  revert(id: string, force = false, dryRun = false): { reverted: string[]; skipped: string[]; task: Task } {
    const task = this.mustGet(id);
    if (ACTIVE_STATUSES.has(task.status)) throw new TaskInputError(`La tâche ${task.id} est en cours : annule-la d'abord.`);
    const release = this.tryWorkspace(task.workspace, task.id);
    if (!release) throw new TaskInputError('Impossible de verrouiller ce dossier pour annuler la tâche. Vérifie les tâches en cours.');
    try {
      return this.transition(task.id, (current) => {
        if (ACTIVE_STATUSES.has(current.status)) throw new TaskInputError('Tâche en cours.');
        return this.revertLocked(current, force, dryRun);
      });
    } finally { release(); }
  }

  private revertLocked(task: Task, force: boolean, dryRun: boolean) {
    if (task.worktree) {
      if (!force && fs.existsSync(task.worktree.root)) {
        const journal = new Journal(this.store.dir(task.id), Workspace.open(task.workspace));
        const skipped = [...new Set([...journal.drifted(), ...worktreeDrift(task.worktree, journal.paths())])];
        if (skipped.length) {
          if (!dryRun) this.event(task.id, { type: 'reverted', requestedBy: this.origin, reverted: [], skipped });
          return { reverted: [], skipped, task };
        }
      }
      const reverted = task.files.map((f) => f.path);
      if (dryRun) return { reverted, skipped: [], task };
      if (fs.existsSync(task.worktree.root)) removeWorktree(task.worktree);
      task.files = [];
      this.store.save(task);
      this.event(task.id, { type: 'reverted', requestedBy: this.origin, reverted, skipped: [], worktreeRemoved: task.worktree.root });
      return { reverted, skipped: [], task };
    }
    const ws = Workspace.open(task.workspace);
    const journal = new Journal(this.store.dir(task.id), ws);
    const res = journal.revert(force, dryRun);
    if (dryRun) return { ...res, task };
    task.files = journal.changes();
    this.store.save(task);
    this.event(task.id, { type: 'reverted', requestedBy: this.origin, reverted: res.reverted, skipped: res.skipped });
    return { ...res, task };
  }

  // ---- Exécution ----------------------------------------------------------

  private mustGet(id: string): Task {
    const full = this.store.resolveId(id);
    const task = full ? this.store.get(full) : null;
    if (!task) throw new TaskInputError(`Tâche introuvable : ${id}`);
    return task;
  }

  /** Vérifications immédiates (refus avant toute file d'attente) : binaire, version, connexion. */
  private assertFreebuffReady(): void {
    try {
      resolveFreebuff(this.cfg.freebuff);
    } catch (err) {
      if (err instanceof FreebuffUnavailable) throw new TaskInputError(err.message, ['untested', 'version'].includes(err.code) ? 5 : 4);
      throw err;
    }
    const auth = authStatus(this.cfg.freebuff.home);
    if (!auth.ok && !workers(this.cfg).some((w) => w.auth)) throw new TaskInputError(auth.reason!);
  }

  private checkVerification(mode: TaskMode, command?: string | null): string | undefined {
    const verify = command?.trim();
    if (!verify) return undefined;
    if (mode === 'readonly') throw new TaskInputError('Vérification shell indisponible en lecture seule.');
    const reason = checkCommand(verify, this.cfg.blockedCommands);
    if (reason) throw new TaskInputError(`Vérification refusée : ${reason}.`);
    return verify;
  }

  private assertNoDrift(task: Task): void {
    const journal = new Journal(this.store.dir(task.id), Workspace.open(task.workspace));
    const drift = journal.drifted();
    if (drift.length) throw new TaskInputError(`Reprise suspendue pour préserver les modifications externes de ${drift.slice(0, 5).join(', ')}. Crée une nouvelle tâche sur l’état actuel.`);
  }

  private assertProviderReady(p: ProviderConfig): void {
    if (needsApiKey(p)) {
      throw new TaskInputError(
        `Aucune clé API pour le fournisseur "${p.name}". Définis la variable ${p.apiKeyEnv} (ou "apiKey" dans ${this.cfg.configFile}), puis relance le serveur MCP. Diagnostic : maestro doctor`,
      );
    }
  }

  private event(id: string, e: { type: string; [k: string]: unknown }): void {
    this.store.appendEvent(id, e);
    this.emit('update', id);
  }

  private update(task: Task): void {
    this.store.save(task);
    this.emit('update', task.id);
  }

  private async acquireSlot(signal: AbortSignal): Promise<Slot> {
    while (this.active >= this.cfg.limits.maxConcurrent) {
      if (signal.aborted) throw new Error('cancelled');
      await new Promise<void>((r) => {
        this.waiters.push(r);
        signal.addEventListener('abort', () => r(), { once: true });
      });
    }
    if (signal.aborted) throw new Error('cancelled');
    this.active++;
    return {
      release: () => {
        this.active--;
        // Réveille tous les candidats : chacun revérifie la condition.
        for (const w of this.waiters.splice(0)) w();
      },
    };
  }

  /** Publier une réservation seulement après avoir contrôlé les parents et descendants actifs. */
  private tryWorkspace(root: string, taskId: string): (() => void) | null {
    const real = fs.existsSync(root) ? fs.realpathSync.native(root) : path.resolve(root);
    const key = createHash('sha1').update(process.platform === 'win32' ? real.toLowerCase() : real).digest('hex').slice(0, 16);
    const within = (base: string, target: string) => {
      const rel = path.relative(base, target);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    };
    const guard = tryAcquireFreebuff(path.join(this.locksDir, 'workspaces.guard'), taskId);
    if (!guard) return null;
    try {
      for (const name of fs.readdirSync(this.locksDir)) {
        if (!/^[a-f0-9]{16}\.lock$/.test(name)) continue;
        const file = path.join(this.locksDir, name);
        const holder = readHolder(file);
        if (!holder) {
          if (fs.existsSync(file)) throw new TaskInputError('Verrou de dossier illisible. Vérifie les tâches actives et le fichier ' + file);
          continue;
        }
        if (!isPidAlive(holder.pid)) continue;
        if (!holder.workspace || within(real, holder.workspace) || within(holder.workspace, real)) return null;
      }
      const lease = tryAcquireFreebuff(path.join(this.locksDir, key + '.lock'), taskId, real);
      return lease ? () => lease.release() : null;
    } finally { guard.release(); }
  }

  private async acquireWorkspace(root: string, taskId: string, signal: AbortSignal): Promise<() => void> {
    while (!signal.aborted) {
      const release = this.tryWorkspace(root, taskId);
      if (release) return release;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('cancelled');
  }

  private async execute(id: string, job: Job): Promise<void> {
    const abort = new AbortController();
    this.running.set(id, abort);
    this.store.clearCancel(id);
    const cancelPoll = setInterval(() => {
      if (this.store.cancelRequested(id)) abort.abort(new Error('cancelled'));
    }, 1000);

    let task = this.store.get(id)!;
    let slot: Slot | undefined;
    let lease: FreebuffLease | undefined;
    let releaseWs: (() => void) | undefined;
    try {
      if (task.mode === 'code' || job.kind === 'freebuff') releaseWs = await this.acquireWorkspace(task.workspace, id, abort.signal);
      task = this.store.get(id)!;
      if (job.kind === 'freebuff') {
        const st = (task.freebuff ??= emptyFreebuffState());
        const pinned = st.workerId ?? (st.chatId ? 1 : undefined);
        const allocated = await reserve(this.cfg, id, abort.signal, pinned, () =>
          this.event(id, { type: 'notice', message: 'En attente du pseudo-terminal Freebuff…' }),
        );
        lease = allocated.lease;
        st.workerId = allocated.profile.id;
        st.blockKind = undefined;
        this.update(task);
        this.event(id, { type: 'notice', message: 'Worker Freebuff #' + st.workerId });
      } else {
        slot = await this.acquireSlot(abort.signal);
      }
      task.verify = this.checkVerification(task.mode, task.verify);
      if (task.runs > 1) this.assertNoDrift(task);
      task.status = 'running';
      task.startedAt = task.startedAt ?? new Date().toISOString();
      this.update(task);
      this.event(id, { type: 'status', status: 'running', run: task.runs });
      if (job.kind === 'freebuff') {
        await runFreebuffRun({
          cfg: this.cfg,
          store: this.store,
          task,
          signal: abort.signal,
          lease: lease!,
          update: (t) => this.update(t),
          event: (e) => this.event(id, e),
        });
      } else {
        await this.runPipeline(task, job.messages, abort.signal);
      }
    } catch (err) {
      task = this.store.get(id) ?? task;
      const cancelled = abort.signal.aborted;
      task.status = cancelled ? 'cancelled' : err instanceof PoolBlocked ? 'blocked' : 'failed';
      task.reason = cancelled ? 'Annulée' : err instanceof PoolBlocked ? err.message : `Erreur interne : ${(err as Error).message}`;
      task.endedAt = new Date().toISOString();
      this.update(task);
      this.event(id, { type: 'status', status: task.status, reason: task.reason });
    } finally {
      clearInterval(cancelPoll);
      releaseWs?.();
      slot?.release();
      lease?.release();
      this.running.delete(id);
      this.store.clearCancel(id);
      this.emit('update', id);
    }
  }

  private async runPipeline(task: Task, messages: ChatMessage[], signal: AbortSignal): Promise<void> {
    const cfg = this.cfg;
    const ws = Workspace.open(task.workspace);
    const journal = new Journal(this.store.dir(task.id), ws);
    const shell = detectShell(cfg.shell);
    const audit = task.mode === 'code' ? await ChangeAudit.begin(ws, task) : null;
    const inspect = async () => audit?.check(task, journal.paths(), (message) => {
      if ((task.warnings ??= []).includes(message)) return;
      task.warnings.push(message);
      this.event(task.id, { type: 'warning', message });
    });
    const client = new ChatClient(providerFor(cfg, task.provider), task.model);
    const tools = new ToolRuntime({
      ws,
      journal,
      mode: task.mode,
      shell,
      commandTimeoutSec: cfg.limits.commandTimeoutSec,
      blockedCommands: cfg.blockedCommands,
      signal,
    });
    const gitBefore = task.mode === 'code' ? gitSnapshot(ws.root) : null;
    const deadline = Date.now() + cfg.limits.taskTimeoutSec * 1000;
    const maxAttempts = 1 + task.autoFixAttempts;
    let stepsThisRun = 0;
    let attempt = 0;
    let outcome: WorkerOutcome;

    let previousFiles = '';
    const recordFiles = () => {
      if (task.mode !== 'code') return;
      const observation = fileObservation(task.files, task.otherChanges);
      const signature = JSON.stringify(observation);
      if (signature !== previousFiles) this.event(task.id, observation);
      previousFiles = signature;
    };
    const onEvent = (e: WorkerEvent) => {
      if (e.type === 'step') {
        task.steps += 1;
        stepsThisRun += 1;
        this.update(task);
        // Numérotation continue sur toute la tâche (relances et auto-corrections comprises).
        this.event(task.id, { type: 'step', step: task.steps });
        return;
      }
      if (e.type === 'tool_call') {
        task.apiPhase = 'tool';
        this.update(task);
      }
      this.event(task.id, e);
    };

    for (;;) {
      outcome = await runWorker({
        client,
        tools,
        messages,
        maxSteps: Math.max(1, task.maxSteps - stepsThisRun),
        deadline,
        signal,
        contextCharBudget: cfg.limits.contextCharBudget,
        onEvent,
        onUsage: (u) => {
          task.usage = addUsage(task.usage, u);
        },
        onCheckpoint: (final) => {
          task.apiPhase = final ? 'answered' : 'checkpoint';
          if (final) task.summary = final;
          journal.settle();
          this.store.saveMessages(task.id, messages);
          task.files = journal.changes();
          recordFiles();
          this.update(task);
        },
      });
      this.store.saveMessages(task.id, messages);

      const review = await inspect();
      if (outcome.status !== 'finished' || !task.verify || review) break;

      attempt++;
      task.status = 'verifying';
      this.update(task);
      this.event(task.id, { type: 'verify_start', command: task.verify, attempt });
      const v = await runVerification({ command: task.verify, cwd: ws.root, timeoutSec: cfg.limits.verifyTimeoutSec, signal, shell, attempt });
      const passed = v.result.passed;
      task.verifyResult = v.result;
      this.event(task.id, { type: 'verify_end', passed, exitCode: v.result.exitCode, timedOut: v.result.timedOut, attempt, outputTail: clipOutput(v.result.outputTail, 1500) });
      if (v.cancelled) {
        outcome = { ...outcome, status: 'cancelled', error: 'Annulée' };
        break;
      }
      if (await inspect() || passed || attempt >= maxAttempts) break;
      if (task.maxSteps - stepsThisRun <= 0) break;
      this.event(task.id, { type: 'correction', attempt, message: 'Correction automatique après échec de la vérification.' });
      messages.push({ role: 'user', content: verifyFailedMessage(task.verify, v.result.exitCode, v.output, attempt, maxAttempts) });
      task.status = 'running';
      this.update(task);
    }

    // Bilan
    journal.settle();
    task.files = journal.changes();
    if (task.mode === 'code') {
      const delta = gitDelta(gitBefore, gitSnapshot(ws.root), ws, journal);
      task.otherChanges = [...new Set([...task.otherChanges, ...delta])].sort().slice(0, 100);
    }
    recordFiles();
    task.summary = outcome.summary || task.summary;
    task.endedAt = new Date().toISOString();
    switch (outcome.status) {
      case 'finished':
        if (task.reviewRequired && task.verify) {
          task.status = 'blocked';
          task.reason = 'Vérification et corrections suspendues. Examine les alertes avant de reprendre.';
        } else if (task.verifyResult && !task.verifyResult.passed) {
          task.status = 'failed';
          task.reason = `Vérification toujours en échec après ${task.verifyResult.attempt} tentative(s)`;
        } else {
          task.status = 'done';
          task.reason = undefined;
        }
        break;
      case 'blocked':
        task.status = 'blocked';
        task.reason = 'Le worker se déclare bloqué (voir son résumé)';
        break;
      case 'cancelled':
        task.status = 'cancelled';
        task.reason = 'Annulée';
        break;
      default:
        task.status = 'failed';
        task.reason = outcome.error ?? outcome.status;
    }
    this.update(task);
    this.event(task.id, { type: 'status', status: task.status, reason: task.reason ?? null, steps: task.steps, costUsd: task.usage.costUsd });
  }
}
