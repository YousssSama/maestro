import fs from 'node:fs';
import path from 'node:path';

export interface AuthStatus {
  ok: boolean;
  file: string;
  reason?: string;
}

export const LOGIN_HINT =
  "Connecte-toi toi-même : lance `freebuff login` dans un terminal (ou `freebuff`, puis Entrée sur l'écran de connexion) et termine la connexion dans ton navigateur. maestro ne franchit jamais l'écran de connexion à ta place.";

/**
 * Présence de la session Freebuff. On ne lit jamais le jeton : seule l'existence d'un
 * credentials.json non vide compte. Le journal de Freebuff confirme ensuite à chaque lancement
 * (« No auth token » → arrêt avant toute frappe).
 */
export function authStatus(home: string): AuthStatus {
  const file = path.join(home, 'credentials.json');
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { ok: false, file, reason: `Freebuff n'est pas connecté (${file} absent). ${LOGIN_HINT}` };
  }
  if (size < 3) return { ok: false, file, reason: `Session Freebuff vide ou corrompue (${file}). ${LOGIN_HINT}` };
  return { ok: true, file };
}
