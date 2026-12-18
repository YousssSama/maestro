#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBatch, readBatch } from './batch.js';
import { measure } from './measure.js';
import { capabilities } from './capabilities.js';
import { configTemplate, loadConfig, maskKey, type MaestroConfig } from './config.js';
import { startDashboard } from './dashboard.js';
import { authStatus } from './freebuff/auth.js';
import { saveOfferedModels } from './freebuff/catalog.js';
import { describeLedger } from './freebuff/ledger.js';
import { spawnSync } from 'node:child_process';
import { profile, workers } from './freebuff/pool.js';
import { acquireFreebuff } from './freebuff/lock.js';
import { loadPty } from './freebuff/pty.js';
import { FreebuffUnavailable, resolveFreebuff, whereLauncher } from './freebuff/resolve.js';
import { FreebuffBlocked, FreebuffSession, freebuffEnv } from './freebuff/session.js';
import { ledgerFor } from './freebuff/worker.js';
import { runMcpServer } from './mcp.js';
import { ChatClient } from './provider.js';
import { fmtCost, formatList, formatReport } from './report.js';
import { detectShell } from './shell.js';
import { ACTIVE_STATUSES, type StoredEvent, TaskStore } from './store.js';
import { TaskInputError, TaskManager } from './tasks.js';
import { VERSION } from './version.js';

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c('2');
const bold = c('1');
const green = c('32');
const red = c('31');
const blue = c('34');
const yellow = c('33');

const HELP = `maestro ${VERSION} — Opus orchestre, Freebuff ou un worker API exécute.

Usage : maestro <commande> [options]

Commandes principales
  mcp                         Démarre le serveur MCP (stdio) — utilisé par Claude Code
  dashboard [--port N]        Ouvre le tableau de bord web local (défaut 4317)
  doctor                      Vérifie Freebuff (binaire, version, connexion, PTY) et le worker API
  capabilities                Capacités locales et limites en JSON, sans session distante
  batch <lot.json>            Exécuter un graphe de tâches et afficher le bilan JSON
  batch-status <id>           Consulter un lot sans le relancer
  resume <id>                 Reprendre au dernier point enregistré
  measure <nom> direct|delegated start|stop    Comparer les compteurs Claude
  status                      Workers, sessions et tâches récentes
  freebuff login <n>          Connexion interactive du profil n
  freebuff unblock <n>        Remettre un profil en service après intervention
  freebuff status             État Freebuff : version, connexion, file d'attente, sessions du jour
  freebuff models             Modèles proposés par Freebuff (menu /model, sans sélection ni tour)
  init                        Crée ~/.maestro/config.json (modèle commenté dans le README)
  install-skill               Installe le skill Claude Code "maestro" dans ~/.claude/skills

Tâches (sans passer par Claude)
  run "<brief>" [options]     Délègue une tâche et suit son exécution dans le terminal
      -w, --workspace <dir>   Dossier de travail (défaut : dossier courant)
      --verify "<cmd>"        Commande de vérification (code 0 = succès)
      --readonly              Exploration / analyse seulement
      --provider <nom>        freebuff (défaut) | deepseek | openrouter | ollama | lmstudio | custom
      --worktree              Travailler dans un worktree git jetable
      --turn-timeout <s>      Freebuff : délai max par tour
      --alternatives <n>      Comparer 2 à 4 architectures en lecture seule
      --reasoning <niveau>    Freebuff : adaptive (défaut) | auto (maximum) | instant | balanced | high | max | ultra
      --model <id>            Modèle (Freebuff : fournisseur/modèle ; API : défaut de la config)
      --max-steps <n>         Budget d'étapes (worker API)
      --context <f1,f2>       Chemins à lire pour Freebuff, contenu accessible transmis en API
  tasks [--limit N]           Liste les tâches
  events <id> [--after curseur] [--limit N]   Lire le journal en JSON
  show <id>                   Rapport d'une tâche (id complet ou derniers caractères)
  diff <id> [chemin]          Diff des modifications d'une tâche
  continue <id> "<message>"   Relance le worker avec des consignes [--reasoning <niveau>] [--model <id>] [--reviewed]
                              Tâche en cours : consigne transmise au prochain tour, sans relance
  pause <id>                  Met une tâche en pause avant le prochain envoi au worker
  revert <id> [--dry-run] [--force]       Annule les modifications d'une tâche
  cancel <id>                 Annule une tâche en cours
  delete <id> --yes           Supprime une tâche arrêtée et tout ce que maestro en garde (les fichiers du dossier restent)

Configuration : MAESTRO_DEFAULT_PROVIDER (freebuff par défaut), MAESTRO_FREEBUFF_MODEL,
MAESTRO_FREEBUFF_REASONING, MAESTRO_FREEBUFF_TURN_TIMEOUT ; worker API : MAESTRO_PROVIDER (deepseek|openrouter|ollama|lmstudio|custom),
MAESTRO_MODEL, MAESTRO_BASE_URL, DEEPSEEK_API_KEY / OPENROUTER_API_KEY / MAESTRO_API_KEY ;
ou le fichier ~/.maestro/config.json.`;

