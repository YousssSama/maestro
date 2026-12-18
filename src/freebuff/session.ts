import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FreebuffConfig } from '../config.js';
import { redactSecrets } from '../redact.js';
import { LOGIN_HINT } from './auth.js';
import { killTree, processAlive, PtyProcess } from './pty.js';
import { chatsDir, type FreebuffBinary } from './resolve.js';
import { BLOCKING_STATES, classifyScreen, inputIsEmpty, type MenuModel, parseModelMenu, type ScreenInfo, type ScreenState } from './screen.js';
import { digestTurn, readTranscript, type TurnDigest, userCount } from './transcript.js';
import { type FbEvent, LogTail, TurnTracker, type TurnStatus } from './turn.js';

export type BlockKind = ScreenState | 'auth' | 'exited' | 'startup_timeout' | 'missing_chat';

/** Freebuff attend une action humaine (ou ne peut pas démarrer) : maestro s'arrête et rend la main. */
export class FreebuffBlocked extends Error {
  constructor(
    readonly kind: BlockKind,
    message: string,
  ) {
    super(message);
  }
}

const BLOCK_TEXT: Partial<Record<ScreenState, string>> = {
  human_check: 'Freebuff demande une vérification humaine. Termine-la dans le client officiel.',
  account_warning: 'Freebuff affiche un avertissement de compte. Consulte le client officiel.',
  forced_update: 'Freebuff demande une mise à jour. Vérifie la compatibilité de la nouvelle version.',
  login: `Freebuff demande une connexion. ${LOGIN_HINT}`,
  takeover:
    "Freebuff propose de reprendre une session ouverte ailleurs (Desktop ou une autre CLI). maestro ne prend jamais la place d'une autre session : ferme-la toi-même, ou reprends la main dans Freebuff, puis relance.",
  paywall: "Freebuff indique qu'il ne reste pas assez d'heures pour ce modèle. Choisis un autre modèle, attends le renouvellement, ou passe explicitement à un autre worker.",
  session_limit: 'Freebuff refuse une nouvelle session (limite atteinte). Attends la fin de la fenêtre en cours ou le renouvellement quotidien.',
  confirm_spend: "Freebuff demande de confirmer une dépense d'heures. maestro ne confirme jamais une dépense : décide toi-même dans Freebuff.",
  released: 'Freebuff indique que la session a été libérée. Relance la tâche quand une session est disponible.',
};

export function describeBlock(info: ScreenInfo): string {
  const base = BLOCK_TEXT[info.state] ?? `Écran Freebuff inattendu (${info.state}).`;
  return info.message ? `${base} Écran : « ${info.message} »` : base;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function listDirs(dir: string): Set<string> {
  try {
    return new Set(fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name));
  } catch {
    return new Set();
  }
}

/** Descendants d'un processus (instantané), pour ne laisser aucun orphelin après la sortie de Freebuff. */
export function descendants(pid: number): number[] {
  let rows: Array<[number, number]> = [];
  try {
    if (process.platform === 'win32') {
      const r = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'],
        { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      );
      rows = r.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().split(/\s+/).map(Number) as [number, number])
        .filter((p) => p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    } else {
      const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000 });
      rows = r.stdout
        .split('\n')
        .map((l) => l.trim().split(/\s+/).map(Number) as [number, number])
        .filter((p) => p.length === 2 && Number.isFinite(p[0]));
    }
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const [p, pp] of rows) {
    if (p === pp) continue;
    const list = children.get(pp) ?? [];
    list.push(p);
    children.set(pp, list);
  }
  const out: number[] = [];
  const stack = [...(children.get(pid) ?? [])];
  while (stack.length && out.length < 500) {
    const p = stack.pop()!;
    out.push(p);
    stack.push(...(children.get(p) ?? []));
  }
  return out;
}

export interface SessionOpenOptions {
  fb: FreebuffConfig;
  bin: FreebuffBinary;
  cwd: string;
  /** Reprend une conversation existante (freebuff --continue <id>). */
  continueId?: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Reçoit l'écran (publicités comprises) à chaque changement : retransmis au tableau de bord. */
  onScreen?: (text: string) => void;
  onSpawn?: (pid: number) => void;
}

export interface TurnOptions {
  /** Instant limite (epoch ms). */
  deadline: number;
  /** Ce que signifie l'atteinte de la limite : délai du tour, ou frontière de la session d'une heure. */
  deadlineReason: 'timeout' | 'session_boundary';
  signal: AbortSignal;
  onSubmitted?: () => void;
  onEvent?: (e: FbEvent) => void;
}

