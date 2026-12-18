/**
 * Niveau de réflexion des modèles Freebuff (« Tab reasoning » du menu /model, sélecteur
 * Instant · Balanced · High · Max · Ultra de Freebuff Desktop).
 *
 * Relevé dans le binaire 0.2.39 :
 * - les niveaux internes sont, dans l'ordre : minimal, low, medium, high, xhigh, max, ultra ;
 * - chaque modèle n'en accepte qu'une partie (liste ordonnée, du plus léger au plus poussé),
 *   et Freebuff ignore un niveau qu'il n'accepte pas ;
 * - libellés : minimal « Minimal », low « Low », medium « Balanced », high « High »,
 *   xhigh « Extra high », max « Max », ultra « Ultra » ; mais pour un modèle qui accepte minimal
 *   sans medium (DeepSeek), minimal s'affiche « Instant » et low « Balanced » ;
 * - le choix est enregistré par modèle dans settings.json : freebuffReasoningEfforts et
 *   freebuffCatalogReasoningEfforts (selon l'origine du modèle) ; maestro écrit les deux puis
 *   restaure leur valeur d'origine.
 */

export const REASONING_CHOICES = ['auto', 'adaptive', 'instant', 'balanced', 'high', 'max', 'ultra'] as const;
export type ReasoningChoice = (typeof REASONING_CHOICES)[number];

export const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** Niveaux acceptés par les modèles gratuits connus (Freebuff 0.2.39). */
export const KNOWN_MODEL_EFFORTS: Record<string, string[]> = {
  'deepseek/deepseek-v4-flash-fast': ['minimal', 'low', 'high', 'max'],
  'deepseek/deepseek-v4-flash': ['minimal', 'low', 'high', 'max'],
  'deepseek/deepseek-v4-pro': ['minimal', 'low', 'high', 'max'],
  'z-ai/glm-5.3-flash': ['low', 'high'],
};

/** Nom affiché (barre d'état, menu /model) → identifiant. Freebuff suffixe parfois la date du modèle (« 10/17 »). */
const DISPLAY_NAMES: Record<string, string> = {
  'deepseek v4.1 flash fast': 'deepseek/deepseek-v4-flash-fast',
  'deepseek v4.1 flash': 'deepseek/deepseek-v4-flash',
  'deepseek v4 pro': 'deepseek/deepseek-v4-pro',
  'glm 5.3 flash': 'z-ai/glm-5.3-flash',
};

const LABELS: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Balanced',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
};

export function isReasoningChoice(v: string): v is ReasoningChoice {
  return (REASONING_CHOICES as readonly string[]).includes(v);
}

export function modelIdFromDisplay(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const key = name
    .replace(/\s+\d{1,2}\/\d{1,2}$/, '')
    .trim()
    .toLowerCase();
  return DISPLAY_NAMES[key];
}

/** Libellé affiché par Freebuff pour un niveau interne, selon les niveaux du modèle. */
export function effortLabel(effort: string, efforts: string[]): string {
  if (efforts.includes('minimal') && !efforts.includes('medium')) {
    if (effort === 'minimal') return 'Instant';
    if (effort === 'low') return 'Balanced';
  }
  return LABELS[effort] ?? effort;
}

export interface EffortPick {
  effort: string;
  label: string;
  /** Explication quand le niveau demandé n'existe pas pour ce modèle. */
  note?: string;
}

const rank = (e: string): number => (EFFORT_ORDER as readonly string[]).indexOf(e);

/**
 * Niveau interne à écrire pour un choix donné. « auto » = le plus poussé que le modèle accepte
 * (Ultra s'il existe, sinon Max…). Un niveau absent du modèle est remplacé par le plus proche.
 */
export function pickEffort(choice: ReasoningChoice, efforts: string[]): EffortPick | undefined {
  if (!efforts.length) return undefined;
  const sorted = [...efforts].sort((a, b) => rank(a) - rank(b));
  const highest = sorted[sorted.length - 1]!;
  const lowest = sorted[0]!;
  const done = (effort: string, wanted?: string): EffortPick => {
    const label = effortLabel(effort, sorted);
    return wanted && label.toLowerCase() !== wanted ? { effort, label, note: `${wanted[0]!.toUpperCase()}${wanted.slice(1)} n'existe pas pour ce modèle : ${label} utilisé` } : { effort, label };
  };
  if (choice === 'adaptive') choice = 'high'; // Sans contexte de tâche.
  if (choice === 'auto') return done(highest);
  // Correspondance par libellé (Instant, Balanced, High, Max, Ultra), comme dans l'interface de Freebuff.
  const byLabel = sorted.find((e) => effortLabel(e, sorted).toLowerCase() === choice);
  if (byLabel) return done(byLabel);
  const target = { instant: 'minimal', balanced: 'medium', high: 'high', max: 'max', ultra: 'ultra' }[choice];
  if (choice === 'instant') return done(lowest, choice);
  if (choice === 'max' || choice === 'ultra') return done(highest, choice);
  // Plus proche par rang, en arrondissant vers le haut.
  const t = rank(target);
  const up = sorted.find((e) => rank(e) >= t) ?? highest;
  return done(up, choice);
}

export interface ReasoningPlan {
  choice: ReasoningChoice;
  /** Niveau à écrire par modèle connu. */
  efforts: Record<string, EffortPick>;
}

/** Niveaux à écrire pour tous les modèles connus (le modèle actif n'est connu qu'au démarrage). */
export function planReasoning(choice: ReasoningChoice, model?: string): ReasoningPlan {
  const efforts: Record<string, EffortPick> = {};
  const ids = model && KNOWN_MODEL_EFFORTS[model] ? [model] : Object.keys(KNOWN_MODEL_EFFORTS);
  for (const id of ids) {
    const p = pickEffort(choice, KNOWN_MODEL_EFFORTS[id]!);
    if (p) efforts[id] = p;
  }
  return { choice, efforts };
}

/** Libellé attendu dans la barre d'état pour le modèle affiché, ou undefined si inconnu. */
export function expectedLabel(plan: ReasoningPlan, displayedModel: string | undefined): EffortPick | undefined {
  const id = modelIdFromDisplay(displayedModel);
  return id ? plan.efforts[id] : undefined;
}
