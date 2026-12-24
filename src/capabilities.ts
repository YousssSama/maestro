import fs from 'node:fs';
import path from 'node:path';
import { type MaestroConfig, PROVIDER_CHOICES, providerFor, SECURITY_LAYERS } from './config.js';
import { readClaudeUsage } from './claudeusage.js';
import { delegationPolicy } from './strategy.js';
import { authStatus } from './freebuff/auth.js';
import { loadOfferedModels } from './freebuff/catalog.js';
import { workers } from './freebuff/pool.js';
import { effortLabel, KNOWN_MODEL_EFFORTS, REASONING_CHOICES } from './freebuff/reasoning.js';
import { binaryName } from './freebuff/resolve.js';
import { ledgerFor } from './freebuff/worker.js';
import { needsApiKey, type TaskManager } from './tasks.js';
import { VERSION } from './version.js';

/** État local uniquement. Aucune requête, ouverture de session ou exécution de binaire. */
export function capabilities(cfg: MaestroConfig, manager?: TaskManager) {
  const fb = cfg.freebuff;
  const session = ledgerFor(cfg).status();
  const pool = workers(cfg);
  const apiProviders = PROVIDER_CHOICES.filter((p) => p !== 'freebuff').map((name) => {
    const p = providerFor(cfg, name);
    return { name, model: p.model, missingKey: needsApiKey(p) };
  });
  const knownModelLevels = Object.fromEntries(
    Object.entries(KNOWN_MODEL_EFFORTS).map(([id, levels]) => [id, levels.map((v) => effortLabel(v, levels))]),
  );
  return {
    version: VERSION,
    defaultProvider: cfg.defaultProvider,
    remoteAvailabilityChecked: false,
    automaticProviderFallback: false,
    modes: ['code', 'readonly'],
    delegation: { ...delegationPolicy(readClaudeUsage(cfg.home)), architectureOptions: [2, 3, 4], reports: ['full', 'compact'], tokenComparison: 'paired-local-trials' },
    // Couches activées = la tâche s'arrête pour relecture. Les autres alertes sont seulement notées.
    security: { default: 'allow-and-log', activeLayers: cfg.securityLayers, availableLayers: SECURITY_LAYERS },
    features: {
      background: true, continuation: true, resume: 'checkpoint-or-local-review', diff: true, revert: 'journal', revertPreview: true, gitWorktree: true,
      changeAudit: 'sha256-bounded', reviewTestChanges: cfg.securityLayers.includes('tests'), verify: 'optional-code-only', writersPerWorkspace: 1, nestedWorkspaceLocks: true, osSandbox: false,
      activity: { cursor: true, maxPage: 500, attribution: ['mcp', 'cli', 'dashboard', 'local', 'worker', 'maestro', 'unknown'] },
      dashboard: {
        replay: 'local-events', synchronizedReplay: true, resume: true, acknowledge: true, preview: true, pause: true, steer: true,
        revert: 'journal-without-force', nextRunSettings: ['reasoning', 'model'],
        // En-tête : profils Freebuff connectés, serveurs API locaux qui répondent, fournisseurs distants avec clé (non vérifiée).
        connectedWorkers: 'freebuff-auth-local-probe-or-key',
        // Suppression : données maestro d'une tâche arrêtée, par l'utilisateur seulement (aucun outil MCP).
        deleteTask: 'user-only-maestro-data', openFiles: 'viewable-types-default-app', openOnFirstTask: cfg.dashboard.openOnFirstTask !== false,
      },
      // Pilotage d'une tâche active : rien n'interrompt un tour Freebuff déjà envoyé, seule l'annulation l'arrête.
      control: { pause: 'before-next-worker-message', steer: { freebuff: 'next-turn', api: 'next-model-call' }, settingsChange: 'next-run', midTurnInterrupt: false, reassign: false },
      batch: { maxTasks: 64, dependencies: true, verificationPerTask: true },
      nestedDelegation: false, tokenStreaming: false,
    },
    freebuff: {
      binaryFilePresent: fb.bin && !path.isAbsolute(fb.bin) ? null : fs.existsSync(fb.bin || path.join(fb.home, binaryName())),
      credentialsFilePresent: authStatus(fb.home).ok,
      configuredModel: fb.model ?? null,
      // Freebuff lie chaque session d'une heure au modèle de son ouverture.
      modelSwitch: 'at-session-start',
      offeredModels: loadOfferedModels(cfg.home),
      reasoning: { default: fb.reasoning, choices: REASONING_CHOICES, auto: 'highest-known', knownModelLevels },
      maxConcurrent: pool.filter((w) => w.auth).length,
      configuredWorkers: pool.length,
      workers: pool.map(({ taskId, ...status }) => status),
      busy: pool.some((w) => w.busy),
      localSession: {
        minutes: session.minutes, remainingSeconds: Math.floor(session.remainingMs / 1000),
        usedToday: session.usedToday, dailyLimit: session.perDay || null,
        limitReached: !session.active && session.perDay > 0 && session.usedToday >= session.perDay,
      },
      turnTimeoutSeconds: fb.turnTimeoutSec, autoFixAttempts: fb.autoFixAttempts,
      readonly: 'filtered-temporary-copy', commandChecks: 'after-turn',
      perimeterScan: fb.perimeterScan, debugScreen: fb.debugScreen,
    },
    api: {
      providers: apiProviders, maxConcurrentPerProcess: cfg.limits.maxConcurrent,
      freeSlotsThisProcess: manager?.availableApiSlots ?? null,
      maxSteps: cfg.limits.maxSteps, autoFixAttempts: cfg.limits.autoFixAttempts,
      readonly: 'read-tools-only', commandChecks: 'before-run',
    },
  };
}
