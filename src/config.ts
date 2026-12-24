import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isReasoningChoice, REASONING_CHOICES, type ReasoningChoice } from './freebuff/reasoning.js';

/** Prix en USD par million de tokens. */
export interface Pricing {
  inputMiss: number;
  inputHit: number;
  output: number;
  /** Applique la règle heures creuses de DeepSeek (-50 % hors heures de pointe). */
  deepseekOffPeak?: boolean;
}

export interface ProviderConfig {
  name: string;
  baseUrl: string;
  apiKey?: string;
  /** Variable d'environnement d'où la clé a été (ou aurait dû être) lue. */
  apiKeyEnv?: string;
  model: string;
  headers: Record<string, string>;
  /** Champs ajoutés tels quels au corps de chaque requête (ex. thinking, reasoning_effort). */
  extraBody: Record<string, unknown>;
  pricing: Record<string, Pricing>;
  requestTimeoutSec: number;
  maxOutputTokens?: number;
}

export interface Limits {
  maxSteps: number;
  taskTimeoutSec: number;
  commandTimeoutSec: number;
  verifyTimeoutSec: number;
  autoFixAttempts: number;
  maxConcurrent: number;
  /** Au-delà, les plus anciens résultats d'outils sont élidés de l'historique du worker. */
  contextCharBudget: number;
}

/** Réglages du worker Freebuff (binaire officiel piloté dans un pseudo-terminal). */
export interface FreebuffConfig {
  workers?: number;
  /** Dossier de Freebuff (~/.config/manicode) : binaire, settings.json, credentials.json, conversations. */
  home: string;
  /** Binaire à lancer à la place de <home>/freebuff(.exe) (tests, installation atypique). */
  bin?: string;
  /** Arguments placés avant ceux de maestro (ex. chemin d'un script quand bin = node). */
  binArgs: string[];
  /** Modèle Freebuff imposé (id, ex. "deepseek/deepseek-v4-flash") ; absent = celui choisi dans Freebuff. */
  model?: string;
  /** Niveau de réflexion par défaut : adaptive, auto (le plus poussé du modèle), instant, balanced, high, max, ultra. */
  reasoning: ReasoningChoice;
  turnTimeoutSec: number;
  startupTimeoutSec: number;
  /** Durée d'une session Freebuff (fenêtre d'une heure ouverte au premier message). */
  sessionMinutes: number;
  /**
   * Plafond local de sessions par jour (0 = aucun). Freebuff applique ses propres limites, qui
   * dépendent du compte, du forfait et du modèle : maestro s'arrête sur ses écrans de limite.
   */
  sessionsPerDay: number;
  autoFixAttempts: number;
  /** Versions validées de bout en bout avec maestro ; les autres sont refusées sauf allowUntestedVersion. */
  testedVersions: string[];
  allowUntestedVersion: boolean;
  /** Diagnostic facultatif. En mode normal, aucune copie de l'écran du terminal. */
  debugScreen: boolean;
  /** Recherche d'écritures hors du dossier de travail (mtime) après chaque tour. */
  perimeterScan: boolean;
  perimeterRoots?: string[];
  cols: number;
  rows: number;
}

/** Couches de sécurité optionnelles : chacune suspend la tâche pour relecture. Sans couche, l'alerte est seulement notée. */
export const SECURITY_LAYERS = ['outside', 'commands', 'config', 'tests', 'secrets'] as const;
export type SecurityLayer = (typeof SECURITY_LAYERS)[number];

export interface MaestroConfig {
  home: string;
  configFile: string;
  configFileFound: boolean;
  /** Worker par défaut de delegate : "freebuff" ou un fournisseur d'API (deepseek, openrouter…). */
  defaultProvider: string;
  freebuff: FreebuffConfig;
  provider: ProviderConfig;
  limits: Limits;
  /** openOnFirstTask : ouvre le tableau de bord dans le navigateur à la première délégation d'une session Claude, s'il n'est pas déjà ouvert. */
  dashboard: { enabled: boolean; port: number; openOnFirstTask?: boolean };
  shell?: string;
  /** Motifs (regex) de commandes interdites en plus de la politique par défaut. */
  blockedCommands: string[];
  /** Couches qui suspendent la tâche (vide par défaut : tout est autorisé, les alertes restent notées). */
  securityLayers: SecurityLayer[];
}

interface Preset {
  baseUrl: string;
  apiKeyEnv?: string;
  model: string;
  headers?: Record<string, string>;
  pricing?: Record<string, Pricing>;
}

