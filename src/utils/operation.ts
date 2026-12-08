import {
  type Account,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  concat,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  keccak256,
  toBytes,
  formatEther,
  numberToHex,
  pad,
  parseAbi,
  zeroAddress,
} from 'viem';
import {
  entryPoint07Address,
  getUserOperationHash,
  toPackedUserOperation,
  type UserOperation,
} from 'viem/account-abstraction';
import { AzethError } from '@azeth/common';
import { AzethAccountAbi, GuardianModuleAbi } from '@azeth/common/abis';
import { decodeRevertData, getRevertData, wrapContractError } from './errors.js';
import { encodeSimpleSingle, encodeSingleExecution } from './execution.js';

// ──────────────────────────────────────────────
// Signature forms — GuardianModule A3-4
// ──────────────────────────────────────────────

/** `GuardianModule.COSIGNED_USER_OP_TAG` = keccak256("azeth.GuardianCoSignedUserOp"). */
export const COSIGNED_USER_OP_TAG = keccak256(toBytes('azeth.GuardianCoSignedUserOp'));

/** The 32 bytes the OWNER signs (EIP-191 personal sign) for an operation that carries the guardian's
 *  co-signature: keccak256(abi.encodePacked(COSIGNED_USER_OP_TAG, userOpHash)).
 *
 *  Signature forms the GuardianModule accepts:
 *  - owner-only (65 bytes): owner signs EIP-191(userOpHash)
 *  - co-signed (130 bytes): owner signs EIP-191(cosignedOwnerDigest(userOpHash)) ‖ guardian signs
 *    EIP-191(userOpHash)
 *  An owner signature of one form does not validate in the other, so a bundler cannot strip the
 *  guardian part of a co-signed operation and have it included as owner-only, and appending a guardian
 *  signature to an owner-only signature does not make a valid co-signed one. */
export function cosignedOwnerDigest(userOpHash: Hex): Hex {
  return keccak256(concat([COSIGNED_USER_OP_TAG, userOpHash]));
}

/** Join the owner part (65 bytes, signed over {@link cosignedOwnerDigest}) and the guardian part
 *  (65 bytes, signed over the userOpHash) into the 130-byte co-signed layout.
 *  @throws AzethError INVALID_INPUT when either part is not 65 bytes */
export function combineCosignedSignature(ownerSignature: Hex, guardianSignature: Hex): Hex {
  if (ownerSignature.length !== 132 || guardianSignature.length !== 132) {
    throw new AzethError('A co-signed operation needs a 65-byte owner part and a 65-byte guardian part', 'INVALID_INPUT', {
      ownerBytes: (ownerSignature.length - 2) / 2, guardianBytes: (guardianSignature.length - 2) / 2,
    });
  }
  return (ownerSignature + guardianSignature.slice(2)) as Hex;
}

// ──────────────────────────────────────────────
// Operation format (callData) — DESIGN.md P4-1
// ──────────────────────────────────────────────

/** Selector of `AzethAccount.executeUserOp(PackedUserOperation,bytes32)`. Every UserOperation of an Azeth
 *  account starts with it: the EntryPoint then calls `executeUserOp`, which runs the execution-phase
 *  guardrail check (`GuardianModule.enforceUserOp`) before the inner call. */
export const EXECUTE_USER_OP_SELECTOR = '0x8dd7712f' as const;

/** `validAfter` is set this many seconds before "now" (clock skew between the SDK, the chain and the bundler). */
export const USER_OP_VALID_AFTER_SKEW_SECONDS = 60n;

/** Length of the signed validity window in seconds (`validUntil - validAfter`). */
export const USER_OP_VALIDITY_SECONDS = 600n;

/** Longest window the GuardianModule accepts (`MAX_USER_OP_VALIDITY`, 30 minutes). */
export const MAX_USER_OP_VALIDITY_SECONDS = 1800n;

/** Extra `callGasLimit` added to the bundler's estimate: the guardrail checks moved from validation into
 *  execution (`enforceUserOp`: oracle read, rolling-window read/write) and cost about 60–110k gas more,
 *  depending on cold storage at inclusion time. Unused gas is refunded except the EntryPoint's 10 % penalty. */
export const CALL_GAS_HEADROOM = 110_000n;

const UINT48_MAX = (1n << 48n) - 1n;

