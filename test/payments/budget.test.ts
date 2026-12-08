import { describe, it, expect } from 'vitest';
import {
  BudgetManager,
  DEFAULT_BUDGET_TIERS,
  standingFromReport,
  type BudgetConfig,
} from '../../src/payments/budget.js';

describe('BudgetManager', () => {
  describe('DEFAULT_BUDGET_TIERS', () => {
    it('should have 4 tiers in descending reputation order', () => {
      expect(DEFAULT_BUDGET_TIERS).toHaveLength(4);
      expect(DEFAULT_BUDGET_TIERS[0].label).toBe('diamond');
      expect(DEFAULT_BUDGET_TIERS[1].label).toBe('gold');
      expect(DEFAULT_BUDGET_TIERS[2].label).toBe('silver');
      expect(DEFAULT_BUDGET_TIERS[3].label).toBe('bronze');
    });

    it('should have diamond at $5.00 for rep >= 90', () => {
      expect(DEFAULT_BUDGET_TIERS[0].minReputation).toBe(90);
      expect(DEFAULT_BUDGET_TIERS[0].maxPerTransaction).toBe(5_000_000n);
    });

    it('should have bronze at $0.10 for rep >= 0', () => {
      expect(DEFAULT_BUDGET_TIERS[3].minReputation).toBe(0);
      expect(DEFAULT_BUDGET_TIERS[3].maxPerTransaction).toBe(100_000n);
    });
  });

  describe('checkBudget', () => {
    it('should allow payment within diamond tier for high reputation', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(4_000_000n, 95);

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe('diamond');
      expect(result.maxAllowed).toBe(5_000_000n);
    });

    it('should deny payment exceeding diamond tier', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(6_000_000n, 95);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('diamond');
      expect(result.reason).toContain('exceeds');
    });

    it('should use gold tier for reputation 70-89', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(500_000n, 75);

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe('gold');
    });

    it('should deny gold tier when amount exceeds $1.00', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(1_500_000n, 75);

      expect(result.allowed).toBe(false);
      expect(result.tier).toBe('gold');
    });

    it('should use silver tier for reputation 50-69', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(400_000n, 55);

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe('silver');
    });

    it('should use bronze tier for reputation 0-49', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(50_000n, 25);

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe('bronze');
    });

    it('should use unknown limit for undefined reputation', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(50_000n);

      expect(result.allowed).toBe(true);
      expect(result.tier).toBe('unknown');
    });

    it('should deny when amount exceeds unknown limit', () => {
      const budget = new BudgetManager();
      const result = budget.checkBudget(200_000n);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('unknown');
    });

    it('should track session spending cumulatively', () => {
      const budget = new BudgetManager({ maxPerSession: 2_000_000n });

      budget.recordSpend(1_000_000n, 'service-a');
      const result = budget.checkBudget(1_500_000n, 95);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('Session budget exceeded');
    });

    it('should allow spending up to session limit', () => {
      const budget = new BudgetManager({ maxPerSession: 2_000_000n });

      budget.recordSpend(500_000n, 'service-a');
      const result = budget.checkBudget(1_500_000n, 95);

      expect(result.allowed).toBe(true);
      expect(result.sessionRemaining).toBe(1_500_000n);
    });
  });

  describe('enforce option', () => {
    it('should not block when enforce is false (tracking only)', () => {
      const budget = new BudgetManager({ enforce: false });
      const result = budget.checkBudget(200_000n); // Exceeds unknown limit

      expect(result.allowed).toBe(true);
      expect(result.reason).toContain('unknown'); // Still reports the reason
    });

    it('should not block session limit when enforce is false', () => {
      const budget = new BudgetManager({ enforce: false, maxPerSession: 100n });
      budget.recordSpend(100n, 'service');
      const result = budget.checkBudget(1n, 95);

      expect(result.allowed).toBe(true);
      expect(result.reason).toContain('Session budget exceeded');
    });
  });

  describe('custom tiers', () => {
    it('should accept custom tier configuration', () => {
      const budget = new BudgetManager({
        tiers: [
          { minReputation: 80, maxPerTransaction: 10_000_000n, label: 'premium' },
          { minReputation: 0, maxPerTransaction: 1_000_000n, label: 'standard' },
        ],
      });

      const result = budget.checkBudget(8_000_000n, 85);
      expect(result.allowed).toBe(true);
      expect(result.tier).toBe('premium');
    });
  });

  describe('recordSpend', () => {
    it('should track cumulative spending', () => {
      const budget = new BudgetManager();

      budget.recordSpend(1_000_000n, 'service-a');
      budget.recordSpend(2_000_000n, 'service-b');

      expect(budget.getSessionSpent()).toBe(3_000_000n);
    });

    it('should record history entries', () => {
      const budget = new BudgetManager();

      budget.recordSpend(1_000_000n, 'service-a');
      budget.recordSpend(500_000n, 'service-b');

      const history = budget.getHistory();
      expect(history).toHaveLength(2);
      expect(history[0].amount).toBe(1_000_000n);
      expect(history[0].service).toBe('service-a');
      expect(history[1].amount).toBe(500_000n);
    });
  });

  describe('getRemaining', () => {
    it('should return full session budget when nothing spent', () => {
      const budget = new BudgetManager({ maxPerSession: 5_000_000n });
      expect(budget.getRemaining()).toBe(5_000_000n);
    });

    it('should return remaining after spending', () => {
      const budget = new BudgetManager({ maxPerSession: 5_000_000n });
      budget.recordSpend(2_000_000n, 'service');
      expect(budget.getRemaining()).toBe(3_000_000n);
    });

    it('should return 0 when overspent (enforce=false)', () => {
      const budget = new BudgetManager({ maxPerSession: 100n, enforce: false });
      budget.recordSpend(200n, 'service');
      expect(budget.getRemaining()).toBe(0n);
    });
  });

  describe('reset', () => {
    it('should reset spending and history', () => {
      const budget = new BudgetManager();

      budget.recordSpend(1_000_000n, 'service');
      expect(budget.getSessionSpent()).toBe(1_000_000n);
      expect(budget.getHistory()).toHaveLength(1);

      budget.reset();

      expect(budget.getSessionSpent()).toBe(0n);
      expect(budget.getHistory()).toHaveLength(0);
    });
  });

  describe('getLimitForReputation', () => {
    it('should return diamond limit for reputation 95', () => {
      const budget = new BudgetManager();
      expect(budget.getLimitForReputation(95)).toBe(5_000_000n);
    });

    it('should return gold limit for reputation 75', () => {
      const budget = new BudgetManager();
      expect(budget.getLimitForReputation(75)).toBe(1_000_000n);
    });

    it('should return unknown limit for undefined', () => {
      const budget = new BudgetManager({ unknownReputationLimit: 50_000n });
      expect(budget.getLimitForReputation(undefined)).toBe(50_000n);
    });

    it('should return bronze limit for reputation 0', () => {
      const budget = new BudgetManager();
      expect(budget.getLimitForReputation(0)).toBe(100_000n);
    });
  });
});

