import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Ouverture locale à la demande de l'utilisateur : un fichier produit par une tâche avec
 * l'application par défaut (une page HTML dans le navigateur), un dossier dans l'explorateur,
 * ou le tableau de bord. Aucun shell : le chemin est passé tel quel en argument.
 */
export type Opener = (target: string) => void;

/** Types ouverts par l'application par défaut : affichage seulement, jamais un exécutable ni un script. */
export const OPENABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html', '.htm', '.svg', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico',
  '.txt', '.md', '.csv', '.json', '.log',
]);

export function isOpenable(rel: string): boolean {
  return OPENABLE_EXTENSIONS.has(path.extname(rel).toLowerCase());
}

export const openWithSystem: Opener = (target) => {
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [target]]
    : process.platform === 'darwin' ? ['open', [target]]
      : ['xdg-open', [target]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
};

/** Le tableau de bord ouvert dans un navigateur interroge la liste toutes les 2 s : on le note. */
const seenFile = (home: string) => path.join(home, 'dashboard-seen');

export function markDashboardSeen(home: string): void {
  try {
    fs.writeFileSync(seenFile(home), new Date().toISOString());
  } catch {
    /* indicatif seulement */
  }
}

export function dashboardRecentlySeen(home: string, withinMs = 15_000, now = Date.now()): boolean {
  try {
    return now - fs.statSync(seenFile(home)).mtimeMs < withinMs;
  } catch {
    return false;
  }
}
