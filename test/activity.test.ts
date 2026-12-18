import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InvalidCursor } from '../src/activity.js';
import { LogTail } from '../src/freebuff/turn.js';
import { TaskStore } from '../src/store.js';
import { tmpDir } from './helpers.js';

function setup() {
  const store = new TaskStore(tmpDir('history'));
  const dir = store.dir('task');
  fs.mkdirSync(dir);
  return { store, file: path.join(dir, 'events.jsonl') };
}

describe('journal persistant', () => {
  it('relit plus de 600 événements sur plusieurs pages, puis reprend après redémarrage', () => {
    const { store, file } = setup();
    const lines = Array.from({ length: 907 }, (_, step) => JSON.stringify({ type: 'step', t: new Date().toISOString(), step, message: 'élève'.repeat(30) }));
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const tail = store.events('task', 600);
    expect(tail).toHaveLength(600);
    expect(tail[0]?.step).toBe(307);
    const all = [];
    let cursor = '0';
    for (;;) {
      const page = new TaskStore(store.home).activity('task', cursor, 131);
      expect(page.incomplete).toBe(false);
      all.push(...page.events);
      cursor = page.cursor;
      if (!page.more) break;
    }
    expect(new Set(all.map((e) => e.eventId)).size).toBe(907);
    expect(all[307]).toEqual(tail[0]);
    expect(all[0]?.actor).toBe('unknown');
    store.appendEvent('task', { type: 'assistant', text: 'bonjour', reasoning_content: 'privé', args: { token: 'test-secret' } });
    const next = store.activity('task', cursor);
    expect(next.events).toHaveLength(1);
    expect(next.events[0]?.text).toBe('bonjour');
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/privé|test-secret/);
    fs.truncateSync(file);
    expect(() => store.activity('task', cursor)).toThrow(InvalidCursor);
    expect(() => store.activity('task', '../a')).toThrow(InvalidCursor);
  });

  it('ne consomme aucune ligne partielle et rend les lacunes visibles', () => {
    const { store, file } = setup();
    const buf = Buffer.from(JSON.stringify({ type: 'step', t: new Date().toISOString(), text: 'école' }) + '\n');
    const cut = buf.indexOf('é') + 1;
    fs.writeFileSync(file, buf.subarray(0, cut));
    expect(store.activity('task')).toMatchObject({ events: [], partial: true, cursor: '0' });
    fs.appendFileSync(file, buf.subarray(cut));
    const page = store.activity('task');
    expect(page.events[0]?.text).toBe('école');
    fs.appendFileSync(file, 'illisible');
    store.appendEvent('task', { type: 'notice' });
    const next = store.activity('task', page.cursor);
    expect(next.incomplete).toBe(true);
    expect(next.events.map((e) => e.type)).toEqual(['history_gap', 'notice']);
  });

  it('conserve une alerte si une écriture échoue', () => {
    const { store, file } = setup();
    fs.mkdirSync(file);
    store.appendEvent('task', { type: 'notice' });
    fs.rmdirSync(file);
    expect(new TaskStore(store.home).activity('task').incomplete).toBe(true);
  });

  it('décode une écriture Freebuff coupée au milieu d’un caractère', () => {
    const { file } = setup();
    const log = new LogTail(file);
    const b = Buffer.from(JSON.stringify({ msg: 'write_file élève.ts', timestamp: new Date().toISOString() }) + '\n');
    const cut = b.indexOf('é') + 1;
    fs.writeFileSync(file, b.subarray(0, cut));
    expect(log.read()).toEqual([]);
    fs.appendFileSync(file, b.subarray(cut));
    expect(log.read()[0]).toMatchObject({ path: 'élève.ts' });
  });
});
