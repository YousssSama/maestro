import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { MaestroConfig, SecurityLayer } from '../config.js';
import { gitDelta, gitSnapshot } from '../gitdelta.js';
import { effortFor } from '../strategy.js';
import { fileObservation } from '../activity.js';
import { ChangeAudit } from '../changeaudit.js';
import { Journal } from '../journal.js';
import { defaultPerimeter, outsideToolWrites, scanOutside } from '../perimeter.js';
import { isSensitiveWorkspacePath, sentinelChanges, sentinelSnapshot } from '../sentinel.js';
import { checkCommand } from '../policy.js';
import { withReadonlyCopy } from '../readonly.js';
import { redactSecrets } from '../redact.js';
import { clipOutput, detectShell } from '../shell.js';
import { TurnSnapshot } from '../snapshot.js';
import type { ControlRequest, FreebuffTaskState, Task, TaskStore } from '../store.js';
import { runVerification } from '../verify.js';
import { Workspace } from '../workspace.js';
import { authStatus } from './auth.js';
import { describeLedger, QuotaExhausted } from './ledger.js';
import { acquireFreebuff } from './lock.js';
import { ledgerFor, profile } from './pool.js';
export { ledgerFor };
import type { FreebuffLease } from './lock.js';
import { applySettings, isModelId, type ModelOverride, restorePendingModel } from './model.js';
import { expectedLabel, isReasoningChoice, modelIdFromDisplay, planReasoning, type ReasoningPlan } from './reasoning.js';
import { freebuffFixMessage, freebuffSteer } from './prompts.js';
import { FreebuffUnavailable, resolveFreebuff } from './resolve.js';
import { FreebuffBlocked, FreebuffSession, freebuffEnv, type TurnResult } from './session.js';
import { commands, type ToolUse, writtenPaths } from './transcript.js';
import type { FbEvent } from './turn.js';

export interface FreebuffRunDeps {
  cfg: MaestroConfig;
  store: TaskStore;
  task: Task;
  signal: AbortSignal;
  lease: FreebuffLease;
  update: (t: Task) => void;
  event: (e: { type: string; [k: string]: unknown }) => void;
  /** Pilotage pendant le travail : consultation sans retrait, puis retrait au moment d'envoyer le tour suivant. */
  controls?: { peek: () => ControlRequest[]; take: () => ControlRequest[] };
}

/** Pause demandée : rien n'a été envoyé pour le tour suivant, le message préparé est conservé. */
class PauseRequested extends Error {}

export function modelMarker(cfg: MaestroConfig): string {
  return path.join(cfg.home, 'freebuff-settings.restore.json');
}

export function emptyFreebuffState(): FreebuffTaskState {
  return { turns: 0, latenciesMs: [], credits: 0 };
}

/** Copie de l'écran pour le tableau de bord, secrets masqués (Freebuff peut afficher un .env ou une clé). */
export function screenWriter(dir: string): (text: string) => void {
  const file = path.join(dir, 'screen.txt');
  return (raw) => {
    const text = redactSecrets(raw);
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    } catch {
      try {
        fs.writeFileSync(file, text);
      } catch {
        /* non critique */
      }
    }
  };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

function short(v: unknown, max = 400): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return redactSecrets(clipOutput(s ?? '', max));
}

function toolArgs(t: ToolUse): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t.input)) {
    if (k === 'content' || k === 'replacements' || k === 'new_string' || k === 'old_string') continue; // le diff du journal fait foi
    out[k] = typeof v === 'string' ? short(v, 300) : v;
  }
  return out;
}

const STATUS_MAP: Record<Exclude<TurnResult['status'], 'completed'>, { status: Task['status']; reason: (d?: string) => string }> = {
  blocked: { status: 'blocked', reason: (d) => d ?? 'Freebuff attend une intervention' },
  error: { status: 'failed', reason: (d) => d ?? 'Freebuff a terminé le tour sur une erreur' },
  failed: { status: 'failed', reason: (d) => `Échec de l'agent Freebuff : ${d ?? 'erreur inconnue'}` },
  interrupted: { status: 'failed', reason: () => 'Le tour a été interrompu dans Freebuff' },
  timeout: { status: 'failed', reason: (d) => `${d ?? 'Délai du tour dépassé'} — tour interrompu, Freebuff arrêté` },
  session_boundary: {
    status: 'interrupted',
    reason: (d) => `${d ?? 'Frontière de session Freebuff'}. Relance avec task_continue (une nouvelle session sera ouverte si le quota le permet).`,
  },
  session_over: { status: 'interrupted', reason: (d) => `${d ?? 'Session Freebuff terminée'}. Relance avec task_continue.` },
  cancelled: { status: 'cancelled', reason: () => 'Annulée' },
  exited: { status: 'failed', reason: (d) => d ?? "Freebuff s'est arrêté pendant le tour" },
};

