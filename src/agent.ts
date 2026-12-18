import type { ChatClient, ChatMessage, Usage } from './provider.js';
import type { FinishArgs, ToolRuntime } from './tools.js';

export type WorkerStatus = 'finished' | 'blocked' | 'max_steps' | 'timeout' | 'cancelled' | 'stuck' | 'error' | 'paused';

export interface WorkerOutcome {
  status: WorkerStatus;
  summary: string;
  steps: number;
  error?: string;
}

export type WorkerEvent =
  | { type: 'step'; step: number }
  | { type: 'assistant'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; preview: string }
  | { type: 'notice'; message: string };

export interface WorkerOptions {
  client: ChatClient;
  tools: ToolRuntime;
  /** Historique complet (system + brief + éventuels échanges précédents) ; modifié sur place. */
  messages: ChatMessage[];
  maxSteps: number;
  deadline: number;
  signal: AbortSignal;
  contextCharBudget: number;
  onEvent: (e: WorkerEvent) => void;
  onUsage: (u: Usage) => void;
  /** Appelé après chaque étape (persistance). */
  onCheckpoint?: (final?: string) => void;
  /**
   * Pilotage avant chaque appel au modèle : un message à ajouter à l'historique (consignes reçues pendant
   * le travail) et/ou une pause. L'historique reste valide : tous les résultats d'outils sont déjà présents.
   */
  interject?: () => { message?: string; pause: boolean };
}

function parseArgs(raw: string): { args: Record<string, unknown>; error?: string } {
  if (!raw || !raw.trim()) return { args: {} };
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return { args: v as Record<string, unknown> };
    return { args: {}, error: 'arguments must be a JSON object' };
  } catch (err) {
    return { args: {}, error: `invalid JSON arguments (${(err as Error).message}). Re-send the call with valid JSON.` };
  }
}

function messageChars(m: ChatMessage): number {
  let n = m.content?.length ?? 0;
  if (m.reasoning_content) n += m.reasoning_content.length;
  for (const tc of m.tool_calls ?? []) n += tc.function.arguments.length + tc.function.name.length;
  return n;
}

/**
 * Élide le contenu des plus anciens résultats d'outils quand l'historique dépasse le budget.
 * On descend nettement sous le budget pour que l'opération reste rare (le cache de préfixe
 * du fournisseur est invalidé à chaque compaction).
 */
export function compactHistory(messages: ChatMessage[], budget: number): number {
  const total = messages.reduce((s, m) => s + messageChars(m), 0);
  if (total <= budget) return 0;
  const target = budget * 0.6;
  let current = total;
  let elided = 0;
  const protectFrom = Math.max(0, messages.length - 12);
  for (let i = 0; i < protectFrom && current > target; i++) {
    const m = messages[i]!;
    if (m.role === 'tool' && m.content && m.content.length > 300 && !m.content.startsWith('[elided')) {
      const before = m.content.length;
      m.content = `[elided by maestro to save context — ${before} chars. Re-run the tool if you still need this.]`;
      current -= before - m.content.length;
      elided++;
    }
    if (m.role === 'assistant' && m.reasoning_content && m.reasoning_content.length > 2000) {
      // On garde le champ (exigé par DeepSeek) mais on le raccourcit.
      const before = m.reasoning_content.length;
      m.reasoning_content = `${m.reasoning_content.slice(0, 500)} …[elided]`;
      current -= before - m.reasoning_content.length;
    }
  }
  return elided;
}

/**
 * Rend un historique rejouable : chaque appel d'outil d'un message assistant doit être suivi
 * de sa réponse (cas d'une tâche interrompue par un crash ou une annulation).
 */
export function repairHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    out.push(m);
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j]!.role === 'tool') {
      answered.add(messages[j]!.tool_call_id ?? '');
      out.push(messages[j]!);
      j++;
    }
    for (const tc of m.tool_calls) {
      if (!answered.has(tc.id)) out.push({ role: 'tool', tool_call_id: tc.id, content: 'Interrupted: this call did not complete.' });
    }
    i = j - 1;
  }
  return out;
}

function preview(s: string, n = 400): string {
  const one = s.length > n ? `${s.slice(0, n)}…` : s;
  return one;
}

