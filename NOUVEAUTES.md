# Nouveautés de maestro

Ce qui change pour toi, en clair. Le tableau de bord l'affiche dans l'onglet « Nouveautés ».

<!--
À chaque commit qui change quelque chose pour l'utilisateur, ajoute une ligne ici :
- sous la date du jour (`## AAAA-MM-JJ`, la plus récente en haut ; crée-la si besoin) ;
- une ligne par changement, qui commence par « Nouveau : », « Amélioré : », « Corrigé : » ou « Retiré : » ;
- une phrase courte sur ce que l'utilisateur voit ou peut faire, sans jargon technique ;
- rien pour un changement purement interne (refactorisation, tests, typage, nettoyage).
`npm test` vérifie le format.
-->

## 2026-12-24

- Amélioré : Maestro ne bloque plus une tâche à la moindre alerte. Tout est autorisé par défaut, et les alertes sont rangées dans un petit volet repliable de la fiche.
- Nouveau : tu peux ajouter des couches de sécurité qui arrêtent la tâche pour relecture, avec `securityLayers` dans le fichier de config (écritures hors du dossier, commandes, configurations, tests, secrets).
- Corrigé : une simple recherche contenant « curl|python » n'est plus prise pour l'exécution d'un script téléchargé.

## 2026-12-19

- Nouveau : le tableau de bord s'ouvre en mode sombre. Un bouton dans l'en-tête passe en clair ou en auto (suit le système), et le choix est gardé.

- Amélioré : l'en-tête du tableau de bord tient sur une ligne : l'orchestrateur (Claude, avec son modèle et ses limites) suivi des seuls workers connectés. Un profil Freebuff non connecté ou un serveur local éteint n'apparaît plus.
- Nouveau : un worker local comme Ollama apparaît dans l'en-tête dès que son serveur répond. Un point rouge signale que le modèle configuré n'est pas installé.
- Amélioré : le fil d'activité ne garde que l'essentiel, une ligne par action avec son résultat replié dessous. Clique sur une ligne pour voir la sortie complète. Le détail technique reste dans « Relecture ».
- Amélioré : style plus sobre. Les chiffres d'une tâche tiennent sur une ligne et les compteurs globaux passent en bas de la liste des tâches.
- Amélioré : une vérification qui échoue parce que la commande n'existe pas sur ta machine (code 127) le dit clairement.

## 2026-12-18

- Nouveau : un bouton « Ouvrir » affiche les fichiers produits (une page HTML s’ouvre dans ton navigateur), et « Ouvrir le dossier » montre le dossier de travail. Les liens cités par le worker sont cliquables.
- Nouveau : « Supprimer… » efface une tâche terminée et tout son suivi (activité, journal, rapport, diff). Les fichiers produits restent.
- Nouveau : à la première délégation d’une session Claude, le tableau de bord s’ouvre tout seul sur la tâche, sauf s’il est déjà ouvert. Claude donne aussi son lien dès sa première réponse.
- Amélioré : les compteurs « Tokens API » et « Coût API » n’apparaissent que si tu utilises un worker API payant. Freebuff ne coûte rien en API.
- Corrigé : si Freebuff garde un autre modèle que celui demandé, maestro le dit clairement dans le rapport. Une session Freebuff garde son modèle jusqu’à la fin de l’heure. Le niveau de réflexion choisi s’applique désormais au modèle réellement utilisé.
- Amélioré : à la relance, le tableau de bord ne propose que les modèles disponibles pour ton compte. Pendant une session Freebuff, le choix est bloqué et l’heure de fin s’affiche.
- Corrigé : la fenêtre « Mettre en pause » n’affiche plus les réglages de relance.
- Nouveau : tu peux mettre une tâche en pause depuis sa fiche : le worker finit son tour, puis attend que tu reprennes.
- Nouveau : tu peux envoyer une consigne à un worker pendant qu’il travaille : elle part dès la fin de son tour en cours.
- Nouveau : à la relance, tu peux changer le niveau de réflexion ou le modèle Freebuff, et restaurer les fichiers d’une tâche après l’aperçu.
- Nouveau : l’onglet « Relecture » rejoue une tâche pas à pas (lecture, pause, vitesse ×1 à ×10, saut d’un incident à l’autre), seule, avec une autre tâche ou avec tout son lot, sans relancer le worker.

- Nouveau : le journal permet de remonter au début de la tâche et signale les entrées illisibles.

- Corrigé : chaque action indique sa provenance. Une consigne envoyée depuis le tableau reste identifiée comme telle.

- Corrigé : les écritures dans un dossier et ses sous-dossiers sont coordonnées entre processus. Freebuff suspend un démarrage si plusieurs conversations apparaissent.
- Nouveau : le tableau de bord affiche les workers Freebuff, les décisions, les incidents et les corrections automatiques.
- Nouveau : tu peux reprendre une tâche, envoyer une consigne ou prévisualiser une annulation depuis sa fiche.
- Corrigé : le tableau écarte les réponses tardives et signale les déconnexions et les erreurs d’annulation.
- Nouveau : plusieurs profils Freebuff peuvent travailler en parallèle sur des dossiers indépendants. Chaque profil demande sa propre connexion.
- Nouveau : les lots permettent de confier plusieurs tâches avec leurs dépendances et une vérification par tâche.
- Amélioré : l’annulation prend en compte les processus enfants et conserve les modifications partielles dans le diff.
- Nouveau : la reprise retrouve un tour interrompu et suspend le renvoi si l’exécution est incertaine.
- Amélioré : Maestro contrôle les changements de tests et de scripts avant de lancer sa vérification.
- Nouveau : tu peux demander de comparer deux à quatre architectures en lecture seule.
- Nouveau : les rapports se raccourcissent selon les quotas Claude et tu peux comparer la consommation entre deux essais.

- Amélioré : l'en-tête du tableau de bord reste lisible sur un écran moins large.
- Nouveau : l'onglet « Nouveautés » du tableau de bord résume ce qui change à chaque mise à jour.
- Nouveau : tes limites Claude (session de 5 h et semaine) s'affichent dans le tableau de bord, dans la barre d'état de Claude Code et à la fin des rapports, avec l'heure de remise à zéro. Tu suis ta consommation d'un coup d'œil.
- Nouveau : une alerte te prévient si une tâche modifie une configuration capable de lancer du code (hooks, serveurs MCP, agents, hooks git).
- Amélioré : les clés et le contenu des fichiers `.env` sont aussi masqués dans l'écran Freebuff.
- Nouveau : tu choisis le niveau de réflexion de Freebuff pour chaque tâche (Instant, Balanced, High, Max). Le nouveau mode adaptatif ajuste le niveau à la tâche. Le mode auto conserve le maximum connu.
- Nouveau : l'onglet « Écran Freebuff » montre en direct ce que fait Freebuff, et le tableau de bord affiche le temps restant de la session d'une heure.
- Corrigé : plus de plafond de 6 sessions Freebuff par jour imposé par maestro : seules les limites de ton compte s'appliquent.
- Nouveau : première version. Opus délègue le travail de code à Freebuff (gratuit) ou à une API bon marché ; maestro vérifie le résultat, montre le diff et peut tout annuler.