export type TurnResultStatus = TurnStatus | 'timeout' | 'session_boundary' | 'cancelled' | 'exited' | 'blocked';

export interface TurnResult {
  status: TurnResultStatus;
  detail?: string;
  latencyMs: number;
  steps: number;
  digest: TurnDigest | null;
}

/**
 * Une session interactive du binaire officiel Freebuff dans un pseudo-terminal. maestro y saisit
 * un message (collage), suit le tour par le journal, lit la réponse dans la conversation sur
 * disque, et s'arrête sur tout écran qui demande une décision humaine.
 */
export class FreebuffSession {
  chatDir: string | null = null;
  private turnTail: LogTail | null = null;
  private readonly startupTails = new Map<string, LogTail>();
  private authMissing = false;
  private pump: NodeJS.Timeout | null = null;
  private lastScreen = '';
  private closed = false;

  private constructor(
    private readonly o: SessionOpenOptions,
    readonly pty: PtyProcess,
    private readonly chats: string,
    private readonly before: Set<string>,
    private readonly continueOffset: number,
  ) {
    if (o.onScreen) {
      this.pump = setInterval(() => this.publishScreen(), 1000);
      this.pump.unref();
    }
  }

  static async open(o: SessionOpenOptions): Promise<FreebuffSession> {
    const chats = chatsDir(o.fb.home, o.cwd);
    const before = listDirs(chats);
    let continueOffset = 0;
    if (o.continueId) {
      const dir = path.join(chats, o.continueId);
      if (!fs.existsSync(dir)) throw new FreebuffBlocked('missing_chat', `Conversation Freebuff introuvable : ${dir}`);
      continueOffset = LogTail.sizeOf(path.join(dir, 'log.jsonl'));
    }
    const args = [...o.bin.args, '--cwd', o.cwd, '--trust-agents', ...(o.continueId ? ['--continue', o.continueId] : [])];
    const pty = PtyProcess.spawn(o.bin.command, args, { cwd: o.cwd, env: o.env, cols: o.fb.cols, rows: o.fb.rows });
    o.onSpawn?.(pty.pid);
    const s = new FreebuffSession(o, pty, chats, before, continueOffset);
    try {
      await s.waitReady();
    } catch (err) {
      await s.close();
      throw err;
    }
    return s;
  }

  get pid(): number {
    return this.pty.pid;
  }

  get chatId(): string | null {
    return this.chatDir ? path.basename(this.chatDir) : null;
  }

  screen(): string {
    return this.pty.screen();
  }

  info(): ScreenInfo {
    return classifyScreen(this.pty.screen());
  }

  private publishScreen(): void {
    const s = this.pty.screen();
    if (s === this.lastScreen) return;
    this.lastScreen = s;
    try {
      this.o.onScreen?.(s);
    } catch {
      /* affichage non critique */
    }
  }

