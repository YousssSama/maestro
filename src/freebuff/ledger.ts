import fs from 'node:fs';
import path from 'node:path';

/**
 * Comptabilité des sessions Freebuff : une session est une fenêtre (une heure par défaut)
 * ouverte au premier message ; Freebuff la reprend si on relance la CLI avant son terme.
 * maestro coupe à la frontière. Les limites quotidiennes appartiennent à Freebuff (elles dépendent
 * du compte, du forfait et du modèle) : maestro s'arrête sur ses écrans de limite. Un plafond
 * local optionnel (perDay > 0) peut s'y ajouter.
 */

export interface SessionWindow {
  start: string;
  end: string;
  taskId?: string;
  /** Modèle affiché à l'ouverture de la session : Freebuff le garde jusqu'à la fin de l'heure. */
  model?: string;
}

export interface LedgerStatus {
  active: SessionWindow | null;
  /** Temps restant dans la fenêtre active (0 sans fenêtre). */
  remainingMs: number;
  usedToday: number;
  /** Plafond local (0 = aucun). */
  perDay: number;
  minutes: number;
}

export class QuotaExhausted extends Error {}

function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export class SessionLedger {
  constructor(
    readonly file: string,
    readonly minutes: number,
    readonly perDay: number,
    readonly otherFiles: string[] = [],
  ) {}

  private load(): SessionWindow[] {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { windows?: SessionWindow[] };
      return Array.isArray(v.windows) ? v.windows : [];
    } catch {
      return [];
    }
  }

  private save(windows: SessionWindow[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // On ne garde que quelques jours d'historique.
    const keep = windows.filter((w) => Date.parse(w.end) > Date.now() - 3 * 86_400_000);
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ windows: keep }, null, 2));
    try {
      fs.renameSync(tmp, this.file);
    } catch {
      fs.writeFileSync(this.file, JSON.stringify({ windows: keep }, null, 2));
      fs.rmSync(tmp, { force: true });
    }
  }

  status(now = Date.now()): LedgerStatus {
    const windows = this.load();
    const active = windows.find((w) => Date.parse(w.start) <= now && now < Date.parse(w.end)) ?? null;
    const today = dayKey(now);
    const others = this.otherFiles.map((file) => new SessionLedger(file, this.minutes, 0).status(now));
    return {
      active,
      remainingMs: active ? Date.parse(active.end) - now : 0,
      usedToday: windows.filter((w) => dayKey(Date.parse(w.start)) === today).length + others.reduce((n, s) => n + s.usedToday, 0),
      perDay: this.perDay,
      minutes: this.minutes,
    };
  }

  /** Fenêtre en cours, ou ouverture d'une nouvelle si le quota du jour le permet. */
  begin(taskId: string, now = Date.now(), model?: string): SessionWindow {
    const st = this.status(now);
    if (st.active) return st.active;
    if (this.perDay > 0 && st.usedToday >= this.perDay) {
      throw new QuotaExhausted(
        `Plafond local de sessions Freebuff atteint pour aujourd'hui (${st.usedToday}/${this.perDay} sessions d'${this.minutes} min, réglage freebuff.sessionsPerDay de maestro). Reprends demain, relève le plafond, ou choisis explicitement un autre worker (provider: "deepseek").`,
      );
    }
    const w: SessionWindow = { start: new Date(now).toISOString(), end: new Date(now + this.minutes * 60_000).toISOString(), taskId, ...(model ? { model } : {}) };
    this.save([...this.load(), w]);
    return w;
  }

  /** Aligne la fin de la fenêtre active sur ce que Freebuff annonce (ex. fin de session anticipée). */
  close(now = Date.now()): void {
    const windows = this.load();
    const active = windows.find((w) => Date.parse(w.start) <= now && now < Date.parse(w.end));
    if (!active) return;
    active.end = new Date(now).toISOString();
    this.save(windows);
  }
}

export function fmtRemaining(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
}

/** Ligne de décompte affichée dans les rapports et le tableau de bord. */
export function describeLedger(st: LedgerStatus): string {
  const used = st.perDay > 0 ? `${st.usedToday}/${st.perDay} sessions (plafond local)` : `${st.usedToday} session(s)`;
  if (st.active) return `Session Freebuff en cours : ${fmtRemaining(st.remainingMs)} restantes · ${used} ouverte(s) par maestro aujourd'hui`;
  return `Aucune session Freebuff ouverte par maestro · ${used} aujourd'hui (${st.minutes} min chacune ; limites du compte : celles de Freebuff)`;
}
