import fs from 'node:fs';
import type { ShellInfo } from './shell.js';
import type { TaskMode } from './tools.js';
import type { Workspace } from './workspace.js';

export function systemPrompt(opts: { mode: TaskMode; shell: ShellInfo; workspace: string }): string {
  const os = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const shellNote =
    opts.shell.kind === 'bash' || opts.shell.kind === 'sh'
      ? `Commands run in ${opts.shell.kind} (POSIX syntax${os === 'Windows' ? ', Git Bash on Windows: use forward slashes' : ''}).`
      : `Commands run in ${opts.shell.kind === 'powershell' ? 'Windows PowerShell 5.1' : 'cmd.exe'}: use that syntax.`;

  const common = `You are a senior software engineer working as the EXECUTOR inside "maestro".
The orchestrator wrote the task brief below and will review your work: the diff, the verification command result and your final summary.

Environment
- Workspace root: ${opts.workspace} (${os}). All paths you pass to tools are relative to this root; you cannot access anything outside it.
- ${shellNote} Commands are non-interactive (no stdin): always pass flags like --yes / -y, never start watchers, dev servers or REPLs unless they exit by themselves.
- Secret files (.env, keys) are hidden from you on purpose.

How to work
1. Understand before acting: explore with list_dir / find_files / search, and read the relevant files. Read a file before editing it.
2. Follow the brief exactly. Do not expand the scope, do not refactor unrelated code, do not rename things the brief did not ask to rename.
3. Match the existing code style, conventions, libraries and file layout. Prefer small precise edit_file changes over rewriting whole files.
4. Verify your own work when possible (build, type-check, tests, or running the code) and fix what fails. If the brief names a verification command, make it pass.
5. Never commit, push, publish, or delete work you did not create. Never invent results: if something could not be verified, say so.
6. If the brief is ambiguous or impossible, make the most reasonable minimal choice and report it, or call finish with status "blocked" and explain precisely what is missing.
7. Be efficient: batch independent reads, avoid re-reading files you already have, stop as soon as the task is done.

Finishing
Call the finish tool exactly once. Its summary is what the orchestrator reads first, so make it short and factual:
- What changed (file → what/why), one line each.
- How you verified it (command → result).
- Open points: assumptions, anything skipped, risky spots worth reviewing.
Write the summary in the same language as the brief.`;

  if (opts.mode === 'readonly') {
    return `${common}

READ-ONLY MODE: you can only explore and read (no edits, no commands). Your deliverable is the summary itself: answer the brief precisely, cite file paths and line numbers (path:line) as evidence, and keep it as short as the question allows.`;
  }
  return common;
}

export function buildBrief(opts: {
  task: string;
  verify?: string;
  contextFiles: string[];
  ws: Workspace;
  maxContextChars?: number;
}): string {
  const parts = [`# Task brief\n\n${opts.task.trim()}`];
  if (opts.verify) {
    parts.push(
      `# Acceptance check\n\nWhen you call finish, maestro will automatically run:\n\n    ${opts.verify}\n\nin the workspace root. The task only counts as done if it exits with code 0, so avoid redundant runs.`,
    );
  }
  if (opts.contextFiles.length) {
    const budget = opts.maxContextChars ?? 120_000;
    let used = 0;
    const blocks: string[] = [];
    for (const p of opts.contextFiles) {
      try {
        const { abs, rel } = opts.ws.resolve(p, 'read');
        const text = fs.readFileSync(abs, 'utf8');
        if (used + text.length > budget) {
          blocks.push(`## ${rel}\n(not preloaded: context budget exceeded — read it with read_file)`);
          continue;
        }
        used += text.length;
        blocks.push(`## ${rel}\n\`\`\`\n${text}\n\`\`\``);
      } catch (err) {
        blocks.push(`## ${p}\n(could not preload: ${(err as Error).message})`);
      }
    }
    parts.push(`# Preloaded context files (already read for you — do not read them again unless they change)\n\n${blocks.join('\n\n')}`);
  }
  return parts.join('\n\n');
}

export function verifyFailedMessage(command: string, exitCode: number | null, output: string, attempt: number, max: number): string {
  return `The acceptance check failed (attempt ${attempt}/${max}).

    $ ${command}
    exit code: ${exitCode ?? 'n/a (timeout or crash)'}

Output (tail):
\`\`\`
${output}
\`\`\`

Diagnose the root cause, fix it (do not weaken or delete the check or the tests unless the brief explicitly allows it), then call finish so Maestro can rerun the check.`;
}

/** Consignes reçues pendant le travail, insérées avant le prochain appel au modèle. */
export function steerMessage(messages: Array<{ text: string; actor: string }>): string {
  const from = messages.some((m) => m.actor === 'mcp') ? 'the orchestrator' : 'the user';
  return `New instruction from ${from}, received while you were working. It takes priority over your previous plan:\n\n${messages.map((m) => m.text.trim()).join('\n\n')}`;
}