/** The signed validity window of a UserOperation, enforced by the EntryPoint (AA22 outside it). */
export interface OperationWindow {
  validAfter: bigint;
  validUntil: bigint;
}

/** One call executed by an operation. Azeth accounts execute exactly one call per UserOperation. */
export interface OperationCall {
  to: `0x${string}`;
  value?: bigint;
  data?: Hex;
}

/** Compute the validity window for an operation built at `nowSeconds`:
 *  `validAfter = now - 60 s`, `validUntil = validAfter + validitySeconds` (default 600 s; at most 30 minutes). */
export function operationWindow(nowSeconds: bigint, validitySeconds: bigint = USER_OP_VALIDITY_SECONDS): OperationWindow {
  const validAfter = nowSeconds > USER_OP_VALID_AFTER_SKEW_SECONDS ? nowSeconds - USER_OP_VALID_AFTER_SKEW_SECONDS : 0n;
  const validity = validitySeconds > MAX_USER_OP_VALIDITY_SECONDS ? MAX_USER_OP_VALIDITY_SECONDS : validitySeconds;
  return { validAfter, validUntil: validAfter + validity };
}

/** Decode the single call of an operation's callData
 *  (`executeUserOp.selector ‖ validAfter ‖ validUntil ‖ execute(bytes32(0), target ‖ value ‖ data)`).
 *  @returns the window and the call, or undefined when the callData has another shape */
export function decodeOperationCall(callData: Hex): (OperationWindow & { call: Required<OperationCall> }) | undefined {
  const window = decodeOperationWindow(callData);
  if (!window) return undefined;
  try {
    const exec = decodeFunctionData({ abi: AzethAccountAbi, data: `0x${callData.slice(34)}` as Hex });
    if (exec.functionName !== 'execute') return undefined;
    const mode = exec.args[0] as Hex;
    if (BigInt(mode) !== 0n) return undefined;
    const execData = exec.args[1] as Hex;
    if (execData.length < 2 + 2 * 52) return undefined;
    const to = getAddress(`0x${execData.slice(2, 42)}`);
    const value = BigInt(`0x${execData.slice(42, 106)}`);
    const data = `0x${execData.slice(106)}` as Hex;
    return { ...window, call: { to, value, data } };
  } catch {
    return undefined;
  }
}

/** Encode a UserOperation's callData:
 *  `executeUserOp.selector ‖ uint48 validAfter ‖ uint48 validUntil ‖ execute(bytes32(0), target ‖ value ‖ data)`.
 *
 *  @throws AzethError INVALID_INPUT when the window is empty, longer than 30 minutes or does not fit uint48
 */
export function encodeOperationCallData(call: OperationCall, window: OperationWindow): Hex {
  const { validAfter, validUntil } = window;
  if (validAfter < 0n || validUntil > UINT48_MAX || validUntil <= validAfter) {
    throw new AzethError('Invalid operation validity window', 'INVALID_INPUT', {
      validAfter: validAfter.toString(), validUntil: validUntil.toString(),
    });
  }
  if (validUntil - validAfter > MAX_USER_OP_VALIDITY_SECONDS) {
    throw new AzethError('Operation validity window exceeds 30 minutes', 'INVALID_INPUT', {
      validAfter: validAfter.toString(), validUntil: validUntil.toString(),
    });
  }
  const inner = encodeFunctionData({
    abi: AzethAccountAbi,
    functionName: 'execute',
    args: [encodeSimpleSingle(), encodeSingleExecution(call.to, call.value ?? 0n, call.data ?? '0x')],
  });
  return concat([
    EXECUTE_USER_OP_SELECTOR,
    pad(numberToHex(validAfter), { size: 6 }),
    pad(numberToHex(validUntil), { size: 6 }),
    inner,
  ]);
}

/** Read the signed window back from an operation's callData (undefined when the prefix is absent). */
export function decodeOperationWindow(callData: Hex): OperationWindow | undefined {
  if (callData.length < 2 + 32 || callData.slice(0, 10).toLowerCase() !== EXECUTE_USER_OP_SELECTOR) return undefined;
  return {
    validAfter: BigInt(`0x${callData.slice(10, 22)}`),
    validUntil: BigInt(`0x${callData.slice(22, 34)}`),
  };
}

