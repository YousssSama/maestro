import { createHash } from 'node:crypto';
import path from 'node:path';
import type { MaestroConfig } from './config.js';
import { profile } from './freebuff/pool.js';
import { chatsDir } from './freebuff/resolve.js';
import { digestTurn, readTranscript } from './freebuff/transcript.js';
import { redactSecrets } from './redact.js';
import type { Task } from './store.js';

/** Relit exclusivement le tour identifié avant Entrée, sans consommer une autre session. */
export function recoverAnswer(cfg: MaestroConfig, task: Task): boolean {
  const st = task.freebuff;
  const receipt = st?.submission;
  if (!st?.chatId || !/^[\w.:-]+$/.test(st.chatId) || /^\.+$/.test(st.chatId)) return false;
  if (!receipt || receipt.usersBefore === undefined || !receipt.hash) return false;
  const worker = profile(cfg, st.workerId ?? 1);
  const cwd = task.mode === 'readonly' ? 'review-' + task.id : task.workspace;
  const messages = readTranscript(path.join(chatsDir(worker.home, cwd), st.chatId));
  if (!messages) return false;
  const message = messages.filter((m) => m.variant === 'user')[receipt.usersBefore];
  if (typeof message?.content !== 'string' || createHash('sha256').update(message.content).digest('hex') !== receipt.hash) return false;
  st.turns = Math.max(st.turns, receipt.turn);
  const digest = digestTurn(messages, receipt.usersBefore + 1);
  if (!digest?.complete) return false;
  task.summary = redactSecrets(digest.text);
  st.pendingPrompt = undefined;
  receipt.phase = 'answered';
  return true;
}