interface Parsed {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const short: Record<string, string> = { w: 'workspace', h: 'help', v: 'version' };
  const booleans = new Set(['readonly', 'force', 'help', 'version', 'no-dashboard', 'worktree', 'dry-run', 'reviewed', 'yes']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--?([\w-]+)(?:=(.*))?$/.exec(a);
    if (!m || /^-\d/.test(a)) {
      positional.push(a);
      continue;
    }
    const name = (a.startsWith('--') ? m[1]! : short[m[1]!] ?? m[1]!) as string;
    if (m[2] !== undefined) flags[name] = m[2];
    else if (booleans.has(name)) flags[name] = true;
    else if (i + 1 < argv.length) flags[name] = argv[++i]!;
    else flags[name] = true;
  }
  return { positional, flags };
}

function flagStr(p: Parsed, name: string): string | undefined {
  const v = p.flags[name];
  return typeof v === 'string' ? v : undefined;
}

function flagInt(p: Parsed, name: string): number | undefined {
  const v = flagStr(p, name);
  return v === undefined ? undefined : Number.parseInt(v, 10);
}

function printEvent(e: StoredEvent): void {
  const a = (e.args ?? {}) as Record<string, unknown>;
  switch (e.type) {
    case 'step':
      process.stdout.write(dim(`  · étape ${e.step}\n`));
      break;
    case 'tool_call': {
      if (e.name === 'finish') break;
      const where = e.name === 'search' && a.path && a.path !== '.' ? ` (${String(a.path)})` : '';
      const main = `${String(a.command ?? a.query ?? a.pattern ?? a.path ?? '')}${where}`.replace(/\s+/g, ' ');
      process.stdout.write(`  ${blue('›')} ${bold(String(e.name))} ${dim(main.length > 120 ? `${main.slice(0, 117)}…` : main)}\n`);
      break;
    }
    case 'tool_result':
      if (e.ok === false) process.stdout.write(`    ${red('✕')} ${dim(String(e.preview).split('\n')[0]!.slice(0, 160))}\n`);
      break;
    case 'assistant': {
      const text = String(e.text).trim().split('\n')[0]!.slice(0, 160);
      if (text) process.stdout.write(`  ${yellow('✎')} ${text}\n`);
      break;
    }
    case 'verify_start':
      process.stdout.write(`  ${blue('▶')} vérification : ${e.command} (tentative ${e.attempt})\n`);
      break;
    case 'verify_end':
      process.stdout.write(`    ${e.passed ? green('✓ vérification OK') : red(`✕ vérification en échec (code ${e.exitCode})`)}\n`);
      break;
    case 'notice':
    case 'freebuff':
      process.stdout.write(dim(`  i ${e.message}\n`));
      break;
    case 'warning':
      process.stdout.write(`  ${yellow('⚠')} ${e.message}\n`);
      break;
    case 'turn_start':
      process.stdout.write(`  ${blue('⇢')} tour ${e.turn} (${e.kind === 'fix' ? 'correction' : e.kind === 'followup' ? 'suivi' : e.kind === 'steer' ? 'consigne reçue pendant le travail' : 'brief'}) en préparation${e.session ? dim(` · ${String(e.session)}`) : ''}\n`);
      break;
    case 'control': {
      const text = e.action === 'pause' ? 'pause demandée (avant le prochain envoi au worker)'
        : e.action === 'message' ? 'consigne en attente du prochain tour'
        : e.action === 'delivered' ? 'consigne ajoutée au prochain message du worker'
        : e.request === 'pause' ? 'pause sans effet : la tâche s’est arrêtée avant'
        : 'consigne non transmise : la tâche s’est arrêtée avant (relance avec maestro continue)';
      process.stdout.write(`  ${e.action === 'dropped' ? yellow('⚠') : blue('✉')} ${text}\n`);
      break;
    }
    case 'turn_end':
      process.stdout.write(`  ${e.status === 'completed' ? green('⇠') : red('⇠')} tour ${e.turn} : ${e.status} en ${Math.round(Number(e.latencyMs) / 100) / 10}s · ${e.steps} étape(s) · ${e.files} fichier(s)\n`);
      break;
    default:
      break;
  }
}

