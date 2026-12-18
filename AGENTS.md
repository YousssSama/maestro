# Développer Maestro

Maestro aide l’orchestrateur à déléguer l’exécution tout en gardant la maîtrise des décisions et de la validation. Le [README](README.md) décrit le produit. Le [skill Claude](skills/maestro/SKILL.md) et les [outils MCP](src/mcp.ts) guident son utilisation.

## Capacités actuelles

Les limites techniques documentées décrivent l’implémentation actuelle. Elles peuvent évoluer. Évalue chaque évolution selon sa faisabilité, les autorisations applicables, la sécurité et l’objectif de l’utilisateur. Vérifie le code, la configuration et les tests avant de conclure qu’une capacité manque.

Expose les changements de capacités dans [src/capabilities.ts](src/capabilities.ts). Distingue les observations locales, les réglages et ce que seul le fournisseur peut confirmer. Garde le serveur MCP, le skill, la CLI et la documentation cohérents.

## Préférences d’orchestration

Opus choisit sa stratégie, le découpage des tâches, les vérifications et le niveau de réflexion. Il privilégie la délégation des recherches, propositions, modifications et tests pour limiter ses propres tokens. Il tranche les choix importants et valide le résultat. Les exemples de briefs, de niveaux et de durées sont indicatifs.

## Sécurité et autorisations

- Préserve les modifications humaines, y compris après une reprise, une annulation partielle ou deux annulations successives.
- Respecte le périmètre autorisé, les confirmations humaines et les limites du fournisseur. Le responsable a indiqué disposer d’une autorisation d’automatisation Freebuff dans le cadre de son accord.
- Ne déclenche aucune dépense ou transmission à un autre fournisseur sans autorisation. Ne place aucun secret dans les briefs, les traces ou les rapports.
- Distingue les contrôles avant exécution des alertes après coup. Indique les limites de couverture du journal et de l’isolation.
- Privilégie des tests de régression reproductibles. `npm run typecheck` contrôle les types et `npm test` compile puis exécute la suite locale. Le scénario réel Freebuff consomme une session et s’active explicitement avec `MAESTRO_E2E_FREEBUFF=1`.
