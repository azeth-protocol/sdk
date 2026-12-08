import {
  erc20Abi,
  encodeFunctionData,
  type Hex,
  type PublicClient,
  type Chain,
  type Transport,
} from 'viem';
import { AzethError, formatTokenAmount, type AzethContractAddresses } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { requireAddress } from '../utils/addresses.js';
import type { AzethSmartAccountClient } from '../utils/userop.js';

export interface TransferParams {
  to: `0x${string}`;
  token?: `0x${string}`; // undefined = ETH transfer
  amount: bigint;
}

export interface TransferResult {
  txHash: `0x${string}`;
  from: `0x${string}`;
  to: `0x${string}`;
  amount: bigint;
  /** ERC-20 address, or the sentinel 'ETH' for the chain's NATIVE currency (not ETH on every chain:
   *  USDC on Arc testnet). Display code should print the chain's native symbol (`getNativeSymbol`). */
  token: `0x${string}` | 'ETH';
}

/** Reason enum values matching GuardianModule.ValidationReason order */
const VALIDATION_REASON_NAMES = [
  'OK',
  'ACCOUNT_NOT_INITIALIZED',
  'EXCEEDS_TX_LIMIT',
  'EXCEEDS_DAILY_LIMIT',
  'TARGET_NOT_WHITELISTED',
  'ORACLE_STALE',
  'GUARDIAN_REQUIRED',
] as const;

/** Format a bigint 18-decimal USD value for human-readable error messages */
function formatUSD(value18: bigint): string {
  return `$${formatTokenAmount(value18, 18, 2)}`;
}

/** Pre-flight guardrail check via GuardianModule.checkOperation().
 *
 *  Calls the on-chain view function to get structured validation reasons before
 *  submitting a UserOp. The limits are enforced in EXECUTION (enforceUserOp): an operation
 *  over a limit would be included, revert and still pay its gas fee, so it is refused here.
 *  (The signed operation is simulated again right before sending — see preflightOperation.)
 *
 *  @throws AzethError('GUARDIAN_REJECTED') with human-readable details */
