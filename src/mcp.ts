import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { capabilities } from './capabilities.js';
import { type MaestroConfig, PROVIDER_CHOICES } from './config.js';
import { REASONING_CHOICES } from './freebuff/reasoning.js';
import { startDashboard } from './dashboard.js';
import { describeLedger } from './freebuff/ledger.js';
import { describeClaudeUsage, readClaudeUsage } from './claudeusage.js';
import { ledgerFor } from './freebuff/worker.js';
import { redactSecrets } from './redact.js';
import { fmtCost, fmtTokens, formatList, formatReport } from './report.js';
import { ACTIVE_STATUSES, type Task, TaskStore } from './store.js';
import { TaskInputError, TaskManager } from './tasks.js';
import { VERSION } from './version.js';

const text = (s: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: redactSecrets(s) }], isError });

function fail(err: unknown): CallToolResult {
  const msg = err instanceof TaskInputError ? err.message : `Erreur maestro : ${(err as Error).message}`;
  return text(msg, true);
}

type Extra = {
  _meta?: { progressToken?: string | number };
  sendNotification: (n: { method: 'notifications/progress'; params: { progressToken: string | number; progress: number; total?: number; message?: string } }) => Promise<void>;
};

/** Relaie l'avancement au client MCP (garde la requête « vivante » côté client). */
function progressReporter(extra: Extra): ((t: Task) => void) | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  let last = -1;
  return (t: Task) => {
    if (t.steps === last) return;
    last = t.steps;
    void extra
      .sendNotification({
        method: 'notifications/progress',
        params: { progressToken: token, progress: t.steps, total: t.maxSteps, message: `${t.status} · étape ${t.steps}` },
      })
      .catch(() => undefined);
  };
}

const waitSchema = z
  .number()
  .int()
  .min(0)
  .max(1800)
  .optional()
  .describe("Secondes d'attente max avant de rendre la main (défaut 240). 0 = ne pas attendre (tâche en arrière-plan).");