/** Current chain time (latest block timestamp); falls back to the local clock when the RPC fails. */
export async function chainTimeSeconds(publicClient: PublicClient<Transport, Chain>): Promise<bigint> {
  try {
    const block = await publicClient.getBlock({ blockTag: 'latest' });
    if (typeof block?.timestamp === 'bigint') return block.timestamp;
  } catch {
    // fall through to the local clock
  }
  return BigInt(Math.floor(Date.now() / 1000));
}

// ──────────────────────────────────────────────
// Fee — re-review N-1 rule, mirrored from GuardianModule._maxSelfPaidFeeWei
// ──────────────────────────────────────────────

type GasFields = Pick<UserOperation<'0.7'>,
  'callGasLimit' | 'verificationGasLimit' | 'preVerificationGas' | 'maxFeePerGas'
  | 'paymaster' | 'paymasterVerificationGasLimit' | 'paymasterPostOpGasLimit'>;

/** Worst-case gas fee (wei of the native currency) the account itself pays for this operation, exactly as
 *  EntryPoint v0.7 prefunds it: 0 when a (non-zero) paymaster pays, otherwise
 *  `(verificationGasLimit + callGasLimit + preVerificationGas + paymaster gas limits) × maxFeePerGas`.
 *  This amount is checked against the account's native fee budget in validation. */
export function maxSelfPaidFeeWei(op: GasFields): bigint {
  if (op.paymaster && op.paymaster.toLowerCase() !== zeroAddress) return 0n;
  const gas = (op.verificationGasLimit ?? 0n) + (op.callGasLimit ?? 0n) + (op.preVerificationGas ?? 0n)
    + (op.paymasterVerificationGasLimit ?? 0n) + (op.paymasterPostOpGasLimit ?? 0n);
  return gas * (op.maxFeePerGas ?? 0n);
}

/** The account's native gas-fee budget for any 24 hours (GuardianModule.getFeeBudget). */
export interface FeeBudget {
  /** Budget in wei of the native currency: a budget per 24 hours, set at one tenth of the daily limit when the limits are set (fixed in native units at the price then). */
  budgetWei: bigint;
  /** Fees counted in the last 24 hours (worst case of every operation, refunds not subtracted). */
  usedWei: bigint;
  /** budgetWei − usedWei, floored at 0. */
  remainingWei: bigint;
}

/** Read an account's native gas-fee budget.
 *
 *  @param publicClient - Chain client
 *  @param guardianModule - GuardianModule address
 *  @param account - Smart account
 */
export async function readFeeBudget(
  publicClient: PublicClient<Transport, Chain>,
  guardianModule: `0x${string}`,
  account: `0x${string}`,
): Promise<FeeBudget> {
  const [budgetWei, usedWei] = await publicClient.readContract({
    address: guardianModule,
    abi: GuardianModuleAbi,
    functionName: 'getFeeBudget',
    args: [account],
  }) as readonly [bigint, bigint];
  return { budgetWei, usedWei, remainingWei: usedWei >= budgetWei ? 0n : budgetWei - usedWei };
}

/** Result of {@link refreshFeeBudget}. */
export interface RefreshFeeBudgetResult {
  txHash: Hash;
  account: `0x${string}`;
  /** The budget after the call (wei of the native currency). */
  feeBudget: FeeBudget;
}

/** Set an account's native gas-fee budget when it reads 0 (`GuardianModule.refreshFeeBudget(account)`).
 *
 *  The budget is 0 when no fresh native price was available as the limits were set; then no operation that pays
 *  its own fee validates. Anyone may make this direct call (the caller pays the gas; no UserOperation, the
 *  account's fee budget is not used). It sets exactly what setting the current limits at a fresh price sets, and
 *  never lowers or raises a budget that exists. Simulated first: nothing is sent when it would revert.
 *  @param publicClient - Chain client
 *  @param wallet - Any funded wallet; it pays the gas of the call
 *  @param guardianModule - GuardianModule address
 *  @param account - The smart account whose budget is 0
 *  @throws AzethError INVALID_INPUT when the budget is already set (nothing sent); GUARDIAN_REJECTED
 *    (`FeeBudgetNotRefreshable`) when the native price is not fresh yet; ACCOUNT_NOT_FOUND for an unknown account */
