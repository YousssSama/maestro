/**
 * Politique de commandes du worker. Ce n'est PAS un bac à sable système : c'est un garde-fou
 * contre les actions destructrices ou sortantes les plus courantes. Le worker tourne avec
 * les droits de l'utilisateur, dans le dossier de travail.
 */
const RULES: Array<{ re: RegExp; reason: string }> = [
  { re: /\bgit\s+(push|commit|rebase|merge|stash|cherry-pick|revert|tag|am)\b/i, reason: "les opérations git qui écrivent l'historique sont réservées à l'orchestrateur" },
  { re: /\bgit\s+reset\b[^|;&]*--hard/i, reason: 'git reset --hard détruit du travail' },
  { re: /\bgit\s+clean\b[^|;&]*-\w*f/i, reason: 'git clean -f supprime des fichiers non suivis' },
  { re: /\bgit\s+(checkout|restore)\b[^|;&]*(\s--\s|\s\.(\s|$))/i, reason: 'annuler des modifications en masse est réservé à l\'orchestrateur' },
  { re: /\b(npm|pnpm|yarn|bun)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/i, reason: 'publication de paquet interdite' },
  { re: /\bsudo\b|\bdoas\b|\brunas\b/i, reason: 'élévation de privilèges interdite' },
  { re: /\b(shutdown|reboot|halt|poweroff)\b|\bStop-Computer\b|\bRestart-Computer\b/i, reason: 'arrêt de la machine interdit' },
  { re: /\bmkfs\b|\bformat\s+[a-z]:|\bdiskpart\b|\bdd\s+if=/i, reason: 'opération disque interdite' },
  { re: /\b(curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^|]*\|\s*(sh|bash|zsh|iex|Invoke-Expression|python|node)\b/i, reason: 'exécution de script téléchargé interdite' },
  { re: /\brm\s+(-\w+\s+)*-\w*r\w*\s+(-\w+\s+)*("|')?(\/|~|\.\.|\*|[a-zA-Z]:[\\/]|\$HOME)("|')?(\s|$)/i, reason: 'suppression récursive hors projet ou globale interdite' },
  { re: /\b(rd|rmdir)\s+\/s\b|\bdel\s+\/s\b/i, reason: 'suppression récursive Windows interdite' },
  { re: /\bRemove-Item\b[^|;]*-Recurse[^|;]*\s([a-zA-Z]:\\|\\|~|\.\.)/i, reason: 'suppression récursive hors projet interdite' },
  { re: /\bchmod\s+(-R\s+)?777\s+\//i, reason: 'modification de droits système interdite' },
  { re: /:\(\)\s*\{\s*:\|:&\s*\};:/, reason: 'fork bomb' },
];

export function checkCommand(command: string, extra: string[] = []): string | null {
  for (const r of RULES) if (r.re.test(command)) return r.reason;
  for (const pattern of extra) {
    try {
      if (new RegExp(pattern, 'i').test(command)) return `motif interdit par la configuration (${pattern})`;
    } catch {
      /* motif invalide ignoré */
    }
  }
  return null;
}
