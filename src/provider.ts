import type { Pricing, ProviderConfig } from './config.js';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** DeepSeek (mode thinking + tools) exige qu'on renvoie ce champ tel quel. */
  reasoning_content?: string;
}

export interface ToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface Completion {
  message: ChatMessage;
  usage: Usage;
  finishReason: string;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    costUsd: a.costUsd + b.costUsd,
  };
}

/** Heures de pointe DeepSeek : 01–04 h et 06–10 h UTC, du lundi au vendredi. */
export function isDeepseekPeak(at = new Date()): boolean {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = at.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

export function estimateCost(pricing: Pricing | undefined, promptTokens: number, cachedTokens: number, completionTokens: number, at = new Date()): number {
  if (!pricing) return 0;
  const factor = pricing.deepseekOffPeak && !isDeepseekPeak(at) ? 0.5 : 1;
  const miss = Math.max(0, promptTokens - cachedTokens);
  return ((miss * pricing.inputMiss + cachedTokens * pricing.inputHit + completionTokens * pricing.output) / 1_000_000) * factor;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
const MAX_ATTEMPTS = 6;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  cost?: number;
}

interface RawChoice {
  message?: {
    content?: string | null;
    reasoning_content?: string | null;
    tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string | object } }>;
  };
  finish_reason?: string | null;
}

/** Client minimal pour toute API compatible OpenAI Chat Completions (DeepSeek, OpenRouter, Ollama…). */
export class ChatClient {
  constructor(
    private readonly cfg: ProviderConfig,
    readonly model: string,
  ) {}

  private pricing(): Pricing | undefined {
    if (this.model.endsWith(':free')) return { inputMiss: 0, inputHit: 0, output: 0 };
    return this.cfg.pricing[this.model];
  }

  async complete(
    messages: ChatMessage[],
    tools: ToolSchema[],
    signal: AbortSignal,
    opts: { toolChoice?: 'auto' | 'none' } = {},
  ): Promise<Completion> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      ...this.cfg.extraBody,
    };
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = opts.toolChoice ?? 'auto';
    }
    if (this.cfg.maxOutputTokens) body.max_tokens = this.cfg.maxOutputTokens;

    const headers: Record<string, string> = { 'content-type': 'application/json', ...this.cfg.headers };
    if (this.cfg.apiKey) headers.authorization = `Bearer ${this.cfg.apiKey}`;

    let lastErr: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      const timeout = AbortSignal.timeout(this.cfg.requestTimeoutSec * 1000);
      const combined = AbortSignal.any([signal, timeout]);
      let res: Response;
      try {
        res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: combined,
        });
      } catch (err) {
        if (signal.aborted) throw signal.reason ?? err;
        lastErr = new ProviderError(
          timeout.aborted
            ? `Délai dépassé (${this.cfg.requestTimeoutSec}s) en attendant ${this.cfg.baseUrl}`
            : `Réseau : ${(err as Error).message} (${this.cfg.baseUrl})`,
          undefined,
          true,
        );
        await sleep(backoff(attempt), signal);
        continue;
      }

      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 800);
        const err = new ProviderError(describeHttpError(res.status, text, this.cfg), res.status, RETRYABLE_STATUS.has(res.status));
        if (!err.retryable || attempt === MAX_ATTEMPTS) throw err;
        lastErr = err;
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60_000) : backoff(attempt), signal);
        continue;
      }

      let json: { choices?: RawChoice[]; usage?: RawUsage; error?: { message?: string } };
      try {
        json = (await res.json()) as typeof json;
      } catch (err) {
        lastErr = new ProviderError(`Réponse illisible : ${(err as Error).message}`, res.status, true);
        await sleep(backoff(attempt), signal);
        continue;
      }
      if (json.error) {
        lastErr = new ProviderError(`Erreur fournisseur : ${json.error.message ?? JSON.stringify(json.error)}`, res.status, true);
        await sleep(backoff(attempt), signal);
        continue;
      }
      const choice = json.choices?.[0];
      if (!choice?.message) {
        lastErr = new ProviderError('Réponse sans message (choices vide)', res.status, true);
        await sleep(backoff(attempt), signal);
        continue;
      }
      return this.normalize(choice, json.usage);
    }
    throw lastErr instanceof Error ? lastErr : new ProviderError('Échec après plusieurs tentatives');
  }

  private normalize(choice: RawChoice, raw?: RawUsage): Completion {
    const m = choice.message!;
    const message: ChatMessage = { role: 'assistant', content: m.content ?? null };
    if (m.reasoning_content) message.reasoning_content = m.reasoning_content;
    if (m.tool_calls?.length) {
      message.tool_calls = m.tool_calls.map((tc, i) => ({
        id: tc.id || `call_${Date.now().toString(36)}_${i}`,
        type: 'function',
        function: {
          name: tc.function?.name ?? 'unknown',
          arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
        },
      }));
    }
    const promptTokens = raw?.prompt_tokens ?? 0;
    const completionTokens = raw?.completion_tokens ?? 0;
    const cachedTokens = raw?.prompt_cache_hit_tokens ?? raw?.prompt_tokens_details?.cached_tokens ?? 0;
    const costUsd = typeof raw?.cost === 'number' ? raw.cost : estimateCost(this.pricing(), promptTokens, cachedTokens, completionTokens);
    return {
      message,
      usage: { promptTokens, completionTokens, cachedTokens, costUsd },
      finishReason: choice.finish_reason ?? 'stop',
    };
  }
}

function backoff(attempt: number): number {
  const base = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return base / 2 + Math.random() * (base / 2);
}

function describeHttpError(status: number, body: string, cfg: ProviderConfig): string {
  const where = `${cfg.name} (${cfg.baseUrl})`;
  if (status === 401 || status === 403) {
    return `Authentification refusée par ${where} [${status}]. Vérifie la clé API${cfg.apiKeyEnv ? ` (variable ${cfg.apiKeyEnv})` : ''}. ${body}`;
  }
  if (status === 402) return `Solde insuffisant chez ${where} [402]. Recharge le compte ou change de fournisseur. ${body}`;
  if (status === 404) return `Point d'accès ou modèle introuvable chez ${where} [404] — vérifie baseUrl et model. ${body}`;
  if (status === 429) return `Limite de débit atteinte chez ${where} [429]. ${body}`;
  return `Erreur HTTP ${status} de ${where} : ${body}`;
}
