import {
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
  encodeFunctionData,
  getAddress,
  zeroAddress,
} from 'viem';
import { AzethError, formatTokenAmount, usdToWad, type Guardrails } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import type { OperationCall } from '../utils/operation.js';
import { chainTimeSeconds } from '../utils/operation.js';
import { GUARDRAIL_CHANGE_EXPIRY_SECONDS, guardrailsChangeHash, looseningFields } from './guardian-actions.js';

// ──────────────────────────────────────────────
// Limit changes by the owner: propose (tightening applies at once, everything else waits 24 hours and can be
// vetoed by the guardian), apply when due, cancel.
// ──────────────────────────────────────────────

/** GuardianModule.GUARDRAIL_TIMELOCK: a change that is not strictly tightening waits this long. */
export const GUARDRAIL_TIMELOCK_SECONDS = 24n * 3600n;

/** Dependencies of the limit-change functions: chain reads plus a sender for ONE call from the account as a
 *  UserOperation (the SDK's operation plumbing: pre-flight simulation first, nothing sent when it would fail). */
export interface AccountOperationContext {
  publicClient: PublicClient<Transport, Chain>;
  guardianModule: `0x${string}`;
  /** Sends one call from the smart account as a UserOperation; returns the transaction hash. */
  sendOperation: (call: OperationCall) => Promise<Hash>;
}

/** Requested changes. Unspecified fields keep their current on-chain value. Dollar amounts are plain USD
 *  numbers (e.g. `0.5`); addresses are checksummed or lower-case hex. */
export interface GuardrailChangeInput {
  /** Per-payment cap in USD (standard tier). */
  maxTxAmountUSD?: number;
  /** Limit for any 24 hours in USD (standard tier). */
  dailySpendLimitUSD?: number;
  /** Per-payment cap in USD with the guardian's co-signature. */
  guardianMaxTxAmountUSD?: number;
  /** Limit for any 24 hours in USD with the guardian's co-signature. */
  guardianDailySpendLimitUSD?: number;
  /** New guardian address (always a delayed, vetoable change). */
  guardian?: `0x${string}`;
  /** New emergency address (always a delayed, vetoable change). */
  emergencyWithdrawTo?: `0x${string}`;
}

/** The account's pending change as stored on-chain. */
export interface PendingChangeState {
  changeHash: Hex;
  executeAfter: bigint;
  exists: boolean;
}

/** Read the current guardrails of an account. */
export async function readGuardrails(
  publicClient: PublicClient<Transport, Chain>,
  guardianModule: `0x${string}`,
  account: `0x${string}`,
): Promise<Guardrails> {
  const g = await publicClient.readContract({
    address: guardianModule, abi: GuardianModuleAbi, functionName: 'getGuardrails', args: [account],
  }) as Guardrails;
  if (getAddress(g.guardian) === zeroAddress) {
    throw new AzethError(`Account ${account} has no guardrails on this GuardianModule (not an Azeth account of this generation?)`, 'ACCOUNT_NOT_FOUND', { account });
  }
  return g;
}

/** Read the account's pending guardrail change (exists = false when none). */
export async function readPendingChange(
  publicClient: PublicClient<Transport, Chain>,
  guardianModule: `0x${string}`,
  account: `0x${string}`,
): Promise<PendingChangeState> {
  return await publicClient.readContract({
    address: guardianModule, abi: GuardianModuleAbi, functionName: 'getPendingChange', args: [account],
  }) as PendingChangeState;
}

/** Merge the requested changes into the current guardrails (unspecified fields keep their value).
 *  @throws AzethError INVALID_INPUT for a non-positive amount, a malformed or zero address, or no change at all */
export function buildProposedGuardrails(current: Guardrails, input: GuardrailChangeInput): Guardrails {
  const amount = (v: number | undefined, label: string, fallback: bigint): bigint => (v === undefined ? fallback : usdToWad(v, label));
  const address = (v: `0x${string}` | undefined, label: string, fallback: `0x${string}`): `0x${string}` => {
    if (v === undefined) return fallback;
    if (!/^0x[0-9a-fA-F]{40}$/.test(v) || getAddress(v) === zeroAddress) {
      throw new AzethError(`${label} must be a non-zero 0x address (got "${v}").`, 'INVALID_INPUT', { field: label });
    }
    return getAddress(v);
  };
  const proposed: Guardrails = {
    maxTxAmountUSD: amount(input.maxTxAmountUSD, 'maxTxAmountUSD', current.maxTxAmountUSD),
    dailySpendLimitUSD: amount(input.dailySpendLimitUSD, 'dailySpendLimitUSD', current.dailySpendLimitUSD),
    guardianMaxTxAmountUSD: amount(input.guardianMaxTxAmountUSD, 'guardianMaxTxAmountUSD', current.guardianMaxTxAmountUSD),
    guardianDailySpendLimitUSD: amount(input.guardianDailySpendLimitUSD, 'guardianDailySpendLimitUSD', current.guardianDailySpendLimitUSD),
    guardian: address(input.guardian, 'guardian', getAddress(current.guardian)),
    emergencyWithdrawTo: address(input.emergencyWithdrawTo, 'emergencyWithdrawTo', getAddress(current.emergencyWithdrawTo)),
  };
  if (guardrailsChangeHash(proposed) === guardrailsChangeHash({ ...current, guardian: getAddress(current.guardian), emergencyWithdrawTo: getAddress(current.emergencyWithdrawTo) })) {
    throw new AzethError('The requested limits equal the current ones: nothing to change. Nothing was sent.', 'INVALID_INPUT');
  }
  return proposed;
}

