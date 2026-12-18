# maestro

**Claude Code (Opus) orchestre ; Freebuff, gratuit, exécute. DeepSeek reste disponible, sur demande explicite.**

maestro est un serveur MCP pour Claude Code. Opus découpe le travail et écrit un brief précis par tâche. Le
worker exécute dans le dossier du projet : par défaut **Freebuff**, le CLI officiel et gratuit de Codebuff,
piloté dans un pseudo-terminal ; sur demande, un **worker par API** (DeepSeek, OpenRouter, Ollama…).
maestro **vérifie lui-même** le résultat avec ta commande de test. En cas d'échec, il renvoie l'erreur au
worker, qui corrige. Opus ne reçoit qu'un rapport compact, qu'il valide, fait corriger ou annule.

> Le responsable du projet a reçu une autorisation pour automatiser Freebuff avec maestro.
> Voir [Automatisation de Freebuff](#10-automatisation-de-freebuff) pour le périmètre et les conditions générales.

> Le nom : Opus dirige comme un chef d'orchestre, le worker exécute comme les musiciens.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/tableau-de-bord-sombre.png">
  <img alt="Tableau de bord maestro : liste des tâches, activité en direct d'une tâche Freebuff, limites Claude et session Freebuff dans l'en-tête" src="docs/images/tableau-de-bord-clair.png">
</picture>

<sub>Le tableau de bord (données de démonstration) : les tâches déléguées, l'activité de Freebuff en direct, la session Freebuff, tes limites Claude et les nouveautés.</sub>

---

## Sommaire

1. [Pourquoi](#1-pourquoi)
2. [Ce que fait maestro](#2-ce-que-fait-maestro)
3. [Installation](#3-installation)
4. [Brancher sur Claude Code](#4-brancher-sur-claude-code)
5. [Utilisation](#5-utilisation)
6. [Les deux workers : matrice de compatibilité](#6-les-deux-workers--matrice-de-compatibilité)
7. [Configuration](#7-configuration)
8. [Tableau de bord et CLI](#8-tableau-de-bord-et-cli)
9. [Sécurité](#9-sécurité)
10. [Automatisation de Freebuff](#10-automatisation-de-freebuff)
11. [Architecture](#11-architecture)
12. [Développement et tests](#12-développement-et-tests)
13. [Limites connues](#13-limites-connues)

---

## 1. Pourquoi

| | **Opus (Claude Code)** | **Worker** |
|---|---|---|
| Fort en | plan, découpage, relecture critique, décisions | exécution guidée, code en volume, itérations build/test |
| Coût | tokens chers | **0 $** avec Freebuff ; ~0,15 $ / M tokens d'entrée avec DeepSeek (heures creuses) |
| Rôle | **orchestrateur** : décide, délègue, vérifie | **exécutant** : fait ce que dit le brief |

Un token Opus dépensé à *planifier et juger* est rentable. Un token Opus dépensé à *taper du code répétitif*
est gaspillé. maestro fait payer à Opus seulement le premier.

**Le gain est réel** quand la tâche est longue à produire mais facile à vérifier : tests, boilerplate,
portage, refactor mécanique, corrections guidées par un build. **Il est faible** quand la tâche est courte
mais subtile : dans ce cas, Opus la fait lui-même. Le skill fourni encode cette règle de décision.

## 2. Ce que fait maestro

- **7 outils MCP** pour Opus : `delegate`, `task_wait`, `task_continue`, `task_diff`, `task_revert`,
  `task_cancel`, `task_list`. Le paramètre `provider` choisit le worker (`freebuff` par défaut).
- **Worker Freebuff** : le binaire officiel, non modifié, lancé dans un pseudo-terminal (ConPTY sous
  Windows). maestro colle le message, suit le tour **par le journal de Freebuff** (aucune minuterie fixe,
  aucune lecture d'écran pour le texte), lit la réponse dans la conversation enregistrée sur disque, et
  reprend la même conversation avec `--continue` pour les corrections.
- **Worker API** : un agent complet avec outils confinés au dossier (`read_file`, `edit_file`,
  `run_command`…), pour DeepSeek, OpenRouter, Ollama, LM Studio ou toute API compatible OpenAI.
- **Vérification serveur** : maestro exécute la commande `verify` (code 0 = succès) après chaque tour.
  En cas d'échec, la sortie est renvoyée au worker jusqu'à `auto_fix_attempts` fois (3 avec Freebuff,
  2 avec l'API), sans consommer de tokens Opus.
- **Instantanés, diff et revert sans git** : avant chaque tour, l'état d'origine des fichiers est
  sauvegardé. `task_diff` montre exactement ce que la tâche a changé et `task_revert` restaure tout.
- **Option `worktree`** : la tâche travaille dans un worktree git jetable ; ton dossier reste intact.
- **Alertes de sécurité** : écritures hors du dossier, commandes normalement interdites exécutées par
  Freebuff, lecture seule non respectée, fichiers non annulables.
- **Niveau de réflexion au choix** par tâche (`reasoning` : Instant, Balanced, High, Max, Ultra, ou
  `auto` = le plus poussé que le modèle accepte), comme le sélecteur de Freebuff.
- **Garde-fous Freebuff** : un seul pseudo-terminal à la fois sur la machine, sessions d'une heure
  suivies avec coupure à la frontière, arrêt net sur tout écran qui demande un humain (connexion, reprise d'une autre
  session, quota, dépense), délai par tour, arrêt de tout l'arbre de processus, aucun orphelin.
- **Tableau de bord web** local : activité en direct, **écran Freebuff retransmis** (publicités comprises),
  décompte de session, diff, alertes.
- **Fonctionne sous Windows, macOS et Linux** (Freebuff validé sous Windows 11, version 0.2.39).

## 3. Installation

Prérequis : **Node.js ≥ 20**.

```powershell
cd C:\Cours\GIT_PERSO\maestro
npm install
npm run build
```

**Worker Freebuff (par défaut)** — installe le CLI officiel puis **connecte-toi toi-même** (maestro ne
franchit jamais l'écran de connexion) :

```powershell
npm install -g freebuff
```

```powershell
freebuff login
```

**Worker API (optionnel, sur demande explicite)** — clé DeepSeek ([platform.deepseek.com](https://platform.deepseek.com)),
puis **ouvre un nouveau terminal** :

```powershell
setx DEEPSEEK_API_KEY "sk-..."
```

Vérifie l'ensemble (binaire, version validée, connexion, pseudo-terminal, sessions du jour, worker API) :

```powershell
node dist/cli.js doctor
```

Optionnel : rendre la commande `maestro` disponible partout avec `npm link`.

## 4. Brancher sur Claude Code

**1. Déclarer le serveur MCP** (portée utilisateur, donc disponible dans tous tes projets) :

```powershell
claude mcp add maestro --scope user -- node C:/Cours/GIT_PERSO/maestro/dist/cli.js mcp
```

Ou bien, pour un seul projet, un fichier `.mcp.json` à la racine :

```json
{
  "mcpServers": {
    "maestro": { "command": "node", "args": ["C:/Cours/GIT_PERSO/maestro/dist/cli.js", "mcp"] }
  }
}
```

**2. Installer le skill**, qui apprend à Opus *quand* déléguer, *comment* écrire un brief, *comment* relire
sans gaspiller, et les limites réelles de chaque worker :

```powershell
node dist/cli.js install-skill
```

Redémarre ensuite la session Claude Code.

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

et reçoit un rapport de ce type (tâche réelle, binaire Freebuff 0.2.39) :

```text
[maestro] 20261218-155308-98ea — TERMINÉE ✓ · freebuff DeepSeek V4.1 Flash Fast · 1 tour(s) · latence moy. 12s (max 12s) · 2 étapes · 16s · $0
Titre : Crée hello.c : un programme C qui affiche exactement "Hello, world!" suivi d'un saut de…
Dossier : C:\projets\hello

Réponse de Freebuff :
J'ai créé `hello.c`, qui affiche `Hello, world!` suivi d'un saut de ligne. Aucun autre fichier source n'a été créé.

- **Créé :** `hello.c`
- **Compilé :** `hello` (exécutable)
- **Exécuté :** sortie `Hello, world!`
- **Vérifié :** la commande d'acceptation `gcc hello.c -o hello && ./hello | grep -qx "Hello, world!"` a renvoyé le code de sortie 0.

Rien n'est laissé de côté.

Fichiers modifiés (2, +6 −0) :
  A hello.c (+6 −0)
  A hello.exe (binaire)

Vérification : `gcc hello.c -o hello && ./hello | grep -qx "Hello, world!"` → OK · tentative 1/4 · 322ms

Suite possible : task_diff (relecture, éventuellement fichier par fichier) · task_continue (reprend la conversation Freebuff, --continue) · task_revert (tout annuler)
```

Ensuite, Opus décide de la suite :

| Outil | Rôle |
|---|---|
| `task_diff` | relire le diff, éventuellement d'un seul fichier (`path`) pour économiser des tokens |
| `task_continue` | renvoyer des corrections précises au même worker (Freebuff : même conversation, `--continue`) |
| `task_revert` | tout annuler (worktree : le supprimer) |
| `task_wait` | attendre une tâche lancée en arrière-plan (`wait_seconds: 0`) |
| `task_cancel` | arrêter une tâche en cours (Freebuff : Échap, puis arrêt propre) |
| `task_list` | historique, décompte des sessions Freebuff, URL du tableau de bord |

Paramètres utiles de `delegate` : `provider` (`freebuff` · `deepseek` · `openrouter` · `ollama` · `lmstudio`
· `custom`), `worktree: true`, `turn_timeout_seconds`, `model` (Freebuff : `fournisseur/modèle`, voir
`maestro freebuff models`), `mode: "readonly"`.

## 6. Les deux workers : matrice de compatibilité

| | **Freebuff (CLI, pseudo-terminal)** | **Worker API (DeepSeek…)** |
|---|---|---|
| Coût | 0 $ | quelques centièmes de centime par tâche |
| Prérequis | `npm i -g freebuff` + `freebuff login` (par toi) | clé API |
| Parallélisme | **une tâche à la fois** sur la machine (file globale) | plusieurs ; `code` sérialisées par dossier |
| Latence | **7 à 13 s** mesurés sur des tâches simples (niveaux Balanced et Max), jusqu'à 60 s annoncés pour des tâches lourdes, par tour + ~2 s de démarrage | quelques secondes par étape |
| Quota | sessions d'**1 h** ; nombre par jour **fixé par Freebuff** (compte, forfait, modèle) ; coupure à la frontière (`interrupted`) | limites du fournisseur |
| Niveau de réflexion | `reasoning` : instant · balanced · high · max · ultra · auto (défaut : le plus poussé du modèle) | `MAESTRO_REASONING_EFFORT` |
| Modèles | ceux de Freebuff (`maestro freebuff models`) ; non premium : `deepseek/deepseek-v4-flash`, `z-ai/glm-5.3-flash` | tout modèle avec appels d'outils |
| Outils du worker | ceux de Freebuff (écriture, commandes, recherche, sous-agents) | outils maestro, confinés au dossier |
| Confinement | **constaté après coup** : instantané avant chaque tour, alertes hors dossier | **appliqué avant** : chemins refusés |
| Commandes interdites | **détectées** dans la conversation et signalées | **bloquées** avant exécution |
| Vérification + auto-correction | oui, dans la même conversation | oui, dans le même contexte |
| Diff / revert | oui (instantanés) | oui (journal des écritures) |
| `task_continue` | `freebuff --continue <conversation>` | historique conservé |
| Annulation | Échap, puis `/exit`, puis arrêt de l'arbre | immédiate |
| Coût affiché | crédits Freebuff (0 en gratuit) | tokens, cache, $ |
| Écrans bloquants | connexion, reprise d'une autre session, quota, dépense : **arrêt sans toucher** | — |

Versions de Freebuff validées de bout en bout : **0.2.39**. Une autre version est refusée (le format du
journal ou de l'écran peut changer) ; `MAESTRO_FREEBUFF_ALLOW_UNTESTED=1` force l'essai.

### Niveau de réflexion

Chaque modèle Freebuff accepte certains niveaux de réflexion (`Tab reasoning` dans le menu `/model`,
sélecteur de Freebuff Desktop). Opus le choisit par tâche avec `reasoning` (ou `--reasoning` en CLI) ;
défaut : `auto`, le plus poussé que le modèle accepte.

| Modèle (0.2.39) | Niveaux | `auto` |
|---|---|---|
| DeepSeek V4.1 Flash · Flash Fast · V4 Pro | Instant · Balanced · High · Max | Max |
| GLM 5.3 Flash | Low · High | High |

**Ultra n'existe pas sur les modèles DeepSeek** : demander `ultra` y donne Max (le rapport le dit). Plus
le niveau est haut, plus un tour est long ; dans le code de Freebuff 0.2.39, le prix d'une heure est fixé
par modèle (aucun lien relevé avec le niveau). maestro écrit le niveau dans `settings.json` (`freebuffReasoningEfforts` et
`freebuffCatalogReasoningEfforts`), vérifie dans la barre d'état que Freebuff l'affiche, alerte sinon, et
restaure les valeurs d'origine à la fin de la tâche.

### Quotas de Freebuff

Freebuff compte en **sessions d'une heure** : la première demande ouvre une heure, qu'une relance de la CLI
reprend (« resuming the hour a previous CLI left behind »), avec un compte à rebours dans les 5 dernières
minutes. Le **nombre d'heures par jour n'est pas fixe** : il dépend du compte, du forfait et du modèle
(dans le binaire 0.2.39 : prix par heure selon le modèle, solde quotidien remis à zéro chaque jour,
forfaits payants Starter 3 · Plus 7 · Pro 11 sessions par jour, accès gratuit limité à une session à la
fois entre CLI et Desktop, heures gagnées par parrainage). maestro ne peut pas lire ton solde sans
utiliser ton jeton, ce qu'il refuse de faire : il suit ses propres sessions, coupe à la frontière d'une
heure, et **s'arrête sur les écrans de limite de Freebuff**, qui font foi. Un plafond local
(`freebuff.sessionsPerDay`) reste possible pour se rationner.

**Ce que maestro lit chez Freebuff** (`~/.config/manicode`) : `freebuff-metadata.json` (version),
l'existence de `credentials.json` (le jeton n'est jamais lu), `projects/<dossier>/chats/<id>/log.jsonl`
(déroulement des tours) et `chat-messages.json` (réponse, outils utilisés). **Ce qu'il écrit** : dans `settings.json`,
le niveau de réflexion et, si tu imposes un modèle, `freebuffModel` ; tout est restauré à la fin de la
tâche (même après un arrêt brutal).

## 7. Configuration

Par ordre de priorité : variables d'environnement, puis `~/.maestro/config.json` (à créer avec
`maestro init`), puis les valeurs par défaut.

| Variable | Rôle | Défaut |
|---|---|---|
| `MAESTRO_DEFAULT_PROVIDER` | worker de `delegate` sans `provider` | `freebuff` |
| `MAESTRO_FREEBUFF_MODEL` | modèle Freebuff imposé (`fournisseur/modèle`) | celui choisi dans Freebuff |
| `MAESTRO_FREEBUFF_TURN_TIMEOUT` | délai max d'un tour (s) | 900 |
| `MAESTRO_FREEBUFF_REASONING` | niveau de réflexion par défaut : `auto` · `instant` · `balanced` · `high` · `max` · `ultra` | `auto` |
| `MAESTRO_FREEBUFF_SESSIONS_PER_DAY` / `_SESSION_MINUTES` | plafond **local** optionnel de sessions par jour (0 = aucun, Freebuff fait foi) / durée d'une session | 0 / 60 |
| `MAESTRO_FREEBUFF_ALLOW_UNTESTED` | accepter une version non validée | non |
| `MAESTRO_FREEBUFF_PERIMETER_SCAN` | balayage des écritures hors dossier | oui |
| `MAESTRO_FREEBUFF_HOME` / `_BIN` | dossier et binaire Freebuff | `~/.config/manicode` |
| `MAESTRO_PROVIDER` | fournisseur du worker API : `deepseek` · `openrouter` · `ollama` · `lmstudio` · `custom` | `deepseek` |
| `MAESTRO_MODEL` · `MAESTRO_BASE_URL` | modèle et URL du worker API | selon le fournisseur |
| `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` / `MAESTRO_API_KEY` | clé API | — |
| `MAESTRO_MAX_STEPS` · `MAESTRO_TASK_TIMEOUT` · `MAESTRO_AUTOFIX` | budgets du worker API | 60 · 1800 s · 2 |
| `MAESTRO_DASHBOARD` / `MAESTRO_DASHBOARD_PORT` | tableau de bord intégré au serveur MCP | activé / 4317 |
| `MAESTRO_HOME` · `MAESTRO_WORKSPACE` | dossier de maestro · dossier de travail par défaut | `~/.maestro` · dossier courant |

**Exemple de `~/.maestro/config.json` :**

```json
{
  "defaultProvider": "freebuff",
  "freebuff": { "model": "deepseek/deepseek-v4-flash", "turnTimeoutSec": 600, "autoFixAttempts": 3 },
  "provider": "deepseek",
  "model": "deepseek-flash",
  "dashboard": { "enabled": true, "port": 4317 },
  "blockedCommands": ["\\bterraform\\s+apply\\b"]
}
```

**Revenir entièrement à DeepSeek** : `"defaultProvider": "deepseek"` (ou `MAESTRO_DEFAULT_PROVIDER=deepseek`).
Aucune bascule automatique n'existe : si Freebuff est bloqué, la tâche s'arrête et le rapport le dit.

**Fournisseurs du worker API :**

| Fournisseur | Coût | Notes |
|---|---|---|
| `deepseek` | `deepseek-flash` : 0,30 $ / 1,20 $ par M tokens (entrée / sortie), **moitié prix hors pointe** | Plus de qualité : `deepseek-v4-pro` |
| `openrouter` | modèles `:free` (≈ 50 requêtes/jour) | Défaut : `z-ai/glm-5.3:free` (appels d'outils requis) |
| `ollama` / `lmstudio` | gratuit, en local | Modèle avec appels d'outils (ex. `qwen3-coder`) |
| `custom` | — | Toute API `/chat/completions` compatible OpenAI |

## 8. Tableau de bord et CLI

Le serveur MCP démarre le tableau de bord sur **http://127.0.0.1:4317** (ou `node dist/cli.js dashboard`) :

- liste des tâches de toutes les sessions, filtres, recherche ;
- par tâche : activité en direct (tours, étapes, outils, vérifications, alertes), **onglet « Écran
  Freebuff »** (l'écran du pseudo-terminal, publicités comprises, rafraîchi chaque seconde), rapport,
  diff coloré, brief ;
- en-tête : état de Freebuff (version, connexion, occupé ou libre), **décompte de la session en cours** et
  sessions restantes aujourd'hui ;
- bouton d'annulation, valable aussi pour une tâche lancée par un autre processus.

C'est la **surface de supervision** : en cas de doute sur ce que fait Freebuff, annule la tâche.

<table>
  <tr>
    <td width="50%"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/rapport-sombre.png">
  <img alt="Onglet Rapport : réponse de Freebuff, fichiers modifiés, vérification" src="docs/images/rapport-clair.png">
</picture></td>
    <td width="50%"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diff-sombre.png">
  <img alt="Onglet Diff : modifications d'une tâche, en couleur" src="docs/images/diff-clair.png">
</picture></td>
  </tr>
  <tr>
    <td align="center"><sub>Rapport : réponse du worker, fichiers modifiés, vérification</sub></td>
    <td align="center"><sub>Diff coloré, fichier par fichier</sub></td>
  </tr>
</table>

```text
maestro run "<brief>" [-w dossier] [--verify "npm test"] [--provider freebuff|deepseek|…] [--worktree]
                      [--turn-timeout 600] [--readonly] [--model id] [--context a.ts,b.ts]
maestro freebuff status          version, connexion, file d'attente, sessions du jour
maestro freebuff models          modèles proposés (menu /model ouvert puis refermé, sans sélection)
maestro tasks | show <id> | diff <id> [chemin] | continue <id> "<msg>" | revert <id> [--force] | cancel <id>
maestro doctor | init | install-skill | dashboard | mcp
```

### Limites de Claude (session 5 h, semaine)

maestro affiche tes limites d'usage de Claude à côté de l'état de Freebuff : dans l'en-tête du tableau de
bord (vert, orange au-delà de 50 %, rouge au-delà de 80 %), à la fin de chaque rapport (pour qu'Opus
délègue davantage quand elles se remplissent) et dans `task_list`. Les chiffres viennent de Claude Code
lui-même, qui les passe à son programme de barre d'état ; maestro ne lit jamais ton jeton Claude.

Branchement, une fois, dans `~/.claude/settings.json` :

```json
{ "statusLine": { "type": "command", "command": "node <dossier de maestro>/dist/statusline.js" } }
```

La barre d'état de Claude Code affiche alors, par exemple :
`maestro ▶ Ajouter les tests · tour 2 · Max │ 5 h 42 % ↻17:30 · sem. 18 % ↻lun. 09:00`.

- Les chiffres datent du dernier rafraîchissement de la barre d'état ; le tableau de bord indique l'heure du
  relevé et le marque « ancien » au-delà de 30 minutes.
- Il faut un abonnement Claude (Pro, Max…) : avec une clé API, Claude Code ne fournit pas de limites.
- L'app de bureau montre aussi ces limites (page « Utilisation ») ; si elle n'exécute pas la barre d'état,
  le relevé se fait quand tu utilises Claude Code dans un terminal.

## 9. Sécurité

Les workers tournent **avec tes droits**. maestro applique des garde-fous, mais **ce n'est pas un bac à
sable système** : pour du code non fiable, utilise un conteneur, une VM ou au minimum `worktree: true`.

**Worker Freebuff.** Freebuff exécute ses propres outils : maestro ne peut pas filtrer ses écritures ni ses
commandes *avant* qu'elles aient lieu. Il compense ainsi :

- **instantané du dossier avant chaque tour**, diff après, revert inchangé ; les fichiers trop gros ou
  ignorés (`node_modules`…) sont listés comme non annulables ;
- **écritures hors du dossier** : chemins des outils d'écriture de Freebuff (certain) et balayage borné
  des dates de modification autour du dossier et dans ton dossier personnel (indice, à vérifier) ;
- **configurations exécutables** surveillées à chaque tour (empreinte avant, comparaison après), même
  dans les dossiers ignorés par le balayage : `~/.claude/settings.json` (hooks), serveurs MCP de
  `~/.claude.json`, agents, commandes et skills de Claude Code, configs Codex, Gemini et Cursor, profils
  bash/zsh/PowerShell, `.gitconfig`, `.ssh`, dossier Démarrage de Windows, `.git/config` et
  `.git/hooks` du dossier ; dans le dossier, `.mcp.json`, `.claude/`, `.github/workflows/`… sont
  signalés en plus du diff (une alerte n'est pas une preuve : Claude Code écrit aussi dans certains de
  ces fichiers) ;
- **commandes** lancées par Freebuff confrontées à la politique de maestro (`git push`, `rm -rf` hors
  projet, `curl | sh`…) et signalées ;
- **secrets** : contenu des `.env` et clés jamais affiché dans les diffs ni les rapports, secrets connus
  (clés `sk-…`, jetons GitHub, AWS…) masqués dans toutes les réponses et dans l'écran retransmis ; les clés d'API des autres outils
  sont retirées de l'environnement de Freebuff ;
- **`worktree: true`** : tâche isolée dans un worktree git jetable ;
- le brief transmis à Freebuff rappelle les règles (rester dans le dossier, pas de commit/push, ne pas
  toucher aux secrets).

**Worker API.** Chemins hors du dossier refusés (liens symboliques compris), `.git` en lecture seule,
secrets illisibles, commandes interdites bloquées avant exécution, commandes non interactives avec délai.

**Tableau de bord.** Écoute sur `127.0.0.1` seulement, contrôle de l'en-tête Host (anti DNS-rebinding),
CSP stricte, en-tête personnalisé exigé pour les actions.

**Données.** Le code lu par le worker part chez son fournisseur. Freebuff indique que certains modèles
gratuits peuvent utiliser les données pour l'entraînement (« May use data for AI training » dans son menu
`/model`) ; DeepSeek est hébergé en Chine. Pour du code confidentiel, préfère un modèle local (Ollama).

## 10. Automatisation de Freebuff

Le responsable du projet a reçu une autorisation pour automatiser Freebuff avec maestro.
Cette autorisation s’applique dans les limites de l’accord reçu. Si tu utilises maestro avec un
autre compte, vérifie les conditions applicables à ce compte.

**Fonctionnement actuel.** Maestro pilote la CLI officielle dans un pseudo-terminal, transmet le
brief et suit la conversation. Quand la commande `verify` échoue, il peut renvoyer le résultat à
Freebuff pour correction, jusqu’à trois fois par défaut. L’onglet « Écran Freebuff » reproduit
le terminal, publicités comprises.

**Limites techniques.** Maestro traite une tâche Freebuff à la fois et suit ses propres fenêtres
de session. Il classe la tâche comme `blocked` lorsqu’il reconnaît une demande de
connexion, de reprise de session, de confirmation de dépense ou un écran de limite. Les
[quotas du compte](#quotas-de-freebuff) et les [garde-fous de sécurité](#9-sécurité) restent distincts
de l’autorisation d’automatiser le client.

**Conditions générales.** La [page publiée par Freebuff](https://freebuff.com/terms-of-service)
indique une mise à jour le **25 novembre 2026** et une entrée en vigueur le **26 décembre 2026**.
La rubrique *Free Access and Human Use* prévoit une exception sur autorisation écrite aux règles
générales d’automatisation et de présence humaine.

Pour choisir le worker API DeepSeek par défaut, définis `MAESTRO_DEFAULT_PROVIDER=deepseek`
ou `"defaultProvider": "deepseek"` dans la configuration. Tu peux toujours sélectionner Freebuff
pour une tâche avec `provider: "freebuff"`.

## 11. Architecture

```text
 Toi ─► Claude Code (Opus) ──MCP stdio──► maestro (Node/TypeScript)
                                            │
   ┌────────────────────────────────────────┼───────────────────────────────────────────┐
   │ TaskManager : files (globale Freebuff, par dossier), annulation, reprise, verrous    │
   │        │                                           │                                 │
   │        ▼ provider = freebuff                        ▼ provider = deepseek…           │
   │  FreebuffSession (pseudo-terminal)            Worker agentique ◄──► API OpenAI-compat │
   │   ├ écran virtuel (xterm headless)             │ outils confinés                      │
   │   ├ log.jsonl → début / étapes / fin de tour   ▼                                      │
   │   └ chat-messages.json → réponse, outils     Journal des écritures                    │
   │        │                                                                              │
   │        ▼ instantané avant / après chaque tour, alertes hors périmètre                 │
   │  Vérification (`verify`) ──échec──► retour au worker (même conversation)              │
   └────────────────────────────────────────┬───────────────────────────────────────────┘
                                            ▼
                 ~/.maestro/tasks/<id>/ (task.json, events, journal, screen.txt, changes.patch)
                                            ▲
                       Tableau de bord http://127.0.0.1:4317 (lecture en direct)
```

| Fichier | Rôle |
|---|---|
| `src/freebuff/resolve.ts` | localisation du binaire officiel, version, refus d'une version non validée |
| `src/freebuff/auth.ts` | présence de la connexion (sans lire le jeton) |
| `src/freebuff/pty.ts` | pseudo-terminal (`node-pty`, repli `@homebridge/node-pty-prebuilt-multiarch`), écran virtuel, arrêt d'arbre |
| `src/freebuff/screen.ts` | états de l'écran : prêt, occupé, écrans bloquants, menu `/model` |
| `src/freebuff/turn.ts` | lecture incrémentale de `log.jsonl`, machine à états d'un tour |
| `src/freebuff/transcript.ts` | lecture de `chat-messages.json` : réponse, outils, commandes |
| `src/freebuff/session.ts` | session : démarrage, collage du message, suivi, interruption, `--continue`, sortie |
| `src/freebuff/model.ts` | `freebuffModel` : écriture puis restauration exacte (marqueur anti-crash) |
| `src/freebuff/reasoning.ts` | niveaux de réflexion : libellés, choix selon le modèle, vérification à l'écran |
| `src/freebuff/ledger.ts` · `lock.ts` | sessions d'une heure (plafond local optionnel) · un seul pseudo-terminal à la fois |
| `src/freebuff/worker.ts` | une passe de tâche Freebuff : tours, vérification, alertes, bilan |
| `src/snapshot.ts` · `src/perimeter.ts` · `src/sentinel.ts` · `src/worktree.ts` · `src/redact.ts` | instantanés · hors périmètre · configurations exécutables · worktree · masquage des secrets |
| `src/mcp.ts` · `src/tasks.ts` | serveur MCP · cycle de vie des tâches, verrous, vérification |
| `src/agent.ts` · `src/tools.ts` · `src/provider.ts` | worker API : boucle, outils, client compatible OpenAI |
| `src/journal.ts` · `src/workspace.ts` · `src/policy.ts` · `src/shell.ts` | diff/revert, confinement, politique, exécution |
| `src/store.ts` · `src/report.ts` · `src/dashboard.ts` · `assets/dashboard.html` | persistance, rapports, tableau de bord |
| `skills/maestro/SKILL.md` | règles de délégation et limites des workers pour Opus |

## 12. Développement et tests

```powershell
npm run dev        # compilation en continu
npm test           # compilation + 90 tests (le test réel est ignoré sans MAESTRO_E2E_FREEBUFF=1)
```

- `test/freebuff.unit.test.ts` : analyse du journal, détection de fin de tour, interruption, absence de
  jeton, écrans, menu `/model`, conversation, `settings.json` (restauration), sessions, verrou, secrets,
  hors périmètre, instantanés — sur des **fixtures tirées du vrai binaire 0.2.39** (anonymisées).
- `test/freebuff.e2e.test.ts` : TaskManager complet dans un **vrai pseudo-terminal**, avec un faux binaire
  (`test/fixtures/fake-freebuff.mjs`, réservé aux tests) : vérification et correction, `--continue`,
  connexion absente, écrans bloquants sans aucune touche, délai par tour avec arrêt de l'arbre (aucun
  orphelin), annulation, file globale, écriture hors dossier, commande interdite, modèle restauré, version
  non validée, lecture seule, worktree.
- `test/freebuff.real.test.ts` : **le vrai binaire**, sans simulation (hello.c, vérification gcc, puis
  `task_continue`). Il consomme des tours de ta session, il ne tourne donc que sur demande :

```powershell
$env:MAESTRO_E2E_FREEBUFF = "1"; npx vitest run test/freebuff.real.test.ts
```

### Nouveautés (à chaque commit)

Le tableau de bord a un onglet « Nouveautés » alimenté par [NOUVEAUTES.md](NOUVEAUTES.md). Quand un commit
change quelque chose pour l'utilisateur, ajoute une ligne sous la date du jour (la plus récente en haut) :

```markdown
## 2026-12-18
- Nouveau : tes limites Claude (5 h et semaine) s'affichent dans le tableau de bord.
- Amélioré : … · Corrigé : … · Retiré : …
```

Une phrase courte, sans jargon, sur ce que l'utilisateur voit ou peut faire. Rien pour un changement purement
interne (refactorisation, tests, typage). `npm test` vérifie le format.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/nouveautes-sombre.png">
  <img alt="Onglet Nouveautés : changements récents, étiquetés Nouveau, Amélioré, Corrigé" src="docs/images/nouveautes-clair.png" width="760">
</picture>

## 13. Limites connues

- **Freebuff n'a pas d'interface programmable** : maestro dépend du format de son journal, de ses fichiers
  de conversation et de quelques textes d'écran. Une mise à jour peut les changer, d'où le refus des
  versions non validées. Le lanceur npm peut mettre le binaire à jour au démarrage de `freebuff` :
  après une mise à jour, relance `npm test` et le test réel avant d'ajouter la version à
  `freebuff.testedVersions`.
- Le **décompte des sessions** est tenu par maestro (fenêtre d'une heure ouverte au premier tour) ; il ne
  voit ni ton solde d'heures ni les sessions ouvertes à la main dans Freebuff ou Freebuff Desktop. Les
  écrans de Freebuff (« Session limit reached », « Not enough hours ») font foi : maestro s'y arrête.
- Le niveau de réflexion des modèles absents de la table de maestro (nouveaux modèles) est laissé à
  Freebuff ; le rapport l'indique.
- Freebuff peut passer de **DeepSeek V4.1 Flash Fast** (premium) à **DeepSeek V4.1 Flash** (« 10/17 »)
  quand le premier est indisponible ; le rapport indique le modèle réellement affiché à la fin du tour.
- **Freebuff Desktop ouvert** : l'offre gratuite partage une session entre CLI et Desktop ; si Freebuff
  propose de reprendre l'autre session, maestro s'arrête (`blocked`) au lieu de la prendre.
- Les écritures de Freebuff ne sont pas filtrées en amont : seulement constatées, annulables dans le
  dossier, signalées au-dehors.
- Le worker API dépend de la qualité des appels d'outils du modèle : DeepSeek et Qwen3-Coder s'en sortent
  bien ; les petits modèles locaux beaucoup moins.
- Les changements faits par des commandes hors du dossier suivi (installations globales, `node_modules`)
  ne sont pas annulés par `task_revert` : le rapport les liste.
