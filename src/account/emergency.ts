import { type Hash, encodeFunctionData, erc20Abi, getAddress, zeroAddress } from 'viem';
import { AzethError } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { chainTimeSeconds } from '../utils/operation.js';
import { readGuardrails, type AccountOperationContext } from './limits.js';

// ──────────────────────────────────────────────
// Emergency withdrawal by the owner: start (1-hour delay, to the pre-registered emergency address only),
// execute when due (within 24 hours after that), cancel. The guardian can cancel too, and can evacuate at once
// with its own key (see guardianEvacuate).
// ──────────────────────────────────────────────

/** GuardianModule.EMERGENCY_TIMELOCK. */
export const EMERGENCY_TIMELOCK_SECONDS = 3600n;
/** GuardianModule.EMERGENCY_EXPIRY: a started withdrawal can be executed this long after it became due. */
export const EMERGENCY_EXPIRY_SECONDS = 24n * 3600n;

/** The account's pending emergency withdrawal as stored on-chain. */
export interface PendingEmergencyState {
  /** Token (`0x0…0` = the native currency). */
  token: `0x${string}`;
  executeAfter: bigint;
  exists: boolean;
}

/** Read the account's pending emergency withdrawal. */
export async function readPendingEmergency(ctx: Pick<AccountOperationContext, 'publicClient' | 'guardianModule'>, account: `0x${string}`): Promise<PendingEmergencyState> {
  return await ctx.publicClient.readContract({
    address: ctx.guardianModule, abi: GuardianModuleAbi, functionName: 'getPendingEmergency', args: [account],
  }) as PendingEmergencyState;
}

/** Result of {@link startEmergencyWithdrawal}. */
export interface StartEmergencyWithdrawalResult {
  txHash: Hash;
  account: `0x${string}`;
  token: `0x${string}`;
  /** The registered emergency address: the only destination the contract allows. */
  destination: `0x${string}`;
  /** Unix seconds from which it can be executed. */
  executeAfter: bigint;
  /** Unix seconds after which it can no longer be executed (it must be started again). */
  executableUntil: bigint;
  message: string;
}

/** Start an emergency withdrawal of one token (`GuardianModule.initiateEmergencyWithdraw`). It can be executed after
 *  one hour, within the following 24 hours, and only to the registered emergency address. Starting it voids every
 *  outstanding payment-slot batch. The guardian can cancel it.
 *  @param token - token address, `0x0…0` for the native currency
 *  @throws AzethError GUARDIAN_REJECTED (`ChangeAlreadyPending`) when one is already waiting; INVALID_INPUT when the
 *    account has no usable emergency address — nothing sent in either case */
export async function startEmergencyWithdrawal(
  ctx: AccountOperationContext,
  account: `0x${string}`,
  token: `0x${string}`,
): Promise<StartEmergencyWithdrawalResult> {
  const [rails, pending, now] = await Promise.all([
    readGuardrails(ctx.publicClient, ctx.guardianModule, account),
    readPendingEmergency(ctx, account),
    chainTimeSeconds(ctx.publicClient),
  ]);
  const destination = getAddress(rails.emergencyWithdrawTo);
  if (destination === zeroAddress || destination === getAddress(account)) {
    throw new AzethError('The account has no usable emergency address (unset or the account itself). Nothing was sent.', 'INVALID_INPUT', { account, emergencyWithdrawTo: destination });
  }
  if (pending.exists && now < pending.executeAfter) {
    throw new AzethError(
      `An emergency withdrawal is already waiting (executable from ${iso(pending.executeAfter)}). Cancel it first to start another. Nothing was sent.`,
      'GUARDIAN_REJECTED', { reason: 'ChangeAlreadyPending', executeAfter: pending.executeAfter.toString(), token: pending.token },
    );
  }
  const txHash = await ctx.sendOperation({
    to: ctx.guardianModule, value: 0n,
    data: encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'initiateEmergencyWithdraw', args: [account, getAddress(token)] }),
  });
  const after = await readPendingEmergency(ctx, account);
  const executeAfter = after.exists ? after.executeAfter : now + EMERGENCY_TIMELOCK_SECONDS;
  return {
    txHash, account, token: getAddress(token), destination, executeAfter, executableUntil: executeAfter + EMERGENCY_EXPIRY_SECONDS,
    message: `Emergency withdrawal started. It can be executed from ${iso(executeAfter)} (one hour) until ${iso(executeAfter + EMERGENCY_EXPIRY_SECONDS)}, `
      + `and only to the registered emergency address ${destination}. Outstanding payment-slot batches were voided. `
      + 'You or the guardian can cancel it until it is executed.',
  };
}