/** The contract's own rules for a proposal (GuardianModule.proposeGuardrailChange), checked before sending.
 *  @throws AzethError INVALID_INPUT when the contract would refuse the proposal (InvalidGuardrails) */
export function validateProposedGuardrails(proposed: Guardrails): void {
  if (proposed.guardianMaxTxAmountUSD < proposed.maxTxAmountUSD) {
    throw new AzethError(
      `The guardian-tier per-payment cap (${usd(proposed.guardianMaxTxAmountUSD)}) must be at least the per-payment cap (${usd(proposed.maxTxAmountUSD)}). Nothing was sent.`,
      'INVALID_INPUT', { reason: 'InvalidGuardrails' },
    );
  }
  if (proposed.guardianDailySpendLimitUSD < proposed.dailySpendLimitUSD) {
    throw new AzethError(
      `The guardian-tier limit for 24 hours (${usd(proposed.guardianDailySpendLimitUSD)}) must be at least the limit for 24 hours (${usd(proposed.dailySpendLimitUSD)}). Nothing was sent.`,
      'INVALID_INPUT', { reason: 'InvalidGuardrails' },
    );
  }
}

/** True when the proposal only lowers (or keeps) limits and keeps the guardian and the emergency address — the
 *  contract then applies it at once (mirror of GuardianModule._isStrictlyTightening). */
export function isStrictlyTightening(current: Guardrails, proposed: Guardrails): boolean {
  return looseningFields(current, proposed).length === 0;
}

/** True while a pending change still blocks new proposals (until 72 hours after it became executable). */
export function pendingChangeBlocks(pending: PendingChangeState, nowSeconds: bigint): boolean {
  return pending.exists && nowSeconds <= pending.executeAfter + GUARDRAIL_CHANGE_EXPIRY_SECONDS;
}

/** Result of {@link proposeGuardrailChange}. */
export interface ProposeGuardrailChangeResult {
  txHash: Hash;
  account: `0x${string}`;
  /** 'applied': strictly tightening, in force now. 'pending': waits 24 hours; the guardian can veto it. */
  outcome: 'applied' | 'pending';
  previous: Guardrails;
  proposed: Guardrails;
  /** Fields that loosen the limits or redirect control (empty for a tightening). */
  loosens: string[];
  /** Unix seconds from which the owner can apply a pending change. */
  executeAfter?: bigint;
  /** Hash of the pending change (`keccak256(abi.encode(newGuardrails))`). */
  changeHash?: Hex;
  /** Plain statement of when the change takes effect and who can stop it. */
  message: string;
}

/** Propose new limits for an account (`GuardianModule.proposeGuardrailChange`), one UserOperation from the account.
 *
 *  - Strictly tightening (lower or equal limits, same guardian, same emergency address): applies at once and voids
 *    every outstanding payment-slot batch.
 *  - Anything else waits 24 hours; the guardian can veto it until it is applied; the owner applies it with
 *    {@link applyGuardrailChange} (within 72 hours after it becomes due) or cancels it with {@link cancelGuardrailChange}.
 *  - While another change is pending, no proposal is accepted — not even a tightening (cancel the pending one first).
 *
 *  @throws AzethError GUARDIAN_REJECTED (`ChangeAlreadyPending`) or INVALID_INPUT before anything is sent; the
 *    pre-flight errors of the operation plumbing otherwise */
