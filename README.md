# maestro

**Claude Code (Opus) orchestre, un worker DeepSeek bon marché exécute.**

maestro est un serveur MCP pour Claude Code. Opus découpe le travail et écrit un brief précis par tâche. Un
worker DeepSeek lit le code, écrit les fichiers et lance le build et les tests dans le dossier du projet.
maestro **vérifie lui-même** le résultat avec ta commande de test. En cas d'échec, il renvoie l'erreur au
worker, qui corrige. Opus ne reçoit qu'un rapport compact, qu'il valide, fait corriger ou annule.

> Le nom : Opus dirige comme un chef d'orchestre, le worker exécute comme les musiciens.

![Tableau de bord maestro — rapport d'une tâche](docs/dashboard-rapport.png)

---

## Sommaire

1. [Pourquoi](#1-pourquoi)
2. [Ce que fait maestro](#2-ce-que-fait-maestro)
3. [Installation](#3-installation)
4. [Brancher sur Claude Code](#4-brancher-sur-claude-code)
5. [Utilisation](#5-utilisation)
6. [Configuration](#6-configuration)
7. [Tableau de bord](#7-tableau-de-bord)
8. [CLI](#8-cli)
9. [Sécurité](#9-sécurité)
10. [Architecture](#10-architecture)
11. [Pourquoi pas Freebuff ? (étude préalable)](#11-pourquoi-pas-freebuff--étude-préalable)
12. [Développement](#12-développement)
13. [Limites connues](#13-limites-connues)

---

## 1. Pourquoi

| | **Opus (Claude Code)** | **Worker (DeepSeek)** |
|---|---|---|
| Fort en | plan, découpage, relecture critique, décisions | exécution guidée, génération de code en volume, itérations build/test |
| Coût | tokens chers | ~0,15 $ / million de tokens d'entrée (`deepseek-flash`, heures creuses), voire 0 $ en local |
| Rôle | **orchestrateur** : décide, délègue, vérifie | **exécutant** : fait ce que dit le brief |

Un token Opus dépensé à *planifier et juger* est rentable. Un token Opus dépensé à *taper du code répétitif*
est gaspillé. maestro fait payer à Opus seulement le premier.

**Le gain est réel** quand la tâche est longue à produire mais facile à vérifier : tests, boilerplate,
portage, refactor mécanique, corrections guidées par un build. **Il est faible** quand la tâche est courte
mais subtile : dans ce cas, Opus la fait lui-même. Le skill fourni encode cette règle de décision.

## 2. Ce que fait maestro

- **7 outils MCP** pour Opus : `delegate`, `task_wait`, `task_continue`, `task_diff`, `task_revert`,
  `task_cancel`, `task_list`.
- **Un agent worker complet**, avec les outils `list_dir`, `find_files`, `search`, `read_file`,
  `write_file`, `edit_file`, `delete_file`, `run_command` et `finish`. Tous sont confinés au dossier de
  travail.
- **Vérification serveur** : maestro exécute la commande `verify` (code 0 = succès) au lieu de croire le
  worker sur parole. En cas d'échec, la sortie est renvoyée au worker jusqu'à `auto_fix_attempts` fois
  (2 par défaut), sans consommer de tokens Opus.
- **Journal, diff et revert sans git** : l'état d'origine de chaque fichier touché est sauvegardé.
  `task_diff` montre exactement ce que la tâche a changé, et `task_revert` restaure tout. Un fichier
  retouché depuis n'est pas écrasé sans `force`.
- **Détection des effets de bord** : dans un dépôt git, les fichiers modifiés par des commandes
  (`npm install`, générateurs…) sont listés dans le rapport.
- **Continuation** : `task_continue` relance le même worker, qui garde tout son contexte. C'est bien moins
  cher que de recommencer.
- **Concurrence maîtrisée** : les tâches `code` d'un même dossier passent l'une après l'autre, même entre
  plusieurs sessions Claude (verrou inter-processus). Les tâches `readonly` tournent en parallèle.
- **Robustesse** : relances avec backoff sur 429/5xx, budget d'étapes et de temps, détection de boucles,
  compaction du contexte, reprise propre après un crash (tâche marquée « interrompue »), annulation qui
  tue l'arbre de processus.
- **Coûts** : tokens d'entrée, de cache et de sortie, plus le coût estimé par tâche. La règle des heures
  creuses DeepSeek (-50 %) est appliquée.
- **Tableau de bord web** local, mis à jour en direct.
- **Fournisseur au choix** : DeepSeek, OpenRouter (modèles `:free`), Ollama, LM Studio ou toute API
  compatible OpenAI.
- **Fonctionne sous Windows, macOS et Linux.** Sous Windows, les commandes passent par Git Bash s'il est
  installé, sinon par PowerShell.

## 3. Installation

Prérequis : **Node.js ≥ 20** et une clé API DeepSeek ([platform.deepseek.com](https://platform.deepseek.com)),
ou un autre fournisseur (voir §6).

```powershell
cd C:\Cours\GIT_PERSO\maestro
npm install
npm run build
```

Définis ta clé (une fois, pour ton utilisateur Windows), puis **ouvre un nouveau terminal** :

```powershell
setx DEEPSEEK_API_KEY "sk-..."
```

Vérifie que tout répond, y compris l'appel d'outils du modèle :

```powershell
node dist/cli.js doctor
```

Optionnel : rendre la commande `maestro` disponible partout.

```powershell
npm link
```

## 4. Brancher sur Claude Code

**1. Déclarer le serveur MCP** (portée utilisateur, donc disponible dans tous tes projets) :

```powershell
claude mcp add maestro --scope user -- node C:/Cours/GIT_PERSO/maestro/dist/cli.js mcp
```

Ou bien, pour un seul projet, ajoute à la racine de ce projet un fichier `.mcp.json` :

```json
{
  "mcpServers": {
    "maestro": {
      "command": "node",
      "args": ["C:/Cours/GIT_PERSO/maestro/dist/cli.js", "mcp"]
    }
  }
}
```

La clé est lue depuis `DEEPSEEK_API_KEY`. Tu peux aussi la passer avec `claude mcp add … -e DEEPSEEK_API_KEY=sk-…`,
mais elle est alors stockée dans la configuration de Claude Code.

**2. Installer le skill** qui apprend à Opus *quand* déléguer, *comment* écrire un brief et *comment*
relire sans gaspiller :

```powershell
node dist/cli.js install-skill
```

Le skill est copié dans `~/.claude/skills/maestro/`. Redémarre ensuite la session Claude Code.

## 5. Utilisation

Dans Claude Code, demande simplement :

> « Délègue à maestro l'écriture des tests unitaires de `src/parser.ts`, vérifie avec `npm test`. »

Opus appelle alors :

```text
delegate(
  task: "Objectif : tests unitaires complets pour src/parser.ts …\nContraintes : vitest, pas de nouvelle dépendance …",
  workspace: "C:/projets/app",
  verify: "npm test",
  context_files: ["src/parser.ts", "test/lexer.test.ts"]
)
```

et reçoit un rapport de ce type :

```text
[maestro] 20261218-112540-7d31 — TERMINÉE ✓ · 6 étapes · 2s · 31.1k tokens · ≈$0.0030 · deepseek-flash
Titre : Ajouter sub() + tests

Résumé du worker :
- math.js : ajout de `sub(a, b)` exportée à côté de `add`.
- test/math.test.js : tests de add et sub.
- Vérification : `node test/math.test.js` OK (après correction de l'ordre des opérandes).

Fichiers modifiés (2, +10 −1) :
  M math.js (+5 −1)
  A test/math.test.js (+5 −0)

Vérification : `node test/math.test.js` → OK · tentative 2/3 · 94ms
```

Ensuite, Opus décide de la suite :

| Outil | Rôle |
|---|---|
| `task_diff` | relire le diff, éventuellement d'un seul fichier (`path`) pour économiser des tokens |
| `task_continue` | renvoyer des corrections précises au même worker |
| `task_revert` | tout annuler |
| `task_wait` | attendre une tâche lancée en arrière-plan (`wait_seconds: 0`) |
| `task_cancel` | arrêter une tâche en cours |
| `task_list` | historique, coût cumulé, URL du tableau de bord |

**Modes :**
- `code` (par défaut) : le worker lit, écrit et exécute. Le livrable est le diff.
- `readonly` : il explore et lit seulement. Le livrable est son résumé, avec des références `fichier:ligne`.
  Pratique pour cartographier un code inconnu sans charger Opus.

## 6. Configuration

Par ordre de priorité : variables d'environnement, puis `~/.maestro/config.json` (à créer avec
`maestro init`), puis les valeurs par défaut.

| Variable | Rôle | Défaut |
|---|---|---|
| `MAESTRO_PROVIDER` | `deepseek` · `openrouter` · `ollama` · `lmstudio` · `custom` | `deepseek` |
| `MAESTRO_MODEL` | modèle du worker | `deepseek-flash` |
| `MAESTRO_BASE_URL` | URL d'une API compatible OpenAI | selon le fournisseur |
| `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` / `MAESTRO_API_KEY` | clé API | — |
| `MAESTRO_THINKING` | `enabled` / `disabled` (mode réflexion DeepSeek) | défaut du fournisseur |
| `MAESTRO_REASONING_EFFORT` | `low` / `high` / `max` | défaut du fournisseur |
| `MAESTRO_MAX_STEPS` | budget d'étapes par tâche | 60 |
| `MAESTRO_TASK_TIMEOUT` | durée max d'une passe (s) | 1800 |
| `MAESTRO_AUTOFIX` | relances automatiques si `verify` échoue | 2 |
| `MAESTRO_MAX_CONCURRENT` | tâches simultanées par processus | 3 |
| `MAESTRO_DASHBOARD` / `MAESTRO_DASHBOARD_PORT` | tableau de bord intégré au serveur MCP | activé / 4317 |
| `MAESTRO_SHELL` | shell des commandes du worker | Git Bash sous Windows, sinon bash |
| `MAESTRO_HOME` | dossier des tâches et de la configuration | `~/.maestro` |
| `MAESTRO_WORKSPACE` | dossier de travail par défaut | dossier courant du serveur |

**Exemple de `~/.maestro/config.json` :**

```json
{
  "provider": "deepseek",
  "model": "deepseek-flash",
  "extraBody": { "reasoning_effort": "high" },
  "limits": { "maxSteps": 80, "autoFixAttempts": 3 },
  "dashboard": { "enabled": true, "port": 4317 },
  "blockedCommands": ["\\bterraform\\s+apply\\b"]
}
```

**Fournisseurs :**

| Fournisseur | Coût | Notes |
|---|---|---|
| `deepseek` | `deepseek-flash` : 0,30 $ / 1,20 $ par M tokens (entrée / sortie), **moitié prix hors pointe**, cache à 0,006 $ | Recommandé. Pour plus de qualité : `deepseek-v4-pro` |
| `openrouter` | modèles `:free` gratuits (≈ 50 requêtes/jour, 1 000 avec 10 $ de crédit) | Défaut : `z-ai/glm-5.3:free`. Seuls les modèles qui gèrent les appels d'outils conviennent (en décembre 2026, aucun DeepSeek gratuit n'en fait partie) |
| `ollama` / `lmstudio` | gratuit, en local | Il faut un modèle qui gère bien les appels d'outils (ex. `qwen3-coder`) |
| `custom` | — | Toute API `/chat/completions` compatible OpenAI |

Les tarifs DeepSeek datent de décembre 2026 (pointe : 01–04 h et 06–10 h UTC en semaine). Tu peux les
surcharger via `"pricing": { "<modèle>": { "inputMiss": …, "inputHit": …, "output": … } }`.

## 7. Tableau de bord

Le serveur MCP le démarre automatiquement sur **http://127.0.0.1:4317**. Tu peux aussi le lancer à part :

```powershell
node dist/cli.js dashboard
```

- Liste des tâches de toutes les sessions et de tous les projets, avec filtres et recherche.
- Par tâche : activité en direct (chaque appel d'outil, ses résultats, les vérifications), rapport,
  diff coloré, brief, étapes, tokens, taux de cache et coût.
- Bouton d'annulation, qui marche aussi pour une tâche lancée par un autre processus.
- Liens directs : `http://127.0.0.1:4317/#<id>/diff`.

![Diff d'une tâche](docs/dashboard-diff.png)

## 8. CLI

maestro s'utilise aussi sans Claude, par exemple pour tester un brief :

```text
maestro run "<brief>" [-w dossier] [--verify "npm test"] [--readonly] [--model id] [--context a.ts,b.ts]
maestro tasks                     liste
maestro show <id>                 rapport (id complet ou 4 derniers caractères)
maestro diff <id> [chemin]        diff coloré
maestro continue <id> "<msg>"     relance avec consignes
maestro revert <id> [--force]     annulation
maestro cancel <id>
maestro doctor | init | install-skill | dashboard | mcp
```

## 9. Sécurité

Le worker tourne **avec tes droits**, dans le dossier de travail. maestro applique plusieurs garde-fous,
mais **ce n'est pas un bac à sable système** : pour du code non fiable, utilise un conteneur ou une VM.

- **Chemins** : tout chemin hors du dossier est refusé, y compris via des liens symboliques. `.git` est en
  lecture seule.
- **Secrets** : `.env*` (sauf `.example`), clés `*.pem` et `*.key`, `id_rsa`, `.npmrc`, `credentials.json`…
  sont illisibles par le worker et exclus des recherches. Les clés API (DeepSeek, OpenAI, GitHub, npm, AWS…)
  sont retirées de l'environnement des commandes.
- **Commandes bloquées** : `git commit`/`push`/`reset --hard`/`clean -f`, publications de paquets, `sudo`,
  `rm -rf` hors du projet, `curl … | sh`, arrêt de la machine, formatage de disque. Tu peux ajouter tes
  propres motifs avec `blockedCommands`.
- **Commandes non interactives** : pas de stdin, `CI=1`, délai max avec arrêt de tout l'arbre de processus.
- **Tableau de bord** : écoute sur `127.0.0.1` seulement, contrôle de l'en-tête Host (anti DNS-rebinding),
  CSP stricte, et un en-tête personnalisé exigé pour les actions.
- **Données** : le code que lit le worker est envoyé à ton fournisseur. DeepSeek est hébergé en Chine :
  pour du code confidentiel, préfère un modèle local (Ollama).

## 10. Architecture

```text
 Toi ─► Claude Code (Opus) ──MCP stdio──► maestro (Node/TypeScript)
                                            │
            ┌───────────────────────────────┼─────────────────────────────────┐
            │ TaskManager                   │                                 │
            │  file d'attente, verrou par dossier, annulation, reprise         │
            │       │                                                          │
            │       ▼                                                          │
            │  Worker (boucle agentique) ◄──► API compatible OpenAI (DeepSeek…) │
            │       │ outils confinés                                          │
            │       ▼                                                          │
            │  Workspace + Journal (snapshots → diff/revert) + Shell           │
            │       │                                                          │
            │       ▼                                                          │
            │  Vérification (`verify`) ──échec──► retour au worker (auto-fix)  │
            └───────────────────────────────┬─────────────────────────────────┘
                                            ▼
                        ~/.maestro/tasks/<id>/ (task.json, messages, events, journal)
                                            ▲
                         Tableau de bord http://127.0.0.1:4317 (lecture en direct)
```

| Fichier | Rôle |
|---|---|
| `src/mcp.ts` | serveur MCP : les 7 outils, les notifications de progression |
| `src/tasks.ts` | cycle de vie des tâches, vérification et auto-fix, verrous, détection git |
| `src/agent.ts` | boucle du worker, détection de boucles, compaction, réparation d'historique |
| `src/tools.ts` | outils du worker (lecture, recherche, édition, commandes) |
| `src/provider.ts` | client chat compatible OpenAI, relances, coûts, `reasoning_content` DeepSeek |
| `src/journal.ts` | snapshots, diff, revert, détection des retouches |
| `src/workspace.ts` · `src/policy.ts` · `src/shell.ts` | confinement, politique de commandes, exécution |
| `src/store.ts` · `src/report.ts` | persistance, rapports compacts |
| `src/dashboard.ts` · `assets/dashboard.html` | tableau de bord |
| `skills/maestro/SKILL.md` | règles de délégation et de relecture pour Opus |

## 11. Pourquoi pas Freebuff ? (étude préalable)

Le projet visait au départ Freebuff (gratuit, financé par la publicité). Vérification faite en décembre 2026,
sur le code des paquets npm et l'issue [CodebuffAI/freebuff#947](https://github.com/CodebuffAI/freebuff/issues/947) :

- **La CLI `freebuff` n'a aucun mode non interactif** : `-p`, `--print`, `--headless` et `--json` sont
  refusés, et une entrée redirigée reste bloquée sur la connexion (constaté jusqu'à la v0.2.36). L'issue est
  toujours ouverte, sans réponse des mainteneurs.
- **Le SDK `@codebuff/sdk` (v0.10.7) a son backend codé en dur sur `codebuff.com`** et exige une clé
  Codebuff **payante**. Il ne donne pas accès au quota gratuit de Freebuff.
- Automatiser l'interface texte de Freebuff serait fragile et contournerait son modèle financé par la
  publicité.

Le prix de DeepSeek en direct (quelques centièmes de centime par tâche, voir le rapport ci-dessus) rend
cette contrainte sans intérêt. Pour un coût nul, OpenRouter `:free` et Ollama sont pris en charge.

**Projets voisins étudiés**, dont maestro reprend les meilleures idées :
[PsChina/deepseek-as-subagent](https://github.com/PsChina/deepseek-as-subagent) (séparation lecture/écriture,
sessions reprenables), [gaztrabisme/deepseek-subagent-mcp](https://github.com/gaztrabisme/deepseek-subagent-mcp)
(vérification exécutée par le serveur), [putuandy/claude-opencode-mcp](https://github.com/putuandy/claude-opencode-mcp)
(diff de session), [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server)
(`clink`). Aucun ne réunit à la fois la compatibilité Windows, la vérification avec auto-correction, le
journal diff/revert sans git, le verrou inter-sessions et le tableau de bord.

## 12. Développement

```powershell
npm install
npm test          # compile puis lance les 40 tests (unitaires + bout en bout + serveur MCP réel)
npm run dev       # compilation en continu
```

Les tests de bout en bout utilisent un faux fournisseur compatible OpenAI qui rejoue des scénarios :
réussite, auto-fix, échec de vérification, relance puis revert, annulation, erreur 401, boucle, budget
épuisé, concurrence. Le serveur MCP est testé comme processus réel, via le transport stdio du SDK officiel.

## 13. Limites connues

- Les changements faits **par des commandes** (installations, générateurs) ne sont pas annulés par
  `task_revert`. Ils sont listés dans le rapport (détection via git).
- La politique de commandes est une liste noire : elle protège des erreurs courantes, pas d'un worker
  malveillant.
- La qualité dépend du modèle choisi. Les petits modèles locaux gèrent souvent mal les appels d'outils :
  `maestro doctor` le signale.
- Les tarifs affichés sont des estimations. Fais foi à la facturation de ton fournisseur.