// Tarifs DeepSeek (plein tarif / heures de pointe, déc. 2026) — moitié prix en heures creuses.
const DEEPSEEK_PRICING: Record<string, Pricing> = {
  'deepseek-flash': { inputMiss: 0.3, inputHit: 0.006, output: 1.2, deepseekOffPeak: true },
  'deepseek-v4-flash': { inputMiss: 0.3, inputHit: 0.006, output: 1.2, deepseekOffPeak: true },
  'deepseek-v4-pro': { inputMiss: 1.32, inputHit: 0.044, output: 3.96, deepseekOffPeak: true },
  'deepseek-chat': { inputMiss: 0.3, inputHit: 0.006, output: 1.2, deepseekOffPeak: true },
  'deepseek-reasoner': { inputMiss: 0.3, inputHit: 0.006, output: 1.2, deepseekOffPeak: true },
};

export const PRESETS: Record<string, Preset> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: 'deepseek-flash',
    pricing: DEEPSEEK_PRICING,
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    // Gratuit ET compatible appels d'outils (vérifié via /api/v1/models, déc. 2026).
    model: 'z-ai/glm-5.3:free',
    headers: { 'X-Title': 'maestro', 'HTTP-Referer': 'https://github.com/maestro-orchestrator' },
  },
  ollama: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3-coder' },
  lmstudio: { baseUrl: 'http://localhost:1234/v1', model: 'local-model' },
  custom: { baseUrl: 'http://localhost:8000/v1', apiKeyEnv: 'MAESTRO_API_KEY', model: 'default' },
};

/** Fournisseurs acceptés par delegate (paramètre provider). */
export const PROVIDER_CHOICES = ['freebuff', 'deepseek', 'openrouter', 'ollama', 'lmstudio', 'custom'] as const;

export const FREEBUFF_TESTED_VERSIONS = ['0.2.39'];

const DEFAULT_FREEBUFF: Omit<FreebuffConfig, 'home'> = {
  binArgs: [],
  turnTimeoutSec: 900,
  startupTimeoutSec: 90,
  reasoning: 'adaptive',
  sessionMinutes: 60,
  sessionsPerDay: 0,
  autoFixAttempts: 3,
  testedVersions: FREEBUFF_TESTED_VERSIONS,
  allowUntestedVersion: false,
  debugScreen: false,
  perimeterScan: true,
  cols: 120,
  rows: 40,
};

const DEFAULT_LIMITS: Limits = {
  maxSteps: 60,
  taskTimeoutSec: 1800,
  commandTimeoutSec: 180,
  verifyTimeoutSec: 600,
  autoFixAttempts: 2,
  maxConcurrent: 3,
  contextCharBudget: 360_000,
};

interface FileConfig {
  defaultProvider?: string;
  freebuff?: Partial<FreebuffConfig>;
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  pricing?: Record<string, Pricing>;
  requestTimeoutSec?: number;
  maxOutputTokens?: number;
  limits?: Partial<Limits>;
  dashboard?: { enabled?: boolean; port?: number; openOnFirstTask?: boolean };
  shell?: string;
  blockedCommands?: string[];
  securityLayers?: unknown;
}

/** « all », « none » ou une liste. Une couche inconnue est refusée : une faute de frappe ne doit pas désactiver un contrôle. */
export function parseSecurityLayers(raw: unknown): SecurityLayer[] {
  if (raw === undefined || raw === null) return [];
  const list: unknown = typeof raw === 'string' ? raw.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean) : raw;
  if (!Array.isArray(list)) throw new Error('Config invalide : "securityLayers" doit être une liste.');
  if (list.length === 1 && list[0] === 'all') return [...SECURITY_LAYERS];
  if (list.length === 1 && list[0] === 'none') return [];
  for (const v of list) {
    if (!(SECURITY_LAYERS as readonly unknown[]).includes(v)) {
      throw new Error(`Couche de sécurité inconnue : "${String(v)}" (attendu : all, none ou ${SECURITY_LAYERS.join(', ')}).`);
    }
  }
  return [...new Set(list as SecurityLayer[])];
}

