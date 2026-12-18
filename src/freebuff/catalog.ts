import fs from 'node:fs';
import path from 'node:path';
import { modelIdFromDisplay } from './reasoning.js';
import type { MenuModel } from './screen.js';

/**
 * Derniers modèles lus dans le menu /model de Freebuff (`maestro freebuff models`). Le catalogue
 * dépend du compte et change côté Freebuff : le tableau de bord ne propose que ceux-ci quand ils
 * sont connus, sans ouvrir Freebuff à chaque affichage.
 */
export interface OfferedModel {
  name: string;
  /** Identifiant fournisseur/modèle quand maestro connaît le nom affiché. */
  id: string | null;
  available: boolean;
  selected: boolean;
  note: string;
}

export interface OfferedModels {
  readAt: string;
  version?: string;
  models: OfferedModel[];
}

const fileOf = (home: string) => path.join(home, 'freebuff-models.json');

export function saveOfferedModels(home: string, menu: MenuModel[], version?: string, now = new Date()): OfferedModels {
  const data: OfferedModels = {
    readAt: now.toISOString(),
    ...(version ? { version } : {}),
    models: menu.map((m) => ({ name: m.name, id: modelIdFromDisplay(m.name) ?? null, available: m.available, selected: m.selected, note: m.note })),
  };
  fs.mkdirSync(home, { recursive: true });
  const file = fileOf(home);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    fs.rmSync(tmp, { force: true });
  }
  return data;
}

export function loadOfferedModels(home: string): OfferedModels | null {
  try {
    const v = JSON.parse(fs.readFileSync(fileOf(home), 'utf8')) as Partial<OfferedModels>;
    if (typeof v.readAt !== 'string' || !Array.isArray(v.models)) return null;
    const models = v.models.filter((m): m is OfferedModel => Boolean(m) && typeof m.name === 'string' && typeof m.available === 'boolean');
    return { readAt: v.readAt, ...(typeof v.version === 'string' ? { version: v.version } : {}), models };
  } catch {
    return null;
  }
}
