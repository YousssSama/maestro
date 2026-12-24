# maestro

**Claude Code (Opus) pilote le projet. Freebuff exécute par défaut.**

Tu décris le résultat attendu à Opus. Il choisit le découpage, délègue recherches, propositions, code
et tests, puis arbitre et valide. Maestro fournit un rapport compact, un diff ciblable et une
vérification automatique facultative. L’objectif est de limiter les tokens d’Opus tout en lui
laissant la responsabilité du résultat.

Freebuff utilise le modèle choisi dans sa CLI, par exemple DeepSeek. Sélectionner
`provider: "deepseek"` appelle directement l’API DeepSeek avec sa propre facturation. Maestro
ne bascule jamais automatiquement d’un fournisseur à un autre.

> Le responsable du projet a reçu une autorisation pour automatiser Freebuff avec maestro.
> Voir [Automatisation de Freebuff](#10-automatisation-de-freebuff) pour le périmètre et les conditions générales.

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

Pour une application de sport avec un chronomètre, Opus peut demander au worker de comparer les
solutions de gestion du temps. Il choisit le comportement en pause et à la reprise, puis lui confie
l’implémentation et les tests. Il relit les changements sensibles et s’assure que le chronomètre
respecte les critères convenus. Une correction ciblée peut repartir dans la même conversation.

La délégation est une préférence. Le découpage, l’effort de réflexion et la méthode de validation
dépendent de la tâche. Les limites techniques indiquées ici évoluent avec l’implémentation.
Les autorisations et les règles de sécurité s’appliquent à chaque stratégie.

## 2. Ce que fait maestro

- **Outils MCP** disponibles pour Opus, dont `maestro_capabilities`, `delegate`, `task_wait`,
  `task_continue`, `task_diff`, `task_revert`, `task_cancel` et `task_list`.
- **Capacités locales** via `maestro_capabilities`, `maestro capabilities` ou `GET /api/capabilities`.
  La réponse indique les réglages, niveaux connus, verrou Freebuff, fenêtre locale, protections et
  places API du processus interrogé (inconnues en CLI autonome). Cette consultation n’ouvre aucune
  session et ne teste ni l’accès distant ni le quota réel du compte.
- **Worker Freebuff** : le binaire officiel, non modifié, lancé dans un pseudo-terminal (ConPTY sous
  Windows). maestro colle le message, suit le tour **par le journal de Freebuff** (aucune minuterie fixe,
  aucune lecture d'écran pour le texte), lit la réponse dans la conversation enregistrée sur disque, et
  reprend la même conversation avec `--continue` pour les corrections.
- **Worker API** avec outils de fichiers limités au dossier et politique de commandes pour DeepSeek,
  OpenRouter, Ollama, LM Studio ou une API compatible.
- **Vérification facultative en mode code** avec `verify` (code 0 attendu). En cas d’échec, Maestro
  peut transmettre la sortie au worker pour correction. Le plafond `auto_fix_attempts` vaut par défaut
  3 avec Freebuff et 2 avec l’API. La valeur 0 conserve le contrôle et désactive les relances.
- **Journal sans Git** pour examiner et restaurer les fichiers couverts. Freebuff utilise des instantanés
  par tour, y compris si un écran bloquant interrompt la tâche. Voir les [limites](#9-sécurité).
- **Option `worktree`** pour travailler depuis HEAD dans un worktree Git détaché. Les modifications
  locales non commitées restent dans le dossier source.
- **Alertes de sécurité** : écritures hors du dossier, commandes normalement interdites exécutées par
  Freebuff, lecture seule non respectée, fichiers non annulables.
- **Niveau de réflexion au choix** par tâche (`reasoning` : Adaptive, Instant, Balanced, High, Max, Ultra, ou
  `auto` = le plus poussé que le modèle accepte), comme le sélecteur de Freebuff.
- **Supervision Freebuff** avec file d’attente, suivi des fenêtres de session, reconnaissance des
  écrans bloquants, délai par tour et arrêt de l’arbre de processus.
- **Tableau de bord local** avec activité, décompte de session, diff et alertes. L’écran du terminal
  reste désactivé par défaut.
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

Voici un exemple de rapport issu d’une autre tâche, exécutée avec Freebuff 0.2.39.

```text
[maestro] 20261218-155308-98ea — TERMINÉE ✓ · freebuff DeepSeek V4.1 Flash Fast · 1 tour(s) · latence moy. 12s (max 12s) · 2 étapes · 16s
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

Suite possible : task_diff (relecture, éventuellement fichier par fichier) · task_continue (reprend la conversation Freebuff, --continue) · task_revert (fichiers couverts)
```

Ensuite, Opus décide de la suite :

| Outil | Rôle |
|---|---|
| `maestro_capabilities` | consulter la configuration active et la disponibilité locale |
| `delegate_batch` | lancer un lot avec dépendances ou consulter son `batch_id` |
| `task_events` | lire le journal attribué, page par page |
| `task_diff` | relire le diff, éventuellement d'un seul fichier (`path`) pour économiser des tokens |
| `task_resume` | reprendre après interruption (`maestro resume <id>`) ou récupérer une réponse sans nouvel envoi |
| `task_continue` | renvoyer des corrections précises au même worker (Freebuff : même conversation, `--continue`) ; sur une tâche en cours, consigne transmise au prochain tour |
| `task_revert` | prévisualiser avec `dry_run: true` (`maestro revert <id> --dry-run`), puis restaurer les fichiers couverts ou supprimer le worktree après contrôle |
| `task_wait` | attendre une tâche lancée en arrière-plan (`wait_seconds: 0`) |
| `task_cancel` | arrêter une tâche en cours (Freebuff : Échap, puis arrêt propre) |
| `task_list` | historique, décompte des sessions Freebuff, URL du tableau de bord |

Paramètres utiles de `delegate` : `provider` (`freebuff` · `deepseek` · `openrouter` · `ollama` · `lmstudio`
· `custom`), `worktree: true`, `turn_timeout_seconds`, `model` (Freebuff : `fournisseur/modèle`, voir
`maestro freebuff models`), `mode: "readonly"`.

## 6. Les deux workers : matrice de compatibilité

| | **Freebuff (CLI, pseudo-terminal)** | **Worker API (DeepSeek…)** |
|---|---|---|
| Coût | dépend de l’offre et du modèle | dépend du fournisseur et de l’usage |
| Prérequis | CLI installée et connexion personnelle | clé selon le fournisseur |
| Parallélisme | 1 à 4 profils indépendants, un terminal par profil | plusieurs places par processus, écritures sérialisées par dossier |
| Quota | fenêtres locales de 60 min par défaut, limites réelles gérées par Freebuff | limites du fournisseur |
| Niveau de réflexion | `reasoning` : adaptive (défaut) · instant · balanced · high · max · ultra · auto (maximum) | `MAESTRO_REASONING_EFFORT` |
| Modèles | ceux que ton compte propose (`maestro freebuff models`) ; une session garde son modèle d'ouverture | tout modèle avec appels d'outils |
| `readonly` | copie temporaire filtrée | outils de lecture uniquement |
| Contrôle des écritures | instantanés et alertes après le tour | contrôle des chemins des outils de fichiers |
| Politique de commandes | détection après coup dans les traces disponibles | contrôle avant exécution par Maestro |
| Vérification + auto-correction | oui, dans la même conversation | oui, dans le même contexte |
| Diff / revert | oui (instantanés) | oui (journal des écritures) |
| `task_continue` | `freebuff --continue <conversation>` | historique conservé |
| Annulation | Échap, puis `/exit`, puis arrêt de l'arbre | immédiate |
| Suivi de l’usage | tours et durée, crédits selon les traces disponibles | tokens, cache, coût estimé |
| Écrans bloquants | connexion, reprise d'une autre session, quota, dépense : **arrêt sans toucher** | — |

Versions de Freebuff validées de bout en bout : **0.2.39**. Une autre version est refusée (le format du
journal ou de l'écran peut changer) ; `MAESTRO_FREEBUFF_ALLOW_UNTESTED=1` force l'essai.

### Modèle Freebuff

Freebuff choisit lui-même son modèle, sauf si tu en demandes un : `model` dans `delegate` ou `task_continue`,
`--model` en CLI, le menu de relance du tableau de bord ou `freebuff.model` dans la config. Deux limites viennent de
Freebuff :

- **Une session reste sur son modèle.** Freebuff lie chaque session d'une heure au modèle choisi à son ouverture.
  Pendant cette heure, il ignore tout autre choix. Le tableau de bord bloque alors le menu et affiche l'heure de fin.
  Si une tâche demande quand même un autre modèle, elle s'exécute avec celui de la session. Le rapport l'indique
  (« deepseek/deepseek-v4-pro non appliqué »), avec l'explication.
- **Le catalogue dépend du compte.** `maestro freebuff models` lit le menu `/model` sans rien sélectionner et
  enregistre la liste. Le tableau de bord ne propose ensuite que les modèles disponibles. Exemple en
  décembre 2026 sur un compte gratuit : DeepSeek V4.1 Flash Fast (recommandé) et DeepSeek V4.1 Flash. Les modèles
  « Paid plan » demandent un abonnement.

### Niveau de réflexion

Chaque modèle Freebuff accepte certains niveaux de réflexion (`Tab reasoning` dans le menu `/model`,
sélecteur de Freebuff Desktop). Opus le choisit par tâche avec `reasoning` (ou `--reasoning` en CLI) ;
le nouveau défaut `adaptive` choisit Balanced pour une lecture courte ou un renommage, High
pour une implémentation usuelle et Max pour une tâche complexe ou une nouvelle passe. Un
réglage explicite reste prioritaire. `auto` conserve le maximum connu du modèle. Chaque choix
est appliqué au lancement du processus, les corrections dans le même terminal gardent ce réglage.

Avec `alternatives: 3` (`maestro run "Conception du chrono" --alternatives 3`), le worker
compare plusieurs architectures en lecture seule. Opus tranche ensuite. Le réglage accepte
deux à quatre propositions. Si une fenêtre récente de Claude atteint 75 % ou 90 % d’utilisation,
`maestro_capabilities` recommande respectivement une délégation accrue ou le regroupement des
recherches. Le brief demande alors une synthèse concise. Les relevés anciens ou expirés sont
écartés. Le fournisseur choisi reste le même.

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

### Mesurer la consommation d’Opus

Les rapports MCP se raccourcissent à partir de 75 % de quota utilisé sur une fenêtre récente.
`task_wait` accepte `detail: "full"` ou `"compact"`. L’événement `report_size` mesure la différence
de longueur entre le rapport détaillé et celui envoyé. Une longueur de texte ne permet pas de
déduire la facture ni le nombre exact de tokens.

Si la barre d’état fournit la session et les compteurs cumulés d’entrée et de sortie, encadre
deux essais comparables avec les commandes suivantes. Utilise le même modèle, le même objectif,
un état initial équivalent et une session dédiée par essai. Attends l’actualisation après chaque essai.

```sh
maestro measure chrono direct start
# Réaliser l’essai avec Claude seul
maestro measure chrono direct stop
maestro measure chrono delegated start
# Refaire l’essai avec délégation
maestro measure chrono delegated stop
```

`difference` donne les tokens Claude observés en direct moins ceux observés en délégation.
La mesure inclut toute activité de la session sur l’intervalle. Elle exclut les tokens du worker
et ne prouve pas une économie pour d’autres tâches. Sans les deux relevés, aucun gain n’est annoncé.

### Lots de tâches

`maestro batch lot.json` résout les chemins depuis le dossier du fichier. En MCP, passe
`tasks` à `delegate_batch` et éventuellement `wait_seconds: 0`. Consulte ensuite le lot avec
`delegate_batch({batch_id})` ou `maestro batch-status <id>`. Le serveur qui planifie le lot doit
rester actif. Un lot contient de 1 à 64 tâches avec un identifiant unique.

```json
{
  "tasks": [
    { "id": "api", "task": "Ajoute la route chrono", "workspace": "api", "verify": "npm test" },
    { "id": "ui", "task": "Crée la vue chrono", "workspace": "ui", "verify": "npm test" },
    { "id": "revue", "task": "Vérifie le contrat entre api et ui", "depends_on": ["api", "ui"], "mode": "readonly" }
  ]
}
```

Le graphe est validé avant lancement. Une dépendance exige une tâche terminée sans incident
à examiner. Chaque tâche peut avoir son propre `verify`. Les dépendances règlent l’ordre,
sans fusionner les worktrees ni transmettre les réponses comme instructions. Le bilan conserve
les identifiants individuels. Codes de sortie du lot : 0 succès, 1 échec, 2 blocage ou revue,
3 annulation, 4 configuration ou connexion, 5 version incompatible. Ctrl+C annule le lot en CLI.

### Plusieurs workers Freebuff

`maestro status` affiche les profils configurés, les fenêtres locales et les tâches. Maestro prévoit
deux places par défaut. Le premier profil est celui de la CLI habituelle. Pour activer le deuxième
si ton accord le permet, lance `maestro freebuff login 2` et termine la connexion. Les profils
supplémentaires ont chacun un répertoire sous `~/.maestro/freebuff-workers/`, leurs réglages,
leurs conversations et leur verrou. Maestro ne copie aucun jeton. L’existence d’un fichier de
connexion reste une indication locale. Seul Freebuff peut confirmer la disponibilité simultanée.

Lance des tâches dans des dossiers indépendants ou des worktrees distincts. Un dossier et ses sous-dossiers partagent l’exclusion en écriture entre les
processus qui utilisent le même répertoire Maestro. Si plusieurs conversations apparaissent
au démarrage, le worker s’arrête avant l’envoi. Une reprise retrouve son profil. Un écran bloquant met le profil en pause.
Après intervention, reprends la tâche ou lance `maestro freebuff unblock 2` pour le réactiver.
Les autres profils disponibles traitent les tâches indépendantes. Le plafond local journalier
s’applique à l’ensemble des profils. Les limites du fournisseur continuent de s’appliquer.

## 7. Configuration

Par ordre de priorité : variables d'environnement, puis `~/.maestro/config.json` (à créer avec
`maestro init`), puis les valeurs par défaut.

| Variable | Rôle | Défaut |
|---|---|---|
| `MAESTRO_DEFAULT_PROVIDER` | worker de `delegate` sans `provider` | `freebuff` |
| `MAESTRO_FREEBUFF_MODEL` | modèle Freebuff imposé (`fournisseur/modèle`) | celui choisi dans Freebuff |
| `MAESTRO_FREEBUFF_TURN_TIMEOUT` | délai max d'un tour (s) | 900 |
| `MAESTRO_FREEBUFF_REASONING` | niveau de réflexion par défaut : `adaptive` · `auto` · `instant` · `balanced` · `high` · `max` · `ultra` | `adaptive` |
| `MAESTRO_FREEBUFF_WORKERS` | places Freebuff (`freebuff.workers`, de 1 à 4) | 2 |
| `MAESTRO_FREEBUFF_SESSIONS_PER_DAY` / `_SESSION_MINUTES` | plafond **local** optionnel de sessions par jour (0 = aucun, Freebuff fait foi) / durée d'une session | 0 / 60 |
| `MAESTRO_FREEBUFF_ALLOW_UNTESTED` | accepter une version non validée | non |
| `MAESTRO_FREEBUFF_DEBUG_SCREEN` | enregistrer et afficher l’écran du terminal en diagnostic | non |
| `MAESTRO_FREEBUFF_PERIMETER_SCAN` | balayage des écritures hors dossier | oui |
| `MAESTRO_SECURITY` | couches qui suspendent la tâche pour relecture : `none` · `all` · liste (`securityLayers`, voir Sécurité) | `none` |
| `MAESTRO_FREEBUFF_HOME` / `_BIN` | dossier et binaire Freebuff | `~/.config/manicode` |
| `MAESTRO_PROVIDER` | fournisseur du worker API : `deepseek` · `openrouter` · `ollama` · `lmstudio` · `custom` | `deepseek` |
| `MAESTRO_MODEL` · `MAESTRO_BASE_URL` | modèle et URL du worker API | selon le fournisseur |
| `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` / `MAESTRO_API_KEY` | clé API | — |
| `MAESTRO_MAX_STEPS` · `MAESTRO_TASK_TIMEOUT` · `MAESTRO_AUTOFIX` | budgets du worker API | 60 · 1800 s · 2 |
| `MAESTRO_DASHBOARD` / `MAESTRO_DASHBOARD_PORT` | tableau de bord intégré au serveur MCP | activé / 4317 |
| `MAESTRO_DASHBOARD_OPEN` | ouvrir le tableau de bord à la première délégation d’une session Claude, s’il n’est pas déjà affiché (`dashboard.openOnFirstTask`) | oui |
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

Le serveur MCP démarre le tableau de bord sur **http://127.0.0.1:4317** (ou `node dist/cli.js dashboard`).
À la première délégation d'une session Claude, maestro l'ouvre dans ton navigateur sur la tâche en cours, sauf
s'il est déjà affiché quelque part (`dashboard.openOnFirstTask: false` ou `MAESTRO_DASHBOARD_OPEN=0` pour ne pas
l'ouvrir). Claude reçoit aussi le lien et le donne dans sa première réponse qui utilise maestro.

- L’en-tête affiche les profils Freebuff, les fenêtres disponibles, les quotas Claude et l’heure de dernière synchronisation. Un clic sur un profil occupé ouvre sa tâche. Les compteurs « Tokens API » et « Coût API » n’apparaissent qu’avec un worker API payant : Freebuff n’en consomme pas.
- **Ouvrir** : une page, une image, un PDF ou un texte produit par la tâche s’ouvre avec ton application par défaut (une page HTML dans ton navigateur), depuis le Rapport, le Diff ou l’Activité. « Ouvrir le dossier » montre le dossier de travail. Les scripts et exécutables ne s’ouvrent pas d’un clic. Les adresses web citées par le worker sont cliquables.
- **Supprimer…** efface une tâche arrêtée et tout ce que maestro en garde (brief, activité, journal, rapport, diff, instantanés). Les fichiers du dossier de travail restent, et Freebuff garde sa propre copie de la conversation. Réservé à toi : aucun outil MCP ne supprime de tâche (`maestro delete <id> --yes` en CLI).

- L’en-tête affiche les profils Freebuff, les fenêtres disponibles, les quotas Claude et l’heure de dernière synchronisation. Un clic sur un profil occupé ouvre sa tâche.
- Recherche par titre, dossier, identifiant de tâche ou de lot. Les alertes peuvent être marquées comme lues sans lever la revue.
- L’onglet « Décisions et contrôles » regroupe consignes, choix de réflexion, corrections, résultats et fichiers à examiner. « Rapport » détaille les fichiers modifiés.
- Pendant le travail : pause et consigne pour le prochain tour. Après l’arrêt : reprise au dernier point, consigne avec niveau de réflexion ou modèle de relance, aperçu puis restauration des fichiers (sans forçage). Une reprise avec incident exige une confirmation de revue. Les confirmations du fournisseur restent à effectuer dans son client.
- Activité, étapes, outils, vérifications, alertes, rapport, diff et brief par tâche.
- État local de Freebuff et durée restante de la fenêtre suivie par Maestro.

Le statut décrit l’exécution technique. La mention **Revue requise** signale un incident à examiner
dans le filtre **À regarder**, même si le worker a terminé. Le rapport distingue une vérification
réussie, échouée ou absente. Une sortie d’outil Freebuff observée ne prouve pas sa réussite.

En fonctionnement normal, Maestro n’enregistre aucun nouvel écran du terminal et masque l’onglet
ainsi que la route HTTP correspondante, y compris pour les anciennes tâches. Les éventuels fichiers
`screen.txt` déjà présents restent sur disque. Pour un diagnostic, active `freebuff.debugScreen` ou
`MAESTRO_FREEBUFF_DEBUG_SCREEN=1` et redémarre le processus. L’onglet « Diagnostic Freebuff »
retransmet alors le terminal, publicités comprises, avec masquage des secrets reconnus.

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
                      [--alternatives 2|3|4] [--reasoning adaptive|auto|instant|balanced|high|max|ultra]
maestro capabilities             capacités locales en JSON
maestro status                   profils Freebuff et tâches récentes
maestro freebuff login <n>       connexion interactive du profil
maestro freebuff unblock <n>     réactivation après intervention
maestro batch <lot.json>         exécution avec dépendances
maestro batch-status <id>        bilan sans nouvelle exécution
maestro measure <nom> direct|delegated start|stop
maestro freebuff status          version, connexion, file d'attente, sessions du jour
maestro freebuff models          modèles proposés (menu /model ouvert puis refermé, sans sélection)
maestro tasks | show <id> | diff <id> [chemin] | cancel <id>
maestro resume <id> | continue <id> "<msg>" [--reviewed] [--reasoning niveau] [--model id] | revert <id> [--dry-run] [--force]
maestro pause <id>               pause avant le prochain envoi au worker
maestro delete <id> --yes        supprime une tâche arrêtée et son suivi (les fichiers du dossier restent)
maestro doctor | init | install-skill | dashboard | mcp
```

### Qui a fait quoi

Dans Activité, chaque nouvelle ligne indique son origine. Les appels du client MCP sont étiquetés « Orchestrateur MCP ». Le protocole ne prouve pas quel modèle l’utilise. Les demandes de la CLI et du tableau restent distinctes. Les événements du worker conservent le fournisseur, le profil, le modèle observé et le tour si disponibles. Les vérifications de Maestro sont séparées des outils déclarés par Freebuff. Une observation après le tour ne prouve ni l’heure exacte d’exécution ni l’auteur de toutes les modifications sur disque.

### Relecture d’une tâche

L’onglet **Relecture** rejoue le journal d’une tâche sans relancer le worker ni exécuter de commande : lecture et pause,
vitesse ×1 à ×10, curseur pour revenir à n’importe quel instant, repères pour sauter d’un tour, d’un contrôle, d’un fichier
ou d’un incident au suivant. Les attentes de plus de 2 s sont raccourcies : une session d’une heure se relit en quelques
minutes. « Synchroniser » mélange sur une même chronologie deux tâches ou tout un lot, pour voir ce que faisait chaque
worker au même moment. Le panneau « Fichiers à cet instant » montre les états relevés par Maestro à la fin de chaque étape
ou tour (chemins et lignes, sans contenu). Le lecteur lit tout le journal, au-delà des 600 derniers événements de l’onglet Activité.

### Piloter un worker en cours

Depuis la fiche d’une tâche active, ou avec `maestro pause <id>` et `maestro continue <id> "<consigne>"` :

- **Mettre en pause** : le worker termine ce qu’il a commencé, puis Maestro ne lui envoie plus rien, ni correction ni
  consigne. Un tour Freebuff déjà envoyé ne s’interrompt pas sans annuler la tâche : la pause prend effet à la fin du tour.
  La vérification de ce tour s’exécute encore ; si elle réussit, la tâche se termine normalement. Avec le worker API, la
  pause prend effet avant le prochain appel au modèle. La tâche passe **En pause** et garde le message préparé.
- **Consigne pour le prochain tour** : Freebuff ne lit aucun message pendant un tour. La consigne part dès la fin du tour
  en cours, dans la même conversation, avant la vérification. En API, elle s’ajoute avant le prochain appel au modèle.
  Une consigne arrivée trop tard (tâche arrêtée entre-temps, revue requise) n’est jamais rejouée plus tard : l’Activité
  la signale « non transmise ».
- **En pause** : « Reprendre » envoie le message préparé. « Envoyer une consigne » le complète et peut changer le niveau
  de réflexion ou le modèle Freebuff de la relance (modèle bloqué tant qu’une session Freebuff est en cours). « Annuler les modifications… » montre l’aperçu, puis restaure les
  fichiers couverts par le journal sans écraser les retouches faites depuis.

Chaque demande est attribuée dans l’Activité (tableau, CLI ou orchestrateur MCP). Pour Opus, `task_continue` sur une tâche
en cours transmet la consigne au prochain tour, et le skill lui interdit de lever une pause sans ton accord. Non couvert :
interrompre un tour Freebuff sans l’annuler, réaffecter une tâche à un autre worker, créer une tâche depuis le tableau.

### Journal de tâche

`maestro events <id> --limit 100`, l’outil MCP `task_events` et `GET /api/tasks/<id>/events` lisent le même journal depuis le début. Pour poursuivre, transmets la valeur de `cursor` dans `after` (`--after` en CLI). Les pages contiennent jusqu’à 500 événements. `more` signale la suite, `partial` une ligne encore ouverte et `incomplete` une perte détectée. Un curseur périmé impose une nouvelle lecture. Une tâche conserve ses événements à travers ses reprises. Les anciens journaux sans identifiants sont lus sans réécriture.

Le journal enregistre des observations horodatées, des extraits de messages, les contrôles et les états cumulés des fichiers suivis (jusqu’à 1 000 chemins et 100 hors journal). Il ne contient pas une capture continue du terminal. Évite de transmettre des secrets. Le masquage automatique reste partiel.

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

Les workers et les commandes de vérification ont **les droits du compte système**. Une copie de
travail ou un worktree laisse accessibles le réseau et les chemins absolus. Utilise une VM ou un
conteneur configuré pour isoler du code non fiable.

**Tout est autorisé par défaut, avec des couches à ajouter.** Une alerte est notée dans la fiche et le
rapport, et la tâche continue jusqu'à sa vérification. Pour qu'une alerte suspende la tâche et demande une
relecture, active une ou plusieurs couches dans `~/.maestro/config.json`, par exemple
`"securityLayers": ["commands", "tests"]`, ou `"all"`. Redémarre ensuite Claude Code.

| Couche | Suspend la tâche quand |
|---|---|
| `outside` | Freebuff écrit hors du dossier de travail avec ses outils |
| `commands` | Freebuff a lancé une commande de la politique (`git push`, script téléchargé puis exécuté…) |
| `config` | des hooks, serveurs MCP, profils shell ou CI ont changé |
| `tests` | un test ou un script de vérification a changé, ou le contrôle est incomplet |
| `secrets` | un fichier sensible suivi a été modifié |

Restent toujours actifs : le refus avant exécution des commandes interdites du worker API et de `verify`,
la lecture seule, la protection de tes retouches et la relecture après un envoi incertain. Sans la couche
`tests`, une vérification réussie peut venir d'un test modifié par le worker : regarde le diff.

**Lecture seule.** Freebuff travaille dans une copie temporaire indépendante, nettoyée en fin de passe.
Le parcours exclut les liens, Git, les fichiers ignorés et les noms sensibles reconnus. Au-delà de
25 000 fichiers ou de 512 Mio, la préparation échoue. Une écriture détectée dans la copie déclenche
une alerte et empêche le succès de la tâche. Le worker API reçoit uniquement des outils de lecture.
Maestro refuse `verify` en lecture seule, y compris à la reprise.

**Contrôle indépendant.** En mode code, Maestro compare les empreintes SHA-256 avant et après
le travail, y compris hors Git, et après la commande de vérification. Il signale les changements
hors journal. La modification ou la suppression d’un test existant, certaines désactivations de
tests et les changements de scripts ou de configurations reconnus sont notés. Avec la couche `tests`,
ils suspendent la vérification et les corrections automatiques. Après examen, `task_continue` accepte `reviewed: true`
(`maestro continue <id> "consigne" --reviewed`). Les alertes restent dans l’historique.

Ce contrôle est heuristique. Il couvre jusqu’à 25 000 fichiers ordinaires, 5 Mio par fichier et
256 Mio par passage, hors secrets, liens et chemins ignorés. Il ne garantit ni la qualité des tests
ni l’innocuité des commandes déjà lancées par le worker.

**Arrêt en cours de tour.** Maestro relève les processus enfants avant Échap, limite l’attente,
puis tente d’arrêter l’arbre et les enfants encore visibles. Un processus qui s’est détaché
avant le relevé peut échapper à cet arrêt. Le diff partiel est conservé.

**Après un arrêt imprévu.** `task_resume` reprend un message encore en préparation ou une étape API enregistrée.
Pour Freebuff, Maestro enregistre une empreinte et la position du tour avant Entrée. Si l’envoi
a pu avoir lieu, il recherche la réponse dans la conversation du profil associé. Un tour retrouvé
ou incertain reste à relire, sans nouvelle soumission. Les écritures sans bilan final restent
incertaines. Vérifie le diff avant de donner une nouvelle consigne avec `task_continue`.

**Annulation et reprise.** `task_revert` préserve les fichiers retouchés après la tâche, même en cas
d’annulations successives. La reprise s’arrête si les fichiers suivis ont changé. Une nouvelle tâche
peut repartir de leur état actuel. Un worktree avec des retouches détectées ou des fichiers inconnus
est conservé en bloc. L’option `force` peut détruire ces modifications. Les originaux sensibles ne sont
plus copiés dans les nouveaux blobs et ne peuvent pas être restaurés depuis le disque. Les anciennes
sauvegardes ne sont pas purgées.

**Freebuff en mode code.** Le worker exécute ses propres outils. Maestro compare les instantanés du
dossier et examine les traces disponibles après le tour. Les modifications des configurations surveillées,
les écritures hors périmètre recensées dans les outils, les commandes interdites détectées et les
modifications sensibles suivies sont notées. Elles suspendent la vérification automatique et ses
corrections si la couche correspondante est activée.

- **Couverture du journal** limitée aux fichiers suivis (jusqu’à 25 000 fichiers et 5 Mio par original).
  Les chemins ignorés, les fichiers volumineux et les liens peuvent échapper au bilan.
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
- Les fichiers sensibles reconnus sont masqués dans les diffs. Maestro filtre les formats de secrets
  connus dans les événements et les réponses du tableau de bord et retire plusieurs clés d’API de
  l’environnement Freebuff. Des données privées peuvent subsister dans les briefs, historiques et
  sauvegardes locales. Évite les secrets dans les commandes et les messages.
- **`worktree: true`** : tâche isolée dans un worktree git jetable ;
- le brief transmis à Freebuff rappelle les règles (rester dans le dossier, pas de commit/push, ne pas
  toucher aux secrets).

**Commandes et worker API.** Les outils de fichiers contrôlent les chemins et les noms sensibles.
Maestro filtre les commandes du worker API et les commandes `verify` des deux fournisseurs avant
exécution, avec les règles intégrées et `blockedCommands`. Ce filtre ne garantit pas l’innocuité d’un
script. Relis les commandes et les scripts appelés, surtout après une modification des dépendances.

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
Freebuff pour correction, jusqu’à trois fois par défaut. La retransmission du terminal dans le
tableau de bord est facultative et indépendante de cette autorisation.

**Limites techniques.** Maestro traite une tâche Freebuff à la fois par profil et suit ses propres fenêtres
de session. Il classe la tâche comme `blocked` lorsqu’il reconnaît une demande de
connexion, de reprise de session, de confirmation de dépense, de vérification humaine ou un écran
de limite, d’avertissement de compte ou de mise à jour obligatoire. Les
[quotas du compte](#quotas-de-freebuff) et les [garde-fous de sécurité](#9-sécurité) restent distincts
de l’autorisation d’automatiser le client.

**Conditions générales.** La [page publiée par Freebuff](https://freebuff.com/terms-of-service)
indique une mise à jour le **25 novembre 2026** et une entrée en vigueur le **26 décembre 2026**.
La rubrique *Free Access and Human Use* prévoit une exception sur autorisation écrite aux règles
générales d’automatisation et de présence humaine. La version annoncée pour le 26 décembre ne suffit
pas à établir les conditions applicables le **18 décembre 2026**.

Pour choisir le worker API DeepSeek par défaut, définis `MAESTRO_DEFAULT_PROVIDER=deepseek`
ou `"defaultProvider": "deepseek"` dans la configuration. Tu peux toujours sélectionner Freebuff
pour une tâche avec `provider: "freebuff"`.

## 11. Architecture

```text
 Toi ─► Claude Code (Opus) ──MCP stdio──► maestro (Node/TypeScript)
                                            │
   ┌────────────────────────────────────────┼───────────────────────────────────────────┐
   │ TaskManager : files (par profil Freebuff, par dossier), annulation, reprise, verrous    │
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
| `src/batch.ts` · `freebuff/pool.ts` | lots, dépendances et réservation par profil |
| `src/recovery.ts` · `changeaudit.ts` | reprise locale et comparaison des fichiers |
| `src/strategy.ts` · `measure.ts` | réflexion adaptative, quotas et comparaison des essais |
| `src/freebuff/ledger.ts` · `lock.ts` | sessions d'une heure (plafond local optionnel) · un pseudo-terminal par profil |
| `src/freebuff/worker.ts` | une passe de tâche Freebuff : tours, vérification, alertes, bilan |
| `src/snapshot.ts` · `src/perimeter.ts` · `src/sentinel.ts` · `src/worktree.ts` · `src/redact.ts` | instantanés · hors périmètre · configurations exécutables · worktree · masquage des secrets |
| `src/mcp.ts` · `src/tasks.ts` | serveur MCP · cycle de vie des tâches, verrous, vérification |
| `src/agent.ts` · `src/tools.ts` · `src/provider.ts` | worker API : boucle, outils, client compatible OpenAI |
| `src/capabilities.ts` | capacités locales partagées entre MCP, CLI et tableau de bord |
| `src/readonly.ts` | préparation et nettoyage de la copie temporaire Freebuff |
| `src/journal.ts` · `src/workspace.ts` · `src/policy.ts` · `src/shell.ts` | diff/revert, confinement, politique, exécution |
| `src/store.ts` · `src/report.ts` · `src/dashboard.ts` · `assets/dashboard.html` | persistance, rapports, tableau de bord |
| `skills/maestro/SKILL.md` | règles de délégation et limites des workers pour Opus |

## 12. Développement et tests

Les consignes pour faire évoluer le projet sont dans [AGENTS.md](AGENTS.md). [CLAUDE.md](CLAUDE.md) les importe pour Claude Code.

```powershell
npm run dev        # compilation en continu
npm test           # compilation + suite locale (le test réel est ignoré sans MAESTRO_E2E_FREEBUFF=1)
```

- `test/freebuff.unit.test.ts` : analyse du journal, détection de fin de tour, interruption, absence de
  jeton, écrans, menu `/model`, conversation, `settings.json` (restauration), sessions, verrou, secrets,
  hors périmètre, instantanés — sur des **fixtures tirées du vrai binaire 0.2.39** (anonymisées).
- `test/freebuff.e2e.test.ts` : TaskManager complet dans un **vrai pseudo-terminal**, avec un faux binaire
  (`test/fixtures/fake-freebuff.mjs`, réservé aux tests) : vérification et correction, `--continue`,
  connexion absente, écrans bloquants sans aucune touche, délai par tour avec arrêt de l'arbre (aucun
  orphelin), annulation, profils en parallèle, écriture hors dossier, commande interdite, modèle restauré, version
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
- La détection des écritures Freebuff reste partielle. En mode code, évite les éditions humaines
  simultanées dans le dossier suivi. Elles pourraient être attribuées à la tâche.
- Le worker API dépend de la qualité des appels d'outils du modèle : DeepSeek et Qwen3-Coder s'en sortent
  bien ; les petits modèles locaux beaucoup moins.
- Les changements faits par des commandes hors du dossier suivi (installations globales, `node_modules`)
  restent hors de portée de `task_revert`. Le rapport ne liste que les changements détectés.
