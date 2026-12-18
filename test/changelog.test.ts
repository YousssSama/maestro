import { describe, expect, it } from 'vitest';
import { CHANGELOG_FILE, parseChangelog, readChangelog } from '../src/changelog.js';
import { startDashboard } from '../src/dashboard.js';
import { TaskStore } from '../src/store.js';
import { makeConfig, tmpDir } from './helpers.js';

describe('nouveautés (NOUVEAUTES.md)', () => {
  it('lit les dates, les types de changement et les lignes longues ; ignore les consignes en commentaire', () => {
    const c = parseChangelog(`# Nouveautés
<!--
## 2099-01-01
- Nouveau : exemple dans la consigne, à ignorer.
-->
## 2026-12-19 · 0.3.0
- Nouveau : un onglet.
- ameliore : sans accent ni majuscule,
  sur deux lignes.
- Corrigé : un bug visible.

## 2026-12-18
- Retiré : une vieille option.
`);
    expect(c.problems).toEqual([]);
    expect(c.entries.map((e) => [e.date, e.title, e.items.length])).toEqual([
      ['2026-12-19', '0.3.0', 3],
      ['2026-12-18', undefined, 1],
    ]);
    expect(c.entries[0]!.items[1]).toEqual({ kind: 'Amélioré', text: 'Sans accent ni majuscule, sur deux lignes.' });
    expect(c.entries[1]!.items[0]!.kind).toBe('Retiré');
  });

  it('signale les lignes mal formées et les dates dans le désordre', () => {
    const c = parseChangelog(`## Décembre
- Nouveau : sans date.
## 2026-12-01
- Ajout du truc
- Bidule : type inconnu
## 2026-12-05
- Corrigé : plus récente en bas.
`);
    expect(c.problems.join('\n')).toMatch(/titre sans date/);
    expect(c.problems.filter((p) => /commence par/.test(p))).toHaveLength(2);
    expect(c.problems.join('\n')).toMatch(/2026-12-05 doit venir avant 2026-12-01/);
    expect(c.entries.map((e) => e.date)).toEqual(['2026-12-05']); // une date sans entrée valide n'est pas affichée
  });

  it('le vrai NOUVEAUTES.md est bien formé', () => {
    const c = readChangelog(CHANGELOG_FILE);
    expect(c.problems).toEqual([]);
    expect(c.entries.length).toBeGreaterThan(0);
    for (const e of c.entries) expect(Number.isFinite(Date.parse(e.date))).toBe(true);
  });

  it('tableau de bord : /api/changelog et onglet Nouveautés', async () => {
    const home = tmpDir('news');
    const cfg = makeConfig(home, 'http://127.0.0.1:9');
    const port = 44700 + Math.floor(Math.random() * 500);
    const url = await startDashboard({ cfg, store: new TaskStore(home), port, quiet: true });
    const c = (await (await fetch(`${url}/api/changelog`)).json()) as { entries: { date: string; items: unknown[] }[] };
    expect(c.entries[0]!.items.length).toBeGreaterThan(0);
    const page = await (await fetch(url!)).text();
    expect(page).toContain('id="newsbtn"');
    expect(page).toContain("'/api/changelog'");
    expect(page).toContain("'#nouveautes'");
  });
});
