import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type FreebuffConfig, type MaestroConfig, SECURITY_LAYERS } from '../src/config.js';

export interface MockCall {
  name: string;
  args: Record<string, unknown>;
}

export interface MockReply {
  content?: string;
  tool_calls?: MockCall[];
  status?: number;
  error?: string;
  delayMs?: number;
  finishReason?: string;
}

export interface MockRequest {
  model: string;
  messages: Array<{ role: string; content: string | null; tool_calls?: unknown[]; tool_call_id?: string; reasoning_content?: string }>;
  tools?: Array<{ function: { name: string } }>;
  tool_choice?: string;
}

export type Brain = (req: MockRequest, index: number) => MockReply | Promise<MockReply>;

/** Faux fournisseur compatible OpenAI : chaque requête est confiée au « cerveau » scénarisé du test. */
export async function startMockProvider(brain: Brain): Promise<{ url: string; requests: MockRequest[]; close: () => Promise<void> }> {
  const requests: MockRequest[] = [];
  let counter = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const body = JSON.parse(raw) as MockRequest;
      const index = requests.length;
      requests.push(body);
      const reply = await brain(body, index);
      if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
      if (reply.status && reply.status >= 400) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: reply.error ?? 'mock error' } }));
        return;
      }
      const message: Record<string, unknown> = { role: 'assistant', content: reply.content ?? null };
      if (reply.tool_calls?.length) {
        message.tool_calls = reply.tool_calls.map((c) => ({
          id: `call_${++counter}`,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message, finish_reason: reply.finishReason ?? (reply.tool_calls?.length ? 'tool_calls' : 'stop') }],
          usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 400 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `maestro-${prefix}-`));
}

export const FAKE_FREEBUFF = fileURLToPath(new URL('./fixtures/fake-freebuff.mjs', import.meta.url));

/** Config de test du worker Freebuff : faux binaire (node + script) et dossier Freebuff jetable. */
export function makeFreebuffConfig(home: string, fbHome: string, over: Partial<FreebuffConfig> = {}): MaestroConfig {
  const cfg = makeConfig(home, 'http://127.0.0.1:9');
  cfg.defaultProvider = 'freebuff';
  cfg.freebuff = {
    home: fbHome,
    bin: process.execPath,
    binArgs: [FAKE_FREEBUFF],
    turnTimeoutSec: 30,
    startupTimeoutSec: 20,
    sessionMinutes: 60,
    reasoning: 'auto',
    sessionsPerDay: 6,
    autoFixAttempts: 2,
    testedVersions: ['0.2.39'],
    allowUntestedVersion: false,
    debugScreen: false,
    perimeterScan: false,
    cols: 120,
    rows: 40,
    ...over,
  };
  return cfg;
}

export function makeConfig(home: string, baseUrl: string, over: Partial<MaestroConfig['limits']> = {}): MaestroConfig {
  return {
    home,
    configFile: path.join(home, 'config.json'),
    configFileFound: false,
    defaultProvider: 'custom',
    freebuff: {
      home: path.join(home, 'manicode'),
      binArgs: [],
      turnTimeoutSec: 30,
      startupTimeoutSec: 20,
      sessionMinutes: 60,
      reasoning: 'auto',
      sessionsPerDay: 6,
      autoFixAttempts: 2,
      testedVersions: ['0.2.39'],
      allowUntestedVersion: false,
      debugScreen: false,
      perimeterScan: false,
      cols: 120,
      rows: 40,
    },
    provider: {
      name: 'custom',
      baseUrl,
      apiKey: 'test-key',
      apiKeyEnv: 'MAESTRO_API_KEY',
      model: 'mock-model',
      headers: {},
      extraBody: {},
      pricing: { 'mock-model': { inputMiss: 1, inputHit: 0.1, output: 2 } },
      requestTimeoutSec: 30,
    },
    limits: {
      maxSteps: 20,
      taskTimeoutSec: 120,
      commandTimeoutSec: 60,
      verifyTimeoutSec: 60,
      autoFixAttempts: 2,
      maxConcurrent: 3,
      contextCharBudget: 360_000,
      ...over,
    },
    dashboard: { enabled: false, port: 0 },
    blockedCommands: [],
    // Toutes les couches par défaut dans les tests ; le mode permissif a ses propres cas.
    securityLayers: [...SECURITY_LAYERS],
  };
}

/** Dernier message « user » (brief, relance ou échec de vérification) vu par le worker. */
export function lastUser(req: MockRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === 'user') return m.content ?? '';
  }
  return '';
}

/** Nombre de messages assistant déjà présents dans l'historique de la requête. */
export function turn(req: MockRequest): number {
  return req.messages.filter((m) => m.role === 'assistant').length;
}
