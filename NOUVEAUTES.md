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

## 2026-12-18

- Amélioré : l'en-tête du tableau de bord reste lisible sur un écran moins large.
- Nouveau : l'onglet « Nouveautés » du tableau de bord résume ce qui change à chaque mise à jour.
- Nouveau : tes limites Claude (session de 5 h et semaine) s'affichent dans le tableau de bord, dans la barre d'état de Claude Code et à la fin des rapports, avec l'heure de remise à zéro. Tu suis ta consommation d'un coup d'œil.
- Nouveau : une alerte te prévient si une tâche modifie une configuration capable de lancer du code (hooks, serveurs MCP, agents, hooks git).
- Amélioré : les clés et le contenu des fichiers `.env` sont aussi masqués dans l'écran Freebuff.
- Nouveau : tu choisis le niveau de réflexion de Freebuff pour chaque tâche (Instant, Balanced, High, Max). Par défaut, maestro prend le plus élevé que le modèle propose.
- Nouveau : l'onglet « Écran Freebuff » montre en direct ce que fait Freebuff, et le tableau de bord affiche le temps restant de la session d'une heure.
- Corrigé : plus de plafond de 6 sessions Freebuff par jour imposé par maestro : seules les limites de ton compte s'appliquent.
- Nouveau : première version. Opus délègue le travail de code à Freebuff (gratuit) ou à une API bon marché ; maestro vérifie le résultat, montre le diff et peut tout annuler.
