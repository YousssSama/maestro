---
name: maestro
description: Déléguer du travail de code volumineux à un worker bon marché (DeepSeek) via les outils MCP maestro (delegate, task_wait, task_continue, task_diff, task_revert), puis relire et valider. À utiliser dès qu'une tâche est longue à produire mais simple à vérifier — génération de code ou de tests, portage, boilerplate, refactor mécanique, correction guidée par un build ou des tests, exploration large d'un code inconnu — ou quand l'utilisateur dit « délègue », « fais-le faire par DeepSeek », « économise des tokens », « maestro ».
---

# maestro — Opus orchestre, le worker exécute

Tu es le chef d'orchestre. Le worker (DeepSeek via maestro) tape le code et itère sur les builds ; toi, tu
découpes, tu écris des briefs précis, tu fais vérifier, tu relis l'essentiel et tu décides. Chaque token que
tu dépenses doit servir à **planifier ou juger**, pas à taper du code répétitif.

## 1. Déléguer ou faire soi-même ?

| Déléguer (gain net) | Garder pour soi |
|---|---|
| Beaucoup de code à écrire, critère de réussite clair | Changement de quelques lignes (écrire le brief coûterait plus cher) |
| Tests unitaires, fixtures, mocks, boilerplate, CRUD | Conception d'architecture, choix d'API publique |
| Portage / traduction de module, migration mécanique | Sécurité, authentification, cryptographie, données sensibles |
| Corriger des erreurs de build / lint / types en série | Bug subtil dont la cause est inconnue (diagnostique d'abord, délègue la correction ensuite) |
| Exploration large en `readonly` (cartographier un code, trouver tous les usages) | Tâches nécessitant le contexte de la conversation avec l'utilisateur |

Règle simple : **grosse à faire + facile à vérifier → délègue**. Petite mais subtile → fais-le.

## 2. Écrire le brief

Le worker ne voit **que** le brief (et les `context_files`). Il ne connaît ni la conversation, ni tes intentions.

```
Objectif : <une phrase, résultat attendu>
Contexte : <projet, stack, où se trouve le code concerné>
À faire :
1. <étape concrète, fichiers précis>
2. …
Contraintes : <style existant à suivre, API à ne pas changer, fichiers à ne PAS toucher, pas de nouvelle dépendance…>
Critères d'acceptation : <ce qui doit être vrai à la fin — la commande verify le contrôle>
```

- Donne des chemins exacts et les noms de fonctions / types à utiliser.
- Passe en `context_files` les 1 à 5 fichiers clés (évite au worker des étapes d'exploration).
- **Fournis toujours `verify`** quand c'est possible : `npm test`, `npx tsc --noEmit`, `pytest -q`, `cargo check`,
  `go test ./...`, ou un script ciblé (`node scripts/check.js`). maestro l'exécute à la fin et renvoie lui-même
  les échecs au worker (`auto_fix_attempts`) : tu ne paies que le rapport final.
- Une tâche = un objectif cohérent. Découpe les gros chantiers en tâches séquentielles vérifiables.

## 3. Lancer

- `delegate` attend jusqu'à `wait_seconds` (240 s par défaut) puis renvoie le rapport, ou l'état « en cours »
  si ce n'est pas fini → `task_wait` ensuite.
- Pour paralléliser : `wait_seconds: 0` sur plusieurs tâches, puis `task_wait` sur chacune. Les tâches `code`
  d'un même dossier sont sérialisées automatiquement ; les tâches `readonly` tournent en parallèle.
- Passe toujours `workspace` en chemin absolu (racine du projet).

## 4. Relire sans gaspiller

1. Lis le **rapport** : statut, résumé du worker, fichiers (+/−), résultat de `verify`.
2. `verify` OK et changement conforme au brief → relis seulement les fichiers **à risque** avec
   `task_diff` filtré par `path` (logique métier, API publique, sécurité). Le boilerplate et les tests
   validés par `verify` ne méritent qu'un survol.
3. Pas de `verify` possible → relis le diff des fichiers modifiés (filtré si gros).
4. Signale à l'utilisateur ce que tu as vérifié et ce que tu n'as pas vérifié.

## 5. Décider

- **Valider** : conforme et vérifié → résume à l'utilisateur.
- **Corriger** : `task_continue` avec des consignes précises (fichier, problème, correction attendue, critère).
  Le worker garde tout son contexte : c'est bien moins cher qu'une nouvelle tâche.
- **Reprendre la main** : si le reste à faire est minime et subtil, corrige toi-même.
- **Annuler** : mauvaise direction → `task_revert` (restaure les fichiers ; les effets des commandes,
  comme une installation de dépendances, ne sont pas annulés — le rapport les liste).
- Statut `blocked` : lis la raison, complète l'information manquante via `task_continue`.
- Statut `failed` (budget, erreur fournisseur) : lis `Raison`, puis `task_continue` (« continue ») ou
  découpe la tâche.

## 6. Bonnes pratiques

- Ne délègue pas de commit ni de push : le worker ne peut pas, c'est à toi (après accord de l'utilisateur).
- Évite deux tâches `code` concurrentes sur les mêmes fichiers.
- `task_list` donne l'historique, le coût cumulé et l'URL du tableau de bord (à proposer à l'utilisateur
  pour suivre les agents en direct).
- Si `delegate` répond « Aucune clé API », indique à l'utilisateur de configurer `DEEPSEEK_API_KEY`
  (ou un autre fournisseur) puis de lancer `maestro doctor`.
