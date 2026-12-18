import { describe, expect, it } from 'vitest';
import { delegationPolicy, effortFor } from '../src/strategy.js';
import { parseStatusInput } from '../src/claudeusage.js';

describe('stratégie Opus', () => {
  it('utilise la fenêtre la plus contraignante et ignore les relevés périmés', () => {
    const usage = { ...parseStatusInput({ rate_limits: { five_hour: { used_percentage: 42 }, seven_day: { used_percentage: 90 } } })!, stale: false, ageMs: 0 };
    expect(delegationPolicy(usage)).toMatchObject({ level: 'critical', compact: true, remainingPercent: 10 });
    expect(delegationPolicy({ ...usage, stale: true }).level).toBe('unknown');
    expect(delegationPolicy({ ...usage, sevenDay: { usedPercent: 95, resetsAt: new Date(0).toISOString() } }).compact).toBe(false);
    expect(delegationPolicy(null).remainingPercent).toBeNull();
  });
  it('adapte le niveau des tâches et des relances', () => {
    const task = { mode: 'code' as const, brief: 'Renomme le composant', runs: 1, contextFiles: [] };
    expect(effortFor(task)).toBe('balanced');
    expect(effortFor({ ...task, brief: 'Crée un chronomètre' })).toBe('high');
    expect(effortFor({ ...task, runs: 2 })).toBe('max');
    expect(effortFor({ ...task, alternatives: 3 })).toBe('max');
  });
});
