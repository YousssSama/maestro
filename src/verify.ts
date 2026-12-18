import { redactSecrets } from './redact.js';
import { clipOutput, runShell, type ShellInfo } from './shell.js';
import type { VerifyResult } from './store.js';

export interface VerifyRun {
  result: VerifyResult;
  /** Sortie complète (bornée), pour renvoyer l'échec au worker. */
  output: string;
  cancelled: boolean;
}

/** Exécute la commande d'acceptation dans le dossier de travail (code 0 = succès). */
export async function runVerification(o: {
  command: string;
  cwd: string;
  timeoutSec: number;
  signal: AbortSignal;
  shell: ShellInfo;
  attempt: number;
}): Promise<VerifyRun> {
  const r = await runShell(o.command, { cwd: o.cwd, timeoutMs: o.timeoutSec * 1000, signal: o.signal, shell: o.shell });
  const output = redactSecrets(r.output.trim());
  const passed = r.exitCode === 0 && !r.timedOut && !r.cancelled;
  return {
    result: {
      command: o.command,
      exitCode: r.exitCode,
      passed,
      timedOut: r.timedOut,
      attempt: o.attempt,
      durationMs: r.durationMs,
      outputTail: clipOutput(output, 6000),
    },
    output: clipOutput(output, 8000),
    cancelled: r.cancelled || o.signal.aborted,
  };
}
