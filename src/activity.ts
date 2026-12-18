import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FileChange } from './journal.js';
import type { StoredEvent } from './store.js';
import { redactField } from './redact.js';

/** État cumulé observé dans le journal à la fin d'une étape. Aucun contenu de fichier. */
export function fileObservation(changes: FileChange[], other: string[], turn?: number) {
  const files = changes.slice(0, 1000).map(({ path, status, added, removed }) => ({ path, status, added, removed }));
  return { type: 'files_observed', turn, files, count: changes.length, untracked: other.slice(0, 100) };
}

export class InvalidCursor extends Error {}
export interface ActivityPage {
  events: StoredEvent[];
  cursor: string;
  more: boolean;
  partial: boolean;
  incomplete: boolean;
}

const maxLine = 512 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function clean(key: string, value: unknown) {
  if (/^(reasoning_content|thinking|pendingPrompt)$/i.test(key)) return undefined;
  if (typeof value === 'string') {
    const safe = redactField(key, value);
    return typeof safe === 'string' && safe.length > 16_384 ? safe.slice(0, 16_384) + '…' : safe;
  }
  return redactField(key, value);
}

function bytes(fd: number, offset: number, size: number) {
  const b = Buffer.allocUnsafe(size);
  let n = 0;
  while (n < size) {
    const read = fs.readSync(fd, b, n, size - n, offset + n);
    if (!read) break;
    n += read;
  }
  return b.subarray(0, n);
}

// Le curseur vérifie aussi la fin de la dernière ligne lue, pour détecter une rotation.
function token(fd: number, id: string, offset: number) {
  if (!offset) return '0';
  const n = Math.min(128, offset);
  const end = bytes(fd, offset - n, n);
  if (end.length !== n || end[n - 1] !== 10) throw new InvalidCursor('Position du journal invalide.');
  return offset + '-' + createHash('sha256').update(id).update(end).digest('hex').slice(0, 20);
}

export function appendActivity(dir: string, data: Record<string, unknown>) {
  const eventId = randomUUID();
  const file = path.join(dir, 'events.jsonl');
  const fd = fs.openSync(file, 'a+', 0o600);
  try {
    let line = JSON.stringify({ ...data, eventId }, clean);
    if (Buffer.byteLength(line) > maxLine) {
      const { t, actor, taskId, type, run, workerId, turn } = data;
      line = JSON.stringify({ t, actor, taskId, run, workerId, turn, eventId, type: 'history_gap', message: 'Événement trop volumineux · ' + type }, clean);
    }
    const size = fs.fstatSync(fd).size;
    // Isoler une ligne inachevée après un arrêt brutal, sans écraser les octets déjà publiés.
    const separator = size && bytes(fd, size - 1, 1)[0] !== 10 ? '\n' : '';
    const record = Buffer.from(separator + line + '\n');
    if (fs.writeSync(fd, record) !== record.length) throw new Error('Écriture incomplète du journal');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function parse(raw: Buffer, offset: number, id: string): StoredEvent {
  try {
    if (raw.length > maxLine) throw new Error();
    const e = JSON.parse(decoder.decode(raw));
    if (typeof e?.type !== 'string' || typeof e.t !== 'string' || !Number.isFinite(Date.parse(e.t))) throw new Error();
    return { ...JSON.parse(JSON.stringify(e, clean)), actor: e.actor || 'unknown', taskId: id,
      eventId: e.eventId || id + '-' + offset };
  } catch {
    return { type: 'history_gap', actor: 'unknown', taskId: id, eventId: id + '-' + offset, t: '',
      message: 'Entrée illisible à la position ' + offset + '. Les lignes suivantes restent disponibles.' };
  }
}

/** Lecture append-only, depuis un curseur ou à partir des dernières lignes pour la vue courante. */
export function readActivity(dir: string, id: string, after = '0', limit = 100, tail = false): ActivityPage {
  if (!Number.isSafeInteger(limit) || limit < 1 || (!tail && limit > 500)) throw new InvalidCursor('Taille de page invalide.');
  const incomplete = fs.existsSync(path.join(dir, 'activity-error'));
  let fd;
  try { fd = fs.openSync(path.join(dir, 'events.jsonl'), 'r'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    if (after !== '0') throw new InvalidCursor('Journal absent.');
    return { events: [], cursor: '0', more: false, partial: false, incomplete };
  }
  try {
    const size = fs.fstatSync(fd).size;
    let offset = Number(after.split('-')[0]);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || token(fd, id, offset) !== after) {
      throw new InvalidCursor('Le journal a changé. Reprends la lecture au début.');
    }
    if (tail) {
      let pos = size, found = 0;
      while (pos && found <= limit) {
        const n = Math.min(65536, pos);
        pos -= n;
        const chunk = bytes(fd, pos, n);
        for (let i = chunk.length - 1; i >= 0; i--) {
          if (chunk[i] === 10 && ++found > limit) { offset = pos + i + 1; break; }
        }
      }
    }
    const events: StoredEvent[] = [];
    let partial = false;
    const start = offset;
    while (offset < size && events.length < limit && (tail || offset - start < 1024 * 1024)) {
      let pos = offset;
      let raw = Buffer.alloc(0);
      while (pos < size) {
        const chunk = bytes(fd, pos, Math.min(65536, size - pos));
        if (!chunk.length) throw new InvalidCursor('Journal tronqué en cours de lecture.');
        let left = 0;
        for (;;) {
          const end = chunk.indexOf(10, left);
          const fragment = chunk.subarray(left, end < 0 ? chunk.length : end);
          if (raw.length <= maxLine) raw = Buffer.concat([raw, fragment]);
          if (end < 0) break;
          if (raw.length) events.push(parse(raw, offset, id));
          raw = Buffer.alloc(0);
          left = end + 1;
          offset = pos + left;
          if (events.length === limit) break;
        }
        pos += chunk.length;
        if (events.length === limit || !raw.length) break;
      }
      if (pos >= size && offset < size && events.length < limit) { partial = true; break; }
    }
    return { events, cursor: token(fd, id, offset), more: offset < size && !partial, partial,
      incomplete: incomplete || events.some((e) => e.type === 'history_gap') };
  } finally { fs.closeSync(fd); }
}
