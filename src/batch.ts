import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PROVIDER_CHOICES } from './config.js';
import { REASONING_CHOICES } from './freebuff/reasoning.js';
import { redactSecrets } from './redact.js';
import { ACTIVE_STATUSES, isPidAlive, newTaskId, writeAtomic, type TaskStatus } from './store.js';
import { type DelegateInput, TaskInputError, type TaskManager } from './tasks.js';

const key = z.string().regex(/^[\w-]{1,64}$/);
export const batchTasks = z.array(z.object({
  id: key, depends_on: z.array(key).max(64).optional(),
  task: z.string().trim().min(1), workspace: z.string().optional(), title: z.string().optional(),
  alternatives: z.number().int().min(2).max(4).optional(),
  mode: z.enum(['code', 'readonly']).optional(), worktree: z.boolean().optional(),
  provider: z.enum(PROVIDER_CHOICES).optional(), model: z.string().optional(),
  reasoning: z.enum(REASONING_CHOICES).optional(), verify: z.string().optional(),
  context_files: z.array(z.string()).optional(), auto_fix_attempts: z.number().int().min(0).max(5).optional(),
  max_steps: z.number().int().min(3).max(300).optional(), turn_timeout_seconds: z.number().int().min(5).max(7200).optional(),
}).strict()).min(1).max(64);

interface Entry {
  id: string;
  depends_on: string[];
  status: TaskStatus | 'waiting' | 'skipped';
  task_id?: string;
  reason?: string;
  verified?: boolean;
  review?: boolean;
}

interface Batch {
  batch_id: string;
  owner: number;
  tasks: Entry[];
  exit_code: number | null;
}

function file(manager: TaskManager, id: string) {
  if (!/^\d{8}-\d{6}-[a-f0-9]{4}$/.test(id)) throw new TaskInputError('Identifiant de lot invalide.');
  return path.join(manager.cfg.home, 'batches', id + '.json');
}

export function readBatch(manager: TaskManager, id: string): Batch {
  const name = file(manager, id);
  if (!fs.existsSync(name)) throw new TaskInputError('Lot introuvable.');
  const batch = JSON.parse(fs.readFileSync(name, 'utf8')) as Batch;
  if (batch.exit_code === null && !isPidAlive(batch.owner)) {
    for (const e of batch.tasks) {
      if (e.status === 'waiting' || ACTIVE_STATUSES.has(e.status as TaskStatus)) {
        e.status = (e.task_id && manager.get(e.task_id)?.status) || 'interrupted';
      }
    }
    batch.exit_code = 2;
  }
  return batch;
}

/** Le graphe entier est validé avant la première délégation. Les résultats restent des données. */
export function launchBatch(manager: TaskManager, raw: unknown, root: string, signal?: AbortSignal) {
  const parsed = z.object({ tasks: batchTasks }).strict().safeParse(raw);
  if (!parsed.success) throw new TaskInputError('Lot invalide : ' + parsed.error.message);
  const items = parsed.data.tasks;
  const batch: Batch = { batch_id: newTaskId(), owner: process.pid, exit_code: null,
    tasks: items.map((i) => ({ id: i.id, depends_on: i.depends_on ?? [], status: 'waiting' })) };
  const entries = new Map(batch.tasks.map((t) => [t.id, t]));
  if (entries.size !== items.length) throw new TaskInputError('Identifiant en double.');
  const order = new Set<Entry>();
  const visiting = new Set<Entry>();
  function visit(t: Entry) {
    if (order.has(t)) return;
    if (visiting.has(t)) throw new TaskInputError('Cycle dans le lot autour de ' + t.id);
    visiting.add(t);
    for (const id of t.depends_on) {
      const dep = entries.get(id);
      if (!dep) throw new TaskInputError('Dépendance inconnue : ' + id);
      visit(dep);
    }
    visiting.delete(t);
    order.add(t);
  }
  batch.tasks.forEach(visit);
  const inputs = new Map<string, DelegateInput>();
  for (const i of items) {
    const input: DelegateInput = {
      ...i, workspace: path.resolve(root, i.workspace ?? '.'), contextFiles: i.context_files,
      autoFixAttempts: i.auto_fix_attempts, maxSteps: i.max_steps, turnTimeoutSec: i.turn_timeout_seconds,
      batch: { id: batch.batch_id, key: i.id, dependsOn: i.depends_on ?? [] },
    };
    manager.validate(input);
    inputs.set(i.id, input);
  }
  const name = file(manager, batch.batch_id);
  fs.mkdirSync(path.dirname(name), { recursive: true });
  const save = () => writeAtomic(name, JSON.stringify(batch, null, 2));
  save();
  const cancel = () => {
    for (const t of batch.tasks) if (t.task_id && ACTIVE_STATUSES.has(t.status as TaskStatus)) manager.cancel(t.task_id);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const jobs = new Map<string, Promise<void>>();
  async function run(t: Entry) {
    await Promise.all(t.depends_on.map((id) => jobs.get(id)));
    const unmet = t.depends_on.filter((id) => {
      const dep = entries.get(id)!;
      return dep.status !== 'done' || dep.review;
    });
    try {
      if (signal?.aborted) t.status = 'cancelled';
      else if (unmet.length) {
        t.status = 'skipped';
        t.reason = 'Prérequis non validés : ' + unmet.join(', ');
      } else {
        let task = manager.start(inputs.get(t.id)!);
        t.task_id = task.id;
        do {
          t.status = task.status;
          save();
          task = await manager.wait(task.id, 30_000);
        } while (ACTIVE_STATUSES.has(task.status));
        t.status = task.status;
        t.reason = task.reason && redactSecrets(task.reason).slice(0, 400);
        t.verified = task.verifyResult?.passed;
        t.review = task.reviewRequired;
      }
    } catch (e) {
      t.status = 'failed';
      t.reason = redactSecrets((e as Error).message).slice(0, 400);
    }
    save();
  }
  for (const t of order) jobs.set(t.id, run(t));
  const finished = Promise.all(jobs.values()).then(() => {
    signal?.removeEventListener('abort', cancel);
    batch.exit_code = batch.tasks.some((e) => e.status === 'cancelled') ? 3
      : batch.tasks.some((e) => e.status === 'failed') ? 1
      : batch.tasks.some((e) => e.status !== 'done' || e.review) ? 2 : 0;
    save();
    return batch;
  });
  return { batch, finished };
}
