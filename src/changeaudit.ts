import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { Task } from './store.js';
import type { Workspace } from './workspace.js';

const testPath = /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\/|(?:^|[\/._-])(?:test|spec)(?:[._-]|$)|(?:Test|Tests)\.(?:java|cs|kt|php)$/;
const configPath = /(?:^|\/)(?:package\.json|Makefile|pyproject\.toml|tox\.ini|pytest\.ini|conftest\.py|pom\.xml|build\.gradle(?:\.kts)?|Cargo\.toml|(?:jest|vitest|vite|playwright|cypress|mocha)\.config\.[^/]+)$/i;
const disabled = /\b(?:it|test|describe|suite)\.(?:skip|only|todo)\b|\b(?:xit|xdescribe|xtest)\s*\(|@(?:Disabled|Ignore|pytest\.mark\.skip)\b/;
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface Scan {
  files: Map<string, string>;
  protectedFiles: Set<string>;
  incomplete: boolean;
}

/** Comparaison locale indépendante du résumé, de Git et des appels d'outils du worker. */
async function scan(ws: Workspace, command?: string): Promise<Scan> {
  const files = new Map<string, string>();
  const protectedFiles = new Set<string>();
  let incomplete = false;
  // Ne pas confondre les fichiers de données lus dans un script inline avec le script lancé.
  const runner = command?.trim().replaceAll('\\', '/').match(/(?:^|&&|\|\|)\s*(?:(?:node|python3?|bash|sh|pwsh|tsx|ts-node)\s+)?["']?(?:\.\/)?([^\s"']+\.(?:[cm]?[jt]s|py|sh|ps1))\b/i)?.[1];
  let bytes = 0;
  let count = 0;
  for await (const { abs, rel, size } of ws.walk(ws.root, 25_001)) {
    if (++count > 25_000) { incomplete = true; break; }
    const script = configPath.test(rel) || runner === rel;
    try {
      if (size > 5 * 1024 * 1024 || bytes + size > 256 * 1024 * 1024) {
        incomplete = true;
        continue;
      }
      const buf = fs.readFileSync(abs);
      bytes += buf.length;
      files.set(rel, hash(buf));
      if (script || (testPath.test(rel) && disabled.test(buf.toString('utf8')))) protectedFiles.add(rel);
    } catch { incomplete = true; }
  }
  return { files, protectedFiles, incomplete };
}

export class ChangeAudit {
  private constructor(private ws: Workspace, private before: Scan, private block: boolean) {}

  static async begin(ws: Workspace, task: Task, block: boolean) {
    return new ChangeAudit(ws, await scan(ws, task.verify), block);
  }

  async check(task: Task, journalPaths: string[], warn: (msg: string) => void): Promise<boolean> {
    const after = await scan(this.ws, task.verify);
    const paths = new Set([...this.before.files.keys(), ...after.files.keys()]);
    const changed = [...paths].filter((p) => this.before.files.get(p) !== after.files.get(p)).sort();
    const suspicious = changed.filter((p) => this.before.protectedFiles.has(p) || after.protectedFiles.has(p)
      || (this.before.files.has(p) && testPath.test(p)));
    const incomplete = this.before.incomplete || after.incomplete;
    const covered = new Set(journalPaths);
    const uncovered = changed.filter((p) => !covered.has(p));
    task.otherChanges = [...new Set([...task.otherChanges, ...uncovered])].sort().slice(0, 100);
    task.audit = { changed: changed.length, suspicious, incomplete };
    if (suspicious.length) warn('Tests, scripts ou configuration de vérification modifiés. Relire avant exécution — ' + suspicious.slice(0, 12).join(', '));
    if (incomplete) warn('Contrôle indépendant incomplet. Vérifie les fichiers non couverts.');
    if (this.block && (suspicious.length || incomplete)) task.reviewRequired = true;
    return Boolean(task.reviewRequired);
  }
}
