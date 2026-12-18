#!/usr/bin/env node
// Faux binaire Freebuff POUR LES TESTS UNIQUEMENT : reproduit l'interface observée sur le vrai
// binaire 0.2.39 (zone de saisie, collage, Échap, /model, /exit) et ses fichiers sur disque
// (projects/<dossier>/chats/<id>/log.jsonl et chat-messages.json). Le comportement d'un tour
// est piloté par des directives placées dans le message :
//   @write <chemin> <contenu>        écrit un fichier (\n accepté)
//   @onfix-write <chemin> <contenu>  idem, mais seulement quand on reçoit un échec de vérification
//   @run <commande>                  déclare une commande (bloc d'outil run_terminal_command)
//   @child                           lance un processus fils durable (pid dans <home>/child.pid)
//   @hang | @hang-hard               ne termine jamais (hard : ignore aussi Échap et /exit)
//   @fail                            l'agent échoue
//   @paywall                         affiche l'écran « Not enough hours » et attend
//   @sleep <ms>                      attend avant de répondre
// Démarrage : FAKE_FB_START=login|takeover affiche l'écran correspondant.
// Comme le vrai binaire, lit au démarrage settings.json : freebuffModel (modèle affiché) et
// freebuffReasoningEfforts (niveau de réflexion affiché) ; FAKE_FB_IGNORE_EFFORT=1 l'ignore.
// FAKE_FB_SESSION_MODEL=<id> : session déjà ouverte avec ce modèle ; comme le vrai binaire,
// Freebuff le garde jusqu'à la fin de l'heure, quel que soit freebuffModel.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write(`${process.env.FAKE_FB_VERSION ?? '0.2.39'}\n`);
  process.exit(0);
}
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const cwd = path.resolve(arg('--cwd') ?? process.cwd());
const continueId = arg('--continue');
const home = process.env.MAESTRO_FREEBUFF_HOME;
if (!home) {
  process.stderr.write('MAESTRO_FREEBUFF_HOME requis\n');
  process.exit(3);
}
const chats = path.join(home, 'projects', path.basename(cwd), 'chats');
let settings = {};
try {
  settings = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
} catch {
  /* pas de réglages */
}
const NAMES = {
  'deepseek/deepseek-v4-flash': ['DeepSeek V4.1 Flash', ['minimal', 'low', 'high', 'max']],
  'deepseek/deepseek-v4-flash-fast': ['DeepSeek V4.1 Flash Fast', ['minimal', 'low', 'high', 'max']],
  'deepseek/deepseek-v4-pro': ['DeepSeek V4 Pro', ['minimal', 'low', 'high', 'max']],
};
const LABEL = { minimal: 'Instant', low: 'Balanced', high: 'High', max: 'Max' };
const activeModel = process.env.FAKE_FB_SESSION_MODEL || settings.freebuffModel;
const known = NAMES[activeModel];
const modelName = known ? known[0] : 'Fake Flash';
const wantedEffort = known && !process.env.FAKE_FB_IGNORE_EFFORT ? settings.freebuffReasoningEfforts?.[activeModel] : undefined;
const effortName = wantedEffort && known[1].includes(wantedEffort) ? LABEL[wantedEffort] : 'Balanced';
const stamp = () => new Date().toISOString().replace(/:/g, '-');
const startDir = path.join(chats, stamp());
fs.mkdirSync(startDir, { recursive: true });
if (process.env.FAKE_FB_AMBIGUOUS) fs.mkdirSync(startDir + '-other');
let logFile = path.join(startDir, 'log.jsonl');
const log = (level, msg, data) => fs.appendFileSync(logFile, `${JSON.stringify({ level, timestamp: new Date().toISOString(), pid: process.pid, msg, data })}\n`);

const authed = fs.existsSync(path.join(home, 'credentials.json')) && !process.env.FAKE_FB_NOAUTH;
if (!authed) {
  log('WARN', '[ads] No auth token available');
  log('WARN', 'No authentication token found. Please run the login flow or set CODEBUFF_API_KEY.');
}
log('INFO', '[chat-runtime] Freebuff session over; holding queued messages until rejoin');
let chatDir = startDir;
if (continueId) {
  chatDir = path.join(chats, continueId);
  logFile = path.join(chatDir, 'log.jsonl');
  log('INFO', 'Loaded chat state from chat directory');
}
const transcriptFile = () => path.join(chatDir, 'chat-messages.json');
const readMsgs = () => {
  try {
    return JSON.parse(fs.readFileSync(transcriptFile(), 'utf8'));
  } catch {
    return [];
  }
};