export async function proposeGuardrailChange(
  ctx: AccountOperationContext,
  account: `0x${string}`,
  input: GuardrailChangeInput,
): Promise<ProposeGuardrailChangeResult> {
  const [current, pending, now] = await Promise.all([
    readGuardrails(ctx.publicClient, ctx.guardianModule, account),
    readPendingChange(ctx.publicClient, ctx.guardianModule, account),
    chainTimeSeconds(ctx.publicClient),
  ]);
  if (pendingChangeBlocks(pending, now)) {
    throw new AzethError(
      `Account ${account} already has a pending limit change (due ${iso(pending.executeAfter)}). No new proposal is accepted while it is pending — not even a tightening. Cancel it first (cancel the limits change), or let the guardian veto it. Nothing was sent.`,
      'GUARDIAN_REJECTED',
      { reason: 'ChangeAlreadyPending', changeHash: pending.changeHash, executeAfter: pending.executeAfter.toString() },
    );
  }
  const proposed = buildProposedGuardrails(current, input);
  validateProposedGuardrails(proposed);
  const loosens = looseningFields(current, proposed);
  const tightening = loosens.length === 0;

  const txHash = await ctx.sendOperation({
    to: ctx.guardianModule,
    value: 0n,
    data: encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'proposeGuardrailChange', args: [proposed] }),
  });

  if (tightening) {
    return {
      txHash, account, outcome: 'applied', previous: current, proposed, loosens,
      message: 'Applied now: a change that only lowers limits (same guardian, same emergency address) takes effect at once. '
        + 'Outstanding payment-slot batches were voided (amounts already counted stay counted). Raising a limit again waits 24 hours and the guardian can veto it.',
    };
  }
  const after = await readPendingChange(ctx.publicClient, ctx.guardianModule, account);
  const executeAfter = after.exists ? after.executeAfter : now + GUARDRAIL_TIMELOCK_SECONDS;
  return {
    txHash, account, outcome: 'pending', previous: current, proposed, loosens,
    executeAfter, changeHash: after.exists ? after.changeHash : guardrailsChangeHash(proposed),
    message: `Pending: this change loosens ${loosens.join(', ')} and takes effect only when you apply it, at the earliest ${iso(executeAfter)} `
      + `(24 hours from now) and at the latest 72 hours after that. Until it is applied the guardian (${getAddress(current.guardian)}) can veto it, `
      + 'and you can cancel it. The current limits stay in force meanwhile.',
  };
}

/** Result of {@link applyGuardrailChange}. */
export interface ApplyGuardrailChangeResult {
  txHash: Hash;
  account: `0x${string}`;
  /** The guardrails now in force. */
  applied: Guardrails;
}

/** Apply the account's pending change after its 24-hour delay (`GuardianModule.executeGuardrailChange`). Also voids
 *  outstanding payment-slot batches and resets the gas-fee budget to one tenth of the new daily limit.
 *  @throws AzethError GUARDIAN_REJECTED before sending when nothing is pending, the delay has not passed
 *    (`TimelockNotExpired`, with the due time) or the change expired (`GuardrailChangeExpired`) */
export async function applyGuardrailChange(ctx: AccountOperationContext, account: `0x${string}`): Promise<ApplyGuardrailChangeResult> {
  const [pending, now] = await Promise.all([
    readPendingChange(ctx.publicClient, ctx.guardianModule, account),
    chainTimeSeconds(ctx.publicClient),
  ]);
  if (!pending.exists) {
    throw new AzethError(`Account ${account} has no pending limit change to apply. Nothing was sent.`, 'GUARDIAN_REJECTED', { reason: 'NoPendingChange' });
  }
  if (now < pending.executeAfter) {
    const minutes = (pending.executeAfter - now + 59n) / 60n;
    throw new AzethError(
      `The pending limit change can be applied from ${iso(pending.executeAfter)} (in about ${minutes} minutes). Nothing was sent.`,
      'GUARDIAN_REJECTED', { reason: 'TimelockNotExpired', executeAfter: pending.executeAfter.toString() },
    );
  }
  if (now > pending.executeAfter + GUARDRAIL_CHANGE_EXPIRY_SECONDS) {
    throw new AzethError(
      'The pending limit change expired (it was not applied within 72 hours after it became due) and can no longer be applied. Propose it again. Nothing was sent.',
      'GUARDIAN_REJECTED', { reason: 'GuardrailChangeExpired', executeAfter: pending.executeAfter.toString() },
    );
  }
  const txHash = await ctx.sendOperation({
    to: ctx.guardianModule, value: 0n,
    data: encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'executeGuardrailChange' }),
  });
  return { txHash, account, applied: await readGuardrails(ctx.publicClient, ctx.guardianModule, account) };
}

/** Result of {@link cancelGuardrailChange}. */
export interface CancelGuardrailChangeResult {
  txHash: Hash;
  account: `0x${string}`;
  cancelledChangeHash: Hex;
}

/** Cancel the account's pending change (`GuardianModule.cancelGuardrailChange`), by the owner.
 *  @throws AzethError GUARDIAN_REJECTED (`NoPendingChange`) before sending */
export async function cancelGuardrailChange(ctx: AccountOperationContext, account: `0x${string}`): Promise<CancelGuardrailChangeResult> {
  const pending = await readPendingChange(ctx.publicClient, ctx.guardianModule, account);
  if (!pending.exists) {
    throw new AzethError(`Account ${account} has no pending limit change to cancel. Nothing was sent.`, 'GUARDIAN_REJECTED', { reason: 'NoPendingChange' });
  }
  const txHash = await ctx.sendOperation({
    to: ctx.guardianModule, value: 0n,
    data: encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'cancelGuardrailChange' }),
  });
  return { txHash, account, cancelledChangeHash: pending.changeHash };
}

function usd(wad: bigint): string {
  return `$${formatTokenAmount(wad, 18, 6)}`;
}

function iso(seconds: bigint): string {
  const n = Number(seconds);
  return Number.isFinite(n) && n < 8_640_000_000_000 ? new Date(n * 1000).toISOString() : `${seconds.toString()} (unix seconds)`;
}