export async function runMcpServer(cfg: MaestroConfig): Promise<void> {
  const store = new TaskStore(cfg.home);
  const manager = new TaskManager(cfg, store);
  const defaultWorkspace = process.env.MAESTRO_WORKSPACE?.trim() || process.cwd();
  const ledger = ledgerFor(cfg);
  // Les limites Claude (5 h, semaine) terminent chaque rapport dès qu'un relevé existe : Opus peut déléguer davantage quand elles se remplissent.
  const claudeLine = () => {
    const u = readClaudeUsage(cfg.home);
    return u?.limitsAvailable ? `\n${describeClaudeUsage(u)}` : '';
  };
  const report = (t: Task, opts: { hint?: boolean } = {}) => `${formatReport(t, { ...opts, session: describeLedger(ledger.status()) })}${claudeLine()}`;
  const fbDefault = cfg.defaultProvider === 'freebuff';
  const workerLabel = fbDefault ? 'Freebuff (binaire officiel, gratuit)' : `${cfg.provider.name}/${cfg.provider.model}`;

  let dashboardUrl: string | null = null;
  if (cfg.dashboard.enabled) {
    dashboardUrl = await startDashboard({ cfg, store, manager, port: cfg.dashboard.port, quiet: true }).catch(() => null);
  }

  const server = new McpServer(
    { name: 'maestro', version: VERSION },
    {
      instructions: `maestro délègue du travail de code à un worker (par défaut : ${workerLabel}) qui lit, écrit et exécute des commandes dans un dossier. Toi, tu restes l'orchestrateur : tu découpes, tu écris des briefs précis, tu fais vérifier par une commande, tu relis le rapport (et le diff si nécessaire), puis tu valides, corriges via task_continue ou annules via task_revert. Délègue ce qui est long à produire mais simple à vérifier ; garde pour toi ce qui est court mais subtil.${fbDefault ? ' Avec Freebuff : une seule tâche à la fois (file globale), 5 à 60 s par tour, sessions d\'une heure en nombre limité par jour ; si Freebuff est bloqué (connexion, quota), la tâche s\'arrête — passe provider:"deepseek" seulement si l\'utilisateur le veut.' : ''}`,
    },
  );

  server.registerTool(
    'maestro_capabilities',
    {
      title: 'Capacités et disponibilité locale de Maestro',
      description: 'Fournisseur par défaut, modèles et niveaux connus, file Freebuff, fenêtre locale, places API de ce processus et protections. Sans session ni test distant.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const current = capabilities(cfg, manager);
      return { ...text(JSON.stringify(current)), structuredContent: current };
    },
  );

  server.registerTool(
    'delegate',
    {
      title: 'Déléguer une tâche au worker',
      description: `Confie une tâche de code à un worker, puis renvoie un rapport compact : réponse du worker, fichiers modifiés (+/−), résultat de la commande de vérification, alertes de sécurité.

Workers (paramètre provider, défaut "${cfg.defaultProvider}") : "freebuff" = le CLI officiel Freebuff piloté dans un pseudo-terminal (gratuit ; une seule tâche à la fois sur la machine ; 5 à 60 s par tour ; sessions d'une heure, nombre par jour fixé par Freebuff selon le compte et le modèle ; s'arrête sur tout écran de connexion/limite ; paramètre reasoning pour le niveau de réflexion) ; "deepseek" (ou openrouter, ollama…) = worker par API avec outils confinés (clé requise). Aucune bascule automatique entre workers.

Quand déléguer : travail volumineux mais facile à vérifier (générer/porter/traduire du code, boilerplate, tests, refactor mécanique, corrections guidées par un build ou des tests, exploration large en mode readonly). Ne délègue pas ce qui est court mais subtil (sécurité, conception, bug délicat) : fais-le toi-même.

Brief efficace (le worker n'a AUCUN autre contexte que le brief et les fichiers) : objectif, fichiers concernés, contraintes (style, API à respecter, ce qu'il ne faut pas toucher), critères d'acceptation. Donne toujours "verify" (ex. "npm test", "npx tsc --noEmit", "pytest -q") : maestro l'exécute après chaque tour et renvoie automatiquement les échecs au worker (auto_fix_attempts fois) avant de te répondre. Freebuff écrivant lui-même, maestro photographie le dossier avant chaque tour : diff et revert restent exacts ; worktree=true isole la tâche dans un worktree git jetable.

Les tâches "code" d'un même dossier s'exécutent l'une après l'autre ; les tâches "readonly" peuvent tourner en parallèle (wait_seconds=0 puis task_wait).`,
      inputSchema: {
        task: z.string().min(1).describe('Le brief complet et autonome pour le worker (Markdown accepté).'),
        workspace: z
          .string()
          .optional()
          .describe(`Chemin ABSOLU du dossier de travail (racine du projet). Défaut : ${defaultWorkspace}`),
        title: z.string().optional().describe('Titre court affiché dans le tableau de bord.'),
        mode: z.enum(['code', 'readonly']).optional().describe('"code" (défaut) : peut modifier et exécuter. "readonly" : exploration / analyse seulement, la réponse est le résumé.'),
        verify: z.string().optional().describe('Commande shell de vérification exécutée dans le dossier à la fin (code 0 = succès).'),
        auto_fix_attempts: z.number().int().min(0).max(5).optional().describe(`Nombre de relances automatiques si la vérification échoue (défaut ${cfg.limits.autoFixAttempts}).`),
        context_files: z.array(z.string()).optional().describe('Fichiers (relatifs au dossier) à précharger dans le brief pour épargner des étapes au worker.'),
        provider: z.enum(PROVIDER_CHOICES).optional().describe(`Worker : "freebuff" ou un fournisseur d'API (défaut "${cfg.defaultProvider}"). Pas de bascule automatique.`),
        model: z
          .string()
          .optional()
          .describe(`Modèle. Freebuff : id fournisseur/modèle (ex. "deepseek/deepseek-v4-flash", liste : maestro freebuff models) ; défaut : celui choisi dans Freebuff. API : défaut ${cfg.provider.model}.`),
        worktree: z.boolean().optional().describe('Travailler dans un worktree git jetable (dépôt git requis) : ton dossier reste intact ; le diff s\'applique ensuite avec git apply.'),
        reasoning: z.enum(REASONING_CHOICES).optional().describe(`Freebuff : niveau de réflexion du modèle (défaut "${cfg.freebuff.reasoning}"). auto = le plus poussé que le modèle accepte (DeepSeek V4.1 Flash : Max ; Ultra n'existe que sur certains modèles). instant : changements mécaniques triviaux ; balanced : boilerplate, tests simples ; high : code courant ; max/ultra : bug difficile, conception, échec de vérification. Plus haut = tours plus longs.`),
        turn_timeout_seconds: z.number().int().min(30).max(7200).optional().describe(`Freebuff : délai max par tour (défaut ${cfg.freebuff.turnTimeoutSec}s) ; au-delà, interruption propre.`),
        max_steps: z.number().int().min(3).max(300).optional().describe(`Worker API : budget d'étapes (défaut ${cfg.limits.maxSteps}).`),
        wait_seconds: waitSchema,
      },
    },
    async (args, extra) => {
      try {
        const workspace = path.resolve(defaultWorkspace, args.workspace ?? defaultWorkspace);
        const task = manager.start({
          task: args.task,
          workspace,
          title: args.title,
          mode: args.mode,
          verify: args.verify,
          autoFixAttempts: args.auto_fix_attempts,
          contextFiles: args.context_files,
          model: args.model,
          maxSteps: args.max_steps,
          provider: args.provider,
          worktree: args.worktree,
          turnTimeoutSec: args.turn_timeout_seconds,
          reasoning: args.reasoning,
        });
        const final = await manager.wait(task.id, (args.wait_seconds ?? 240) * 1000, progressReporter(extra as Extra));
        return text(report(final));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'task_wait',
    {
      title: 'Attendre / consulter une tâche',
      description: "Attend la fin d'une tâche maestro (jusqu'à wait_seconds) puis renvoie son rapport. Avec wait_seconds=0, renvoie l'état courant immédiatement.",
      inputSchema: {
        task_id: z.string().describe('Identifiant de la tâche (ou ses derniers caractères).'),
        wait_seconds: waitSchema,
      },
    },
    async (args, extra) => {
      try {
        const t = manager.get(args.task_id);
        if (!t) return text(`Tâche introuvable : ${args.task_id}`, true);
        const final = await manager.wait(t.id, (args.wait_seconds ?? 240) * 1000, progressReporter(extra as Extra));
        return text(report(final));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'task_continue',
    {
      title: 'Renvoyer la tâche au worker avec des consignes',
      description:
        "Relance le MÊME worker avec ton retour de relecture (corrections précises, étape suivante, question à approfondir) : il garde son contexte (Freebuff : reprise de la conversation par --continue). La reprise est suspendue si des fichiers suivis ont été retouchés. Pour une tâche terminée, échouée, bloquée, annulée ou interrompue (ex. frontière de session Freebuff).",
      inputSchema: {
        task_id: z.string(),
        message: z.string().min(1).describe('Consignes précises : quoi corriger, où, et le critère de réussite.'),
        verify: z.string().nullable().optional().describe('Remplace la commande de vérification (null pour la retirer).'),
        max_steps: z.number().int().min(3).max(300).optional(),
        reasoning: z.enum(REASONING_CHOICES).optional().describe('Freebuff : change le niveau de réflexion pour cette relance (ex. "max" après un échec).'),
        wait_seconds: waitSchema,
      },
    },
    async (args, extra) => {
      try {
        const t = manager.continue(args.task_id, args.message, { verify: args.verify, maxSteps: args.max_steps, reasoning: args.reasoning });
        const final = await manager.wait(t.id, (args.wait_seconds ?? 240) * 1000, progressReporter(extra as Extra));
        return text(report(final));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'task_diff',
    {
      title: "Voir le diff d'une tâche",
      description:
        "Diff unifié des fichiers modifiés par la tâche (état d'origine → état actuel). Filtre possible sur un fichier ou dossier pour ne relire que les parties à risque et économiser des tokens.",
      inputSchema: {
        task_id: z.string(),
        path: z.string().optional().describe('Fichier ou dossier (relatif au dossier de travail) à afficher seul.'),
        max_chars: z.number().int().min(1000).max(200_000).optional().describe('Troncature (défaut 40000).'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const diff = manager.diff(args.task_id, args.path);
        if (!diff.trim()) return text('Aucune modification (ou fichier non touché par cette tâche).');
        const max = args.max_chars ?? 40_000;
        return text(diff.length > max ? `${diff.slice(0, max)}\n…[diff tronqué : ${diff.length - max} caractères de plus — filtre avec path]` : diff);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'task_revert',
    {
      title: 'Annuler les modifications d\'une tâche',
      description:
        "Restaure les fichiers couverts par le journal ou supprime le worktree de la tâche. Préserve les retouches externes par défaut. Les chemins ignorés, les originaux sensibles et les changements hors journal peuvent nécessiter une intervention manuelle.",
      inputSchema: {
        task_id: z.string(),
        force: z.boolean().optional().describe('Destructif. Autorisation explicite requise pour écraser les retouches ou supprimer un worktree modifié.'),
      },
      annotations: { destructiveHint: true },
    },
    async (args) => {
      try {
        const r = manager.revert(args.task_id, args.force ?? false);
        const lines = [`Tâche ${r.task.id} : ${r.reverted.length} fichier(s) restauré(s).`];
        if (r.reverted.length) lines.push(...r.reverted.map((p) => `  ↺ ${p}`));
        if (r.skipped.length) lines.push(`Préservés (retouche ou restauration incertaine) : ${r.skipped.join(', ')}`);
        if (r.task.otherChanges.length) lines.push(`Non couverts (changés par des commandes) : ${r.task.otherChanges.join(', ')}`);
        return text(lines.join('\n'));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'task_cancel',
    {
      title: 'Annuler une tâche en cours',
      description: 'Arrête une tâche en attente ou en cours (tue aussi la commande en cours). Les fichiers déjà modifiés restent : utilise task_revert pour les restaurer.',
      inputSchema: { task_id: z.string() },
      annotations: { destructiveHint: true },
    },
    async (args) => {
      try {
        const t = manager.cancel(args.task_id);
        const final = await manager.wait(t.id, 15_000);
        return text(report(final, { hint: false }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'task_list',
    {
      title: 'Lister les tâches',
      description: 'Liste les tâches récentes (statut, coût, fichiers) et rappelle la configuration et l\'URL du tableau de bord.',
      inputSchema: {
        workspace: z.string().optional().describe('Filtrer sur un dossier.'),
        status: z.enum(['queued', 'running', 'verifying', 'done', 'failed', 'blocked', 'cancelled', 'interrupted']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const tasks = manager.list({ workspace: args.workspace, status: args.status, limit: args.limit ?? 15 });
        const all = store.list();
        const cost = all.reduce((s, t) => s + t.usage.costUsd, 0);
        const tokens = all.reduce((s, t) => s + t.usage.promptTokens + t.usage.completionTokens, 0);
        const active = all.filter((t) => ACTIVE_STATUSES.has(t.status)).length;
        const header = [
          `maestro ${VERSION} · worker par défaut : ${cfg.defaultProvider} · API : ${cfg.provider.name}/${cfg.provider.model} · ${active} active(s) · total ${all.length} tâches, ${fmtTokens(tokens)} tokens API, ≈${fmtCost(cost)}`,
          describeLedger(ledger.status()),
          describeClaudeUsage(readClaudeUsage(cfg.home)),
          dashboardUrl ? `Tableau de bord : ${dashboardUrl}` : 'Tableau de bord : désactivé ou port occupé (lance `maestro dashboard`).',
        ];
        return text(`${header.join('\n')}\n\n${formatList(tasks)}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[maestro] serveur MCP prêt (worker par défaut : ${cfg.defaultProvider})${dashboardUrl ? ` · ${dashboardUrl}` : ''}\n`);
}