// ---- écran
let input = '';
let mode = process.env.FAKE_FB_START === 'login' ? 'login' : process.env.FAKE_FB_START === 'takeover' ? 'takeover' : 'idle';
let busy = false;
let extra = [];
const W = 100;
const box = (s) => `│ ${s.padEnd(W - 4)} │`;
function render() {
  const out = ['\x1b[2J\x1b[H'];
  for (const l of extra.slice(-12)) out.push(`  ${l}\r\n`);
  if (mode === 'login') out.push('  Welcome to Freebuff\r\n  Press ENTER to login\r\n');
  else if (mode === 'takeover') out.push('  Freebuff is already running elsewhere. Take over that session?\r\n');
  else if (mode === 'paywall') out.push('  Not enough hours — needs 1.0h, 0.2h left. Enter opens plans.\r\n');
  else if (mode === 'menu') {
    out.push(' ↑↓ choose model · Tab reasoning · Enter select · Esc cancel\r\n');
    out.push(' FREE · Fake models\r\n');
    out.push(` ┌${'─'.repeat(60)}┐\r\n │ › Fake Flash • Balanced · Fastest${' '.repeat(25)}│\r\n │   Free · Test model${' '.repeat(40)}│\r\n └${'─'.repeat(60)}┘\r\n`);
    out.push(` ┌${'─'.repeat(60)}┐\r\n │   Fake Pro • High · Strong${' '.repeat(32)}│\r\n │   Paid plan${' '.repeat(47)}│\r\n └${'─'.repeat(60)}┘\r\n`);
  }
  out.push(`╭${'─'.repeat(W - 2)}╮\r\n`);
  out.push(`${box(input ? input.split('\n')[0].slice(0, W - 8) : '▍Enter a coding task or / for commands')}\r\n`);
  out.push(`╰${'─'.repeat(W - 2)}╯\r\n`);
  out.push(busy ? ' ■ Esc  working...\r\n' : '');
  out.push(` ${modelName} • ${effortName} · ${path.basename(cwd)} · /model to change\r\n`);
  process.stdout.write(out.join(''));
}