/** Boucle agentique du worker : appel modèle → exécution des outils → … jusqu'à finish. */
export async function runWorker(o: WorkerOptions): Promise<WorkerOutcome> {
  const recent: string[] = [];
  let emptyReplies = 0;
  let lastText = '';
  let step = 0;

  const outcome = (status: WorkerStatus, summary: string, error?: string): WorkerOutcome => ({ status, summary, steps: step, error });

  while (step < o.maxSteps) {
    if (o.signal.aborted) return outcome('cancelled', lastText, 'Annulée');
    if (Date.now() > o.deadline) return outcome('timeout', await finalSummary(o, 'time budget exhausted'), 'Délai de la tâche dépassé');
    const control = o.interject?.();
    if (control?.message) o.messages.push({ role: 'user', content: control.message });
    // Point de reprise enregistré : une pause repart d'ici sans renvoyer de message incertain.
    if (control?.message || control?.pause) o.onCheckpoint?.();
    if (control?.pause) return outcome('paused', lastText);

    step++;
    o.onEvent({ type: 'step', step });
    const elided = compactHistory(o.messages, o.contextCharBudget);
    if (elided) o.onEvent({ type: 'notice', message: `${elided} anciens résultats d'outils élidés (contexte)` });

    let res;
    try {
      res = await o.client.complete(o.messages, o.tools.schemas, o.signal);
    } catch (err) {
      if (o.signal.aborted) return outcome('cancelled', lastText, 'Annulée');
      return outcome('error', lastText, (err as Error).message);
    }
    o.onUsage(res.usage);
    o.messages.push(res.message);

    const text = res.message.content?.trim() ?? '';
    if (text) {
      lastText = text;
      o.onEvent({ type: 'assistant', text: preview(text, 2000) });
    }

    const calls = res.message.tool_calls ?? [];
    if (!calls.length) {
      if (res.finishReason === 'length') {
        o.messages.push({ role: 'user', content: 'Your previous output was cut off (length limit). Continue, using tools for file changes, and keep messages short.' });
        o.onCheckpoint?.();
        continue;
      }
      if (text) {
        // Le modèle a répondu en texte sans appeler finish : on considère que c'est son rapport final.
        o.onCheckpoint?.(text);
        return outcome('finished', text);
      }
      if (++emptyReplies >= 3) return outcome('error', lastText, 'Le modèle renvoie des réponses vides');
      o.messages.push({ role: 'user', content: 'Continue the task using the tools, then call finish with your summary.' });
      o.onCheckpoint?.();
      continue;
    }

    let finish: FinishArgs | null = null;
    for (const call of calls) {
      const { args, error } = parseArgs(call.function.arguments);
      const name = call.function.name;
      o.onEvent({ type: 'tool_call', id: call.id, name, args });

      if (error) {
        o.messages.push({ role: 'tool', tool_call_id: call.id, content: `ERROR: ${error}` });
        o.onEvent({ type: 'tool_result', id: call.id, name, ok: false, preview: error });
        continue;
      }
      if (finish) {
        o.messages.push({ role: 'tool', tool_call_id: call.id, content: 'Skipped: finish was already called.' });
        continue;
      }
      if (o.signal.aborted) {
        o.messages.push({ role: 'tool', tool_call_id: call.id, content: 'Cancelled by the orchestrator.' });
        continue;
      }
      if (name === 'finish') {
        const status = args.status === 'blocked' ? 'blocked' : 'done';
        const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : text || '(aucun résumé fourni)';
        finish = { status, summary };
        o.messages.push({ role: 'tool', tool_call_id: call.id, content: 'Acknowledged.' });
        o.onEvent({ type: 'tool_result', id: call.id, name, ok: true, preview: status });
        continue;
      }

      const { output, ok } = await o.tools.execute(name, args);
      o.messages.push({ role: 'tool', tool_call_id: call.id, content: output });
      o.onEvent({ type: 'tool_result', id: call.id, name, ok, preview: preview(output) });

      const sig = `${name}:${call.function.arguments}`;
      recent.push(sig);
      if (recent.length > 8) recent.shift();
      const repeats = recent.filter((s) => s === sig).length;
      if (repeats === 3) {
        o.messages.push({
          role: 'user',
          content: `You have now made the exact same ${name} call 3 times. It will not give a different result. Change approach, or call finish (status "blocked" if you are stuck).`,
        });
        o.onEvent({ type: 'notice', message: `Boucle détectée sur ${name}` });
      } else if (repeats >= 5) {
        o.onCheckpoint?.();
        return outcome('stuck', await finalSummary(o, 'stuck repeating the same action'), `Boucle : ${name} répété ${repeats} fois`);
      }
    }
    o.onCheckpoint?.(finish?.summary);
    if (o.signal.aborted) return outcome('cancelled', lastText, 'Annulée');
    if (finish) return outcome(finish.status === 'blocked' ? 'blocked' : 'finished', finish.summary);
  }

  return outcome('max_steps', await finalSummary(o, `step budget (${o.maxSteps}) exhausted`), `Budget de ${o.maxSteps} étapes épuisé`);
}

/** Demande au worker un bilan quand il s'arrête sans avoir appelé finish. */
async function finalSummary(o: WorkerOptions, reason: string): Promise<string> {
  if (o.signal.aborted) return '';
  o.messages.push({
    role: 'user',
    content: `STOP: ${reason}. Do not call any tool. Reply with a short status report for the orchestrator: what is done, what remains, and the exact blocker if any.`,
  });
  try {
    const res = await o.client.complete(o.messages, o.tools.schemas, o.signal, { toolChoice: 'none' });
    o.onUsage(res.usage);
    const msg = { ...res.message, tool_calls: undefined };
    o.messages.push(msg);
    o.onCheckpoint?.();
    return res.message.content?.trim() ?? '';
  } catch {
    return '';
  }
}
