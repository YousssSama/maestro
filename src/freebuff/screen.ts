/**
 * Lecture de l'écran Freebuff (terminal virtuel). L'écran ne sert qu'à deux choses :
 * savoir quand la zone de saisie est prête, et repérer les écrans qu'un humain doit traiter
 * (connexion, reprise de session, quota, dépense). Le texte des réponses vient des fichiers
 * de conversation, jamais de l'écran.
 */

export type ScreenState =
  | 'login'
  | 'takeover'
  | 'paywall'
  | 'session_limit'
  | 'confirm_spend'
  | 'human_check'
  | 'account_warning'
  | 'forced_update'
  | 'released'
  | 'starting'
  | 'busy'
  | 'idle'
  | 'unknown';

/** Écrans sur lesquels maestro s'arrête et rend la main à l'humain, sans jamais appuyer sur une touche. */
export const BLOCKING_STATES: ReadonlySet<ScreenState> = new Set([
  'login', 'takeover', 'paywall', 'session_limit', 'confirm_spend', 'released',
  'human_check', 'account_warning', 'forced_update',
]);

export interface ScreenInfo {
  state: ScreenState;
  /** Ligne d'écran qui explique l'état (écrans bloquants). */
  message?: string;
  /** Modèle affiché dans la barre d'état (« DeepSeek V4.1 Flash Fast »). */
  model?: string;
  /** Niveau de réflexion affiché à côté du modèle (« Balanced », « Max »…). */
  effort?: string;
}

const RULES: Array<{ state: ScreenState; re: RegExp }> = [
  { state: 'human_check', re: /verify (?:that )?you(?: are|'re) (?:a )?human|human verification required|complete the captcha/i },
  { state: 'account_warning', re: /your (?:Freebuff )?account (?:is|has been) (?:suspended|restricted|disabled)|account warning:/i },
  { state: 'forced_update', re: /update Freebuff to continue|Freebuff update required|this version of Freebuff is no longer supported/i },
  { state: 'login', re: /Press ENTER to log ?in|Log ?in to Freebuff|Sign in to Freebuff to (?:start|continue)|Waiting for (?:you to )?(?:log ?in|sign in)/i },
  {
    state: 'takeover',
    re: /Take over (?:to|that session)|already running elsewhere|in use elsewhere|concurrent-session limit|one session across CLI and Desktop/i,
  },
  { state: 'paywall', re: /Not enough hours|Enter opens plans/i },
  { state: 'session_limit', re: /Session limit reached|Too many Freebuff sessions|ip_capped/i },
  { state: 'confirm_spend', re: /may spend wallet hours|Balance unavailable/i },
  { state: 'released', re: /This session was released/i },
];

const PLACEHOLDER = /Enter a coding task or \/ for commands/i;

/** Retire les caractères de cadre et les espaces superflus d'une ligne d'écran. */
export function cleanLine(line: string): string {
  return line
    .replace(/[│┃┆┊║╭╮╰╯┌┐└┘├┤┬┴┼─━═▍▌▐█▀▄■]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyScreen(text: string): ScreenInfo {
  const lines = text.split('\n');
  for (const rule of RULES) {
    const hit = lines.find((l) => rule.re.test(l));
    if (hit) return { state: rule.state, message: cleanLine(hit), model: statusModel(lines), effort: statusEffort(lines) };
  }
  const model = statusModel(lines);
  const effort = statusEffort(lines);
  if (lines.some((l) => /Starting your model session/i.test(l))) return { state: 'starting', model, effort };
  if (lines.some((l) => /■ Esc\b/.test(l) || /\bthinking\.\.\.|\bworking\.\.\./i.test(l))) return { state: 'busy', model, effort };
  if (lines.some((l) => PLACEHOLDER.test(l))) return { state: 'idle', model, effort };
  return { state: 'unknown', model, effort };
}

/** La zone de saisie est vide (le texte d'invite est affiché). */
export function inputIsEmpty(text: string): boolean {
  return PLACEHOLDER.test(text);
}

/** Modèle actif, lu dans la barre d'état : « <modèle> • <effort> · <dossier> · /model to change ». */
export function statusModel(lines: string[]): string | undefined {
  for (const l of lines) {
    if (!/\/model to change/.test(l)) continue;
    const m = cleanLine(l).match(/^(?:BYOK · [^·]+ · )?(.+?)\s+•/);
    if (m) return m[1]!.trim();
  }
  return undefined;
}

/** Niveau de réflexion de la barre d'état : « Modèle • Balanced · dossier · /model to change ». */
export function statusEffort(lines: string[]): string | undefined {
  for (const l of lines) {
    if (!/\/model to change/.test(l)) continue;
    const m = cleanLine(l).match(/•\s*([^·•]+?)\s*·/);
    if (m) return m[1]!.trim();
  }
  return undefined;
}

export interface MenuModel {
  name: string;
  details: string;
  note: string;
  available: boolean;
  selected: boolean;
}

/**
 * Lit le menu ouvert par /model : chaque modèle est une boîte de deux lignes
 * (« › Nom • détails » puis « Recommended · … » / « Free · … » / « Paid plan »).
 */
export function parseModelMenu(text: string): MenuModel[] {
  const lines = text.split('\n');
  const out: MenuModel[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/┌─/.test(lines[i]!)) continue;
    const nameLine = lines[i + 1] ?? '';
    const noteLine = lines[i + 2] ?? '';
    const raw = nameLine.replace(/[│┃]/g, ' ').trim();
    if (!raw) continue;
    const selected = raw.startsWith('›');
    const body = raw.replace(/^›\s*/, '');
    // Encart « 1 day streak » affiché au-dessus des modèles : ce n'est pas un modèle.
    if (/\bstreak\b/i.test(body)) continue;
    const [name, ...rest] = body.split(' • ');
    const note = cleanLine(noteLine);
    out.push({
      name: name!.trim(),
      details: rest.join(' • ').trim(),
      note,
      available: !/Paid plan|Unavailable|Subscribe/i.test(note),
      selected,
    });
  }
  return out;
}