  private screenTail(n = 12): string {
    if (!this.o.fb.debugScreen) return '';
    const tail = this.pty
      .screen()
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim())
      .slice(-n)
      .join('\n');
    return redactSecrets(tail);
  }

  /** Repère le dossier de conversation et surveille les journaux de démarrage (absence de jeton). */
  private scanStartup(): void {
    if (this.o.continueId) {
      this.chatDir = path.join(this.chats, this.o.continueId);
    }
    for (const name of listDirs(this.chats)) {
      if (this.before.has(name) || this.startupTails.has(name)) continue;
      this.startupTails.set(name, new LogTail(path.join(this.chats, name, 'log.jsonl')));
    }
    if (!this.o.continueId) {
      const fresh = [...this.startupTails.keys()].sort();
      if (fresh.length) this.chatDir = path.join(this.chats, fresh.at(-1)!);
    }
    for (const tail of this.startupTails.values()) {
      if (tail.read().some((e) => e.kind === 'auth_missing')) this.authMissing = true;
    }
  }

  private async waitReady(): Promise<void> {
    const end = Date.now() + this.o.fb.startupTimeoutSec * 1000;
    let idleSince = 0;
    for (;;) {
      if (this.o.signal?.aborted) throw new Error('cancelled');
      if (this.pty.exit) {
        throw new FreebuffBlocked('exited', `Freebuff s'est arrêté au démarrage (code ${this.pty.exit.exitCode}).\n${this.screenTail()}`);
      }
      const info = classifyScreen(this.pty.screen());
      if (BLOCKING_STATES.has(info.state)) throw new FreebuffBlocked(info.state, describeBlock(info));
      this.scanStartup();
      if (this.authMissing) throw new FreebuffBlocked('auth', `Freebuff n'est pas connecté (journal : « No auth token »). ${LOGIN_HINT}`);
      if (info.state === 'idle' && this.chatDir) {
        idleSince ||= Date.now();
        if (Date.now() - idleSince >= 1200) break;
      } else {
        idleSince = 0;
      }
      if (Date.now() > end) {
        throw new FreebuffBlocked('startup_timeout', `Freebuff n'est pas prêt après ${this.o.fb.startupTimeoutSec}s.\n${this.screenTail()}`);
      }
      await sleep(200);
    }
    this.turnTail = new LogTail(path.join(this.chatDir!, 'log.jsonl'), this.o.continueId ? this.continueOffset : 0);
    this.publishScreen();
  }

  private interruptedTree?: number[];

  private checkInput(composing = false): void {
    if (this.o.signal?.aborted) throw new Error('cancelled');
    if (this.pty.exit) throw new FreebuffBlocked('exited', `Freebuff s'est arrêté (code ${this.pty.exit.exitCode}).`);
    const info = classifyScreen(this.pty.screen());
    if (BLOCKING_STATES.has(info.state)) throw new FreebuffBlocked(info.state, describeBlock(info));
    // Pendant la saisie, le texte remplace l’invite. La barre du modèle doit rester visible.
    if (info.state !== 'idle' && !(composing && info.state === 'unknown' && info.model)) {
      throw new FreebuffBlocked(info.state, 'Zone de saisie Freebuff non reconnue. Vérifie la session avant de reprendre.');
    }
  }

  /** Envoie un message et suit le tour jusqu'à son terme (ou la limite). */
  async turn(prompt: string, o: TurnOptions): Promise<TurnResult> {
    this.checkInput();
    const tail = this.turnTail!;
    if (tail.read().some((e) => e.kind === 'auth_missing')) throw new FreebuffBlocked('auth', LOGIN_HINT);
    const usersBefore = userCount(readTranscript(this.chatDir!));
    const submittedAt = Date.now();
    const tracker = new TurnTracker(submittedAt);

    // Saisie : collage (bracketed paste) d'un bloc, puis Entrée séparée.
    this.pty.write(`\x1b[200~${prompt}\x1b[201~`);
    for (let i = 0; i < 30 && inputIsEmpty(this.pty.screen()); i++) await sleep(100);
    await sleep(250);
    this.checkInput(true);
    this.pty.write('\r');
    o.onSubmitted?.();

    let resent = false;
    let status: TurnResultStatus | null = null;
    let detail: string | undefined;
    for (;;) {
      for (const e of tail.read()) {
        if (e.kind === 'auth_missing') throw new FreebuffBlocked('auth', LOGIN_HINT);
        if (tracker.push(e)) o.onEvent?.(e);
      }
      const now = Date.now();
      const scr = this.pty.screen();
      const info = classifyScreen(scr);
      if (BLOCKING_STATES.has(info.state)) throw new FreebuffBlocked(info.state, describeBlock(info));
      // Entrée perdue (rare) : le texte est encore dans la zone de saisie et rien n'est parti.
      if (!o.signal.aborted && !tracker.started && !resent && now - submittedAt > 5000 && !inputIsEmpty(scr) && info.state !== 'starting' && info.state !== 'busy') {
        this.checkInput(true);
        this.pty.write('\r');
        resent = true;
      }
      if (o.signal.aborted) {
        await this.interrupt(tracker, tail, o.onEvent);
        status = 'cancelled';
        break;
      }
      const out = tracker.outcome(now);
      if (out) {
        status = out.status;
        detail = out.detail;
        break;
      }
      const exited = this.pty.exit as { exitCode: number } | null; // modifié par l'événement de sortie
      if (exited) {
        status = 'exited';
        detail = `Freebuff s'est arrêté pendant le tour (code ${exited.exitCode})`;
        break;
      }
      if (now >= o.deadline) {
        await this.interrupt(tracker, tail, o.onEvent);
        status = o.deadlineReason;
        detail =
          o.deadlineReason === 'timeout'
            ? `Délai du tour dépassé (${Math.round((now - submittedAt) / 1000)}s)`
            : "Frontière de la session Freebuff atteinte : tour interrompu, pseudo-terminal libéré";
        break;
      }
      await sleep(250);
    }

    // La conversation est écrite sur disque juste après la fin du tour.
    let digest: TurnDigest | null = null;
    const want = usersBefore + 1;
    for (let i = 0; i < 24; i++) {
      const msgs = readTranscript(this.chatDir!);
      if (msgs && userCount(msgs) >= want) {
        digest = digestTurn(msgs, want);
        if (digest && (digest.complete || status !== 'completed')) break;
      }
      if (o.signal.aborted || this.interruptedTree) break;
      await sleep(250);
    }
    if (o.signal.aborted) status = 'cancelled';
    this.publishScreen();
    return { status, detail, latencyMs: Date.now() - submittedAt, steps: tracker.steps, digest };
  }

  /** Échap (le bouton « ■ Esc » de Freebuff) puis attente de l'arrêt du tour. */
  private async interrupt(tracker: TurnTracker, tail: LogTail, onEvent?: (e: FbEvent) => void): Promise<void> {
    this.interruptedTree = descendants(this.pty.pid);
    if (!this.pty.exit && !BLOCKING_STATES.has(this.info().state)) {
      this.pty.write('\x1b');
      const end = Date.now() + 1250;
      while (Date.now() < end && !this.pty.exit) {
        for (const e of tail.read()) if (tracker.push(e)) onEvent?.(e);
        if (tracker.outcome(Date.now() + 10_000)) return;
        await sleep(250);
      }
    }
  }

  /**
   * Liste des modèles proposés par Freebuff : « /model », une seule Entrée pour ouvrir le menu,
   * lecture, puis Échap. Aucune sélection, aucun tour, aucune dépense.
   */
  async listModels(): Promise<MenuModel[]> {
    this.checkInput();
    this.pty.write('/model');
    for (let i = 0; i < 30 && !this.pty.screen().includes('/model'); i++) await sleep(100);
    await sleep(300);
    this.checkInput(true);
    this.pty.write('\r');
    let models: MenuModel[] = [];
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      models = parseModelMenu(this.pty.screen());
      if (models.length) break;
    }
    await sleep(400);
    models = parseModelMenu(this.pty.screen()).length ? parseModelMenu(this.pty.screen()) : models;
    this.pty.write('\x1b');
    await sleep(400);
    if (!inputIsEmpty(this.pty.screen())) this.pty.write('\x1b');
    return models;
  }

  /** Sortie propre (/exit), puis arrêt forcé de l'arbre si besoin ; aucun processus ne survit. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.pump) clearInterval(this.pump);
    this.publishScreen();
    const tree = new Set([...(this.interruptedTree ?? []), ...(this.pty.exit ? [] : descendants(this.pty.pid))]);
    // Sur un écran qui attend une décision humaine, aucune touche : Entrée y vaudrait acceptation.
    const acceptsInput = () => !this.pty.exit && !BLOCKING_STATES.has(classifyScreen(this.pty.screen()).state);
    if (!this.interruptedTree && !this.o.signal?.aborted && acceptsInput()) {
      this.pty.write('\x1b');
      await sleep(300);
      if (acceptsInput() && inputIsEmpty(this.pty.screen())) {
        this.pty.write('/exit');
        await sleep(300);
        if (acceptsInput() && this.pty.screen().includes('/exit')) {
          this.pty.write('\r');
          await this.pty.waitExit(6000);
        }
      }
    }
    if (!this.pty.exit) await this.pty.killTree();
    for (const pid of tree) if (processAlive(pid)) killTree(pid);
    this.pty.dispose();
  }
}

/** Environnement transmis à Freebuff : celui de l'utilisateur, sans les clés d'API des autres outils. */
export function freebuffEnv(manicode?: string, profile?: string): NodeJS.ProcessEnv {
  const drop = /^(MAESTRO_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)$/i;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!drop.test(k)) env[k] = v;
  env.TERM = 'xterm-256color';
  if (manicode) env.MAESTRO_FREEBUFF_HOME = manicode;
  if (profile) {
    for (const key of Object.keys(env)) {
      if (/^(home|userprofile|xdg_config_home|appdata|localappdata)$/i.test(key)) delete env[key];
    }
    env.HOME = env.USERPROFILE = profile;
    env.XDG_CONFIG_HOME = path.join(profile, '.config');
    env.APPDATA = path.join(profile, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(profile, 'AppData', 'Local');
  }
  env.COLORTERM = env.COLORTERM || 'truecolor';
  return env;
}