/** Suit une tâche en affichant ses événements jusqu'à la fin. */
async function follow(manager: TaskManager, store: TaskStore, id: string): Promise<number> {
  let cursor = '0';
  let warned = false;
  const flush = () => {
    try {
      for (;;) {
        const page = store.activity(id, cursor, 200);
        if (page.incomplete && !warned) {
          process.stderr.write('Journal incomplet. Vérifie le rapport et les fichiers.\n');
          warned = true;
        }
        for (const e of page.events) printEvent(e);
        cursor = page.cursor;
        if (!page.more) break;
      }
    } catch {
      if (!warned) process.stderr.write('Lecture du journal interrompue. Vérifie maestro events.\n');
      warned = true;
    }
  };
  const onSigint = () => {
    process.stdout.write(yellow('\nAnnulation demandée…\n'));
    manager.cancel(id);
  };
  process.once('SIGINT', onSigint);
  const timer = setInterval(flush, 400);
  const final = await manager.wait(id, 24 * 3600 * 1000);
  clearInterval(timer);
  flush();
  process.off('SIGINT', onSigint);
  process.stdout.write(`\n${formatReport(final)}\n`);
  if (final.status === 'cancelled') return 3;
  if (final.status === 'blocked' || final.status === 'interrupted' || final.status === 'paused' || final.reviewRequired) return 2;
  return final.status === 'done' ? 0 : 1;
}