/** Result of {@link executeEmergencyWithdrawal}. */
export interface ExecuteEmergencyWithdrawalResult {
  txHash: Hash;
  account: `0x${string}`;
  token: `0x${string}`;
  to: `0x${string}`;
  /** Amount moved (token base units / wei). */
  amount: bigint;
}

/** Execute a due emergency withdrawal: one transfer of the pending token to the registered emergency address, outside
 *  the spending limits (the gas fee still needs the fee budget or a paymaster). Default amount: the whole balance.
 *  @param amount - optional amount in base units (use it for the native currency when the account pays its own gas)
 *  @throws AzethError GUARDIAN_REJECTED before sending when nothing is pending, it is not due yet, or it expired;
 *    INSUFFICIENT_BALANCE when the balance is 0 */
export async function executeEmergencyWithdrawal(
  ctx: AccountOperationContext,
  account: `0x${string}`,
  amount?: bigint,
): Promise<ExecuteEmergencyWithdrawalResult> {
  const [rails, pending, now] = await Promise.all([
    readGuardrails(ctx.publicClient, ctx.guardianModule, account),
    readPendingEmergency(ctx, account),
    chainTimeSeconds(ctx.publicClient),
  ]);
  if (!pending.exists) {
    throw new AzethError('No emergency withdrawal was started for this account. Nothing was sent.', 'GUARDIAN_REJECTED', { reason: 'NoPendingEmergency' });
  }
  if (now < pending.executeAfter) {
    throw new AzethError(
      `The emergency withdrawal can be executed from ${iso(pending.executeAfter)} (in about ${(pending.executeAfter - now + 59n) / 60n} minutes). Nothing was sent.`,
      'GUARDIAN_REJECTED', { reason: 'TimelockNotExpired', executeAfter: pending.executeAfter.toString() },
    );
  }
  if (now > pending.executeAfter + EMERGENCY_EXPIRY_SECONDS) {
    throw new AzethError('The emergency withdrawal expired (not executed within 24 hours after it became due). Start it again. Nothing was sent.', 'GUARDIAN_REJECTED', { reason: 'EmergencyExpired' });
  }
  const token = getAddress(pending.token);
  const to = getAddress(rails.emergencyWithdrawTo);
  const native = token === zeroAddress;
  const balance = native
    ? await ctx.publicClient.getBalance({ address: account })
    : await ctx.publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
  const value = amount ?? balance;
  if (value <= 0n || value > balance) {
    throw new AzethError(
      value <= 0n ? 'Nothing to withdraw: the balance is 0. Nothing was sent.' : `Amount ${value} is above the balance ${balance}. Nothing was sent.`,
      'INSUFFICIENT_BALANCE', { balance: balance.toString(), amount: value.toString() },
    );
  }
  const txHash = await ctx.sendOperation(native
    ? { to, value, data: '0x' }
    : { to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, value] }) });
  return { txHash, account, token, to, amount: value };
}

/** Cancel the account's pending emergency withdrawal (`GuardianModule.cancelEmergencyWithdraw`), by the owner.
 *  @throws AzethError GUARDIAN_REJECTED (`NoPendingEmergency`) before sending */
export async function cancelEmergencyWithdrawal(
  ctx: AccountOperationContext,
  account: `0x${string}`,
): Promise<{ txHash: Hash; account: `0x${string}`; token: `0x${string}` }> {
  const pending = await readPendingEmergency(ctx, account);
  if (!pending.exists) {
    throw new AzethError('No emergency withdrawal is pending for this account. Nothing was sent.', 'GUARDIAN_REJECTED', { reason: 'NoPendingEmergency' });
  }
  const txHash = await ctx.sendOperation({
    to: ctx.guardianModule, value: 0n,
    data: encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'cancelEmergencyWithdraw', args: [account] }),
  });
  return { txHash, account, token: getAddress(pending.token) };
}

function iso(seconds: bigint): string {
  const n = Number(seconds);
  return Number.isFinite(n) && n < 8_640_000_000_000 ? new Date(n * 1000).toISOString() : `${seconds.toString()} (unix seconds)`;
}
