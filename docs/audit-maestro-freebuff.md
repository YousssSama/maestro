# Maestro et Freebuff · audit de la version 0.2.0

**18 décembre 2026 · Windows · branche main · base Git `63742dd` et modifications locales**

> **[Suivi des 30 améliorations](#suivi-ameliorations)** · ✅ 8 validées · ◐ 20 partielles · ☐ 2 à faire
>
> **Archive.** Les 78 contrôles et les résultats des 11 chapitres décrivent la version auditée. Le chapitre 14 présente le suivi des corrections sur la copie de travail. Consulte aussi le [README actuel](../README.md) et `maestro capabilities` pour l’état local.

**Décision recommandée.** Protéger les fichiers et fiabiliser le bilan d’une tâche avant d’augmenter le nombre de workers. Le défaut le plus trompeur est une tâche bloquée qui laisse un fichier sur disque tout en annonçant zéro modification.

| Résultat | Ce que cela signifie |
|---|---|
| 0 sur 11 entièrement validés | Chaque chapitre du complément a au moins un critère d’acceptation manquant. Ce comptage ne mesure pas un pourcentage d’avancement. |
| 8 partiels | Blocage, événements, MCP par tâche, usage, annulation, codes de sortie, qualification et livrables. Pour le MCP par tâche, seul le drapeau de confiance est déjà transmis. |
| 3 absents comme fonctionnalités | Pool Freebuff, exécution de lots sans surveillance et arbre des sous-agents. Des briques existent pour les deux premiers. |
| 81 réussis, 1 ignoré | Compilation réussie et suite locale verte en 112,12 s. Le test réel avec le compte Freebuff est resté désactivé. |

**Périmètre.** Le texte fourni sert de grille de vérification. Les tableaux des chapitres 1 à 10 détaillent **78 contrôles**. J’en compte 11 présents, 31 partiels, 35 absents et 1 à confirmer. Ce découpage distingue les 18 types d’événements et les 6 codes de sortie. Le chapitre 11 traite les livrables à part. Les hypothèses sur les serveurs et les quotas de Freebuff restent à confirmer. Aucune session Freebuff réelle n’a été lancée. L’audit porte sur l’existant, sans modification du code applicatif.

**Ce qui fonctionne déjà.** [Claude reçoit des consignes de délégation](../skills/maestro/SKILL.md#L8), [sept outils MCP](../src/mcp.ts#L74) pilotent les tâches, Maestro peut exécuter `verify`, renvoyer les erreurs à Freebuff jusqu’à trois fois par défaut, poursuivre une conversation, comparer les fichiers, créer un worktree et présenter le rapport dans un tableau local. Le [README](../README.md#L3) et le skill indiquent désormais Freebuff par défaut. Maestro utilise le modèle choisi dans Freebuff ou celui explicitement demandé. Le réglage de réflexion « auto » sélectionne le niveau le plus élevé répertorié pour le modèle, ce qui peut allonger les tâches simples. `provider=deepseek` sélectionne le worker API distinct. La délégation et la relecture par Opus sont des consignes, sans approbation obligatoire de chaque action.

## 1. Parallélisme

**Absent · le test actuel impose la sérialisation des deux dossiers.**

| Exigence | État | Comportement observé |
|---|---|---|
| Pool de 1 à 4, défaut 2 | Absent | Un seul pseudo-terminal Freebuff à la fois pour les processus partageant le répertoire Maestro. `MAESTRO_MAX_CONCURRENT` règle la branche API. |
| Un profil par worker et initialisation depuis Manicode | Absent | Une seule configuration `freebuff.home`. Le code ne crée pas de profils indépendants. |
| Dossier de travail par tâche | Présent | Le lanceur passe `--cwd`. L’option `worktree` crée un espace Git séparé. Aucun mécanisme n’impose un chemin unique pour toutes les tâches. |
| File distribuée, une tâche par worker libre | Absent | Une file en mémoire et un verrou fichier commun. Les tâches en attente ne sont pas redistribuées après un crash. |
| Retrait d’un worker bloqué | Absent | Le verrou est libéré en fin de passe. Aucun inventaire de workers ni mise à l’écart d’un worker défaillant. |
| `maestro status` consolidé | Partiel | `maestro freebuff status` montre le détenteur, la version et les sessions. `maestro tasks` liste les tâches. `maestro status` seul a renvoyé le code 1. |
| N workers consomment N sessions | À confirmer | Le code relu à 16 h 16 conserve des fenêtres de 60 minutes. Le plafond local est désormais désactivé par défaut (sessionsPerDay = 0). Le quota du compte et la règle de consommation parallèle ne se déduisent pas du compteur. |

**Point à corriger dans la spécification.** Le verrou de Maestro se situe dans `MAESTRO_HOME/locks/freebuff.lock`. `MAESTRO_FREEBUFF_HOME` indique à Maestro où chercher le binaire, les conversations et les réglages. Le faux binaire des tests lit explicitement cette variable. La prise en charge de cette variable par le binaire officiel et le nombre de sessions CLI simultanées possibles sur un compte restent à vérifier. Deux projets appelés `app` dans deux répertoires parents différents partagent la même racine de conversations calculée par Maestro. Les identifiants de conversation peuvent différer.

**Acceptation manquante.** Tester le chevauchement effectif des deux exécutions, deux projets de même nom, la séparation des fichiers et des conversations, le retrait d’un worker bloqué et l’absence de conflit sur les réglages. La demande « tous les tests restent verts » exige de conserver le scénario série avec une capacité de 1 et de tester la capacité de 2 séparément.

[Ordonnancement](../src/tasks.ts#L429) · [Verrou](../src/freebuff/lock.ts#L47) · [Réglages](../src/config.ts#L232) · [Chemins de conversation](../src/freebuff/resolve.ts#L33) · [Test actuel](../test/freebuff.e2e.test.ts#L174)

## 2. État bloqué et reprise

**Partiel · les cas connus sont gérés, la couverture des interventions humaines reste incomplète.**

| Exigence | État | Comportement observé |
|---|---|---|
| Statut `blocked` distinct de `failed` et `cancelled` | Présent | Statut persistant, motif lisible, affichage dans les tâches, le rapport et le tableau de bord. |
| Capture d’écran et notification | Partiel | `screen.txt` conserve le dernier rendu texte. Aucun historique figé par incident ni notification externe. Un blocage avant lancement n’a pas d’écran. |
| Parquer, fermer le terminal et libérer la file | Partiel | Fermeture de session et libération du verrou dans les blocs de nettoyage. Les tâches suivantes peuvent avancer en série. Pas de réservation de session pour une reprise. |
| Aucun blocage transformé en échec | Partiel | Un état reconnu débouche sur `blocked`. Un écran inconnu en cours de tour peut finir en délai dépassé et en `failed`. Une fois bloquée, la tâche est inactive. |
| Connexion demandée, reprise d’une autre session | Présent | Détection de plusieurs libellés de connexion et de « Take over ». Sont aussi gérés le manque d’heures, la limite de sessions, la confirmation de dépense et la session libérée. |
| Authentification expirée en plein tour | Partiel | L’écran doit correspondre à un motif connu. Le journal `auth_missing` est exploité au démarrage. L’absence de fichier d’authentification peut provoquer un refus avant création de la tâche. |
| Vérification humaine, avertissement de compte, mise à jour forcée | Absent | Pas de catégories dédiées. Des phrases de contrôle représentatives sont classées `unknown`. |
| `task_resume` dans la même session | Absent | `task_continue` accepte un nouveau message et peut réutiliser un chat connu via `--continue`. Le chat, le processus et la fenêtre de quota sont trois choses distinctes. Si aucun tour n’a été compté, le brief initial peut être renvoyé. |

**Acceptation manquante.** Reproduire une expiration après le premier changement de fichier, conserver l’incident et son écran expurgé, laisser partir une autre tâche puis reprendre explicitement sans répéter une écriture déjà effectuée.

[États](../src/store.ts#L9) · [Écrans](../src/freebuff/screen.ts#L20) · [Démarrage](../src/tasks.ts#L314) · [Tour](../src/freebuff/session.ts#L254) · [Reprise actuelle](../src/tasks.ts#L171) · [Nettoyage](../src/freebuff/worker.ts#L287)

## 3. Exécution de lots sans surveillance

**Absent · la ligne de commande pilote une seule tâche par appel.**

| Exigence | État | Comportement observé |
|---|---|---|
| `--unattended`, lot de tâches et fin de file | Absent | `run` reçoit un brief et attend sa tâche. Les options inconnues peuvent être ignorées ou absorber l’argument suivant. |
| Reprise toutes les 60 s et plafond configurable | Absent | Les corrections après échec de `verify` ne relancent pas un blocage. |
| Notification de blocage sur le tableau | Partiel | État et motif visibles, filtre de problèmes. Aucun mécanisme d’acquittement ni alerte active dédiée. |
| `MAESTRO_WEBHOOK_URL` et POST JSON | Absent | Aucun envoi de tâche, raison et horodatage vers un webhook. |
| Rapport final et code 2 si une tâche est bloquée | Absent | Historique global et rapports individuels uniquement. Aucun agrégat de lot ni règle de priorité des sorties. |

**Acceptation manquante.** Un lot avec quatre réussites et un blocage doit se terminer, produire les cinq résultats et rendre 2. Définir aussi le cas où une tâche échoue en plus du blocage, et le traitement de `interrupted`. Une vérification humaine ou une confirmation de dépense doit rester à la main de l’utilisateur. Tester la reprise automatique des seuls blocages qui ne nécessitent aucune décision humaine.

[Analyse des options](../src/cli.ts#L73) · [Commande run](../src/cli.ts#L384) · [Rapports existants](../src/report.ts#L120) · [Tableau](../assets/dashboard.html#L342)

## 4. Événements structurés et diffusion

**Partiel · des journaux locaux existent. Aucun des 18 types demandés n’est fourni avec le contrat complet.**

`log.jsonl` est lu à partir d’un décalage et les lignes partielles sont conservées. `chat-messages.json` est relu en entier avant l’envoi puis à la fin du tour, avec quelques tentatives si la réponse tarde. Les appels d’outils Freebuff sont généralement publiés après le tour. L’heure de leur publication ne mesure donc pas l’heure réelle d’exécution.

| Type demandé | État | Équivalent actuel ou écart |
|---|---|---|
| `message.delta` | Absent | Aucun fragment de réponse transmis en continu. |
| `message.completed` | Partiel | Événement `assistant` avec texte raccourci et résumé dans la tâche. |
| `reasoning.summary` | Absent | Le niveau de réflexion est désormais réglable par tâche MCP. Le transcript exclut les blocs de raisonnement. Accepter uniquement un résumé explicitement fourni pour affichage. |
| `tool.started` | Partiel | `tool_call` reconstruit après le tour, sans heure de début garantie. |
| `tool.completed` | Partiel | `tool_result` avec aperçu. Le chemin Freebuff attribue systématiquement `ok: true`. |
| `tool.failed` | Absent | Pas d’échec fiable par outil Freebuff. Un échec général d’agent est différent. |
| `subagent.started` | Absent | Les étapes avec nom d’agent ne prouvent pas la création d’un enfant. |
| `subagent.completed` | Absent | Aucune fin corrélée à un identifiant enfant. |
| `file.read` | Absent | Un outil de lecture peut apparaître comme appel générique. |
| `file.created` | Partiel | État `created` déduit des instantanés. |
| `file.modified` | Partiel | État `modified` et quelques écritures reconnues dans le journal. |
| `file.deleted` | Partiel | État `deleted` déduit des instantanés. |
| `file.diff` | Partiel | Diff calculable à la demande en CLI, MCP et HTTP. |
| `turn.started` | Partiel | `turn_start` émis avant la confirmation d’envoi. |
| `turn.finished` | Partiel | `turn_end` peut manquer lorsqu’une exception interrompt le tour. |
| `blocked` | Partiel | Statut générique et raison. Pas d’événement d’incident dédié. |
| `usage.updated` | Partiel | Des mesures existent par tour, sans événement unifié ni provenance. |
| `error` | Partiel | Certaines erreurs deviennent un statut. Les enregistrements illisibles sont souvent ignorés. |

| Contrat | État | Ce qui reste à faire |
|---|---|---|
| Identifiant, séquence, horodatage, session, tâche, agent, parent, modèle, type, données, origine | Partiel | `events.jsonl` conserve `t`, `type` et des champs variables. Le dossier identifie la tâche. L’identifiant d’un outil ne remplace pas l’identifiant d’événement. |
| SSE `GET /tasks/{id}/stream` | Absent | L’interface interroge périodiquement `/api/tasks/{id}`, limité aux 600 derniers événements retournés. |
| WebSocket `/v1/stream` | Absent | Pas de serveur de flux WebSocket dans le tableau. |
| Conservation et reprise par `Last-Event-ID` | Partiel | Conservation locale présente. Aucun curseur de reprise, dédoublonnage ou test de reconnexion. |
| Fidélité des sources et erreurs | Partiel | Les entrées invalides peuvent disparaître. Un outil sans identifiant reçoit un index. Le succès systématique des outils et les crédits manquants ramenés à zéro masquent l’incertitude. |

**Écart dans le texte fourni.** Les origines `transcript` et `log` ne suffisent pas pour un diff calculé sur disque, un blocage vu à l’écran ou un événement de l’ordonnanceur. Distinguer aussi les sources `snapshot`, `screen` et `maestro`. En cas de JSON illisible, conserver un diagnostic borné, sa position et une référence locale. Éviter la diffusion de données brutes potentiellement sensibles par défaut.

**Acceptation manquante.** Rejouer les fichiers de test, couper le flux après un identifiant connu, reprendre et comparer les séquences ainsi que les données. Tester aussi UTF-8 coupé entre deux lectures, fichier tronqué, doublons et bloc inconnu.

[Journal Freebuff](../src/freebuff/turn.ts#L42) · [Lecture du transcript](../src/freebuff/transcript.ts#L41) · [Conversion des outils](../src/freebuff/worker.ts#L221) · [Persistance](../src/store.ts#L182) · [HTTP](../src/dashboard.ts#L118) · [Actualisation](../assets/dashboard.html#L443)

## 5. Sous-agents

**Absent · le tableau présente une suite d’étapes sans hiérarchie.**

| Exigence | État | Écart |
|---|---|---|
| Parsing de blocs enfants et relations parent/enfant | Absent | Le transcript traite les messages IA et les blocs de texte ou d’outils. Le nom lu sur certaines lignes de log est insuffisant pour relier deux instances. |
| `GET /tasks/{id}/agents` et `GET /agents/{id}` | Absent | Aucune route d’agent, y compris sous le préfixe actuel `/api`. |
| Arbre du tableau avec modèle et état | Absent | Aucun stockage de nœuds, de modèle par enfant ni de durée par branche. |
| Usage cumulé et test de filiation | Absent | Aucun décompte de sous-agents, règle de dédoublonnage ou exemple exploitable d’un arbre dans les fixtures inspectées. |

**Acceptation manquante.** Obtenir une trace anonymisée qui contient réellement un enfant identifiable, puis tester deux enfants du même modèle, leur fin et leur usage. Si la source ne fournit pas le parent, afficher la relation comme inconnue.

[Analyse des blocs](../src/freebuff/transcript.ts#L69) · [Étapes d’agent](../src/freebuff/turn.ts#L61) · [Routes](../src/dashboard.ts#L59)

## 6. MCP par tâche

**Partiel · seul `--trust-agents` est déjà passé au lancement.**

| Exigence | État | Écart |
|---|---|---|
| `--trust-agents` | Présent | Passé systématiquement. Son effet sur chaque invite du binaire officiel reste à vérifier. |
| Configuration de serveurs MCP dans le brief de tâche | Absent | Les paramètres de `delegate` ne transportent aucune liste de serveurs. |
| Sauvegarde et écriture de `.codebuff/mcp.json` | Absent | Le serveur MCP de Maestro sert à Claude. Sa configuration ne configure pas les outils de Freebuff. |
| Validation JSON et erreur du parseur en `failed` | Absent | Aucun contrat de validation pour ce fichier ni pour les commandes de démarrage des serveurs. |
| Restauration exacte en fin de tour, erreur et annulation | Absent | La fonction comparable concerne les clés du modèle et du niveau de réflexion dans `settings.json`. |
| Serveur de test visible, restauration vérifiée | Absent | Aucun test d’injection et de restauration par tâche. |

**Acceptation manquante.** Valider le chemin et le moment de chargement sur la version visée, y compris lors des corrections qui réutilisent le même processus. Tester un fichier initialement absent, présent ou invalide, une modification concurrente et un arrêt brutal. Contrôler les serveurs et les commandes autorisés avant toute activation. Le réglage de confiance global mérite une option explicite.

[Lancement](../src/freebuff/session.ts#L158) · [Paramètres MCP](../src/mcp.ts#L87) · [Restauration du modèle](../src/freebuff/model.ts#L77)

## 7. Mesure d’usage

**Partiel · la durée et les changements sont visibles, la provenance des chiffres manque.**

| Mesure | État | Ce que sait réellement Maestro |
|---|---|---|
| Durée du tour, moyenne et maximum | Présent | Temps local du début de saisie jusqu’au bilan du transcript. Inclut certains délais techniques. |
| Nombre d’appels d’outils | Partiel | Les appels reconnus sont disponibles dans les événements. Pas de compteur Freebuff consolidé et qualifié par tour. |
| Fichiers touchés et lignes | Présent | Liste des changements nets et nombre par tour, dans les limites du journal. Un fichier modifié puis restauré dans le même tour peut ne pas apparaître. |
| Minutes consommées | Partiel | Fenêtre de session et temps restant calculés localement. Pas de décompte du fournisseur ni d’attribution exacte des minutes à une tâche. |
| Crédits, tokens et coûts | Partiel | Crédits additionnés quand disponibles. Les tokens API sont séparés dans l’interface. Les crédits Freebuff absents deviennent zéro et le rapport indique toujours 0 $ pour Freebuff. |
| Sous-agents et lignes d’usage du journal | Absent | Pas de parseur de lignes d’usage dédié ni de métrique de sous-agent. |
| `source: measured` ou `source: estimated` sur chaque mesure | Absent | La provenance n’est pas obligatoire dans les données ni dans les panneaux. |

**Acceptation manquante.** Pour chaque valeur, indiquer son unité, son périmètre, sa provenance et sa date de mesure. Une valeur indisponible devrait être affichée comme telle. Séparer temps écoulé, temps actif, attente, quota estimé et coût réellement connu. Ne pas annoncer d’économies Opus chiffrées sans mesure comparable du côté de Claude.

[Compteur local](../src/freebuff/ledger.ts#L57) · [Mesures](../src/freebuff/worker.ts#L221) · [Rapport](../src/report.ts#L46) · [Panneaux](../assets/dashboard.html#L347)

## 8. Annulation gracieuse

**Partiel · dépassement du délai reproduit sur un processus qui ignore Échap.**

| Exigence | État | Comportement observé |
|---|---|---|
| Demande via MCP, CLI ou tableau | Présent | Annulation locale ou demande écrite sur disque, relue environ une fois par seconde. |
| Interruption puis lecture du journal | Partiel | Jusqu’à deux envois d’Échap avec deux attentes de 4 s. La sortie de cette boucle peut être déclenchée par plusieurs issues terminales. |
| Attente globale de 15 s et arrêt de l’arbre | Partiel | L’interruption, la lecture du transcript, la fermeture avec `/exit` et la destruction ont des délais distincts. La réponse de `task_cancel` après 15 s ne prouve pas l’arrêt. |
| Conversation partielle lisible | Partiel | Le scénario coopératif a laissé un message IA incomplet dans le répertoire du faux Freebuff. Le scénario récalcitrant n’a laissé que le message utilisateur. Pas de vue dédiée ni de copie indépendante garantie. |
| Instantané final et diff | Partiel | Le fichier créé avant annulation a été suivi dans les deux essais. Le bilan normal peut être sauté en cas d’exception, notamment lors d’un blocage. |
| Code dédié et contrôle des processus restants | Partiel | `run` rend 1. Un test contrôle un processus fils lors d’un dépassement de délai. Il manque le même contrôle chronométré pour l’annulation explicite. |

**Mesures ponctuelles.** Départ au dépôt de la demande d’annulation interprocessus, après écriture d’un fichier. Les durées de la tâche proviennent de son horodatage final. La dernière colonne inclut la fermeture de la CLI. Les mesures portent sur Maestro et le binaire de test du dépôt.

| Scénario | Statut | Fin de tâche | Sortie CLI |
|---|---|---|---|
| Échap accepté, bac à sable Windows | `cancelled` | 3,416 s | 8,442 s |
| Échap ignoré, bac à sable Windows | `cancelled` | 28,036 s | 32,943 s |
| Échap ignoré, Windows hors bac à sable | `cancelled` | 24,079 s | 29,102 s |

**Acceptation manquante.** Fixer un délai commun à toutes les phases, avec une réserve pour l’arrêt forcé, la fermeture et la sauvegarde. Attendre 15 s avant de commencer l’arrêt forcé est incompatible avec une fin garantie en moins de 15 s. Tester l’annulation en attente, au démarrage, pendant une écriture, pendant `verify` et sur une tâche avec descendants.

[Annulation MCP](../src/mcp.ts#L235) · [Interruption](../src/freebuff/session.ts#L328) · [Fermeture](../src/freebuff/session.ts#L365) · [Processus](../src/freebuff/pty.ts#L189) · [Test existant](../test/freebuff.e2e.test.ts#L163)

## 9. Codes de sortie

**Partiel · deux des six résultats demandés sont corrects.**

| Scénario de `maestro run` | Code demandé | Code observé | État |
|---|---|---|---|
| Succès | 0 | 0 | Présent |
| Échec du worker | 1 | 1 | Présent |
| Blocage après écriture | 2 | 1 | Absent |
| Annulation | 3 | 1 | Absent |
| Authentification manquante | 4 | 1 | Absent |
| Version refusée, exemple 9.9.9 | 5 | 1 | Absent |

La CLI renvoie 0 si l’état final est `done`, 1 pour les autres états et les erreurs interceptées. La commande séparée `maestro cancel <id>` renvoie normalement 0 après son attente. Le code 2 d’une commande inconnue ne représente pas un blocage. Les erreurs de version et d’authentification perdent leur catégorie lors de leur conversion en erreur d’entrée.

**Acceptation manquante.** Préserver une cause structurée jusqu’à la CLI. Documenter aussi `interrupted`, l’authentification absente avant la tâche et l’expiration pendant la tâche. Ajouter une table au README et des tests de processus qui lisent réellement les codes de sortie.

[Retour de run](../src/cli.ts#L153) · [Commande cancel](../src/cli.ts#L430) · [Exceptions](../src/cli.ts#L465) · [Validation initiale](../src/tasks.ts#L314)

## 10. Qualification de version

**Partiel · la protection contre les versions inconnues fonctionne. La qualification automatique manque.**

| Mécanisme | État | Comportement observé |
|---|---|---|
| Résolution du binaire et lecture de version | Présent | Exécutable configuré ou binaire Manicode, contrôle de version et métadonnées de repli. |
| Refus par défaut d’une version inconnue | Présent | Version intégrée `0.2.39`, liste extensible par configuration et dérogation explicite. |
| Authentification et terminal | Partiel | `doctor` vérifie la présence d’un fichier de connexion et le chargement de la bibliothèque de terminal. Cela ne valide pas la session. |
| `doctor --probe` dans un dossier jetable | Absent | L’option est ignorée. Avec la fixture acceptée, code 0 et aucune tâche créée. Avec la version 9.9.9, code 1. |
| Vérifier le lancement, la fin de tour, le transcript, les outils, les enfants et la restauration | Partiel | Plusieurs mécanismes ont des tests séparés. Pas de bilan par mécanisme sur le binaire interrogé. |
| Code 5 et ajout contrôlé à la liste autorisée | Absent | Pas de parcours de qualification. Une dérogation n’atteste aucune compatibilité. |

**Acceptation manquante.** Séparer diagnostic hors ligne, essai réel volontaire et inscription de la version. Éviter qu’un simple diagnostic fasse un appel API payant si une clé est présente. Un test non exécuté doit rester « non vérifié ». Définir comment qualifier une version qui ne génère pas systématiquement de sous-agents.

[Diagnostic](../src/cli.ts#L175) · [Contrôles Freebuff](../src/cli.ts#L245) · [Versions admises](../src/config.ts#L127) · [Résolution](../src/freebuff/resolve.ts#L94) · [Test réel optionnel](../test/freebuff.real.test.ts#L17)

## 11. Livrables et preuves

**Partiel · la suite existante est verte. Elle ne couvre pas le complément complet.**

| Contrôle | Résultat |
|---|---|
| Build TypeScript et suite locale | `npm test` avec `MAESTRO_E2E_FREEBUFF=0`. 5 fichiers passés, 1 ignoré. 81 tests réussis, 1 ignoré. Les 40 tests historiques sont inclus. |
| Essai du service officiel | Non exécuté. Le test réel disponible crée un projet C puis poursuit la conversation. Il consomme des tours et ne couvre pas les onze chapitres. |
| Fichiers de référence | Deux journaux, un transcript, un écran prêt et un menu de modèles. Le transcript contient quatre messages, deux tours utilisateur et quatre outils. Les blocs observés sont de type texte ou outil. |
| Relecture des journaux | Sur les 37 lignes du journal de deux tours, le parseur a reconnu 23 événements. Il en ignore 14, dont du bruit potentiel. Les six lignes du journal sans authentification donnent notamment trois signaux d’absence de jeton. |
| Nouveaux tests requis | Écrans supplémentaires, reprise après déconnexion, arbre d’agents, configuration MCP, cinq tâches dont une bloquée, deux workers simultanés, annulation chronométrée, codes de sortie et qualification. |
| Documentation | README et skill alignés sur le choix par défaut. Grille des codes de sortie et note de consommation parallèle non fournies. Le quota réel reste à vérifier avant de publier une règle. |

Les essais complémentaires ont utilisé la CLI compilée et [le faux binaire fourni par le projet](../test/fixtures/fake-freebuff.mjs) dans des dossiers temporaires avec un vrai pseudo-terminal. Ils mesurent les réactions de Maestro. La suite complète a tourné sur l’état local de 16 h 04. Le dépôt a évolué pendant l’audit. Les 23 tests unitaires Freebuff ont réussi à 16 h 14. Après des changements locaux sur le niveau de réflexion et le plafond des sessions, le typage et 9 tests ciblés sur Freebuff ont réussi entre 16 h 15 et 16 h 16. Ces tests recoupent la suite initiale. La suite intégrale n’a pas été relancée après les dernières éditions. Les numéros de ligne peuvent évoluer. Les phrases utilisées pour éprouver le classificateur sont des formulations de contrôle, pas des captures certifiées de la version officielle. L’interface de Maestro a été examinée dans le code, sans test visuel dans un navigateur ni essai sur un autre système d’exploitation.

[Tests Freebuff](../test/freebuff.e2e.test.ts#L53) · [Analyse des fixtures](../test/freebuff.unit.test.ts#L27) · [Tests du gestionnaire](../test/tasks.e2e.test.ts#L25) · [Tests MCP](../test/mcp.e2e.test.ts#L14) · [Guide du dépôt](../README.md#12-développement-et-tests)

## 12. Publicités et interface de supervision

**Ma recommandation est d’ouvrir Maestro sur l’activité structurée et de rendre le terminal brut facultatif.** Cela permet de suivre le code, les contrôles et les décisions sans recopier l’interface publicitaire dans l’espace de travail.

**Aujourd’hui.** L’onglet initial est déjà « Activité ». Le code de la page ne contient pas de régie publicitaire propre. L’onglet « Écran Freebuff » reproduit le terminal en texte brut, publicités comprises. Il est interrogé toutes les secondes lorsqu’il est actif. Le serveur écrit tout de même `screen.txt` quand l’écran change, y compris si personne ne consulte cet onglet. Le désactiver côté navigateur seul ne suffit donc pas pour la confidentialité.

| Vue proposée | Contenu | Règle de conservation |
|---|---|---|
| Activité, par défaut | Brief abrégé, étape courante, fichiers, commandes signalées, durée, contrôles et alertes | Événements utiles, expurgés et datés. Aucun miroir du terminal. |
| Intervention requise | Motif, action attendue, dernier état fiable, bouton de reprise explicite et annulation | Capture limitée aux éléments nécessaires, secrets masqués. Validation humaine dans le client officiel. |
| Diagnostic, sur demande | Rendu terminal avec mention claire des contenus sensibles et promotionnels possibles | Option d’accès locale, durée courte, nettoyage explicite. |
| Rapport partageable | Verdict, vérification, changements, problèmes non résolus et limites | Exclure par défaut les écrans, chemins privés, clés, prompts bruts et sorties volumineuses. |

**Mise en œuvre proposée.** Séparer la lecture de l’écran en mémoire, nécessaire à la détection, de sa conservation et de sa diffusion HTTP. Une préférence `off / on-block / debug` pourrait piloter la copie de l’écran. En mode `off`, ne pas créer de nouveau `screen.txt`, masquer l’onglet et fermer la route correspondante. En mode `on-block`, conserver le motif et un extrait expurgé seulement. Ne pas modifier le client officiel ni supprimer ses invites de sécurité.

**Contrôle visuel à prévoir.** Vérifier qu’en changeant rapidement de tâche, aucun ancien écran ou diff ne s’affiche sous le mauvais titre. Tester une coupure réseau, un titre très long, le clavier, un écran étroit et un historique de plus de 600 événements. L’utilisateur doit toujours voir quand une donnée est périmée.

[Onglet par défaut](../assets/dashboard.html#L193) · [Rendu terminal](../assets/dashboard.html#L326) · [Fréquence de lecture](../assets/dashboard.html#L443) · [Copie sur disque](../src/freebuff/worker.ts#L48) · [Route HTTP](../src/dashboard.ts#L122)

## 13. Autorisation et conditions de déploiement

1. **Automatisation.** Le responsable du projet a reçu une autorisation pour automatiser Freebuff avec Maestro. Sa portée dépend des modalités de l’accord reçu. Le [README](../README.md#10-automatisation-de-freebuff) décrit le pilotage de la CLI et les corrections automatiques. Les [conditions générales de Freebuff](https://freebuff.com/terms-of-service), mises à jour le **25 novembre 2026** avec une entrée en vigueur annoncée le **26 décembre 2026**, prévoient une exception sur autorisation écrite.
2. **Sessions.** La [présentation officielle de l’offre](https://freebuff.com/blog/how-is-freebuff-free) évoque des capacités parallèles qui dépendent de l’offre. Le [guide officiel](https://freebuff.com/perspectives/blog/implementation-guide/how-to-set-up-a-free-coding-agent-without-usage-charges) décrit le travail parallèle dans Desktop. Cela ne valide pas plusieurs CLI automatisées sur le même compte. Le calcul « six heures divisées par N » reste une hypothèse. Le README décrit désormais un plafond local facultatif, et le skill renvoie aux limites du compte. Mesurer la consommation parallèle sur l’offre, le modèle et la version réellement testés.
3. **Confidentialité.** La [politique de confidentialité de Freebuff](https://freebuff.com/privacy-policy) décrit des usages de données de prompts et de projets pour personnaliser les publicités. Masquer un écran local ne change pas le traitement des données côté fournisseur. Définir quels dépôts peuvent y être envoyés et proposer une option locale pour les projets sensibles.
4. **Rôle de Claude.** Un brief ne filtre pas les commandes. Exiger un contrôle technique avant toute opération sensible. En l’absence d’interception des outils de Freebuff, limiter les droits de son environnement et faire relire les changements avant leur intégration.
5. **Compatibilité du protocole.** Éviter les promesses sur des données absentes des sources. Un résumé de raisonnement, une relation parent/enfant, une consommation ou une erreur d’outil peuvent être indisponibles. L’interface doit pouvoir l’indiquer.

<a id="suivi-ameliorations"></a>

## 14. Trente améliorations à prioriser

**Suivi du 18 décembre 2026** · Windows · base Git `6141f19`.

✅ **8 validées** · ◐ **20 partielles** · ☐ **2 à faire**

La coche verte indique que le critère est rempli et vérifié. Un point partiel a déjà une partie du comportement attendu. La colonne de suivi précise ce qui manque et renvoie au code ou au test correspondant. Les colonnes d’origine conservent les constats et les demandes de l’audit.

La suite locale compte 128 tests réussis et un scénario réel désactivé. Les profils simultanés et le lot de cinq tâches dont une bloquée ont été vérifiés. La disponibilité simultanée sur le compte dépend du fournisseur. Les scénarios Freebuff utilisent un faux binaire dans un vrai pseudo-terminal Windows. Aucune session réelle n’a été ouverte pour cette vérification.

### P0 — Prévenir les pertes de données et les actions indésirables

| Nº | Constat initial | Suivi du 18 décembre | Critère d’origine |
|---|---|---|---|
| 01 | **Double revert sans force, reproduit.** Le second appel efface une retouche manuelle ignorée par le premier. | **✅ Validé** · Deux annulations sans force préservent les retouches sur les fichiers créés et modifiés, même après réouverture du journal. Le test vérifie aussi le passage forcé. [Test de régression](../test/unit.test.ts#L146) | [Le journal](../src/journal.ts#L192) renouvelle aussi les empreintes des fichiers ignorés. Conserver leurs empreintes antérieures. Tester deux appels sans force sur fichiers modifiés et créés, puis un appel forcé explicite. |
| 02 | **Retouche entre deux passes.** Une édition humaine d’un fichier capturé peut être réattribuée à la tâche lors de la reprise. | **◐ Partiel** · La reprise vérifie les empreintes avant la mise en file et sous verrou. Le conflit est signalé, sans historique dédié ni attribution fiable des éditions simultanées. [Test de reprise](../test/tasks.e2e.test.ts#L132) | Comparer les empreintes avant [la continuation](../src/tasks.ts#L171). Enregistrer les conflits et limiter les restaurations aux changements attribuables au worker. Ne pas écraser un changement extérieur pendant un autre travail. |
| 03 | **Fichier créé avant blocage, reproduit.** Dans un dossier sans Git, `@write a.txt start` suivi de `@paywall` laisse `a.txt` présent, `files=[]`, `otherChanges=[]`, zéro tour et aucun `turn_end`. | **✅ Validé** · Le scénario sans Git conserve le fichier créé avant blocage dans le diff. Le tour est compté, `turn_end` signale le blocage et le fichier peut être annulé. [Test de blocage](../test/freebuff.e2e.test.ts#L218) | Garantir [le bilan après chaque tour commencé](../src/freebuff/worker.ts#L197), même sur exception. Arrêter les écritures avant l’instantané final. Vérifier le diff et l’annulation du fichier sur disque. |
| 04 | **Lecture seule non imposée.** Le faux Freebuff peut écrire et finir `done` avec une alerte. | **◐ Partiel** · Freebuff travaille sur une copie filtrée. Une écriture détectée empêche le succès. Les chemins absolus restent accessibles avec les droits du compte. [Copie temporaire](../src/readonly.ts#L6) | [Le contrôle intervient après les écritures](../src/freebuff/worker.ts#L302). Utiliser un environnement réellement en lecture seule ou refuser la tâche si cette garantie est requise et indisponible. Traiter toute violation comme un incident. |
| 05 | **Commandes et réseau.** Freebuff contrôle ses outils. Le filtrage de Maestro intervient après coup. La commande de vérification est aussi exécutée directement. | **◐ Partiel** · Maestro filtre `verify` et le refuse en lecture seule. Les commandes internes de Freebuff restent contrôlées après coup. Les scripts et le réseau restent à isoler. [Test de vérification](../test/tasks.e2e.test.ts#L116) | Isoler l’exécution avec droits minimaux, accès réseau maîtrisé et périmètre de fichiers restreint. Réserver publication, déploiement et écritures distantes à une autorisation explicite. Appliquer le contrôle à [verify](../src/verify.ts#L20) et aux scripts appelés. |
| 06 | **Secrets locaux, reproduit avec une valeur fictive.** Un `.env` non ignoré est sauvegardé en clair dans les fichiers du journal, même si le diff en masque le texte. | **◐ Partiel** · Les originaux sensibles reconnus restent en mémoire. Après fermeture, leur restauration est indisponible. Les droits, la rétention et les anciennes copies restent à traiter. [Test sur un fichier .env](../test/freebuff.unit.test.ts#L412) | Définir une règle pour [les instantanés](../src/snapshot.ts#L83) et [les sauvegardes](../src/journal.ts#L93). Exclure les secrets et signaler la perte de couverture, ou protéger les sauvegardes nécessaires. Restreindre les droits et la durée de conservation. |
| 07 | **Contenus sensibles en clair.** Écran, brief, texte d’erreur, paramètres imbriqués et certaines commandes peuvent atteindre le disque ou le tableau sans masquage uniforme. | **◐ Partiel** · Les événements, champs imbriqués et réponses du tableau sont filtrés. Les briefs et historiques persistés peuvent encore contenir des secrets. [Stockage local](../src/store.ts#L152) | Appliquer une politique commune de minimisation avant persistance et affichage, y compris sur [les captures](../src/freebuff/worker.ts#L48), les réponses HTTP et les éventuels webhooks. Tester avec de faux secrets. |
| 08 | **Entrée envoyée après un changement d’écran.** Un écran bloquant peut apparaître pendant les délais entre contrôle, collage et validation. | **◐ Partiel** · Une invite bloquante apparue après le collage empêche la validation. Certains écrans inconnus restent acceptés si la barre du modèle est visible. [Test de l’invite tardive](../test/freebuff.e2e.test.ts#L210) | [Recontrôler l’état avant chaque touche engageante](../src/freebuff/session.ts#L265), y compris dans `/model` et à la fermeture. Sur écran indéterminé, suspendre sans confirmer. Tester l’apparition tardive d’une invite. |

### P1 — Rendre les résultats et la reprise fiables

| Nº | Constat initial | Suivi du 18 décembre | Critère d’origine |
|---|---|---|---|
| 09 | **Un statut réussi peut masquer un incident.** Le test d’écriture hors dossier attend même `done`. | **✅ Validé** · Un incident critique déclenche « Revue requise » même si le worker termine. Le tableau le classe dans « À regarder » et l’exclut des réussites. [Filtres du tableau](../assets/dashboard.html#L370) | Séparer réussite technique, vérification et décision de sécurité. Afficher « revue requise » si une règle critique est enfreinte. Inclure ces tâches dans [le filtre des problèmes](../assets/dashboard.html#L225). |
| 10 | **Vérification facultative.** Sans commande, le statut réussi ne prouve pas que le code fonctionne. Un worker peut aussi modifier le script de test. | **◐ Partiel** · Les deux workers comparent les empreintes des fichiers et suspendent la vérification si un test ou un script reconnu change. Les contrôles restent heuristiques et les critères d’acceptation externes restent à fournir. [Contrôle indépendant](../src/changeaudit.ts) | Afficher « non vérifié » si aucun contrôle n’a tourné. Vérifier les changements des tests et scripts. Conserver des critères d’acceptation indépendants pour les tâches importantes. |
| 11 | **Résultats d’outils surévalués.** Le rapport Freebuff déclare des succès sans preuve individuelle. | **◐ Partiel** · Les sorties Freebuff portent la valeur `ok: null` et apparaissent comme observées. Il manque la preuve de succès ou d’échec pour chaque outil. [Événements des outils](../src/freebuff/worker.ts#L286) | Remplacer le [succès systématique](../src/freebuff/worker.ts#L229) par succès, échec ou inconnu. Distinguer outil demandé et exécution attestée. |
| 12 | **Annulation au-delà de 15 s, reproduite.** | **✅ Validé** · L’annulation explicite du faux Freebuff qui ignore Échap termine en moins de 15 secondes sur Windows. Le test vérifie l’enfant, le diff et la libération du profil. Un test CLI multiprocessus vérifie le code 3. [Annulation en CLI](../test/cli.parallel.test.ts) | Réserver une partie du délai à la fermeture. Refuser de présenter une demande d’arrêt comme une fin confirmée. Sortir avec le code 3 et vérifier les descendants. |
| 13 | **Reprise ambiguë après blocage.** Un message envoyé sans bilan peut être rejoué. | **◐ Partiel** · Le numéro de tour, la position dans la conversation et l’empreinte du message sont persistés avant Entrée. La reprise retrouve une réponse complète sans renvoi et suspend les cas incertains. Reste à qualifier un arrêt brutal du vrai client à chaque étape. [Reprise locale](../src/recovery.ts) | Sauvegarder les états préparé, envoyé, confirmé et terminé avec un identifiant par tour. Avant relance, réconcilier la conversation et les fichiers. |
| 14 | **Profil partagé et projets homonymes.** Deux chemins terminés par `app` produisent la même racine de chats, vérifié localement. | **◐ Partiel** · Les profils ont des répertoires distincts et les reprises conservent le profil initial. Deux projets homonymes ont été testés simultanément. Plusieurs nouvelles conversations bloquent l’envoi. L’association au chemin réel reste à confirmer dans le client officiel. [Profils et conversations](../test/freebuff.e2e.test.ts#L264) | Tester et valider l’association entre tâche, chemin réel et conversation. Échouer clairement en cas de plusieurs conversations candidates. Ne pas dupliquer de secrets pour tenter d’augmenter le quota. |
| 15 | **Verrous et reprise après crash.** Les verrous sont liés au répertoire Maestro. Une lecture partielle peut faire paraître un verrou vide. | **◐ Partiel** · Les verrous sont publiés atomiquement. Deux processus sur des racines imbriquées, l’annulation en attente et la récupération d’un verrou orphelin sont testés. Des répertoires Maestro différents et la réutilisation d’un PID restent des limites. [Test multiprocessus](../test/cli.parallel.test.ts) | Tester plusieurs processus, propriétaire vivant, verrou incomplet, annulation en file et racines imbriquées. Utiliser une identité de propriétaire et une publication atomique. [Verrou actuel](../src/freebuff/lock.ts#L75). |
| 16 | **Worktrees oubliés ou supprimés malgré des retouches.** La validation du modèle arrive après leur création. L’annulation supprime le worktree entier. | **◐ Partiel** · Le modèle est contrôlé avant création. Les retouches détectées empêchent la suppression et l’aperçu indique le worktree concerné. Le nettoyage après échec de démarrage reste à compléter. [Aperçu et restauration](../src/tasks.ts#L390) | Valider avant [la création](../src/tasks.ts#L104), restaurer sur échec de démarrage et avertir si quelqu’un a modifié le worktree après la tâche. Ajouter une prévisualisation de l’annulation. |
| 17 | **Couverture limitée des snapshots.** Fichiers ignorés, limite de 25 000 fichiers, 5 Mio par fichier, observation bornée des dossiers voisins. | **◐ Partiel** · Une capture tronquée ne classe plus un ancien fichier comme nouveau. Le rapport ne donne pas encore l’inventaire complet des exclusions et des limites atteintes. [Test de troncature](../test/freebuff.unit.test.ts#L428) | Montrer ce qui est couvert, ignoré ou tronqué. Empêcher de qualifier le diff de complet si une limite a été atteinte. Distinguer les indices temporels des écritures confirmées. [Limites](../src/snapshot.ts#L19). |
| 18 | **Diagnostic ambigu et options silencieuses.** `doctor --probe` peut réussir sans essai réel. | **☐ À faire** · `capabilities` décrit les réglages locaux. Il reste à valider les options de `doctor`, détailler les diagnostics et tester les six codes de sortie. [Analyse des options](../src/cli.ts#L88) | Rejeter les options inconnues. Ajouter des codes typés, un mode JSON et un rapport de diagnostic par mécanisme. Couvrir les six sorties par test de la CLI. |
| 19 | **Activité manquante ou corrompue.** Les erreurs d’écriture du journal peuvent être ignorées. | **◐ Partiel** · Le journal de Maestro signale les échecs d’écriture et les lignes illisibles. Les curseurs et la lecture UTF-8 entre deux fragments sont testés. Le journal source de Freebuff peut encore contenir des lignes ignorées sans classification. [Journal](../src/activity.ts) | Rendre la dégradation visible, conserver un curseur durable, gérer l’encodage entre lectures et distinguer le bruit des erreurs de format. [Écriture actuelle](../src/tasks.ts#L333). |
| 20 | **Validation incomplète du modèle et du coût.** Un libellé transitoire, un modèle demandé et un modèle utilisé peuvent différer. | **◐ Partiel** · Le modèle observé et la réflexion sont relevés. Les écarts de modèle, le consentement avant repli payant et l’origine de chaque coût ou quota restent à couvrir. [Modèle observé](../src/freebuff/worker.ts#L177) | Distinguer modèle souhaité, observé et inconnu. Signaler toute divergence. Demander l’accord avant une bascule payante. Identifier la source de chaque coût et quota. |

### P2 — Améliorer le tableau, les performances et la maintenance

| Nº | Amélioration | Suivi du 18 décembre | Critère d’origine |
|---|---|---|---|
| 21 | **Écran brut facultatif** | **◐ Partiel** · L’écran et sa route HTTP sont désactivés par défaut. Le diagnostic reste disponible sur demande. Le mode `on-block` et la purge automatique manquent. [Test du tableau](../test/freebuff.e2e.test.ts#L57) | Appliquer les trois modes du chapitre 12 et vérifier qu’aucune publicité du terminal ne se retrouve dans les vues de travail de Maestro. |
| 22 | **Alertes actionnables** | **✅ Validé** · La fiche permet de consulter le motif, le diff et les contrôles, marquer un incident comme lu, reprendre, envoyer une consigne ou arrêter le worker. Lire une alerte ne confirme aucune revue ou dépense. [Actions protégées](../src/dashboard.ts) | Boutons pour consulter le motif, marquer comme lu, reprendre après intervention, annuler et consulter le diff. Ne jamais valider automatiquement un achat ou une connexion. |
| 23 | **Navigation entre tâches** | **✅ Validé** · Les changements de sélection vident le détail, le diff et l’écran. Les réponses périmées sont écartées. Le défilement et les panneaux dépliés sont conservés à l’actualisation. Vérifié dans Chromium avec des réponses de diff inversées. [Navigation du tableau](../assets/dashboard.html#L604) | Ignorer les réponses réseau devenues obsolètes et vider [les données de l’ancienne sélection](../assets/dashboard.html#L374). Conserver le défilement et les panneaux dépliés lors des rafraîchissements. |
| 24 | **Tableau déconnecté** | **✅ Validé** · Le tableau affiche la connexion, la dernière actualisation réussie et les échecs d’annulation. Le refus d’une action a été vérifié dans Chromium en formats ordinateur et mobile. [Connexion et erreurs](../assets/dashboard.html#L278) | Afficher la dernière actualisation, l’état de connexion et les erreurs d’annulation. Aujourd’hui certaines exceptions réseau sont absorbées. |
| 25 | **Moins de lectures répétées** | **◐ Partiel** · Le journal est paginé et la CLI poursuit depuis son curseur. La liste des tâches reste à paginer et le tableau interroge toujours le serveur périodiquement. [Journal](../src/activity.ts) | Remplacer les requêtes simultanées par des flux incrémentaux. Paginer les événements et les tâches. Éviter de relire [tout le journal](../src/store.ts#L187) et de recalculer tous les diffs à chaque rafraîchissement. |
| 26 | **Données utiles pour économiser les tokens** | **◐ Partiel** · Le tableau distingue compteurs API, quotas Claude, corrections et longueur des rapports. La CLI compare deux essais avec les compteurs Claude si disponibles. Il reste à mesurer le temps humain et la réussite au premier essai. [Comparaison locale](../src/measure.ts) | Distinguer tokens API mesurés, tokens Opus inconnus, temps humain, nombre de corrections et taux de réussite au premier essai. Ajouter une comparaison sur des tâches équivalentes. |
| 27 | **Gestion des données locales** | **☐ À faire** · Il manque un inventaire de l’espace utilisé, un nettoyage avec aperçu des pertes de restauration et une déduplication entre tâches. [Stockage par tâche](../src/store.ts#L135) | Montrer la taille des sauvegardes et des traces, offrir un nettoyage avec aperçu et avertir si cela retire une possibilité d’annulation. Réduire les copies répétées entre tâches. |
| 28 | **Cohérence CLI, skill et MCP** | **✅ Validé** · Le skill, la CLI et le MCP distinguent fichiers indiqués à Freebuff et contenu transmis en API, lecture seule et reprise. Les relances par défaut sont indiquées selon le fournisseur. [Aide CLI](../src/cli.ts) | Indiquer trois corrections Freebuff contre deux API dans [la description MCP](../src/mcp.ts#L96). La liste des fichiers Freebuff est une instruction de lecture. Elle ne précharge pas leur contenu. Corriger la promesse de reprise et la description de la lecture seule. |
| 29 | **Traçabilité des versions et des tests** | **◐ Partiel** · Le test réel est suivi par Git et séparé des simulations. Il reste à documenter la qualification par version sur Windows, Linux et macOS. [Test réel facultatif](../test/freebuff.real.test.ts#L11) | Inclure le test réel actuellement non suivi par Git dans la livraison si souhaité. Conserver les résultats Windows et ajouter des contrôles Linux et macOS. Séparer « testé avec fixture » de « qualifié en réel ». |
| 30 | **Rapport de fin pour Opus et l’utilisateur** | **◐ Partiel** · La fiche présente les décisions, propositions, corrections et risques. Les rapports MCP ont deux formats et le diff accepte un chemin. L’export dédié et la revue interactive avant application du patch restent à développer. [Rapports](../src/report.ts) | Résumer objectif, décisions prises, fichiers, vérifications et risques résiduels. Ajouter un export expurgé et une vue de revue par fichier avant application du patch. |

## 15. Ordre de réalisation recommandé

| Étape | Travail | Condition pour passer à la suite |
|---|---|---|
| 1 · Protéger les fichiers | Revert, reprises, bilan de blocage, isolation de la lecture seule, secrets | Deux annulations successives ne détruisent rien. Tout fichier créé avant blocage est listé ou explicitement déclaré hors couverture. |
| 2 · Sécuriser le pilotage | Écrans, état bloqué, annulation, sorties CLI, diagnostic et reprise | Aucun appui sur Entrée face à une décision humaine. Annulation de bout en bout mesurée. Les six sorties sont testées. |
| 3 · Fiabiliser les preuves | Événements, attribution, métriques, sous-agents et confidentialité | Relecture sans perte ni doublon et aucun succès fictif. La provenance de chaque chiffre est visible. |
| 4 · Simplifier la supervision | Mode sans retransmission, alertes, filtres, export, reprise et diff | Une personne comprend ce qui se passe sans ouvrir le terminal brut et peut réagir à chaque blocage. |
| 5 · Étendre l’exécution | MCP par tâche, lots, concurrence et politique d’usage par fournisseur | Le chemin MCP et les capacités du fournisseur sont vérifiés. Deux travaux autorisés peuvent avancer sans fuite ni conflit. Le lot rend un état déterministe. |

**Choix pratique.** Pour travailler immédiatement sur l’ordonnanceur, les lots et le parallélisme, Maestro dispose déjà d’un chemin API concurrent. Développer et tester ces fonctions sur ce chemin permet de ne pas faire dépendre le projet de l’hypothèse des profils Freebuff indépendants. Garder la sélection du fournisseur explicite.

## 16. Suivi de la supervision

Ce suivi complète les points 19, 22, 25 et 30 du chapitre 14. Les contrôles historiques conservent leur numérotation.

| Priorité | Besoin | État | Portée et limites |
|---|---|---|---|
| P0.1 | Qui a fait quoi | ✅ Vérifié | Chaque nouvelle ligne distingue Maestro, worker, client MCP, CLI ou tableau. Le profil, le modèle et le tour sont indiqués quand ils sont connus. Les anciens événements sans auteur restent d’origine inconnue. |
| P0.2 | Journal chronologique | ✅ Vérifié | Journal local paginé par curseur, reprise après redémarrage et lacunes signalées. La chronologie couvre les observations de Maestro, y compris les états de fichiers par tour. Les événements internes non exposés par le fournisseur restent indisponibles. |
| P1.1 | Pourquoi cette décision | ◐ Partiel | Le brief, les consignes, le niveau de réflexion et les résultats sont visibles. Il manque des justifications synthétiques explicites et attribuées, avec les options écartées. |
| P1.2 | Relecture de session | ✅ Vérifié | Onglet « Relecture » : lecture, pause, vitesses ×1 à ×10, attentes de plus de 2 s raccourcies, repères (tours, contrôles, fichiers, incidents) et synchronisation avec une autre tâche ou le lot entier. Lecture seule par les routes GET du journal, au-delà de 600 événements. Les fichiers affichés sont les états relevés par Maestro, sans contenu ni capture du terminal. |
| P1.3 | Pilotage des workers | ✅ Vérifié | Pause avant le prochain envoi au worker et consigne transmise au tour suivant (Freebuff) ou au prochain appel (API), depuis le tableau, la CLI ou task_continue. Les demandes sont attribuées ; celles restées sans effet sont signalées et jamais rejouées. Relance avec réflexion ou modèle choisis, restauration sans forçage depuis le tableau. Limites : un tour Freebuff envoyé ne s’interrompt qu’en annulant la tâche ; ni réaffectation à un autre worker ni création de tâche depuis le tableau. |
