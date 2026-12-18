import type { ClaudeUsageView } from './claudeusage.js';
import type { Task } from './store.js';

export function delegationPolicy(usage: ClaudeUsageView | null, now = Date.now()) {
  const values = !usage || usage.stale || !Number.isFinite(usage.ageMs) ? []
    : [usage.fiveHour, usage.sevenDay].flatMap((w) =>
      w && Number.isFinite(w.usedPercent) && (!w.resetsAt || Date.parse(w.resetsAt) > now) ? [w.usedPercent] : []);
  const used = values.length ? Math.max(...values) : null;
  const level = used === null ? 'unknown' : used >= 90 ? 'critical' : used >= 75 ? 'economy' : 'normal';
  const compact = level === 'economy' || level === 'critical';
  return {
    level, compact, remainingPercent: used === null ? null : Math.round((100 - used) * 10) / 10,
    recommendation: level === 'critical' ? 'Regroupe les recherches et tests autonomes. Réserve Opus aux décisions, incidents et validation finale.'
      : compact ? 'Délègue la recherche et la vérification. Relis les diffs ciblés.'
      : 'Choisis le découpage selon le risque et les dépendances.',
  };
}

export function effortFor(task: Pick<Task, 'brief' | 'runs' | 'mode' | 'alternatives' | 'contextFiles'>) {
  if (task.runs > 1 || task.alternatives || task.contextFiles.length >= 6 || task.brief.length > 2000 ||
      /architect|migration|sécurit|security|concurr|interblocage|deadlock|race condition|régression|corruption/i.test(task.brief)) return 'max';
  if (task.contextFiles.length <= 1 && task.brief.length < 400 &&
      (task.mode === 'readonly' || /\b(rename|renomme|traduis|translate|typo|orthographe|formatage)\b/i.test(task.brief))) return 'balanced';
  return 'high';
}

export function strategyBrief(brief: string, alternatives: number | undefined, compact: boolean) {
  const notes = [brief];
  if (alternatives) notes.push('Compare ' + alternatives + ' distinct architectures without implementing them. For each, provide design, trade-offs, risks, effort and a validation plan. Recommend one and identify the decision for the orchestrator.');
  if (compact) notes.push('Handle the investigation independently within scope. Summarize evidence, decisions and open risks concisely. Omit raw logs.');
  return notes.join('\n\n');
}
