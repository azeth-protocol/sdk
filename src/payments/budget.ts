/** Client-side budget manager for x402 payments.
 *
 *  Per-transaction and per-session soft limits chosen from the seller's standing in the caller's OWN view
 *  (rule rep-v2.1: a score in [−100, 100] from the caller's payment history, often absent) and its public
 *  complaints. The mapping is explicit (see {@link BudgetManager.resolveTier}):
 *  - complaints flagged for new agents (`avoidForNewAgents`) → the most restrictive tier;
 *  - no own view (no score) → the default limit for unknown sellers (`unknownReputationLimit`);
 *  - a negative own-view score → the most restrictive tier;
 *  - a score in [0, 100] → the first tier whose `minReputation` it reaches (as before).
 *
 *  These limits layer ON TOP of the account's on-chain limits (per-payment cap and the limit for any 24 hours,
 *  enforced by the GuardianModule); they are a client-side convenience, not a guarantee.
 */

import { AzethError } from '@azeth/common';

/** A single budget tier: own-view score threshold → per-transaction limit */
export interface BudgetTier {
  /** Minimum own-view score to qualify for this tier (0-100; negative scores never reach a tier) */
  minReputation: number;
  /** Maximum payment per transaction in token smallest unit (e.g., USDC 6 decimals) */
  maxPerTransaction: bigint;
  /** Tier label for display/logging */
  label: string;
}

/** Default budget tiers (ordered highest reputation first) */
export const DEFAULT_BUDGET_TIERS: readonly BudgetTier[] = [
  { minReputation: 90, maxPerTransaction: 5_000_000n, label: 'diamond' },  // $5.00 USDC
  { minReputation: 70, maxPerTransaction: 1_000_000n, label: 'gold' },     // $1.00 USDC
  { minReputation: 50, maxPerTransaction: 500_000n,   label: 'silver' },   // $0.50 USDC
  { minReputation: 0,  maxPerTransaction: 100_000n,   label: 'bronze' },   // $0.10 USDC
] as const;

/** Budget manager configuration */
export interface BudgetConfig {
  /** Custom budget tiers (overrides defaults). Must be sorted by minReputation descending. */
  tiers?: BudgetTier[];
  /** Maximum spending per session across all services (in token smallest unit).
   *  Default: 10,000,000 (10 USDC) */
  maxPerSession?: bigint;
  /** Whether to enforce budget checks (default: true).
   *  When false, budget is tracked but not enforced. */
  enforce?: boolean;
  /** Per-tx limit when the caller has no own view of the seller (no score); default $0.10 USDC */
  unknownReputationLimit?: bigint;
}

/** What the budget knows about a seller: the caller's own-view score and the complaint filter. */
export interface BudgetStanding {
  /** The caller's own-view score S_b in [−100, 100]; null or undefined when there is no own view. */
  ownViewScore?: number | null;
  /** True when the seller's open complaints trip the new-agent filter (`complaints.avoidForNewAgents`). */
  avoidForNewAgents?: boolean;
}

/** Input of the budget tier lookup: an own-view score, a full standing, or nothing (no own view). */
export type BudgetTierInput = number | BudgetStanding | null | undefined;

/** The tier chosen for a seller and why. */
export interface ResolvedBudgetTier {
  label: string;
  maxPerTransaction: bigint;
  /** 'complaints' | 'no-own-view' | 'negative-score' | 'tier' */
  rule: 'complaints' | 'no-own-view' | 'negative-score' | 'tier';
}

/** Build a {@link BudgetStanding} from a served rep-v2.1 report (`kit.getReputation`). */
export function standingFromReport(report: { ownView: { score: number | null } | null; complaints: { avoidForNewAgents: boolean } }): BudgetStanding {
  return { ownViewScore: report.ownView?.score ?? null, avoidForNewAgents: report.complaints.avoidForNewAgents };
}

/** Result of a budget check */
export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
  /** The tier that was matched */
  tier?: string;
  /** Maximum allowed for this transaction */
  maxAllowed?: bigint;
  /** Remaining session budget */
  sessionRemaining?: bigint;
}

/** Record of a completed payment for budget tracking */
interface SpendRecord {
  amount: bigint;
  service: string;
  timestamp: number;
}

/** Manages spending limits based on service reputation.
 *
 *  Usage:
 *  ```ts
 *  const budget = new BudgetManager({ maxPerSession: 10_000_000n });
 *  const check = budget.checkBudget(amount, serviceReputation);
 *  if (!check.allowed) throw new Error(check.reason);
 *  // ... make payment ...
 *  budget.recordSpend(amount, serviceUrl);
 *  ```
 */
export class BudgetManager {
  private static readonly MAX_HISTORY = 10_000;

  private readonly _tiers: readonly BudgetTier[];
  private readonly _maxPerSession: bigint;
  private readonly _enforce: boolean;
  private readonly _unknownLimit: bigint;
  private _sessionSpent = 0n;
  private _history: SpendRecord[] = [];

  /** Promise-based mutex for atomic check-and-spend operations (C-1 fix) */
  private _lock: Promise<void> = Promise.resolve();

  constructor(config?: BudgetConfig) {
    this._tiers = config?.tiers ?? DEFAULT_BUDGET_TIERS;
    this._maxPerSession = config?.maxPerSession ?? 10_000_000n;
    this._enforce = config?.enforce ?? true;
    this._unknownLimit = config?.unknownReputationLimit ?? 100_000n; // $0.10 USDC
  }

