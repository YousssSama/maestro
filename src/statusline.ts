#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { type ClaudeUsage, fmtReset, parseStatusInput, saveClaudeUsage } from './claudeusage.js';
import { ACTIVE_STATUSES, TaskStore } from './store.js';

/**
 * Barre d'état de Claude Code (réglage statusLine) :
 *   "statusLine": { "type": "command", "command": "node <maestro>/dist/statusline.js" }
 * Claude Code passe un JSON sur l'entrée standard (modèle, limites 5 h / semaine…). Ce programme
 * enregistre les limites pour le tableau de bord de maestro et affiche une ligne courte :
 *   maestro ▶ Ajouter les tests · tour 2 · Max │ 5 h 42 % ↻17:30 · sem. 18 % ↻lun. 09:00
 * Il ne doit jamais échouer ni bloquer : en cas de problème, il affiche « maestro ».
 */

const home = process.env.MAESTRO_HOME?.trim() || path.join(os.homedir(), '.maestro');
const color = !process.env.NO_COLOR;
const paint = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const level = (p: number, s: string) => paint(p >= 80 ? '31' : p >= 50 ? '33' : '32', s);

function readStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    const done = () => resolve(data);
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      done();
    });
  });
}

function maestroPart(): string {
  try {
    const tasks = new TaskStore(home).list().filter((t) => ACTIVE_STATUSES.has(t.status));
    if (!tasks.length) return paint('2', 'maestro : libre');
    const running = tasks.find((t) => t.status !== 'queued') ?? tasks[0]!;
    const title = running.title.length > 28 ? `${running.title.slice(0, 27)}…` : running.title;
    const bits = [`maestro ▶ ${title}`];
    if (running.provider === 'freebuff') {
      const fb = running.freebuff;
      bits.push(`tour ${(fb?.turns ?? 0) + (running.status === 'running' ? 1 : 0)}`);
      if (fb?.effort) bits.push(fb.effort);
    } else bits.push(`${running.steps} ét.`);
    if (running.status === 'verifying') bits.push('vérification');
    const queued = tasks.filter((t) => t.status === 'queued' && t !== running).length;
    if (queued) bits.push(`+${queued} en attente`);
    return paint('36', bits.join(' · '));
  } catch {
    return 'maestro';
  }
}

function claudePart(u: ClaudeUsage | null): string {
  if (!u?.limitsAvailable) return '';
  const w = (label: string, x?: { usedPercent: number; resetsAt?: string }) =>
    x ? `${label} ${level(x.usedPercent, `${Math.round(x.usedPercent)} %`)}${x.resetsAt ? ` ↻${fmtReset(x.resetsAt)}` : ''}` : '';
  return [w('5 h', u.fiveHour), w('sem.', u.sevenDay)].filter(Boolean).join(' · ');
}

async function main(): Promise<void> {
  let usage: ClaudeUsage | null = null;
  try {
    const raw = await readStdin(1500);
    if (raw.trim()) {
      usage = parseStatusInput(JSON.parse(raw));
      if (usage) saveClaudeUsage(home, usage);
    }
  } catch {
    /* entrée illisible : on affiche quand même la ligne */
  }
  const claude = claudePart(usage);
  process.stdout.write(`${maestroPart()}${claude ? ` │ ${claude}` : ''}\n`);
}

main().catch(() => process.stdout.write('maestro\n'));