async function preflightCheck(
  publicClient: PublicClient<Transport, Chain>,
  addresses: AzethContractAddresses,
  smartAccount: `0x${string}`,
  params: TransferParams,
  guardianCosignAvailable?: boolean,
): Promise<void> {
  const guardianAddress = requireAddress(addresses, 'guardianModule');

  // Map transfer params to checkOperation params:
  // ETH: target=recipient, value=amount, token=address(0)
  // ERC-20: target=tokenContract, value=amount, token=tokenContract
  const target = params.token ?? params.to;
  const token: `0x${string}` = params.token ?? '0x0000000000000000000000000000000000000000';

  const [reason, details] = await publicClient.readContract({
    address: guardianAddress,
    abi: GuardianModuleAbi,
    functionName: 'checkOperation',
    args: [smartAccount, target, params.amount, token],
  });

  if (reason === 0) return; // OK

  // Guardian-satisfiable requirements: when the client will attach a guardian
  // co-signature (explicit auto-sign key or self-guardian), these are not
  // blocking — the dual signature validates at the guardian tier on-chain.
  if (guardianCosignAvailable) {
    if (reason === 5 || reason === 6) return; // ORACLE_STALE / GUARDIAN_REQUIRED → co-sign satisfies
    if (reason === 2 || reason === 3) {
      // Limits exceeded at the OWNER tier — check against the higher GUARDIAN tier.
      const guardrails = await publicClient.readContract({
        address: guardianAddress,
        abi: GuardianModuleAbi,
        functionName: 'getGuardrails',
        args: [smartAccount],
      }) as { guardianMaxTxAmountUSD: bigint; guardianDailySpendLimitUSD: bigint };
      if (reason === 2 && details.usdValue <= guardrails.guardianMaxTxAmountUSD) return;
      if (reason === 3 && details.dailySpentUSD + details.usdValue <= guardrails.guardianDailySpendLimitUSD) return;
      // Exceeds even the guardian tier — fall through to the descriptive error below,
      // with the guardian-tier limit in the details for an actionable message.
      throw new AzethError(
        reason === 2
          ? `Transfer of ${formatUSD(details.usdValue)} exceeds even the guardian-tier per-transaction limit of ${formatUSD(guardrails.guardianMaxTxAmountUSD)}`
          : `Transfer of ${formatUSD(details.usdValue)} would exceed even the guardian-tier daily limit of ${formatUSD(guardrails.guardianDailySpendLimitUSD)} (spent in the last 24 hours: ${formatUSD(details.dailySpentUSD)})`,
        'GUARDIAN_REJECTED',
        {
          reason: VALIDATION_REASON_NAMES[reason] ?? 'UNKNOWN',
          usdValue: formatUSD(details.usdValue),
          guardianMaxTxAmountUSD: formatUSD(guardrails.guardianMaxTxAmountUSD),
          guardianDailySpendLimitUSD: formatUSD(guardrails.guardianDailySpendLimitUSD),
        },
      );
    }
  }

  const reasonName = VALIDATION_REASON_NAMES[reason] ?? 'UNKNOWN';

  const errorDetails: Record<string, unknown> = {
    reason: reasonName,
    usdValue: formatUSD(details.usdValue),
    dailySpentUSD: formatUSD(details.dailySpentUSD),
    maxTxAmountUSD: formatUSD(details.maxTxAmountUSD),
    dailySpendLimitUSD: formatUSD(details.dailySpendLimitUSD),
  };

  // Guardian tier: above the standard limits (or at a stale price) the guardian's co-signature allows up to the
  // guardian-tier limits. Say so, and whether this amount fits them.
  let tierNote = '';
  if (reason === 2 || reason === 3 || reason === 5 || reason === 6) {
    try {
      const tier = await publicClient.readContract({
        address: guardianAddress, abi: GuardianModuleAbi, functionName: 'getGuardrails', args: [smartAccount],
      }) as { guardianMaxTxAmountUSD: bigint; guardianDailySpendLimitUSD: bigint; guardian: `0x${string}` };
      const fits = details.usdValue <= tier.guardianMaxTxAmountUSD
        && details.dailySpentUSD + details.usdValue <= tier.guardianDailySpendLimitUSD;
      errorDetails['guardianMaxTxAmountUSD'] = formatUSD(tier.guardianMaxTxAmountUSD);
      errorDetails['guardianDailySpendLimitUSD'] = formatUSD(tier.guardianDailySpendLimitUSD);
      errorDetails['guardian'] = tier.guardian;
      errorDetails['fitsGuardianTier'] = fits;
      // A co-signature can satisfy this refusal (not an uninitialised account, not a whitelist gap)
      errorDetails['guardianCosignPossible'] = fits;
      tierNote = fits
        ? ` It fits the guardian tier (up to ${formatUSD(tier.guardianMaxTxAmountUSD)} per payment and ${formatUSD(tier.guardianDailySpendLimitUSD)} in any 24 hours): with the co-signature of the guardian (${tier.guardian}) it can be sent — request the guardian's approval (the guardian approves with its own key; nothing is shared).`
        : ` It is also above the guardian tier (up to ${formatUSD(tier.guardianMaxTxAmountUSD)} per payment and ${formatUSD(tier.guardianDailySpendLimitUSD)} in any 24 hours, spent: ${formatUSD(details.dailySpentUSD)}): not even the guardian's co-signature allows it.`;
    } catch {
      // Guardian tier unknown: the refusal stands without the note
    }
  }

  let message: string;
  switch (reason) {
    case 1: // ACCOUNT_NOT_INITIALIZED
      message = `Smart account ${smartAccount} is not initialized with GuardianModule`;
      break;
    case 2: // EXCEEDS_TX_LIMIT
      message = `Transfer of ${formatUSD(details.usdValue)} exceeds per-transaction limit of ${formatUSD(details.maxTxAmountUSD)}.${tierNote}`;
      break;
    case 3: // EXCEEDS_DAILY_LIMIT
      message = `Transfer of ${formatUSD(details.usdValue)} would bring spending in the last 24 hours to ${formatUSD(details.dailySpentUSD + details.usdValue)}, above the daily limit of ${formatUSD(details.dailySpendLimitUSD)} (rolling 24-hour window).${tierNote}`;
      break;
    case 4: // TARGET_NOT_WHITELISTED
      message = `Target ${target} is not in the token or protocol whitelist. Add it via setTokenWhitelist() or setProtocolWhitelist()`;
      break;
    case 5: // ORACLE_STALE
      message = `Price oracle is stale — guardian co-signature required for this transfer.${tierNote}`;
      break;
    case 6: // GUARDIAN_REQUIRED
      message = `Guardian co-signature required for this operation.${tierNote}`;
      break;
    default:
      message = `Guardian validation failed (reason ${reason})`;
  }

  throw new AzethError(message, 'GUARDIAN_REJECTED', errorDetails);
}