  /** Acquire exclusive budget access for atomic check-and-spend.
   *
   *  Serializes concurrent async operations so that checkBudget + recordSpend
   *  cannot be interleaved by parallel payment flows (TOCTOU prevention).
   *
   *  Internal review #10: Timeout prevents permanent deadlock if fn() never resolves.
   *  120s allows for full smart_pay cycle: discovery + on-chain settlement +
   *  UserOp bundling + retries + reputation feedback.
   *
   *  @param fn - The async function to execute while holding the lock
   *  @returns The return value of fn
   */
  async acquireBudgetLock<T>(fn: () => Promise<T>): Promise<T> {
    const LOCK_TIMEOUT_MS = 120_000;
    let release: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    const prev = this._lock;
    this._lock = next;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new AzethError('Budget lock timeout', 'NETWORK_ERROR')),
        LOCK_TIMEOUT_MS,
      );
    });

    try {
      await Promise.race([prev, timeout]);
      return await Promise.race([fn(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      release!();
    }
  }

  /** Check if a payment is within budget.
   *
   *  @param amount - Payment amount in token smallest unit
   *  @param standing - The seller's own-view score or standing (undefined = no own view)
   *  @returns Budget check result with allowed/denied and reason
   */
  checkBudget(amount: bigint, standing?: BudgetTierInput): BudgetCheckResult {
    const sessionRemaining = this._maxPerSession - this._sessionSpent;

    // Check session limit
    if (amount > sessionRemaining) {
      const result: BudgetCheckResult = {
        allowed: false,
        reason: `Session budget exceeded: ${amount} requested, ${sessionRemaining} remaining of ${this._maxPerSession} total`,
        sessionRemaining,
      };
      return this._enforce ? result : { ...result, allowed: true };
    }

    const resolved = this.resolveTier(standing);
    const maxAllowed = resolved.maxPerTransaction;
    const tierLabel = resolved.label;

    // Check per-transaction limit
    if (amount > maxAllowed) {
      const result: BudgetCheckResult = {
        allowed: false,
        reason: `Amount ${amount} exceeds ${tierLabel} tier limit of ${maxAllowed} (${resolved.rule === 'tier' ? 'own-view score' : resolved.rule})`,
        tier: tierLabel,
        maxAllowed,
        sessionRemaining,
      };
      return this._enforce ? result : { ...result, allowed: true };
    }

    return {
      allowed: true,
      tier: tierLabel,
      maxAllowed,
      sessionRemaining,
    };
  }

  /** Record a completed payment.
   *
   *  History is capped at MAX_HISTORY entries (M-1 fix) to prevent unbounded growth.
   */
  recordSpend(amount: bigint, service: string): void {
    this._sessionSpent += amount;
    this._history.push({ amount, service, timestamp: Date.now() });
    if (this._history.length > BudgetManager.MAX_HISTORY) {
      this._history = this._history.slice(-BudgetManager.MAX_HISTORY);
    }
  }

  /** Get total spent this session */
  getSessionSpent(): bigint {
    return this._sessionSpent;
  }

  /** Get remaining session budget */
  getRemaining(): bigint {
    const remaining = this._maxPerSession - this._sessionSpent;
    return remaining > 0n ? remaining : 0n;
  }

  /** Get spending history */
  getHistory(): readonly SpendRecord[] {
    return this._history;
  }

  /** Reset session spending (e.g., for a new session) */
  reset(): void {
    this._sessionSpent = 0n;
    this._history = [];
  }

  /** Get the per-transaction limit for a seller's own-view score or standing */
  getLimitForReputation(standing?: BudgetTierInput): bigint {
    return this.resolveTier(standing).maxPerTransaction;
  }

  /** The explicit tier rule: complaints flagged for new agents → most restrictive tier; no own view → the
   *  unknown-seller limit; a negative score → most restrictive tier; a score in [0, 100] → first tier reached. */
  resolveTier(standing?: BudgetTierInput): ResolvedBudgetTier {
    const s: BudgetStanding = typeof standing === 'number' ? { ownViewScore: standing } : (standing ?? {});
    if (s.avoidForNewAgents) return { ...this._mostRestrictive(), rule: 'complaints' };
    const score = s.ownViewScore;
    if (score === undefined || score === null || !Number.isFinite(score)) {
      return { label: 'unknown', maxPerTransaction: this._unknownLimit, rule: 'no-own-view' };
    }
    if (score < 0) return { ...this._mostRestrictive(), rule: 'negative-score' };
    const clamped = Math.min(score, 100);
    for (const tier of this._tiers) {
      if (clamped >= tier.minReputation) return { label: tier.label, maxPerTransaction: tier.maxPerTransaction, rule: 'tier' };
    }
    return { label: 'unknown', maxPerTransaction: this._unknownLimit, rule: 'no-own-view' };
  }

  /** The tier with the smallest per-transaction limit (the unknown-seller limit counts too). */
  private _mostRestrictive(): { label: string; maxPerTransaction: bigint } {
    let best = { label: 'unknown', maxPerTransaction: this._unknownLimit };
    for (const t of this._tiers) {
      if (t.maxPerTransaction < best.maxPerTransaction) best = { label: t.label, maxPerTransaction: t.maxPerTransaction };
    }
    return best;
  }
}
