import fs from 'node:fs';
import path from 'node:path';
import { type MaestroConfig, PROVIDER_CHOICES, providerFor } from './config.js';
import { authStatus } from './freebuff/auth.js';
import { readHolder } from './freebuff/lock.js';
import { processAlive } from './freebuff/pty.js';
import { effortLabel, KNOWN_MODEL_EFFORTS, REASONING_CHOICES } from './freebuff/reasoning.js';
import { binaryName } from './freebuff/resolve.js';
import { ledgerFor } from './freebuff/worker.js';
import { needsApiKey, type TaskManager } from './tasks.js';
import { VERSION } from './version.js';

/** État local uniquement. Aucune requête, ouverture de session ou exécution de binaire. */
export function capabilities(cfg: MaestroConfig, manager?: TaskManager) {
  const fb = cfg.freebuff;
  const session = ledgerFor(cfg).status();
  const holder = readHolder(path.join(cfg.home, 'locks', 'freebuff.lock'));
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
    features: {
      background: true, continuation: true, diff: true, revert: 'journal', gitWorktree: true,
      verify: 'optional-code-only', writersPerWorkspace: 1, osSandbox: false,
      nestedDelegation: false, tokenStreaming: false,
    },
    freebuff: {
      binaryFilePresent: fb.bin && !path.isAbsolute(fb.bin) ? null : fs.existsSync(fb.bin || path.join(fb.home, binaryName())),
      credentialsFilePresent: authStatus(fb.home).ok,
      configuredModel: fb.model ?? null,
      reasoning: { default: fb.reasoning, choices: REASONING_CHOICES, auto: 'highest-known', knownModelLevels },
      maxConcurrent: 1,
      busy: Boolean(holder && processAlive(holder.pid)),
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
