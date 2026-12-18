import fs from 'node:fs';
import path from 'node:path';
import { processAlive } from './pty.js';

/**
 * Choix du modèle et du niveau de réflexion de Freebuff par lecture-modification-écriture de
 * settings.json, puis restauration exacte à la fin de la tâche. Seules les clés listées sont
 * touchées ; tout ce que Freebuff écrit entre-temps dans les autres clés est conservé.
 */

const MODEL_KEYS = ['freebuffModel', 'freebuffModelKey'] as const;
const REASONING_KEYS = ['freebuffReasoningEfforts', 'freebuffCatalogReasoningEfforts'] as const;
type Key = (typeof MODEL_KEYS)[number] | (typeof REASONING_KEYS)[number];
/** Valeur d'origine de chaque clé ; null = clé absente (à supprimer à la restauration). */
type Saved = Partial<Record<Key, unknown>>;

interface Marker {
  pid: number;
  settingsFile: string;
  /** Clés touchées (absent dans les marqueurs des versions précédentes : clés du modèle). */
  keys?: Key[];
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

function putBack(settingsFile: string, keys: readonly Key[], original: Saved): void {
  const s = readSettings(settingsFile);
  for (const k of keys) {
    const v = original[k];
    if (v === undefined || v === null) delete s[k];
    else s[k] = v;
  }
  writeJson(settingsFile, s);
}

export interface ModelOverride {
  restore(): void;
}

export interface SettingsOverrides {
  /** Identifiant du modèle à imposer (fournisseur/modèle). */
  model?: string;
  /** Niveau de réflexion par identifiant de modèle (minimal, low, high, max…). */
  efforts?: Record<string, string>;
}

const asMap = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {});

/**
 * Impose modèle et/ou niveau de réflexion pour la durée d'une session. Un marqueur permet de
 * restaurer les valeurs d'origine même après un arrêt brutal de maestro.
 */
export function applySettings(fbHome: string, o: SettingsOverrides, markerFile: string): ModelOverride {
  if (o.model !== undefined && !isModelId(o.model)) {
    throw new Error(`Identifiant de modèle Freebuff invalide : "${o.model}" (attendu : fournisseur/modèle, ex. deepseek/deepseek-v4-flash)`);
  }
  const efforts = o.efforts && Object.keys(o.efforts).length ? o.efforts : undefined;
  const keys: Key[] = [...(o.model !== undefined ? MODEL_KEYS : []), ...(efforts ? REASONING_KEYS : [])];
  if (!keys.length) return { restore() {} };
  const settingsFile = path.join(fbHome, 'settings.json');
  restorePendingModel(markerFile);
  const s = readSettings(settingsFile);
  const original: Saved = {};
  for (const k of keys) original[k] = s[k] === undefined ? null : s[k];
  writeJson(markerFile, { pid: process.pid, settingsFile, keys, original } satisfies Marker);
  if (o.model !== undefined) {
    s.freebuffModel = o.model;
    delete s.freebuffModelKey; // comme le sélecteur de Freebuff : le choix d'un modèle efface la clé de catalogue
  }
  if (efforts) {
    for (const k of REASONING_KEYS) s[k] = { ...asMap(s[k]), ...efforts };
  }
  writeJson(settingsFile, s);
  let done = false;
  return {
    restore() {
      if (done) return;
      done = true;
      putBack(settingsFile, keys, original);
      fs.rmSync(markerFile, { force: true });
    },
  };
}

/** Impose un modèle pour la durée d'une session (voir applySettings). */
export function applyModel(fbHome: string, model: string, markerFile: string): ModelOverride {
  return applySettings(fbHome, { model }, markerFile);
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
  putBack(marker.settingsFile, marker.keys ?? MODEL_KEYS, marker.original);
  fs.rmSync(markerFile, { force: true });
  return true;
}