async function doctor(cfg: MaestroConfig): Promise<number> {
  const ok = (s: string) => `${green('✓')} ${s}`;
  const ko = (s: string) => `${red('✕')} ${s}`;
  const lines: string[] = [];
  let failed = false;
  lines.push(bold(`maestro ${VERSION} — diagnostic`));
  lines.push(`  Node ${process.version} · ${process.platform}/${process.arch}`);
  lines.push(`  Dossier maestro : ${cfg.home}`);
  lines.push(`  Fichier de config : ${cfg.configFileFound ? cfg.configFile : `${dim('(aucun — valeurs par défaut + variables d\'environnement)')}`}`);
  lines.push(`  Worker par défaut : ${bold(cfg.defaultProvider)}`);
  const fbOk = freebuffReport(cfg, lines, ok, ko);
  if (cfg.defaultProvider === 'freebuff' && !fbOk) failed = true;
  lines.push('', bold('Worker API (explicite : provider "deepseek"…)'));
  lines.push(`  Fournisseur : ${cfg.provider.name} · ${cfg.provider.baseUrl}`);
  lines.push(`  Modèle : ${cfg.provider.model}`);
  if (cfg.provider.apiKey) lines.push(`  ${ok(`Clé API : ${maskKey(cfg.provider.apiKey)}`)}`);
  else if (cfg.provider.apiKeyEnv) {
    lines.push(`  ${ko(`Clé API absente : définis ${cfg.provider.apiKeyEnv}`)}`);
  } else lines.push(`  Clé API : non requise (serveur local)`);
  const shell = detectShell(cfg.shell);
  lines.push(`  Shell des commandes : ${shell.kind} (${shell.path})`);
  if (Object.keys(cfg.provider.extraBody).length) lines.push(`  Paramètres additionnels : ${JSON.stringify(cfg.provider.extraBody)}`);
  process.stdout.write(`${lines.join('\n')}\n\n`);

  if (!cfg.provider.apiKey && cfg.provider.apiKeyEnv && !/localhost|127\.0\.0\.1/.test(cfg.provider.baseUrl)) {
    process.stdout.write(`${dim('Test du worker API ignoré (pas de clé).')}\n`);
    return failed || cfg.defaultProvider !== 'freebuff' ? 1 : 0;
  }

  process.stdout.write('Test d\'appel d\'outil auprès du modèle… ');
  const client = new ChatClient(cfg.provider, cfg.provider.model);
  const started = Date.now();
  try {
    const res = await client.complete(
      [
        { role: 'system', content: 'You are a test harness. Always answer by calling the provided tool.' },
        { role: 'user', content: 'Call the ping tool with value "maestro".' },
      ],
      [
        {
          type: 'function',
          function: {
            name: 'ping',
            description: 'Health check',
            parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
          },
        },
      ],
      AbortSignal.timeout(120_000),
    );
    const call = res.message.tool_calls?.[0];
    const ms = Date.now() - started;
    if (call?.function.name === 'ping') {
      process.stdout.write(`${green('OK')} (${ms} ms, ${res.usage.promptTokens + res.usage.completionTokens} tokens, ${fmtCost(res.usage.costUsd)})\n`);
    } else {
      failed = true;
      process.stdout.write(`${yellow('ATTENTION')} : le modèle a répondu sans appeler l'outil — il risque de mal fonctionner comme worker.\n`);
    }
  } catch (err) {
    failed = true;
    process.stdout.write(`${red('ÉCHEC')}\n  ${(err as Error).message}\n`);
  }

  const store = new TaskStore(cfg.home);
  const tasks = store.list();
  const active = tasks.filter((t) => ACTIVE_STATUSES.has(t.status)).length;
  process.stdout.write(`\nTâches enregistrées : ${tasks.length} (${active} active(s)) · coût cumulé ≈${fmtCost(tasks.reduce((s, t) => s + t.usage.costUsd, 0))}\n`);
  return failed ? 1 : 0;
}

/** Diagnostic Freebuff (sans lancer de session). Renvoie true si Freebuff est utilisable. */
function freebuffReport(cfg: MaestroConfig, lines: string[], ok: (s: string) => string, ko: (s: string) => string): boolean {
  lines.push('', bold('Worker Freebuff'));
  let usable = true;
  try {
    const bin = resolveFreebuff(cfg.freebuff);
    lines.push(`  ${ok(`Binaire : ${bin.command} · version ${bin.version}${bin.tested ? ' (validée)' : yellow(' (NON validée — autorisée par la config)')}`)}`);
  } catch (err) {
    usable = false;
    lines.push(`  ${ko((err as Error).message)}`);
    const launcher = whereLauncher();
    if (launcher) lines.push(`  Lanceur npm : ${launcher}`);
  }
  const pool = workers(cfg);
  if (!pool.some((w) => w.auth)) {
    usable = false;
    lines.push('  ' + ko(authStatus(cfg.freebuff.home).reason!));
  }
  try {
    lines.push(`  ${ok(`Pseudo-terminal : ${loadPty().name}`)}`);
  } catch (err) {
    usable = false;
    lines.push(`  ${ko((err as Error).message)}`);
  }
  for (const w of pool) {
    const state = w.busy ? 'tâche ' + w.taskId : !w.auth ? 'connexion requise' : w.paused ? 'en pause' : w.limited ? 'plafond atteint' : 'libre';
    lines.push('  #' + w.id + ' ' + state + ' · ' + describeLedger(ledgerFor(cfg, w.id).status()));
  }
  lines.push(`  Modèle : ${cfg.freebuff.model ?? 'celui choisi dans Freebuff'} · réflexion ${cfg.freebuff.reasoning} · délai par tour ${cfg.freebuff.turnTimeoutSec}s · relances ${cfg.freebuff.autoFixAttempts}`);
  return usable;
}

