import { redactSecrets } from './redact.js';
import { ACTIVE_STATUSES, type Task } from './store.js';

const STATUS_LABEL: Record<Task['status'], string> = {
  queued: 'EN ATTENTE',
  running: 'EN COURS',
  verifying: 'VÉRIFICATION',
  done: 'TERMINÉE ✓',
  failed: 'ÉCHEC ✗',
  blocked: 'BLOQUÉE',
  cancelled: 'ANNULÉE',
  interrupted: 'INTERROMPUE',
  paused: 'EN PAUSE',
};

export function statusLabel(s: Task['status']): string {
  return STATUS_LABEL[s] ?? s;
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

export function fmtTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function fmtCost(usd: number): string {
  if (usd === 0) return '$0';
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
}

function elapsed(t: Task): number {
  const start = Date.parse(t.startedAt ?? t.createdAt);
  const end = t.endedAt ? Date.parse(t.endedAt) : Date.now();
  return Math.max(0, end - start);
}

function avg(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export function headline(t: Task): string {
  if (t.provider === 'freebuff') {
    const fb = t.freebuff;
    const lat = fb?.latenciesMs.length ? ` · latence moy. ${fmtDuration(Math.round(avg(fb.latenciesMs)))} (max ${fmtDuration(Math.max(...fb.latenciesMs))})` : '';
    return `[maestro] ${t.id} — ${statusLabel(t.status)}${t.reviewRequired ? ' · REVUE REQUISE' : ''} · freebuff ${fb?.model ?? t.model}${fb?.effort ? ` (réflexion ${fb.effort})` : ''}${fb?.modelNotApplied ? ` · ${t.model} non appliqué` : ''}${t.mode === 'readonly' ? ' · lecture seule' : ''} · ${fb?.turns ?? 0} tour(s)${lat} · ${t.steps} étapes · ${fmtDuration(elapsed(t))}`;
  }
  const tokens = t.usage.promptTokens + t.usage.completionTokens;
  return `[maestro] ${t.id} — ${statusLabel(t.status)} · ${t.mode === 'readonly' ? 'lecture seule · ' : ''}${t.steps} étapes · ${fmtDuration(elapsed(t))} · ${fmtTokens(tokens)} tokens · ≈${fmtCost(t.usage.costUsd)} · ${t.model}`;
}

/** Rapport compact destiné à l'orchestrateur : l'essentiel pour décider sans relire tout le diff. */
export function formatReport(t: Task, opts: { hint?: boolean; session?: string; compact?: boolean } = {}): string {
  if (opts.compact) {
    const cap = (s: string, n: number) => s.length > n ? s.slice(0, n) + '…' : s;
    const lines = [headline(t)];
    if (t.reason) lines.push(cap(t.reason, 360));
    if (t.reviewRequired) lines.push('REVUE REQUISE');
    if (t.warnings?.length) lines.push('Alertes (' + t.warnings.length + ') ' + cap(t.warnings.slice(0, 3).join(' · '), 560));
    if (t.worktree) lines.push('Worktree ' + t.worktree.root + (t.worktree.dirtySource ? ' · source modifiée' : ''));
    if (t.mode === 'code') {
      const v = t.verifyResult;
      lines.push('Vérification ' + (v ? (v.passed ? 'OK' : 'échec') + ' · essai ' + v.attempt : 'non effectuée'));
      if (v && !v.passed) lines.push(redactSecrets(v.outputTail.slice(-360)));
      lines.push(t.files.length + ' fichier(s) · ' + cap(t.files.slice(0, 6).map((f) => f.path).join(', '), 320));
      if (t.otherChanges.length) lines.push('Hors journal ' + t.otherChanges.length);
    }
    if (t.summary) lines.push(cap(redactSecrets(t.summary), t.alternatives ? 1800 : 650));
    lines.push('Détail via task_wait avec detail="full".');
    return lines.join('\n');
  }
  const lines: string[] = [headline(t), `Titre : ${t.title}`, `Dossier : ${t.workspace}`];
  if (t.worktree) {
    lines.push(`Worktree jetable : ${t.worktree.root} · base ${t.worktree.head.slice(0, 10)} · source ${t.worktree.source}`);
    if (t.worktree.dirtySource) lines.push("  ⚠ Le dossier d'origine avait des modifications non commitées : elles ne sont pas dans le worktree.");
  }
  if (t.audit) lines.push('Contrôle indépendant · ' + t.audit.changed + ' changement(s)' + (t.audit.incomplete ? ' · incomplet' : ''));
  if (opts.session && t.provider === 'freebuff') lines.push(opts.session);
  if (t.freebuff?.modelNotApplied) lines.push(`Modèle : ${t.freebuff.modelNotApplied}`);
  if (t.reason && !ACTIVE_STATUSES.has(t.status)) lines.push(`Raison : ${t.reason}`);
  if (t.warnings?.length) {
    lines.push('', `⚠ Alertes de sécurité (${t.warnings.length}) :`, ...t.warnings.slice(0, 25).map((w) => `  - ${w}`));
  }

  if (ACTIVE_STATUSES.has(t.status)) {
    lines.push('', `La tâche tourne encore. Appelle task_wait avec task_id="${t.id}" pour attendre le résultat (ou fais autre chose en attendant).`);
    if (t.files.length) lines.push(`Fichiers touchés jusqu'ici : ${t.files.map((f) => f.path).join(', ')}`);
    return lines.join('\n');
  }

  if (t.summary) lines.push('', t.provider === 'freebuff' ? 'Réponse de Freebuff :' : 'Résumé du worker :', redactSecrets(t.summary.trim()));

  if (t.mode === 'code') {
    lines.push('');
    if (t.files.length) {
      const add = t.files.reduce((s, f) => s + f.added, 0);
      const rem = t.files.reduce((s, f) => s + f.removed, 0);
      lines.push(`Fichiers modifiés (${t.files.length}, +${add} −${rem}) :`);
      for (const f of t.files) {
        const sign = f.status === 'created' ? 'A' : f.status === 'deleted' ? 'D' : 'M';
        lines.push(`  ${sign} ${f.path}${f.secret ? ' (fichier sensible, contenu masqué)' : f.binary ? ' (binaire)' : ` (+${f.added} −${f.removed})`}`);
      }
    } else {
      lines.push('Aucune modification relevée dans le journal.');
    }
    if (t.otherChanges.length) {
      lines.push(`Autres changements faits par des commandes (non annulables par task_revert) : ${t.otherChanges.slice(0, 30).join(', ')}${t.otherChanges.length > 30 ? ' …' : ''}`);
    }
  }

  if (t.verifyResult) {
    const v = t.verifyResult;
    lines.push(
      '',
      `Vérification : \`${v.command}\` → ${v.passed ? 'OK' : v.timedOut ? 'DÉLAI DÉPASSÉ' : `ÉCHEC (code ${v.exitCode})`} · tentative ${v.attempt}/${1 + t.autoFixAttempts} · ${fmtDuration(v.durationMs)}`,
    );
    if (!v.passed && v.outputTail) lines.push('Sortie (fin) :', indent(redactSecrets(v.outputTail.slice(-3000))));
  } else if (t.mode === 'code') {
    lines.push('', t.verify ? 'Non vérifié par Maestro. Commande non exécutée.' : 'Non vérifié par Maestro. Aucune commande fournie.');
  }

  if (opts.hint !== false) {
    const next: string[] = [];
    // Une pause vient d'une personne (tableau de bord ou CLI) : l'orchestrateur ne la lève pas de lui-même.
    if (t.status === 'paused') next.push('pause demandée par l’utilisateur : task_resume ou task_continue seulement avec son accord');
    if (t.mode === 'code' && t.files.length) next.push(`task_diff (relecture, éventuellement fichier par fichier)`);
    next.push(t.provider === 'freebuff' ? 'task_continue (reprend la conversation Freebuff, --continue)' : 'task_continue (corrections / suite, même contexte worker)');
    if (t.worktree && t.files.length) next.push(`appliquer : git -C "${t.worktree.source}" apply "<maestro>/tasks/${t.id}/changes.patch"`);
    if (t.files.length) next.push(t.worktree ? 'task_revert (suppression du worktree après contrôle)' : 'task_revert (fichiers couverts)');
    lines.push('', `Suite possible : ${next.join(' · ')}`);
  }
  return lines.join('\n');
}

function indent(s: string): string {
  return s
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n');
}

export function formatList(tasks: Task[]): string {
  if (!tasks.length) return 'Aucune tâche.';
  return tasks
    .map((t) => {
      const tokens = t.usage.promptTokens + t.usage.completionTokens;
      const files = t.mode === 'code' || t.files.length ? ` · ${t.files.length} fichier(s)` : '';
      const worker = t.provider === 'freebuff' ? `freebuff · ${t.freebuff?.turns ?? 0} tour(s)` : `${fmtTokens(tokens)} tok · ≈${fmtCost(t.usage.costUsd)}`;
      const warn = t.warnings?.length ? ` · ⚠ ${t.warnings.length} alerte(s)` : '';
      return `${t.id}  ${statusLabel(t.status).padEnd(12)} ${t.title}\n    ${t.workspace} · ${t.steps} étapes${files} · ${worker}${warn}`;
    })
    .join('\n');
}
