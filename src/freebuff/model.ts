import fs from 'node:fs';
import path from 'node:path';
import { processAlive } from './pty.js';

/**
 * Choix du modèle Freebuff par lecture-modification-écriture de settings.json, puis restauration
 * exacte à la fin de la tâche. Seules les clés freebuffModel / freebuffModelKey sont touchées ;
 * tout ce que Freebuff écrit entre-temps dans le fichier est conservé.
 */

const KEYS = ['freebuffModel', 'freebuffModelKey'] as const;
type Saved = Record<(typeof KEYS)[number], unknown>;

interface Marker {
  pid: number;
  settingsFile: string;
  original: Saved;
}

export function isModelId(id: string): boolean {
  return /^[a-z0-9][\w.-]*\/[\w.:-]+$/i.test(id);
}

function readSettings(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    fs.rmSync(tmp, { force: true });
  }
}

function putBack(settingsFile: string, original: Saved): void {
  const s = readSettings(settingsFile);
  for (const k of KEYS) {
    if (original[k] === undefined) delete s[k];
    else s[k] = original[k];
  }
  writeJson(settingsFile, s);
}

export interface ModelOverride {
  restore(): void;
}

/** Impose un modèle pour la durée d'une session ; un marqueur permet de restaurer même après un arrêt brutal. */
export function applyModel(fbHome: string, model: string, markerFile: string): ModelOverride {
  if (!isModelId(model)) throw new Error(`Identifiant de modèle Freebuff invalide : "${model}" (attendu : fournisseur/modèle, ex. deepseek/deepseek-v4-flash)`);
  const settingsFile = path.join(fbHome, 'settings.json');
  restorePendingModel(markerFile);
  const s = readSettings(settingsFile);
  const original: Saved = { freebuffModel: s.freebuffModel, freebuffModelKey: s.freebuffModelKey };
  writeJson(markerFile, { pid: process.pid, settingsFile, original } satisfies Marker);
  s.freebuffModel = model;
  delete s.freebuffModelKey; // comme le sélecteur de Freebuff : le choix d'un modèle efface la clé de catalogue
  writeJson(settingsFile, s);
  let done = false;
  return {
    restore() {
      if (done) return;
      done = true;
      putBack(settingsFile, original);
      fs.rmSync(markerFile, { force: true });
    },
  };
}

/** Restaure un choix de modèle laissé par un maestro arrêté brutalement. Renvoie true si une restauration a eu lieu. */
export function restorePendingModel(markerFile: string): boolean {
  let marker: Marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')) as Marker;
  } catch {
    return false;
  }
  if (marker.pid !== process.pid && processAlive(marker.pid)) return false; // un autre maestro est en cours
  putBack(marker.settingsFile, marker.original);
  fs.rmSync(markerFile, { force: true });
  return true;
}