// Removed 2026-12-05: the reputationToScore tests. It mapped an ERC-8004 global summary to 0-100 and clamped
// negative values to 0; there is no global score under rule rep-v2.1, and a negative score must not land in a
// middle tier. Replaced by the explicit own-view mapping below.

describe('BudgetManager.resolveTier — own-view mapping (rule rep-v2.1)', () => {
  const budget = new BudgetManager();

  it('no own view (undefined, null, NaN) → the unknown-seller default', () => {
    for (const s of [undefined, null, { ownViewScore: null }, { ownViewScore: undefined }, Number.NaN]) {
      expect(budget.resolveTier(s as never)).toEqual({ label: 'unknown', maxPerTransaction: 100_000n, rule: 'no-own-view' });
    }
  });

  it('a negative own-view score → the most restrictive tier', () => {
    const b = new BudgetManager({ tiers: [
      { minReputation: 50, maxPerTransaction: 1_000_000n, label: 'good' },
      { minReputation: 0, maxPerTransaction: 20_000n, label: 'low' },
    ], unknownReputationLimit: 50_000n });
    expect(b.resolveTier(-0.5)).toEqual({ label: 'low', maxPerTransaction: 20_000n, rule: 'negative-score' });
    expect(b.checkBudget(30_000n, -40).allowed).toBe(false);   // would pass the unknown-seller limit
  });

  it('complaints flagged for new agents → the most restrictive tier, even with a high score', () => {
    const b = new BudgetManager({ unknownReputationLimit: 10_000n });
    expect(b.resolveTier({ ownViewScore: 95, avoidForNewAgents: true })).toEqual({ label: 'unknown', maxPerTransaction: 10_000n, rule: 'complaints' });
    expect(b.checkBudget(4_000_000n, { ownViewScore: 95, avoidForNewAgents: true }).allowed).toBe(false);
  });

  it('a score in [0, 100] maps to the tiers as before; above 100 is clamped', () => {
    expect(budget.resolveTier(95)).toMatchObject({ label: 'diamond', rule: 'tier' });
    expect(budget.resolveTier({ ownViewScore: 75 })).toMatchObject({ label: 'gold', rule: 'tier' });
    expect(budget.resolveTier(0)).toMatchObject({ label: 'bronze', rule: 'tier' });
    expect(budget.resolveTier(250)).toMatchObject({ label: 'diamond' });
  });

  it('standingFromReport reads the served report', () => {
    expect(standingFromReport({ ownView: { score: -12 }, complaints: { avoidForNewAgents: false } })).toEqual({ ownViewScore: -12, avoidForNewAgents: false });
    expect(standingFromReport({ ownView: null, complaints: { avoidForNewAgents: true } })).toEqual({ ownViewScore: null, avoidForNewAgents: true });
  });
});