function envInt(name: string): number | undefined {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function envBool(name: string): boolean | undefined {
  const v = process.env[name]?.trim().toLowerCase();
  if (!v) return undefined;
  return !['0', 'false', 'no', 'off'].includes(v);
}

export function defaultHome(): string {
  return process.env.MAESTRO_HOME?.trim() || path.join(os.homedir(), '.maestro');
}

export function loadConfig(): MaestroConfig {
  const home = defaultHome();
  const configFile = path.join(home, 'config.json');
  let file: FileConfig = {};
  let configFileFound = false;
  if (fs.existsSync(configFile)) {
    try {
      file = JSON.parse(fs.readFileSync(configFile, 'utf8')) as FileConfig;
      configFileFound = true;
    } catch (err) {
      throw new Error(`Config invalide (${configFile}) : ${(err as Error).message}`);
    }
  }

  const providerName = (process.env.MAESTRO_PROVIDER?.trim() || file.provider || 'deepseek').toLowerCase();
  const preset = PRESETS[providerName] ?? PRESETS.custom!;
  const apiKeyEnv = file.apiKeyEnv ?? preset.apiKeyEnv;
  const apiKey =
    process.env.MAESTRO_API_KEY?.trim() ||
    file.apiKey?.trim() ||
    (apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined) ||
    undefined;

  const extraBody: Record<string, unknown> = { ...(file.extraBody ?? {}) };
  const effort = process.env.MAESTRO_REASONING_EFFORT?.trim();
  if (effort) extraBody.reasoning_effort = effort;
  const thinking = process.env.MAESTRO_THINKING?.trim().toLowerCase();
  if (thinking === 'enabled' || thinking === 'disabled') extraBody.thinking = { type: thinking };

  const provider: ProviderConfig = {
    name: providerName,
    baseUrl: (process.env.MAESTRO_BASE_URL?.trim() || file.baseUrl || preset.baseUrl).replace(/\/+$/, ''),
    apiKey,
    apiKeyEnv,
    model: process.env.MAESTRO_MODEL?.trim() || file.model || preset.model,
    headers: { ...(preset.headers ?? {}), ...(file.headers ?? {}) },
    extraBody,
    pricing: { ...(preset.pricing ?? {}), ...(file.pricing ?? {}) },
    requestTimeoutSec: envInt('MAESTRO_REQUEST_TIMEOUT') ?? file.requestTimeoutSec ?? 300,
    maxOutputTokens: envInt('MAESTRO_MAX_OUTPUT_TOKENS') ?? file.maxOutputTokens,
  };

  const fbFile = file.freebuff ?? {};
  const binArgsEnv = process.env.MAESTRO_FREEBUFF_BIN_ARGS?.trim();
  const freebuff: FreebuffConfig = {
    ...DEFAULT_FREEBUFF,
    ...fbFile,
    workers: Number(process.env.MAESTRO_FREEBUFF_WORKERS?.trim() || (fbFile.workers ?? 2)),
    home: process.env.MAESTRO_FREEBUFF_HOME?.trim() || fbFile.home || path.join(os.homedir(), '.config', 'manicode'),
    bin: process.env.MAESTRO_FREEBUFF_BIN?.trim() || fbFile.bin,
    binArgs: binArgsEnv ? (JSON.parse(binArgsEnv) as string[]) : (fbFile.binArgs ?? []),
    model: process.env.MAESTRO_FREEBUFF_MODEL?.trim() || fbFile.model,
    testedVersions: [...new Set([...FREEBUFF_TESTED_VERSIONS, ...(fbFile.testedVersions ?? [])])],
  };
  if (!Number.isInteger(freebuff.workers) || freebuff.workers! < 1 || freebuff.workers! > 4) {
    throw new Error('freebuff.workers doit être un entier de 1 à 4.');
  }
  freebuff.reasoning = (process.env.MAESTRO_FREEBUFF_REASONING?.trim().toLowerCase() || freebuff.reasoning) as ReasoningChoice;
  if (!isReasoningChoice(freebuff.reasoning)) {
    throw new Error(`Niveau de réflexion Freebuff inconnu : "${freebuff.reasoning}" (attendu : ${REASONING_CHOICES.join(', ')})`);
  }
  freebuff.turnTimeoutSec = envInt('MAESTRO_FREEBUFF_TURN_TIMEOUT') ?? freebuff.turnTimeoutSec;
  freebuff.sessionsPerDay = envInt('MAESTRO_FREEBUFF_SESSIONS_PER_DAY') ?? freebuff.sessionsPerDay;
  freebuff.sessionMinutes = envInt('MAESTRO_FREEBUFF_SESSION_MINUTES') ?? freebuff.sessionMinutes;
  freebuff.allowUntestedVersion = envBool('MAESTRO_FREEBUFF_ALLOW_UNTESTED') ?? freebuff.allowUntestedVersion;
  freebuff.perimeterScan = envBool('MAESTRO_FREEBUFF_PERIMETER_SCAN') ?? freebuff.perimeterScan;
  freebuff.debugScreen = envBool('MAESTRO_FREEBUFF_DEBUG_SCREEN') ?? (fbFile.debugScreen === true);

  const defaultProvider = (process.env.MAESTRO_DEFAULT_PROVIDER?.trim() || file.defaultProvider || 'freebuff').toLowerCase();
  if (!(PROVIDER_CHOICES as readonly string[]).includes(defaultProvider)) {
    throw new Error(`defaultProvider inconnu : "${defaultProvider}" (attendu : ${PROVIDER_CHOICES.join(', ')})`);
  }

  const limits: Limits = { ...DEFAULT_LIMITS, ...(file.limits ?? {}) };
  limits.maxSteps = envInt('MAESTRO_MAX_STEPS') ?? limits.maxSteps;
  limits.taskTimeoutSec = envInt('MAESTRO_TASK_TIMEOUT') ?? limits.taskTimeoutSec;
  limits.autoFixAttempts = envInt('MAESTRO_AUTOFIX') ?? limits.autoFixAttempts;
  limits.maxConcurrent = envInt('MAESTRO_MAX_CONCURRENT') ?? limits.maxConcurrent;

  return {
    home,
    configFile,
    configFileFound,
    defaultProvider,
    freebuff,
    provider,
    limits,
    dashboard: {
      enabled: envBool('MAESTRO_DASHBOARD') ?? file.dashboard?.enabled ?? true,
      port: envInt('MAESTRO_DASHBOARD_PORT') ?? file.dashboard?.port ?? 4317,
      openOnFirstTask: envBool('MAESTRO_DASHBOARD_OPEN') ?? file.dashboard?.openOnFirstTask ?? true,
    },
    shell: process.env.MAESTRO_SHELL?.trim() || file.shell,
    blockedCommands: file.blockedCommands ?? [],
    securityLayers: parseSecurityLayers(process.env.MAESTRO_SECURITY?.trim() || file.securityLayers),
  };
}

/**
 * Configuration d'API pour un fournisseur nommé explicitement par une tâche (provider: "deepseek"…).
 * Si c'est celui de la config, on la reprend telle quelle ; sinon on part du préréglage
 * et de sa variable de clé. Jamais de bascule automatique d'un fournisseur à l'autre.
 */
export function providerFor(cfg: MaestroConfig, name: string): ProviderConfig {
  const n = name.toLowerCase();
  if (n === cfg.provider.name) return cfg.provider;
  const preset = PRESETS[n];
  if (!preset) throw new Error(`Fournisseur inconnu : ${name}`);
  return {
    name: n,
    baseUrl: preset.baseUrl,
    apiKey: preset.apiKeyEnv ? process.env[preset.apiKeyEnv]?.trim() || undefined : undefined,
    apiKeyEnv: preset.apiKeyEnv,
    model: preset.model,
    headers: { ...(preset.headers ?? {}) },
    extraBody: {},
    pricing: { ...(preset.pricing ?? {}) },
    requestTimeoutSec: cfg.provider.requestTimeoutSec,
    maxOutputTokens: cfg.provider.maxOutputTokens,
  };
}

/** Modèle de fichier de config écrit par `maestro init`. */
export function configTemplate(): string {
  return `${JSON.stringify(
    {
      defaultProvider: 'freebuff',
      freebuff: {
        workers: 2,
        model: null,
        turnTimeoutSec: DEFAULT_FREEBUFF.turnTimeoutSec,
        sessionMinutes: DEFAULT_FREEBUFF.sessionMinutes,
        reasoning: DEFAULT_FREEBUFF.reasoning,
        sessionsPerDay: DEFAULT_FREEBUFF.sessionsPerDay,
        autoFixAttempts: DEFAULT_FREEBUFF.autoFixAttempts,
        perimeterScan: true,
        debugScreen: false,
      },
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      extraBody: {},
      limits: {
        maxSteps: DEFAULT_LIMITS.maxSteps,
        taskTimeoutSec: DEFAULT_LIMITS.taskTimeoutSec,
        autoFixAttempts: DEFAULT_LIMITS.autoFixAttempts,
        maxConcurrent: DEFAULT_LIMITS.maxConcurrent,
      },
      dashboard: { enabled: true, port: 4317, openOnFirstTask: true },
      blockedCommands: [],
      securityLayers: [],
    },
    null,
    2,
  )}\n`;
}

export function maskKey(key?: string): string {
  if (!key) return '(absente)';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}
