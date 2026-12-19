import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { apiWorkerStatus, isLocalUrl, type Probe } from '../src/workerstatus.js';
import { makeConfig, tmpDir } from './helpers.js';

describe('workers API connectés (en-tête du tableau de bord)', () => {
  it('sonde seulement les serveurs locaux et repère un modèle absent', async () => {
    const cfg = makeConfig(tmpDir('ws-'), 'http://127.0.0.1:11434/v1');
    cfg.provider = { ...cfg.provider, name: 'ollama', model: 'maestro-qwen', apiKey: undefined };
    const asked: string[] = [];
    const probe: Probe = async (url) => {
      asked.push(url);
      return url.startsWith('http://127.0.0.1:11434') ? ['maestro-qwen:latest', 'qwen3.5:9b-16k'] : null;
    };
    const list = await apiWorkerStatus(cfg, probe);
    expect(asked.every((u) => isLocalUrl(u))).toBe(true);
    const ollama = list.find((w) => w.name === 'ollama')!;
    expect(ollama).toMatchObject({ connected: true, local: true, modelListed: true, configured: true });
    expect(list.find((w) => w.name === 'lmstudio')).toMatchObject({ connected: false, local: true });
    for (const w of list.filter((x) => !x.local)) expect(w.modelListed).toBeNull();

    const missing = await apiWorkerStatus({ ...cfg, provider: { ...cfg.provider, model: 'autre' } }, probe);
    expect(missing.find((w) => w.name === 'ollama')).toMatchObject({ connected: true, modelListed: false });
  });

  it('interroge réellement GET /models sur un serveur local', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.method + ' ' + req.url);
      res.writeHead(req.url === '/v1/models' ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const cfg = makeConfig(tmpDir('ws-'), `http://127.0.0.1:${port}/v1`);
      const list = await apiWorkerStatus(cfg, undefined, Date.now() + 60_000);
      expect(list.find((w) => w.name === 'custom')).toMatchObject({ local: true, configured: true, connected: true, modelListed: true });
      expect(seen).toContain('GET /v1/models');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