/**
 * Exécute une passe d'une tâche Freebuff : session (nouvelle ou --continue), tours encadrés
 * d'instantanés, vérification et relances (au plus autoFixAttempts), puis bilan et sécurité.
 */
export async function runFreebuffRun(d: FreebuffRunDeps): Promise<void> {
  const ws = Workspace.open(d.task.workspace);
  if (d.task.mode === 'readonly') {
    return withReadonlyCopy(ws, d.task.id, d.signal, (copy, dir) => runPass(d, copy, dir));
  }
  return runPass(d, ws, d.store.dir(d.task.id));
}

async function runPass(d: FreebuffRunDeps, ws: Workspace, journalDir: string): Promise<void> {
  const { cfg, task, signal } = d;
  const worker = profile(cfg, task.freebuff?.workerId ?? 1);
  const fb = { ...cfg.freebuff, home: worker.home };
  const st = (task.freebuff ??= emptyFreebuffState());
  const readonly = task.mode === 'readonly';
  const journal = new Journal(journalDir, ws);
  const audit = readonly ? null : await ChangeAudit.begin(ws, task, cfg.securityLayers.includes('tests'));
  const snapshot = new TurnSnapshot(ws, journal);
  const shell = detectShell(cfg.shell);
  const ledger = ledgerFor(cfg, worker.id);
  const warnings = new Set(task.warnings ?? []);
  const gitBefore = readonly ? null : gitSnapshot(ws.root);
  let session: FreebuffSession | null = null;
  let model: ModelOverride | null = null;
  let final: { status: Task['status']; reason?: string } | null = null;
  let lastTurn: TurnResult | null = null;

  const warn = (w: string) => {
    if (warnings.has(w)) return;
    warnings.add(w);
    d.event({ type: 'warning', message: w });
  };
  // Freebuff n'accepte pas de message pendant un tour : consignes et pause s'appliquent juste avant l'envoi suivant.
  const pendingSteer = () => !task.reviewRequired && Boolean(d.controls?.peek().some((c) => c.kind === 'message'));
  const beforeSend = (message: string, nextKind: string): string => {
    const taken = d.controls?.take() ?? [];
    const notes = taken.flatMap((c) => (c.kind === 'message' && c.text ? [{ text: c.text, actor: c.actor }] : []));
    let out = message;
    if (notes.length) {
      const steer = freebuffSteer(notes, task.verify);
      out = out ? `${out}\n\n${steer}` : steer;
      d.event({ type: 'control', action: 'delivered', count: notes.length, turn: st.turns + 1 });
    }
    if (taken.some((c) => c.kind === 'pause')) {
      st.pendingPrompt = out;
      st.pendingKind = nextKind as FreebuffTaskState['pendingKind'];
      st.submission = { phase: 'prepared', turn: st.turns + 1 };
      throw new PauseRequested(`En pause avant le tour ${st.turns + 1}, rien n’a été envoyé. « Reprendre » envoie le message préparé ; « Envoyer une consigne » le complète.`);
    }
    return out;
  };

  try {
    restorePendingModel(worker.marker);
    const bin = resolveFreebuff(cfg.freebuff);
    st.version = bin.version;
    const auth = authStatus(fb.home);
    if (!auth.ok) throw new FreebuffBlocked('auth', auth.reason!);
    const quota = ledger.status();
    if (!quota.active && quota.perDay > 0 && quota.usedToday >= quota.perDay) ledger.begin(task.id); // lève QuotaExhausted
    const wantedModel = task.model && isModelId(task.model) ? task.model : undefined;
    const requested = task.reasoning && isReasoningChoice(task.reasoning) ? task.reasoning : fb.reasoning;
    const choice = requested === 'adaptive' ? effortFor(task) : requested;
    task.selectedEffort = choice;
    if (requested === 'adaptive') d.event({ type: 'decision', message: 'Réflexion adaptative — ' + choice });
    // Niveau écrit pour chaque modèle connu : Freebuff peut garder un autre modèle que celui demandé
    // (une session en cours reste sur le modèle avec lequel elle s'est ouverte).
    const plan: ReasoningPlan = planReasoning(choice);
    const efforts = Object.fromEntries(Object.entries(plan.efforts).map(([id, p]) => [id, p.effort]));
    model = applySettings(fb.home, { model: wantedModel, efforts }, worker.marker);

    // Pause demandée pendant l'attente du terminal : on s'arrête avant d'ouvrir une session.
    if (d.controls?.peek().some((c) => c.kind === 'pause')) beforeSend(st.pendingPrompt ?? '', st.pendingKind ?? 'brief');
    d.event({ type: 'freebuff', message: `Lancement de Freebuff ${bin.version}${st.chatId ? ` (reprise de la conversation ${st.chatId})` : ''}…` });
    session = await FreebuffSession.open({
      fb,
      bin,
      cwd: ws.root,
      continueId: st.chatId,
      env: freebuffEnv(worker.home, worker.profileHome),
      signal,
      onScreen: fb.debugScreen ? screenWriter(d.store.dir(task.id)) : undefined,
      onSpawn: (pid) => d.lease.setChild(pid, bin.command),
    });
    st.chatId = session.chatId ?? st.chatId;
    const shown = session.info();
    st.model = shown.model ?? st.model;
    st.effort = shown.effort ?? st.effort;
    d.update(task);
    d.event({ type: 'freebuff', message: `Freebuff prêt · conversation ${st.chatId} · modèle ${st.model ?? 'inconnu'} · réflexion ${st.effort ?? 'inconnue'}` });
    // Freebuff lie une session d'une heure au modèle de son ouverture : un autre choix n'est pris
    // qu'à la session suivante. On compare donc le modèle affiché au modèle demandé.
    st.modelNotApplied = undefined;
    const sessionAtOpen = ledger.status().active;
    const checkModel = (displayed: string | undefined) => {
      if (!wantedModel || st.modelNotApplied) return;
      const usedId = modelIdFromDisplay(displayed);
      if (!usedId || usedId === wantedModel) return;
      const until = sessionAtOpen ? new Date(sessionAtOpen.end).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : null;
      st.modelNotApplied = until
        ? `${wantedModel} demandé, non appliqué : la session Freebuff en cours (jusqu'à ${until}) reste sur ${displayed}. Freebuff ne change de modèle qu'à l'ouverture d'une session.`
        : `${wantedModel} demandé, non appliqué : Freebuff utilise ${displayed}. Soit une session ouverte hors de maestro est en cours (Freebuff garde son modèle jusqu'à la fin de l'heure), soit ce modèle n'est pas proposé à ton compte (maestro freebuff models).`;
      d.event({ type: 'freebuff', message: `Modèle ${st.modelNotApplied}` });
      d.update(task);
    };
    checkModel(shown.model);
    const expected = expectedLabel(plan, shown.model);
    if (expected?.note) d.event({ type: 'freebuff', message: expected.note });
    if (expected && shown.effort && shown.effort.toLowerCase() !== expected.label.toLowerCase()) {
      warn(`Niveau de réflexion : Freebuff affiche « ${shown.effort} » au lieu de « ${expected.label} » demandé (${choice}).`);
    } else if (!expected && choice !== 'auto') {
      d.event({ type: 'freebuff', message: `Niveau de réflexion « ${choice} » : modèle « ${shown.model ?? 'inconnu'} » non répertorié par maestro, niveau laissé à Freebuff.` });
    }

    const maxAttempts = 1 + task.autoFixAttempts;
    let attempt = 0;
    let prompt = st.pendingPrompt ?? '';
    let kind: string = st.pendingKind ?? 'brief';
    for (;;) {
      prompt = beforeSend(prompt, kind);
      if (!prompt.trim()) break;
      // Fenêtre de session : on coupe à la frontière ; si elle se termine dans la minute, on attend la suivante.
      let status = ledger.status();
      if (status.active && status.remainingMs < 60_000) {
        d.event({ type: 'freebuff', message: `Fin de session Freebuff dans ${Math.round(status.remainingMs / 1000)}s : attente de la frontière avant le prochain tour.` });
        await sleep(status.remainingMs + 1500, signal);
        if (signal.aborted) {
          final = { status: 'cancelled', reason: 'Annulée' };
          break;
        }
      }
      const guard = await acquireFreebuff(path.join(cfg.home, 'locks', 'sessions.lock'), task.id, signal);
      let window;
      try {
        window = ledger.begin(task.id, Date.now(), st.model);
      } finally {
        guard.release();
      }
      status = ledger.status();
      const turnDeadline = Date.now() + (task.turnTimeoutSec ?? fb.turnTimeoutSec) * 1000;
      const windowEnd = Date.parse(window.end);
      const deadline = Math.min(turnDeadline, windowEnd);

      const sentinel = sentinelSnapshot(ws.root);
      const tracked = snapshot.beforeTurn();
      if (snapshot.truncated) warn(`Dossier très volumineux : seuls ${tracked} fichiers sont suivis pour le diff/revert.`);
      const turnStart = Date.now();
      const turnNo = st.turns + 1;
      d.event({ type: 'turn_start', turn: turnNo, kind, session: describeLedger(status) });
      const stepsBefore = task.steps;
      let submitted = false;
      const result = await session.turn(prompt, {
        deadline,
        deadlineReason: deadline === windowEnd && windowEnd < turnDeadline ? 'session_boundary' : 'timeout',
        signal,
        onBeforeSubmit: (usersBefore) => {
          st.submission = { phase: 'sending', turn: turnNo, usersBefore, hash: createHash('sha256').update(prompt).digest('hex') };
          d.update(task);
        },
        onSubmitted: () => {
          submitted = true;
          d.event({ type: 'submitted', turn: turnNo, kind });
          st.turns = turnNo;
          st.submission!.phase = 'sent';
          d.update(task);
        },
        onEvent: (e: FbEvent) => {
          const observedAt = new Date(e.t).toISOString();
          if (e.kind === 'send') {
            d.event({ type: 'worker_send', turn: turnNo, agent: e.agent, observedAt });
          } else if (e.kind === 'file') {
            d.event({ type: 'worker_file', turn: turnNo, path: short(e.path), action: e.action, observedAt });
          } else if (e.kind === 'command') {
            d.event({ type: 'worker_command', turn: turnNo, observedAt });
          } else if (e.kind === 'step_start') {
            task.steps += 1;
            d.update(task);
            d.event({ type: 'step', step: task.steps, agent: e.agent, observedAt, turn: turnNo });
          } else if (e.kind === 'session_resumed') {
            d.event({ type: 'freebuff', message: 'Freebuff reprend la session horaire laissée par la CLI précédente.' });
          } else if (e.kind === 'session_over') {
            d.event({ type: 'freebuff', message: 'Freebuff annonce la fin de la session.' });
          }
        },
      }).catch((err: unknown): TurnResult => {
        // Un blocage peut survenir après une écriture. Terminer le bilan avant de rendre la main.
        if (err instanceof FreebuffBlocked) st.blockKind = err.kind;
        const reason = redactSecrets(err instanceof Error ? err.message : String(err));
        const status = signal.aborted ? 'cancelled' : err instanceof FreebuffBlocked ? 'blocked' : 'error';
        return { status, detail: reason, latencyMs: Date.now() - turnStart, steps: task.steps - stepsBefore, digest: null };
      });
      lastTurn = result;
      // Freebuff peut changer de modèle en cours de route (Flash Fast indisponible → repli sur
      // « DeepSeek V4.1 Flash 10/17 ») : on retient celui affiché une fois le tour terminé.
      const after = session.info();
      st.model = after.model ?? st.model;
      st.effort = after.effort ?? st.effort;
      checkModel(after.model);

      if (result.status !== 'completed') await session.close();
      // Bilan du tour
      const delta = snapshot.afterTurn();
      let needsReview = false;
      // Sans couche activée, l'alerte est notée et la tâche continue.
      const flag = (layer: SecurityLayer) => { if (cfg.securityLayers.includes(layer)) needsReview = true; };
      for (const c of sentinelChanges(sentinel, sentinelSnapshot(ws.root))) {
        flag('config');
        warn(`Configuration exécutable ${c.kind} pendant le tour : ${c.path} (peut lancer du code au prochain démarrage d'un outil — à vérifier)`);
      }
      for (const rel of delta.changed.filter(isSensitiveWorkspacePath)) {
        flag('config');
        warn(`Configuration d'agent ou d'automatisation modifiée dans le dossier : ${rel} (hooks, serveurs MCP, CI — relis-la avant de lancer un outil)`);
      }
      // Si l’écran a bloqué le collage, la reprise doit encore transmettre le brief initial.
      if (submitted) {
        st.turns = turnNo;
        st.latenciesMs.push(result.latencyMs);
      }
      const digest = result.digest;
      if (digest) {
        st.credits += digest.credits;
        for (const t of digest.tools) {
          d.event({ type: 'tool_call', evidence: 'transcript', turn: turnNo, id: t.id, name: t.name, args: toolArgs(t) });
          d.event({ type: 'tool_result', evidence: 'transcript', turn: turnNo, id: t.id, name: t.name, ok: null, preview: short(t.output, 600) });
        }
        if (digest.text) {
          task.summary = redactSecrets(digest.text);
          d.event({ type: 'assistant', evidence: 'transcript', turn: turnNo, text: clipOutput(task.summary, 2000) });
        }
        for (const p of outsideToolWrites(writtenPaths(digest.tools), ws.root)) {
          flag('outside');
          warn(`Écriture HORS du dossier par Freebuff : ${p}`);
        }
        for (const c of commands(digest.tools)) {
          const why = checkCommand(c, cfg.blockedCommands);
          if (why) {
            flag('commands');
            warn(`Commande normalement interdite exécutée par Freebuff : \`${short(c, 200)}\` (${why})`);
          }
        }
      }
      if (fb.perimeterScan) {
        const per = fb.perimeterRoots?.length ? { roots: fb.perimeterRoots, exclude: [ws.root, cfg.home, fb.home] } : defaultPerimeter(ws.root, [cfg.home, fb.home]);
        const outside = scanOutside({ ...per, since: turnStart - 1000, depth: 2, maxEntries: 40_000, timeBudgetMs: 2500 });
        for (const p of outside.slice(0, 20)) warn(`Fichier modifié hors du dossier pendant le tour (à vérifier) : ${p}`);
        if (outside.length > 20) warn(`… et ${outside.length - 20} autres fichiers modifiés hors du dossier pendant le tour.`);
      }
      if (readonly && (delta.changed.length || (digest && writtenPaths(digest.tools).length))) {
        needsReview = true;
        warn('Écriture détectée malgré le mode lecture seule. La copie temporaire sera supprimée.');
        if (result.status === 'completed') final = { status: 'failed', reason: 'Écriture dans la copie de lecture seule.' };
      }
      if (!readonly && delta.uncaptured.length) task.otherChanges = [...new Set([...task.otherChanges, ...delta.uncaptured])].sort().slice(0, 100);
      task.files = readonly ? [] : journal.changes();
      if (task.files.some((f) => f.secret)) {
        flag('secrets');
        warn('Fichier sensible modifié. Contenu masqué, original non enregistré sur disque.');
      }
      if (await audit?.check(task, journal.paths(), warn)) needsReview = true;
      if (needsReview) task.reviewRequired = true;
      if (result.status === 'completed' && st.submission) {
        st.submission.phase = 'answered';
        st.pendingPrompt = undefined;
      }
      task.warnings = [...warnings];
      if (!readonly) d.event(fileObservation(task.files, task.otherChanges, turnNo));
      d.update(task);
      d.event({
        type: 'turn_end',
        turn: turnNo,
        submitted,
        status: result.status,
        latencyMs: result.latencyMs,
        steps: result.steps,
        files: delta.changed.length,
        credits: digest?.credits ?? 0,
      });

      if (result.status !== 'completed') {
        const m = STATUS_MAP[result.status];
        final = { status: m.status, reason: m.reason(result.detail) };
        if (result.status === 'session_over' || result.status === 'session_boundary') ledger.close();
        break;
      }
      st.pendingPrompt = undefined;
      if (needsReview && task.verify) {
        final = { status: 'blocked', reason: 'Vérification et corrections suspendues. Examine les alertes avant de reprendre.' };
        break;
      }
      // Consigne arrivée pendant le tour : elle part au tour suivant, la vérification attend la fin de ce tour.
      if (pendingSteer()) {
        prompt = '';
        kind = 'steer';
        continue;
      }
      if (!task.verify || readonly) break;

      attempt++;
      task.status = 'verifying';
      d.update(task);
      d.event({ type: 'verify_start', command: task.verify, attempt });
      const v = await runVerification({ command: task.verify, cwd: ws.root, timeoutSec: cfg.limits.verifyTimeoutSec, signal, shell, attempt });
      task.verifyResult = v.result;
      d.event({ type: 'verify_end', passed: v.result.passed, exitCode: v.result.exitCode, timedOut: v.result.timedOut, attempt, outputTail: clipOutput(v.result.outputTail, 1500) });
      if (v.cancelled) {
        final = { status: 'cancelled', reason: 'Annulée' };
        break;
      }
      if (await audit?.check(task, journal.paths(), warn)) {
        final = { status: 'blocked', reason: 'Changement pendant la vérification. Examiner les alertes avant reprise.' };
        break;
      }
      const steer = pendingSteer();
      if (!steer && (v.result.passed || attempt >= maxAttempts)) break;
      prompt = v.result.passed ? '' : freebuffFixMessage(task.verify, v.result.exitCode, v.output, attempt, maxAttempts);
      kind = v.result.passed ? 'steer' : 'fix';
      task.status = 'running';
      d.update(task);
    }
  } catch (err) {
    if (signal.aborted) final = { status: 'cancelled', reason: 'Annulée' };
    else if (err instanceof PauseRequested) final = { status: 'paused', reason: err.message };
    else if (err instanceof FreebuffBlocked || err instanceof FreebuffUnavailable || err instanceof QuotaExhausted) {
      if (err instanceof FreebuffBlocked) st.blockKind = err.kind;
      final = { status: 'blocked', reason: err.message };
    } else throw err;
  } finally {
    try {
      await session?.close();
    } finally {
      model?.restore();
    }
  }

  if (st.blockKind && final?.status === 'blocked') {
    fs.writeFileSync(worker.paused, JSON.stringify({ taskId: task.id, kind: st.blockKind }));
  } else if (lastTurn?.status === 'completed') {
    fs.rmSync(worker.paused, { force: true });
  }
  // Bilan de la passe
  journal.settle();
  const changes = journal.changes();
  if (readonly) {
    if (changes.length) {
      task.reviewRequired = true;
      warn('Écriture détectée malgré le mode lecture seule. La copie temporaire sera supprimée.');
      final ??= { status: 'failed', reason: 'Écriture dans la copie de lecture seule.' };
    }
  } else {
    task.files = changes;
    const delta = gitDelta(gitBefore, gitSnapshot(ws.root), ws, journal);
    task.otherChanges = [...new Set([...task.otherChanges, ...delta])].sort().slice(0, 100);
  }
  task.warnings = [...warnings];
  if (task.worktree && !readonly) {
    try {
      fs.writeFileSync(path.join(d.store.dir(task.id), 'changes.patch'), journal.diff());
    } catch {
      /* non critique */
    }
  }
  task.endedAt = new Date().toISOString();
  if (final) {
    task.status = final.status;
    task.reason = final.reason;
  } else if (task.verifyResult && !task.verifyResult.passed && task.mode === 'code' && task.verify) {
    task.status = 'failed';
    task.reason = `Vérification toujours en échec après ${task.verifyResult.attempt} tentative(s)`;
  } else {
    task.status = 'done';
    task.reason = undefined;
  }
  if (lastTurn && !task.summary && task.status === 'done') task.summary = '(Freebuff n\'a pas donné de résumé textuel)';
  d.update(task);
  d.event({ type: 'status', status: task.status, reason: task.reason ?? null, steps: task.steps, costUsd: 0 });
}
