import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Limites d'usage de Claude (fenêtre de 5 h et semaine), telles que Claude Code les transmet à
 * son programme de barre d'état (statusLine) : rate_limits.five_hour / seven_day, chacun avec
 * used_percentage (0-100) et resets_at. maestro ne lit jamais le jeton de Claude : il enregistre
 * ce que Claude Code lui passe, et l'affiche dans le tableau de bord et les rapports.
 */

export interface UsageWindow {
  usedPercent: number;
  /** Remise à zéro (ISO 8601). */
  resetsAt?: string;
}

export interface ClaudeUsage {
  /** Relevé (ISO 8601). */
  updatedAt: string;
  model?: string;
  counters?: { session: string; input: number; output: number };
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  spendLimit?: UsageWindow & { usedUsd?: number; limitUsd?: number };
  /** false quand Claude Code ne fournit aucune limite (clé API, fournisseur tiers). */
  limitsAvailable: boolean;
}

/** Au-delà, le relevé est signalé comme ancien (Claude Code ne rafraîchit que pendant son utilisation). */
export const STALE_MS = 30 * 60_000;

function toIso(v: unknown): string | undefined {
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  return undefined;
}

function toWindow(v: unknown): UsageWindow | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const raw = o.used_percentage ?? o.utilization;
  const pct = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(pct)) return undefined;
  return { usedPercent: Math.max(0, Math.min(100, Math.round(pct * 10) / 10)), resetsAt: toIso(o.resets_at) };
}

/** Lit le JSON que Claude Code passe à la barre d'état. */
export function parseStatusInput(input: unknown, now = Date.now()): ClaudeUsage | null {
  if (!input || typeof input !== 'object') return null;
  const j = input as Record<string, unknown>;
  const rl = (j.rate_limits && typeof j.rate_limits === 'object' ? j.rate_limits : {}) as Record<string, unknown>;
  const model = (j.model as { display_name?: unknown } | undefined)?.display_name;
  const window = j.context_window as Record<string, unknown> | undefined;
  const inputTokens = window?.total_input_tokens;
  const outputTokens = window?.total_output_tokens;
  const counters = typeof j.session_id === 'string' && j.session_id &&
    typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) && inputTokens >= 0 &&
    typeof outputTokens === 'number' && Number.isSafeInteger(outputTokens) && outputTokens >= 0
    ? { session: createHash('sha256').update(j.session_id).digest('hex'), input: inputTokens, output: outputTokens }
    : undefined;
  const fiveHour = toWindow(rl.five_hour);
  const sevenDay = toWindow(rl.seven_day);
  const spend = toWindow(rl.spend_limit);
  const s = rl.spend_limit as { used_usd?: unknown; limit_usd?: unknown } | undefined;
  return {
    counters,
    updatedAt: new Date(now).toISOString(),
    model: typeof model === 'string' ? model : undefined,
    fiveHour,
    sevenDay,
    spendLimit: spend ? { ...spend, usedUsd: typeof s?.used_usd === 'number' ? s.used_usd : undefined, limitUsd: typeof s?.limit_usd === 'number' ? s.limit_usd : undefined } : undefined,
    limitsAvailable: Boolean(fiveHour || sevenDay || spend),
  };
}

export const usageFile = (home: string): string => path.join(home, 'claude-usage.json');

export function saveClaudeUsage(home: string, u: ClaudeUsage): void {
  const file = usageFile(home);
  fs.mkdirSync(home, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(u, null, 2));
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, JSON.stringify(u, null, 2));
    fs.rmSync(tmp, { force: true });
  }
}

export interface ClaudeUsageView extends ClaudeUsage {
  ageMs: number;
  stale: boolean;
}

export function readClaudeUsage(home: string, now = Date.now()): ClaudeUsageView | null {
  try {
    const u = JSON.parse(fs.readFileSync(usageFile(home), 'utf8')) as ClaudeUsage;
    const ageMs = Math.max(0, now - Date.parse(u.updatedAt));
    return { ...u, ageMs, stale: ageMs > STALE_MS };
  } catch {
    return null;
  }
}

const DAYS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];

/** Heure de remise à zéro, courte : « 17:30 » aujourd'hui, sinon « lun. 09:00 ». */
export function fmtReset(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return new Date(now).toDateString() === d.toDateString() ? hm : `${DAYS[d.getDay()]} ${hm}`;
}

export function fmtAge(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return "à l'instant";
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `il y a ${h} h` : `il y a ${Math.round(h / 24)} j`;
}

const pct = (n: number): string => `${Number.isInteger(n) ? n : n.toFixed(1)} %`;

/** Ligne pour les rapports et la liste des tâches. */
export function describeClaudeUsage(u: ClaudeUsageView | null, now = Date.now()): string {
  if (!u) return "Limites Claude : pas encore de relevé (barre d'état de Claude Code non branchée ou pas encore rafraîchie).";
  if (!u.limitsAvailable) return `Limites Claude : non fournies par Claude Code (clé API ou fournisseur tiers) · relevé ${fmtAge(u.ageMs)}.`;
  const part = (label: string, w?: UsageWindow) => (w ? `${label} ${pct(w.usedPercent)}${w.resetsAt ? ` (remise à zéro ${fmtReset(w.resetsAt, now)})` : ''}` : '');
  const parts = [part('session 5 h', u.fiveHour), part('semaine', u.sevenDay), u.spendLimit ? part('plafond de dépense', u.spendLimit) : ''].filter(Boolean);
  return `Limites Claude : ${parts.join(' · ')} · relevé ${fmtAge(u.ageMs)}${u.stale ? ' (ancien)' : ''}.`;
}