export async function refreshFeeBudget(
  publicClient: PublicClient<Transport, Chain>,
  wallet: WalletClient<Transport, Chain, Account>,
  guardianModule: `0x${string}`,
  account: `0x${string}`,
): Promise<RefreshFeeBudgetResult> {
  const before = await readFeeBudget(publicClient, guardianModule, account);
  if (before.budgetWei !== 0n) {
    throw new AzethError(
      `The fee budget of ${account} is already set (${formatEther(before.budgetWei)} per 24 hours); refresh only sets a budget that is 0. Nothing was sent.`,
      'INVALID_INPUT',
      { account, budgetWei: before.budgetWei.toString() },
    );
  }
  let txHash: Hash;
  try {
    const { request } = await publicClient.simulateContract({
      account: wallet.account, address: guardianModule, abi: GuardianModuleAbi,
      functionName: 'refreshFeeBudget', args: [account],
    });
    txHash = await wallet.writeContract(request);
  } catch (err: unknown) {
    throw wrapContractError(err, 'CONTRACT_ERROR');
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new AzethError('refreshFeeBudget transaction reverted', 'CONTRACT_ERROR', { txHash, account });
  }
  return { txHash, account, feeBudget: await readFeeBudget(publicClient, guardianModule, account) };
}

// ──────────────────────────────────────────────
// Pre-flight — never send an operation known to revert (it would pay its fee for nothing)
// ──────────────────────────────────────────────

const entryPointDepositAbi = parseAbi(['function balanceOf(address account) view returns (uint256)']);

/** Input of {@link preflightOperation}: a fully prepared and SIGNED operation. */
export interface PreflightInput {
  publicClient: PublicClient<Transport, Chain>;
  /** The operation exactly as it will be sent (gas fields, paymaster fields and signature filled). */
  userOperation: UserOperation<'0.7'>;
  /** GuardianModule address; when set, the fee budget is checked too. */
  guardianModule?: `0x${string}`;
  /** Native value the single inner call sends (checked against balance minus the fee the account prefunds). */
  callValue?: bigint;
}

/** Result of a passed pre-flight. */
export interface PreflightResult {
  /** Worst-case fee the account pays (0 with a paymaster). */
  maxFeeWei: bigint;
  /** The fee budget read, when a GuardianModule address was given. */
  feeBudget?: FeeBudget;
}

function refused(message: string, code: AzethError['code'], details: Record<string, unknown>): AzethError {
  return new AzethError(message, code, { ...details, stage: 'preflight', feePaid: false });
}

/** Simulate a signed operation before it is sent.
 *
 *  1. Fee budget (validation phase): the worst-case fee must fit the account's remaining native fee budget,
 *     otherwise the EntryPoint refuses the operation (AA24) — reported here instead.
 *  2. Execution phase: `eth_call` of `account.executeUserOp(op, userOpHash)` from the EntryPoint address. This
 *     runs `GuardianModule.enforceUserOp` (caps, rolling 24 h window, whitelists, guardian co-signature, stale
 *     prices) and the inner call against current state. A revert here means the operation would be included,
 *     revert and pay its fee — so it is not sent.
 *  3. A native-value call must leave room for the fee the account prefunds from its balance.
 *
 *  @throws AzethError with `details.stage = 'preflight'` and `details.feePaid = false` (nothing was sent);
 *          NETWORK_ERROR when the simulation itself could not run (nothing was sent either).
 */