/** Transfer ETH or ERC-20 tokens via the smart account using ERC-4337 UserOperations.
 *
 *  The SmartAccountClient builds a UserOperation that routes through EntryPoint v0.7,
 *  which calls executeUserOp() on the AzethAccount (guardrail check, then the call).
 *
 *  When publicClient and addresses are provided, a pre-flight guardrail check is
 *  performed via GuardianModule.checkOperation() to catch spending limit / whitelist
 *  failures with descriptive errors before an operation that would revert pays its fee.
 *
 *  M-12 fix (internal review #8): Rejects zero-amount transfers at the raw function level. */
export async function transfer(
  smartAccountClient: AzethSmartAccountClient,
  smartAccount: `0x${string}`,
  params: TransferParams,
  publicClient?: PublicClient<Transport, Chain>,
  addresses?: AzethContractAddresses,
  guardianCosignAvailable?: boolean,
): Promise<TransferResult> {
  // M-12 fix (internal review #8): Block negative amounts (bigint can go negative).
  // REVIEW-FIX: Also reject zero-amount transfers — they waste gas on a no-op.
  if (params.amount <= 0n) {
    throw new AzethError('Transfer amount must be greater than zero', 'INVALID_INPUT', { field: 'amount' });
  }

  // Pre-flight guardrail check: catch spending limit / whitelist failures early with
  // descriptive errors, before an operation that would revert in execution pays its fee.
  if (publicClient && addresses) {
    await preflightCheck(publicClient, addresses, smartAccount, params, guardianCosignAvailable);
  }

  let txHash: `0x${string}`;

  try {
    if (!params.token) {
      // ETH transfer via UserOp: sendTransaction encodes via account.encodeCalls()
      // (executeUserOp prefix + signed window + execute(mode, encodeSingle(to, amount, "0x")))
      txHash = await smartAccountClient.sendTransaction({
        to: params.to,
        value: params.amount,
        data: '0x' as Hex,
      });
    } else {
      // ERC-20 transfer via UserOp: encode the ERC-20 transfer call,
      // then sendTransaction wraps in execute(mode, encodeSingle(token, 0, data))
      const data = encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transfer',
        args: [params.to, params.amount],
      });
      txHash = await smartAccountClient.sendTransaction({
        to: params.token,
        value: 0n,
        data,
      });
    }
  } catch (err: unknown) {
    if (err instanceof AzethError) throw err;
    const message = err instanceof Error ? err.message : 'Transfer failed';
    const isInsufficientFunds = message.toLowerCase().includes('insufficient') ||
      message.toLowerCase().includes('exceeds balance');
    throw new AzethError(
      message,
      isInsufficientFunds ? 'INSUFFICIENT_BALANCE' : 'CONTRACT_ERROR',
      { originalError: err instanceof Error ? err.name : undefined },
    );
  }

  return {
    txHash,
    from: smartAccount,
    to: params.to,
    amount: params.amount,
    token: params.token ?? 'ETH',
  };
}
