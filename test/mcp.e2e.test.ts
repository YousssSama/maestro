import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockProvider, tmpDir, turn } from './helpers.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
const textOf = (r: unknown) => (r as TextResult).content.map((c) => c.text).join('\n');

describe('Serveur MCP (processus réel, transport stdio)', () => {
  let client: Client;
  let close: () => Promise<void>;
  const ws = tmpDir('mcp-proj');
  const home = tmpDir('mcp-home');

  beforeAll(async () => {
    if (!fs.existsSync(CLI)) throw new Error('dist/cli.js absent : lance `npm run build` avant les tests');
    const mock = await startMockProvider((req) => {
      if (turn(req) === 0) return { tool_calls: [{ name: 'write_file', args: { path: 'hello.txt', content: 'bonjour\n' } }] };
      return { tool_calls: [{ name: 'finish', args: { status: 'done', summary: 'hello.txt créé.' } }] };
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'mcp', '--no-dashboard'],
      env: {
        ...(process.env as Record<string, string>),
        MAESTRO_HOME: home,
        MAESTRO_PROVIDER: 'custom',
        MAESTRO_DEFAULT_PROVIDER: 'custom',
        MAESTRO_BASE_URL: mock.url,
        MAESTRO_API_KEY: 'test-key',
        MAESTRO_MODEL: 'mock-model',
        MAESTRO_WORKSPACE: ws,
      },
      stderr: 'pipe',
    });
    client = new Client({ name: 'maestro-test', version: '1.0.0' });
    await client.connect(transport);
    close = async () => {
      await client.close();
      await mock.close();
    };
  }, 30_000);

  afterAll(async () => {
    await close?.();
  });

  it('expose les outils de délégation et de contrôle', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['delegate', 'delegate_batch', 'maestro_capabilities', 'task_cancel', 'task_continue', 'task_diff', 'task_events', 'task_list', 'task_resume', 'task_revert', 'task_wait']);
    const delegate = tools.find((t) => t.name === 'delegate')!;
    expect(Object.keys(delegate.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['task', 'workspace', 'verify', 'mode', 'context_files', 'wait_seconds']),
    );
  });

  it('délègue un lot et le retrouve sans le réexécuter', async () => {
    const args = { tasks: [{ id: 'one', task: 'hello', workspace: tmpDir('batch') }] };
    const result = JSON.parse(textOf(await client.callTool({ name: 'delegate_batch', arguments: args })));
    expect(result.exit_code).toBe(0);
    const again = await client.callTool({ name: 'delegate_batch', arguments: { batch_id: result.batch_id } });
    expect(JSON.parse(textOf(again))).toEqual(result);
  });

  it('annonce les capacités locales sans clé ni chemin privé', async () => {
    const r = await client.callTool({ name: 'maestro_capabilities', arguments: {} });
    expect(r.structuredContent).toMatchObject({
      defaultProvider: 'custom', automaticProviderFallback: false,
      features: { osSandbox: false }, freebuff: { configuredWorkers: 2, maxConcurrent: expect.any(Number) },
      api: { freeSlotsThisProcess: expect.any(Number) },
    });
    expect(JSON.parse(textOf(r))).toEqual(r.structuredContent);
    expect(textOf(r)).not.toContain('test-key');
    expect(textOf(r)).not.toContain(JSON.stringify(home).slice(1, -1));
  });

  it('delegate → rapport → diff → revert', async () => {
    const res = await client.callTool({
      name: 'delegate',
      arguments: { task: 'Crée hello.txt contenant bonjour', workspace: ws, verify: 'node -e "process.exit(require(\'fs\').existsSync(\'hello.txt\') ? 0 : 1)"' },
    });
    const report = textOf(res);
    expect((res as TextResult).isError).toBeFalsy();
    expect(report).toContain('TERMINÉE');
    expect(report).toContain('A hello.txt');
    expect(report).toContain('Vérification');
    const id = /\[maestro\] (\S+)/.exec(report)![1]!;

    const page = JSON.parse(textOf(await client.callTool({ name: 'task_events', arguments: { task_id: id, limit: 1 } })));
    expect(page.more).toBe(true);
    expect(page.events[0]).toMatchObject({ actor: 'mcp', type: 'created' });
    const log = fs.readFileSync(path.join(home, 'tasks', id, 'events.jsonl'), 'utf8');
    expect(JSON.parse(log.split('\n')[0]!)).toMatchObject({ actor: 'mcp', type: 'created' });
    const short = textOf(await client.callTool({ name: 'task_wait', arguments: { task_id: id, detail: 'compact' } }));
    expect(short).toContain('Vérification');
    expect(short.length).toBeLessThan(report.length);
    expect(fs.readFileSync(path.join(home, 'tasks', id, 'events.jsonl'), 'utf8')).toContain('avoidedChars');

    const diff = textOf(await client.callTool({ name: 'task_diff', arguments: { task_id: id } }));
    expect(diff).toContain('+bonjour');

    const list = textOf(await client.callTool({ name: 'task_list', arguments: {} }));
    expect(list).toContain(id);

    const revert = textOf(await client.callTool({ name: 'task_revert', arguments: { task_id: id.slice(-4) } }));
    expect(revert).toContain('1 fichier(s) restauré(s)');
    expect(fs.existsSync(path.join(ws, 'hello.txt'))).toBe(false);
  }, 60_000);

  it('renvoie une erreur lisible pour une tâche inconnue', async () => {
    const res = await client.callTool({ name: 'task_wait', arguments: { task_id: 'nope' } });
    expect((res as TextResult).isError).toBe(true);
    expect(textOf(res)).toMatch(/introuvable/);
  });
});
