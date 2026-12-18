import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { describeClaudeUsage, fmtReset, parseStatusInput, readClaudeUsage, saveClaudeUsage, STALE_MS, usageFile } from '../src/claudeusage.js';
import { measure } from '../src/measure.js';
import { startDashboard } from '../src/dashboard.js';
import { TaskStore } from '../src/store.js';
import { makeConfig, tmpDir } from './helpers.js';

/** Forme relevée dans Claude Code : rate_limits.{five_hour,seven_day} = { used_percentage, resets_at }. */
const sample = (over: Record<string, unknown> = {}) => ({
  session_id: 's1',
  model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
  workspace: { current_dir: 'C:/x', project_dir: 'C:/x' },
  rate_limits: {
    five_hour: { used_percentage: 42.4, resets_at: '2026-12-18T16:30:00.000Z' },
    seven_day: { used_percentage: 18, resets_at: 1798434000 }, // secondes epoch
  },
  ...over,
});

const STATUSLINE = fileURLToPath(new URL('../dist/statusline.js', import.meta.url));

describe('limites Claude (barre d’état de Claude Code)', () => {
  it('lecture du JSON de la barre d’état, enregistrement, description', () => {
    const now = Date.parse('2026-12-18T15:00:00.000Z');
    const u = parseStatusInput(sample(), now)!;
    expect(u.limitsAvailable).toBe(true);
    expect(u.model).toBe('Opus 5.5');
    expect(u.fiveHour).toEqual({ usedPercent: 42.4, resetsAt: '2026-12-18T16:30:00.000Z' });
    expect(u.sevenDay?.usedPercent).toBe(18);
    expect(u.sevenDay?.resetsAt).toBe(new Date(1798434000 * 1000).toISOString());

    const home = tmpDir('cu');
    saveClaudeUsage(home, u);
    const r = readClaudeUsage(home, now + 120_000)!;
    expect(r.ageMs).toBe(120_000);
    expect(r.stale).toBe(false);
    const line = describeClaudeUsage(r, now + 120_000);
    expect(line).toMatch(/session 5 h 42\.4 %/);
    expect(line).toMatch(/semaine 18 %/);
    expect(line).toMatch(/il y a 2 min/);
    expect(readClaudeUsage(home, now + STALE_MS + 1)!.stale).toBe(true);

    // Clé API / fournisseur tiers : pas de limites.
    const none = parseStatusInput({ model: { display_name: 'Opus' } }, now)!;
    expect(none.limitsAvailable).toBe(false);
    expect(describeClaudeUsage({ ...none, ageMs: 0, stale: false })).toMatch(/non fournies/);
    expect(describeClaudeUsage(null)).toMatch(/pas encore de relevé/);
    expect(parseStatusInput('x')).toBeNull();
    expect(fmtReset(undefined)).toBe('');
  });

  it('mesure deux essais sans extrapoler des pourcentages ni mélanger les sessions', () => {
    const home = tmpDir('comparison');
    const set = (id: string, n: number, time: number) => saveClaudeUsage(home, parseStatusInput(sample({
      session_id: id, context_window: { total_input_tokens: n, total_output_tokens: n },
    }), Date.now() - 10000 + time)!);
    expect(() => measure(home, 'chrono', 'direct', 'start')).toThrow(/indisponible/);
    set('a', 100, 0);
    measure(home, 'chrono', 'direct', 'start');
    set('b', 500, 1000);
    expect(() => measure(home, 'chrono', 'direct', 'stop')).toThrow(/incompatibles/);
    set('a', 500, 2000);
    expect(measure(home, 'chrono', 'direct', 'stop').difference).toBeNull();
    set('b', 200, 3000);
    measure(home, 'chrono', 'delegated', 'start');
    set('b', 300, 4000);
    expect(measure(home, 'chrono', 'delegated', 'stop')).toMatchObject({ difference: 600, direct: 800, delegated: 200 });
  });

  it('dist/statusline.js : enregistre le relevé et affiche une ligne, sans jamais échouer', () => {
    const home = tmpDir('sl');
    const env = { ...process.env, MAESTRO_HOME: home, NO_COLOR: '1' };
    const out = execFileSync(process.execPath, [STATUSLINE], { input: JSON.stringify(sample()), env, encoding: 'utf8' });
    expect(out).toMatch(/^maestro : libre │ 5 h 42 % ↻\S+ · sem\. 18 % ↻/);
    expect(JSON.parse(fs.readFileSync(usageFile(home), 'utf8')).fiveHour.usedPercent).toBe(42.4);
    // Entrée illisible : une ligne quand même, et le relevé précédent est conservé.
    expect(execFileSync(process.execPath, [STATUSLINE], { input: '{oops', env, encoding: 'utf8' }).trim()).toBe('maestro : libre');
    expect(fs.existsSync(usageFile(home))).toBe(true);
  });

  it('tableau de bord : /api/claude-usage', async () => {
    const home = tmpDir('cud');
    const cfg = makeConfig(home, 'http://127.0.0.1:9');
    const port = 44170 + Math.floor(Math.random() * 500);
    const url = await startDashboard({ cfg, store: new TaskStore(home), port, quiet: true });
    expect(await (await fetch(`${url}/api/claude-usage`)).json()).toBeNull();
    saveClaudeUsage(home, parseStatusInput(sample())!);
    const u = (await (await fetch(`${url}/api/claude-usage`)).json()) as { fiveHour: { usedPercent: number }; stale: boolean };
    expect(u.fiveHour.usedPercent).toBe(42.4);
    expect(u.stale).toBe(false);
    const page = await (await fetch(url!)).text();
    expect(page).toContain('id="claudepill"');
    expect(page).toContain("'/api/claude-usage'");
  });
});