export async function preflightOperation(input: PreflightInput): Promise<PreflightResult> {
  const { publicClient, userOperation: op, guardianModule } = input;
  const maxFeeWei = maxSelfPaidFeeWei(op);
  const result: PreflightResult = { maxFeeWei };

  if (guardianModule && maxFeeWei > 0n) {
    let budget: FeeBudget | undefined;
    try {
      budget = await readFeeBudget(publicClient, guardianModule, op.sender);
    } catch {
      budget = undefined; // the EntryPoint still enforces the budget; a refusal there costs nothing
    }
    if (budget) {
      result.feeBudget = budget;
      if (maxFeeWei > budget.remainingWei) {
        throw refused(
          `Gas fee budget exhausted: this operation may cost up to ${formatEther(maxFeeWei)} (native), but only `
          + `${formatEther(budget.remainingWei)} of the ${formatEther(budget.budgetWei)} fee budget for the last 24 hours `
          + 'remain. Nothing was sent. Retry later or use a paymaster. Gas fees have their own budget: a budget per 24 hours, set at one tenth of the daily limit when the limits are set.',
          'BUDGET_EXCEEDED',
          {
            reason: 'FEE_BUDGET_EXCEEDED',
            maxFeeWei: maxFeeWei.toString(),
            feeBudgetWei: budget.budgetWei.toString(),
            feeUsedWei: budget.usedWei.toString(),
            feeRemainingWei: budget.remainingWei.toString(),
          },
        );
      }
    }
  }

  const chainId = publicClient.chain?.id;
  if (!chainId) throw new AzethError('Public client must have a chain configured', 'NETWORK_ERROR');
  const userOpHash = getUserOperationHash({
    chainId,
    entryPointAddress: entryPoint07Address,
    entryPointVersion: '0.7',
    userOperation: op,
  });
  const packed = toPackedUserOperation(op);
  const data = encodeFunctionData({
    abi: AzethAccountAbi,
    functionName: 'executeUserOp',
    args: [packed, userOpHash],
  });

  try {
    await publicClient.call({ account: entryPoint07Address, to: op.sender, data });
  } catch (err: unknown) {
    const revertData = getRevertData(err);
    const message = err instanceof Error ? err.message : String(err);
    const isRevert = revertData !== undefined || /revert/i.test(message);
    if (!isRevert) {
      throw new AzethError(
        'Could not simulate the operation before sending it; nothing was sent. Check the RPC connection and retry.',
        'NETWORK_ERROR',
        { stage: 'preflight', feePaid: false, detail: message.slice(0, 500) },
      );
    }
    const decoded = revertData ? decodeRevertData(revertData) : undefined;
    throw refused(
      `${decoded?.message ?? 'The operation would revert on-chain.'} Not sent: if included it would revert and still `
      + 'pay its gas fee.',
      decoded?.code ?? 'CONTRACT_ERROR',
      { reason: decoded?.errorName ?? 'REVERT', revertData },
    );
  }

  const callValue = input.callValue ?? 0n;
  if (callValue > 0n && maxFeeWei > 0n) {
    try {
      const [balance, deposit] = await Promise.all([
        publicClient.getBalance({ address: op.sender }),
        publicClient.readContract({
          address: entryPoint07Address, abi: entryPointDepositAbi, functionName: 'balanceOf', args: [op.sender],
        }),
      ]);
      const prefundFromBalance = maxFeeWei > deposit ? maxFeeWei - deposit : 0n;
      if (balance < callValue + prefundFromBalance) {
        throw refused(
          `Insufficient native balance: sending ${formatEther(callValue)} also needs up to `
          + `${formatEther(prefundFromBalance)} for the gas fee, but the account holds ${formatEther(balance)}. `
          + 'Nothing was sent.',
          'INSUFFICIENT_BALANCE',
          { balance: balance.toString(), value: callValue.toString(), maxFeeWei: maxFeeWei.toString() },
        );
      }
    } catch (err: unknown) {
      if (err instanceof AzethError) throw err;
      // Balance read failed: the simulation already passed; the EntryPoint refuses an unfunded prefund (AA21, free).
    }
  }

  return result;
}

// ──────────────────────────────────────────────
// Included but reverted — the fee was paid
// ──────────────────────────────────────────────

/** Minimal receipt fields needed to classify an included operation. */
export interface OperationReceiptLike {
  success: boolean;
  userOpHash: `0x${string}`;
  actualGasCost: bigint;
  reason?: string | undefined;
  receipt: { transactionHash: `0x${string}` };
}

/** Build the error for an operation that was included on-chain but whose execution reverted.
 *  Its gas fee was paid; nothing else happened. Callers must not retry blindly. */
export function operationRevertedError(receipt: OperationReceiptLike): AzethError {
  const reasonData = receipt.reason && /^0x[0-9a-fA-F]*$/.test(receipt.reason) && receipt.reason.length >= 10
    ? receipt.reason as `0x${string}` : undefined;
  const decoded = reasonData ? decodeRevertData(reasonData) : undefined;
  return new AzethError(
    `The operation was included on-chain but reverted (${decoded?.message ?? 'no reason given'}). Its gas fee of `
    + `${formatEther(receipt.actualGasCost)} (native) was paid; nothing else happened. Do not retry without fixing `
    + 'the cause.',
    'OPERATION_REVERTED',
    {
      stage: 'execution',
      feePaid: true,
      feePaidWei: receipt.actualGasCost.toString(),
      userOpHash: receipt.userOpHash,
      txHash: receipt.receipt.transactionHash,
      reason: decoded?.errorName ?? receipt.reason,
      underlyingCode: decoded?.code,
    },
  );
}