async function freebuffCommand(cfg: MaestroConfig, sub: string | undefined, target?: string): Promise<number> {
  if (sub === 'login' || sub === 'unblock') {
    const id = Number(target);
    if (!workers(cfg).some((w) => w.id === id)) throw new TaskInputError('Numéro de profil Freebuff non configuré.');
    const p = profile(cfg, id);
    const lease = await acquireFreebuff(p.lock, 'freebuff-' + sub, new AbortController().signal);
    try {
      if (sub === 'login') {
        const bin = resolveFreebuff(cfg.freebuff);
        fs.mkdirSync(p.home, { recursive: true, mode: 0o700 });
        const result = spawnSync(bin.command, [...bin.args, 'login'], {
          stdio: 'inherit', env: freebuffEnv(p.home, p.profileHome), cwd: p.root,
        });
        if (result.status !== 0 || !authStatus(p.home).ok) throw new TaskInputError('Connexion du profil non confirmée.');
      }
      fs.rmSync(p.paused, { force: true });
      return 0;
    } finally { lease.release(); }
  }
  if (sub === 'status' || !sub) {
    const lines: string[] = [];
    const usable = freebuffReport(cfg, lines, (s) => `${green('✓')} ${s}`, (s) => `${red('✕')} ${s}`);
    process.stdout.write(`${lines.join('\n').trimStart()}\n`);
    return usable ? 0 : 1;
  }
  if (sub === 'models') {
    const bin = resolveFreebuff(cfg.freebuff);
    const auth = authStatus(cfg.freebuff.home);
    if (!auth.ok) throw new TaskInputError(auth.reason!);
    const ctrl = new AbortController();
    const lease = await acquireFreebuff(path.join(cfg.home, 'locks', 'freebuff.lock'), 'freebuff-models', ctrl.signal, () =>
      process.stdout.write(dim('En attente du pseudo-terminal Freebuff…\n')),
    );
    const cwd = path.join(cfg.home, 'freebuff-probe');
    fs.mkdirSync(cwd, { recursive: true });
    let session: FreebuffSession | null = null;
    try {
      session = await FreebuffSession.open({ fb: cfg.freebuff, bin, cwd, env: freebuffEnv(), onSpawn: (pid) => lease.setChild(pid, bin.command) });
      const models = await session.listModels();
      if (!models.length) {
        process.stdout.write('Menu /model illisible (version de Freebuff différente ?).\n');
        return 1;
      }
      saveOfferedModels(cfg.home, models, bin.version);
      for (const m of models) {
        const mark = m.selected ? green('›') : ' ';
        process.stdout.write(`${mark} ${m.available ? bold(m.name) : dim(m.name)}  ${dim(m.details)}\n    ${m.available ? m.note : dim(m.note)}\n`);
      }
      process.stdout.write(dim('\nListe enregistrée : le tableau de bord ne proposera que les modèles disponibles ci-dessus.\nPour imposer un modèle : delegate(model: "<fournisseur/modèle>"), --model, ou "freebuff": {"model": …} dans la config.\nFreebuff ne change de modèle qu\'à l\'ouverture d\'une session : pendant une session en cours, il garde celui de la session.\n'));
      return 0;
    } catch (err) {
      if (err instanceof FreebuffBlocked || err instanceof FreebuffUnavailable) throw new TaskInputError(err.message);
      throw err;
    } finally {
      await session?.close();
      lease.release();
    }
  }
  throw new TaskInputError('Usage : maestro freebuff status | models');
}

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function installSkill(): number {
  const src = path.join(packageRoot(), 'skills', 'maestro');
  const dest = path.join(os.homedir(), '.claude', 'skills', 'maestro');
  if (!fs.existsSync(src)) {
    process.stderr.write(`Skill source introuvable : ${src}\n`);
    return 1;
  }
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  process.stdout.write(`${green('✓')} Skill installé : ${dest}\n`);
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const p = parseArgs(argv);
  const cmd = p.positional.shift();
  if (p.flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (!cmd || cmd === 'help' || p.flags.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }

  const cfg = loadConfig();

  if (cmd === 'mcp' || cmd === 'serve') {
    if (p.flags['no-dashboard']) cfg.dashboard.enabled = false;
    await runMcpServer(cfg);
    return -1; // reste actif
  }

  if (cmd === 'capabilities') {
    process.stdout.write(`${JSON.stringify(capabilities(cfg), null, 2)}\n`);
    return 0;
  }

  if (cmd === 'init') {
    fs.mkdirSync(cfg.home, { recursive: true });
    if (fs.existsSync(cfg.configFile)) {
      process.stdout.write(`La configuration existe déjà : ${cfg.configFile}\n`);
      return 0;
    }
    fs.writeFileSync(cfg.configFile, configTemplate());
    process.stdout.write(`${green('✓')} Configuration créée : ${cfg.configFile}\n`);
    return 0;
  }

  if (cmd === 'install-skill') return installSkill();
  if (cmd === 'measure') {
    process.stdout.write(JSON.stringify(measure(cfg.home, ...p.positional)) + '\n');
    return 0;
  }
  if (cmd === 'doctor') return doctor(cfg);
  if (cmd === 'freebuff') return freebuffCommand(cfg, p.positional.shift(), p.positional.shift());

  const store = new TaskStore(cfg.home);
  const manager = new TaskManager(cfg, store, 'cli');

  if (cmd === 'status') {
    const code = await freebuffCommand(cfg, 'status');
    process.stdout.write(formatList(manager.list({ limit: 20 })) + '\n');
    return code;
  }
  if (cmd === 'dashboard') {
    const port = flagInt(p, 'port') ?? cfg.dashboard.port;
    const url = await startDashboard({ cfg, store, manager, port });
    if (!url) return 1;
    process.stdout.write(`Tableau de bord maestro : ${bold(url)}  (Ctrl+C pour arrêter)\n`);
    return -1;
  }

  if (cmd === 'batch' || cmd === 'batch-status') {
    const input = p.positional.shift();
    if (!input) throw new TaskInputError('Indique le fichier JSON ou l’identifiant du lot.');
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort();
    process.on('SIGINT', cancel);
    try {
      const result = cmd === 'batch-status' ? readBatch(manager, input)
        : await launchBatch(manager, JSON.parse(fs.readFileSync(input, 'utf8').replace(/^\uFEFF/, '')), path.dirname(path.resolve(input)), ctrl.signal).finished;
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      return result.exit_code ?? 0;
    } catch (err) {
      process.stderr.write((err as Error).message + '\n');
      return err instanceof TaskInputError ? err.exitCode : 4;
    } finally { process.off('SIGINT', cancel); }
  }
  if (cmd === 'run') {
    const brief = p.positional.join(' ').trim();
    if (!brief) throw new TaskInputError('Usage : maestro run "<brief>" [--verify "<cmd>"] [-w <dossier>]');
    const task = manager.start({
      task: brief,
      workspace: path.resolve(flagStr(p, 'workspace') ?? process.cwd()),
      mode: p.flags.readonly ? 'readonly' : undefined,
      alternatives: flagInt(p, 'alternatives'),
      verify: flagStr(p, 'verify'),
      model: flagStr(p, 'model'),
      maxSteps: flagInt(p, 'max-steps'),
      provider: flagStr(p, 'provider'),
      worktree: Boolean(p.flags.worktree),
      turnTimeoutSec: flagInt(p, 'turn-timeout'),
      reasoning: flagStr(p, 'reasoning'),
      title: flagStr(p, 'title'),
      contextFiles: flagStr(p, 'context')?.split(',').map((s) => s.trim()).filter(Boolean),
    });
    process.stdout.write(`${bold(`Tâche ${task.id}`)} · ${task.provider === 'freebuff' ? `freebuff · ${task.model === 'freebuff' ? 'modèle choisi dans Freebuff' : task.model} · réflexion ${task.reasoning}` : task.model} · ${task.workspace}\n`);
    return follow(manager, store, task.id);
  }

  if (cmd === 'tasks' || cmd === 'ls') {
    process.stdout.write(`${formatList(manager.list({ limit: flagInt(p, 'limit') ?? 20 }))}\n`);
    return 0;
  }

  const id = p.positional.shift();
  if (!id) throw new TaskInputError(`Usage : maestro ${cmd} <id>`);

  switch (cmd) {
    case 'events': {
      const t = manager.get(id);
      if (!t) throw new TaskInputError('Tâche introuvable.');
      process.stdout.write(JSON.stringify(store.activity(t.id, flagStr(p, 'after'), flagInt(p, 'limit'))) + '\n');
      return 0;
    }
    case 'show': {
      const t = manager.get(id);
      if (!t) throw new TaskInputError(`Tâche introuvable : ${id}`);
      process.stdout.write(`${formatReport(t)}\n`);
      return 0;
    }
    case 'diff': {
      const d = manager.diff(id, p.positional[0]);
      process.stdout.write(d.trim() ? `${colorDiff(d)}\n` : 'Aucune modification.\n');
      return 0;
    }
    case 'revert': {
      if (p.flags['dry-run']) {
        process.stdout.write(JSON.stringify(manager.previewRevert(id, Boolean(p.flags.force)), null, 2) + '\n');
        return 0;
      }
      const r = manager.revert(id, Boolean(p.flags.force));
      process.stdout.write(`${r.reverted.length} fichier(s) restauré(s)${r.reverted.length ? ` : ${r.reverted.join(', ')}` : ''}\n`);
      if (r.skipped.length) process.stdout.write(`${yellow('Ignorés')} (retouche ou restauration incertaine) : ${r.skipped.join(', ')}\n`);
      return 0;
    }
    case 'delete': {
      const t = manager.get(id);
      if (!t) throw new TaskInputError(`Tâche introuvable : ${id}`);
      if (!p.flags.yes) {
        process.stdout.write(`Suppression définitive de ${t.id} (« ${t.title} ») : brief, activité, journal, rapport, diff et instantanés.\n` +
          `Les fichiers de ${t.workspace} restent. Confirme avec --yes.\n`);
        return 1;
      }
      const r = manager.delete(t.id);
      process.stdout.write(`${r.id} supprimée. Les fichiers de ${r.workspace} restent${r.worktree ? `, ainsi que le worktree ${r.worktree}` : ''}.\n` +
        (r.chatId ? `${dim(`Freebuff garde sa propre copie de la conversation ${r.chatId}.`)}\n` : ''));
      return 0;
    }
    case 'cancel': {
      const t = manager.cancel(id);
      const final = await manager.wait(t.id, 15_000);
      process.stdout.write(`${final.id} : ${final.status}\n`);
      return ACTIVE_STATUSES.has(final.status) ? 1 : 0;
    }
    case 'resume': {
      const t = manager.resume(id);
      return follow(manager, store, t.id);
    }
    case 'continue': {
      const message = p.positional.join(' ').trim();
      const before = manager.get(id);
      const t = manager.continue(id, message, { reviewed: p.flags.reviewed === true, verify: flagStr(p, 'verify'), reasoning: flagStr(p, 'reasoning'), model: flagStr(p, 'model') });
      if (before && t.runs === before.runs && ACTIVE_STATUSES.has(t.status)) {
        process.stdout.write(`Consigne en attente : elle sera ajoutée au prochain message du worker de ${t.id}.\n`);
        return 0;
      }
      process.stdout.write(`${bold(`Relance de ${t.id}`)} (passe ${t.runs})\n`);
      return follow(manager, store, t.id);
    }
    case 'pause': {
      const t = manager.pause(id);
      process.stdout.write(`${t.id} : pause demandée. Le worker termine son tour en cours, rien ne lui est envoyé ensuite.\nReprise : maestro resume ${t.id} · consigne : maestro continue ${t.id} "<message>"\n`);
      return 0;
    }
    default:
      process.stderr.write(`Commande inconnue : ${cmd}\n\n${HELP}\n`);
      return 2;
  }
}

function colorDiff(d: string): string {
  if (!tty) return d;
  return d
    .split('\n')
    .map((l) => (l.startsWith('+++') || l.startsWith('---') ? bold(l) : l.startsWith('+') ? green(l) : l.startsWith('-') ? red(l) : l.startsWith('@@') ? blue(l) : l))
    .join('\n');
}

/**
 * Sortie douce : on laisse la boucle d'événements se vider (sockets keep-alive, processus fils).
 * Un process.exit() immédiat déclenche sous Windows l'assertion libuv « UV_HANDLE_CLOSING ».
 */
function exitGently(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 5000).unref();
}

main().then(
  (code) => {
    if (code >= 0) exitGently(code);
  },
  (err: unknown) => {
    process.stderr.write(`${err instanceof TaskInputError ? '' : 'Erreur : '}${(err as Error).message}\n`);
    exitGently(err instanceof TaskInputError ? err.exitCode : 1);
  },
);
