/**
 * Masquage des secrets dans tout texte que maestro rapporte (résumés, sorties de commandes,
 * activité) : un worker externe peut lire un .env ou afficher une clé ; le rapport ne la
 * transporte jamais.
 */

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[clé privée masquée]'],
  [/\b(sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{20,})\b/g, '[clé masquée]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g, '[jeton masqué]'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '[clé AWS masquée]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, '[jeton masqué]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[clé masquée]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[jeton masqué]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[jeton masqué]'],
  [
    /\b((?:[A-Z0-9_]*_)?(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*([=:])\s*(["']?)[^\s"'`]{6,}\3/gi,
    '$1$2$3[masqué]$3',
  ],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Replacer JSON pour les données d’affichage, y compris les arguments imbriqués des outils. */
export function redactField(key: string, value: unknown): unknown {
  if (/^(?:authorization|password|passwd|secret|token|api[_-]?key|access[_-]?token|private[_-]?key)$/i.test(key)) return '[masqué]';
  return typeof value === 'string' ? redactSecrets(value) : value;
}