// ---- tours
let current = null; // { cancel(), hard }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTurn(prompt) {
  const msgs = readMsgs();
  msgs.push({ id: `u${msgs.length}`, variant: 'user', content: prompt, timestamp: Date.now() });
  fs.writeFileSync(transcriptFile(), JSON.stringify(msgs));
  log('INFO', '[send-message] Sending message with sdk run config', { runConfig: { agent: 'fake-agent', costMode: 'free' } });
  busy = true;
  render();
  let cancelled = false;
  const hard = /@hang-hard/.test(prompt);
  current = { hard, cancel: () => (cancelled = true) };
  const blocks = [];
  const isFix = /acceptance check failed/i.test(prompt);
  const history = msgs.filter((m) => m.variant === 'user').map((m) => m.content).join('\n');
  log('DEBUG', 'Start agent fake-agent step 1 (x - Prompt: ...)');
  const sleepM = prompt.match(/@sleep (\d+)/);
  if (sleepM) await sleep(Number(sleepM[1]));
  for (const line of prompt.split('\n')) {
    let m;
    if ((m = line.match(/^@write (\S+) (.*)$/))) {
      const target = path.isAbsolute(m[1]) ? m[1] : path.join(cwd, m[1]);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, m[2].replace(/\\n/g, '\n'));
      log('DEBUG', `write_file ${m[1]}`);
      blocks.push({ type: 'tool', toolCallId: `t${blocks.length}`, toolName: 'write_file', input: { path: m[1], content: m[2] }, output: 'Created file successfully.' });
    } else if ((m = line.match(/^@run (.+)$/))) {
      blocks.push({ type: 'tool', toolCallId: `t${blocks.length}`, toolName: 'run_terminal_command', input: { command: m[1] }, output: 'ok' });
    } else if (line.trim() === '@dump-settings') {
      fs.copyFileSync(path.join(home, 'settings.json'), path.join(home, 'settings-seen.json'));
    } else if (line.trim() === '@child') {
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 600000)'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(home, 'child.pid'), String(child.pid));
    }
  }
  if (isFix) {
    for (const m of history.matchAll(/^@onfix-write (\S+) (.*)$/gm)) {
      fs.writeFileSync(path.join(cwd, m[1]), m[2].replace(/\\n/g, '\n'));
      log('DEBUG', `write_file ${m[1]}`);
      blocks.push({ type: 'tool', toolCallId: `t${blocks.length}`, toolName: 'write_file', input: { path: m[1] }, output: 'Updated file.' });
    }
  }
  log('DEBUG', 'End agent fake-agent step 1 (x)');
  if (/@paywall/.test(prompt)) {
    mode = 'paywall';
    render();
    return; // attend indéfiniment
  }
  if (/@hang/.test(prompt)) {
    while (!cancelled || hard) await sleep(100);
  }
  busy = false;
  current = null;
  if (cancelled) {
    log('ERROR', 'Agent execution failed', { error: { message: 'user-interrupt' } });
    log('INFO', 'Agent run cancelled by user (abort error)');
    const after = readMsgs();
    after.push({ id: `a${after.length}`, variant: 'ai', blocks, isComplete: false, credits: 0 });
    fs.writeFileSync(transcriptFile(), JSON.stringify(after));
    log('DEBUG', 'Main prompt finished', { outputType: 'lastMessage' });
    render();
    return;
  }
  log('DEBUG', 'Start agent fake-agent step 2 (x)');
  await sleep(150);
  log('DEBUG', 'End agent fake-agent step 2 (x)');
  const failed = /@fail/.test(prompt);
  const text = failed ? 'Something went wrong.' : `Fake done (${isFix ? 'fix' : 'turn'}). Files: ${blocks.filter((b) => b.toolName === 'write_file').map((b) => b.input.path).join(', ') || 'none'}.`;
  blocks.push({ type: 'text', textType: 'reasoning', content: 'thinking about it' });
  blocks.push({ type: 'text', textType: 'text', content: text });
  const after = readMsgs();
  after.push({ id: `a${after.length}`, variant: 'ai', blocks, isComplete: true, credits: 0, completionTime: '1s' });
  fs.writeFileSync(transcriptFile(), JSON.stringify(after));
  if (failed) log('ERROR', 'Agent execution failed', { error: { message: 'boom' } });
  log('DEBUG', 'Main prompt finished', { outputType: failed ? 'error' : 'lastMessage' });
  log('DEBUG', '[message-queue] Processing lock released');
  extra.push(`> ${prompt.split('\n')[0].slice(0, 60)}`, text);
  render();
}

// ---- clavier
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
let pasting = false;
function onKey(chunk) {
  if (process.env.FAKE_FB_KEYLOG) fs.appendFileSync(process.env.FAKE_FB_KEYLOG, `${JSON.stringify(chunk)}\n`);
  let s = chunk;
  while (s.length) {
    if (pasting) {
      const end = s.indexOf('\x1b[201~');
      if (end < 0) {
        input += s;
        return render();
      }
      input += s.slice(0, end);
      if (input.includes('@late-paywall')) mode = 'paywall';
      s = s.slice(end + 6);
      pasting = false;
      continue;
    }
    if (s.startsWith('\x1b[200~')) {
      pasting = true;
      s = s.slice(6);
      continue;
    }
    if (s.startsWith('\x1b[')) {
      const m = s.match(/^\x1b\[[0-9;?]*[A-Za-z~]/);
      s = s.slice(m ? m[0].length : 2);
      continue;
    }
    const ch = s[0];
    s = s.slice(1);
    if (ch === '\x1b') {
      if (mode === 'menu') mode = 'idle';
      else if (current && !current.hard) current.cancel();
      else input = '';
    } else if (ch === '\r') {
      if (mode === 'login' || mode === 'takeover' || mode === 'paywall') {
        fs.writeFileSync(path.join(home, 'forbidden-enter.txt'), `Enter pressé sur l'écran ${mode}\n`);
        continue;
      }
      const text = input.trim();
      input = '';
      if (text === '/exit') {
        if (current?.hard) continue;
        process.stdout.write('\r\nTo continue this session later, run:\r\nfreebuff --continue ' + path.basename(chatDir) + '\r\n');
        process.exit(0);
      }
      if (text === '/model') {
        mode = 'menu';
      } else if (text && !busy) {
        void runTurn(text);
      }
    } else if (ch === '\x7f') {
      input = input.slice(0, -1);
    } else {
      input += ch;
    }
  }
  render();
}
process.stdin.on('data', onKey);
render();
setInterval(() => {}, 1 << 30);
