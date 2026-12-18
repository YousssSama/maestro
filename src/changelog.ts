import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Nouveautés de maestro (NOUVEAUTES.md, à la racine du dépôt), affichées dans l'onglet
 * « Nouveautés » du tableau de bord. Format volontairement simple, éditable à la main :
 *
 *   ## 2026-12-18
 *   - Nouveau : ce que l'utilisateur peut faire de plus.
 *   - Amélioré : ce qui marche mieux.
 *   - Corrigé : ce qui ne marchait pas.
 *   - Retiré : ce qui disparaît.
 *
 * Les dates vont de la plus récente à la plus ancienne. Tout le reste (titre, commentaires) est ignoré.
 */

export const CHANGE_KINDS = ['Nouveau', 'Amélioré', 'Corrigé', 'Retiré'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface ChangeItem {
  kind: ChangeKind;
  text: string;
}

export interface ChangeEntry {
  /** AAAA-MM-JJ */
  date: string;
  /** Texte facultatif après la date (« ## 2026-12-18 · 0.3.0 »). */
  title?: string;
  items: ChangeItem[];
}

export interface Changelog {
  entries: ChangeEntry[];
  /** Lignes mal formées, signalées par les tests (jamais bloquantes pour l'affichage). */
  problems: string[];
}

export const CHANGELOG_FILE = fileURLToPath(new URL('../NOUVEAUTES.md', import.meta.url));

const HEADING = /^##\s+(\d{4}-\d{2}-\d{2})\s*(?:[·—-]\s*(.+?))?\s*$/;
const ITEM = /^[-*]\s+(\S[^:]*?)\s*:\s*(.+)$/;

const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function kindOf(label: string): ChangeKind | null {
  const n = norm(label);
  return CHANGE_KINDS.find((k) => norm(k) === n) ?? null;
}

export function parseChangelog(md: string): Changelog {
  const entries: ChangeEntry[] = [];
  const problems: string[] = [];
  // Les commentaires HTML (consignes pour les contributeurs) ne sont pas des entrées.
  const lines = md.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
  let current: ChangeEntry | null = null;
  let last: ChangeItem | null = null;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trimEnd();
    const h = HEADING.exec(line);
    if (h) {
      current = { date: h[1]!, title: h[2] || undefined, items: [] };
      entries.push(current);
      last = null;
      continue;
    }
    if (/^##\s/.test(line)) {
      problems.push(`ligne ${i + 1} : titre sans date AAAA-MM-JJ (« ${line} »)`);
      current = null;
      continue;
    }
    if (!current) continue;
    const m = ITEM.exec(line.trim());
    if (/^[-*]\s/.test(line.trim())) {
      const kind = m ? kindOf(m[1]!) : null;
      if (!m || !kind) {
        problems.push(`ligne ${i + 1} : commence par « Nouveau : », « Amélioré : », « Corrigé : » ou « Retiré : »`);
        last = null;
        continue;
      }
      const text = m[2]!.trim();
      last = { kind, text: text.charAt(0).toLocaleUpperCase('fr') + text.slice(1) };
      current.items.push(last);
    } else if (last && /^\s{2,}\S/.test(raw)) {
      last.text += ` ${line.trim()}`; // suite d'une ligne longue
    }
  }
  for (let i = 1; i < entries.length; i++) {
    if (entries[i - 1]!.date < entries[i]!.date) problems.push(`dates : ${entries[i]!.date} doit venir avant ${entries[i - 1]!.date} (la plus récente en haut)`);
  }
  return { entries: entries.filter((e) => e.items.length), problems };
}

export function readChangelog(file = CHANGELOG_FILE): Changelog {
  try {
    return parseChangelog(fs.readFileSync(file, 'utf8'));
  } catch {
    return { entries: [], problems: [] };
  }
}
