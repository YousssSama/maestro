import fs from 'node:fs';
import path from 'node:path';

/** Conversation Freebuff telle qu'écrite dans chat-messages.json. */

export interface FbBlock {
  type: string;
  textType?: string;
  content?: unknown;
  toolName?: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
  output?: unknown;
}

export interface FbMessage {
  id?: string;
  variant: string;
  content?: unknown;
  blocks?: FbBlock[];
  isComplete?: boolean;
  credits?: number;
  completionTime?: string;
  timestamp?: unknown;
}

export interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
  output: string;
}

export interface TurnDigest {
  complete: boolean;
  /** Réponse finale (blocs de texte hors raisonnement). */
  text: string;
  tools: ToolUse[];
  credits: number;
  completionTime?: string;
}

export function readTranscript(chatDir: string): FbMessage[] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(chatDir, 'chat-messages.json'), 'utf8')) as unknown;
    return Array.isArray(raw) ? (raw as FbMessage[]) : null;
  } catch {
    return null;
  }
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined || v === null) return '';
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Nombre de messages « user » (sert à repérer la réponse au message que maestro vient d'envoyer). */
export function userCount(messages: FbMessage[] | null): number {
  return (messages ?? []).filter((m) => m.variant === 'user').length;
}

/**
 * Résume la réponse de Freebuff qui suit le n-ième message utilisateur (1 = premier).
 * Sans n : la dernière réponse.
 */
export function digestTurn(messages: FbMessage[], userIndex?: number): TurnDigest | null {
  let seen = 0;
  let start = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.variant !== 'user') continue;
    seen++;
    if (userIndex === undefined || seen === userIndex) start = i;
  }
  if (start < 0) return null;
  const ais: FbMessage[] = [];
  for (const m of messages.slice(start + 1)) {
    if (m.variant === 'user') break; // réponse au message suivant
    if (m.variant === 'ai') ais.push(m);
  }
  if (!ais.length) return null;
  const tools: ToolUse[] = [];
  const texts: string[] = [];
  let credits = 0;
  let complete = true;
  let completionTime: string | undefined;
  for (const ai of ais) {
    complete = complete && ai.isComplete !== false;
    credits += typeof ai.credits === 'number' ? ai.credits : 0;
    completionTime = ai.completionTime ?? completionTime;
    const blocks = ai.blocks ?? [];
    if (!blocks.length && ai.content) texts.push(asText(ai.content));
    for (const b of blocks) {
      if (b.type === 'text' && b.textType !== 'reasoning') {
        const t = asText(b.content).trim();
        if (t) texts.push(t);
      } else if (b.type === 'tool') {
        tools.push({ id: b.toolCallId ?? `${tools.length}`, name: b.toolName ?? 'outil', input: b.input ?? {}, output: asText(b.output) });
      }
    }
  }
  return { complete, text: texts.join('\n\n').trim(), tools, credits, completionTime };
}

const WRITE_TOOLS = /^(write_file|str_replace|create_file|edit_file|delete_file|apply_patch|write_todos_file)$/;

/** Chemins visés par les outils d'écriture de Freebuff (pour repérer les écritures hors dossier). */
export function writtenPaths(tools: ToolUse[]): string[] {
  const out: string[] = [];
  for (const t of tools) {
    if (!WRITE_TOOLS.test(t.name)) continue;
    for (const key of ['path', 'file_path', 'filePath', 'target']) {
      const v = t.input[key];
      if (typeof v === 'string' && v.trim()) out.push(v.trim());
    }
  }
  return out;
}

/** Commandes lancées par Freebuff pendant le tour. */
export function commands(tools: ToolUse[]): string[] {
  return tools.filter((t) => t.name === 'run_terminal_command' && typeof t.input.command === 'string').map((t) => String(t.input.command));
}
