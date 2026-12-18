import fs from 'node:fs';
import path from 'node:path';
import { readClaudeUsage } from './claudeusage.js';
import { writeAtomic } from './store.js';

interface Sample {
  model: string;
  session: string;
  input: number;
  output: number;
  at: string;
}
interface Trial {
  direct?: number;
  delegated?: number;
  model: string;
  start?: Sample & { mode: 'direct' | 'delegated' };
}

export function measure(home: string, label?: string, mode?: string, action?: string) {
  if (!label || !/^[\w-]{1,60}$/.test(label) || (mode !== 'direct' && mode !== 'delegated') || (action !== 'start' && action !== 'stop')) {
    throw new Error('Usage : maestro measure <nom> direct|delegated start|stop');
  }
  const u = readClaudeUsage(home);
  if (!u?.counters || !u.model || u.stale || !Number.isFinite(u.ageMs)) {
    throw new Error('Mesure indisponible. Relevé Claude récent avec modèle, session et compteurs requis.');
  }
  const sample: Sample = { ...u.counters, model: u.model, at: u.updatedAt };
  const dir = path.join(home, 'measurements');
  const file = path.join(dir, label + '.json');
  fs.mkdirSync(dir, { recursive: true });
  const trial: Trial = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { model: u.model };
  if (trial.model !== u.model) throw new Error('Compare le même modèle Claude.');
  if (action === 'start') {
    trial.start = { ...sample, mode };
    delete trial[mode];
  } else {
    const start = trial.start;
    if (!start || start.mode !== mode || start.session !== sample.session || start.at >= sample.at ||
        sample.input < start.input || sample.output < start.output) {
      throw new Error('Relevés incompatibles ou inchangés. Vérifie la session, le mode et le rafraîchissement.');
    }
    trial[mode] = sample.input - start.input + sample.output - start.output;
    delete trial.start;
  }
  writeAtomic(file, JSON.stringify(trial));
  const difference = trial.direct !== undefined && trial.delegated !== undefined ? trial.direct - trial.delegated : null;
  return { label, model: trial.model, mode, action, direct: trial.direct, delegated: trial.delegated, difference };
}
