import { type MaestroConfig, PROVIDER_CHOICES, providerFor } from './config.js';

/**
 * Workers API joignables, pour l'en-tête du tableau de bord.
 *
 * - Serveur local (127.0.0.1, localhost, ::1) : une requête GET /models, sans corps ni clé, avec un délai court.
 *   Elle ne quitte pas la machine et ne coûte rien.
 * - Fournisseur distant : aucune requête (ni dépense ni transmission). Il compte comme connecté si sa clé est présente ;
 *   seul le fournisseur peut confirmer qu'elle est valide.
 */
export interface ApiWorkerStatus {
  name: string;
  model: string;
  local: boolean;
  connected: boolean;
  /** Le modèle configuré figure dans la liste du serveur local (null : inconnu). */
  modelListed: boolean | null;
  /** Fournisseur API par défaut de la config (celui qu'on nomme avec provider). */
  configured: boolean;
  detail: string;
}

export type Probe = (url: string, timeoutMs: number) => Promise<string[] | null>;

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isLocalUrl(baseUrl: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** Liste des modèles d'un serveur compatible OpenAI, ou null s'il ne répond pas. */
export const probeModels: Probe = async (url, timeoutMs) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!r.ok) return null;
    const j = (await r.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
    return (j?.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
  } catch {
    return null;
  }
};

const CACHE_MS = 10_000;
let cache: { at: number; key: string; value: ApiWorkerStatus[] } | null = null;

export async function apiWorkerStatus(cfg: MaestroConfig, probe: Probe = probeModels, now = Date.now()): Promise<ApiWorkerStatus[]> {
  const providers = PROVIDER_CHOICES.filter((n) => n !== 'freebuff').map((name) => providerFor(cfg, name));
  const key = providers.map((p) => p.name + '|' + p.baseUrl + '|' + p.model + '|' + Boolean(p.apiKey)).join(',');
  if (probe === probeModels && cache && cache.key === key && now - cache.at < CACHE_MS) return cache.value;
  const value = await Promise.all(
    providers.map(async (p): Promise<ApiWorkerStatus> => {
      const local = isLocalUrl(p.baseUrl);
      const configured = p.name === cfg.provider.name;
      if (!local) {
        const keyed = Boolean(p.apiKey);
        return { name: p.name, model: p.model, local, connected: keyed, modelListed: null, configured,
          detail: keyed ? 'clé présente · validité non vérifiée' : 'aucune clé' };
      }
      const models = await probe(p.baseUrl.replace(/\/+$/, '') + '/models', 800);
      if (!models) return { name: p.name, model: p.model, local, connected: false, modelListed: null, configured, detail: 'serveur local injoignable' };
      const listed = models.length ? models.some((m) => m === p.model || m === p.model + ':latest') : null;
      return { name: p.name, model: p.model, local, connected: true, modelListed: listed, configured,
        detail: listed === false ? 'serveur en ligne · modèle ' + p.model + ' absent' : 'serveur local en ligne' };
    }),
  );
  if (probe === probeModels) cache = { at: now, key, value };
  return value;
}
