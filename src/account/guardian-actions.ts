import {
  createPublicClient,
  createWalletClient,
  http,
  type Account,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiItem,
  zeroAddress,
} from 'viem';
import {
  AzethError,
  SUPPORTED_CHAINS,
  resolveViemChain,
  type AzethContractAddresses,
  type Guardrails,
  type SupportedChainName,
} from '@azeth/common';
import { privateKeyToAccount } from 'viem/accounts';
import { resolveAddresses } from '../utils/addresses.js';
import { AzethAccountAbi, GuardianModuleAbi, PaymentAgreementModuleAbi } from '@azeth/common/abis';
import { wrapContractError } from '../utils/errors.js';
import { EXECUTE_USER_OP_SELECTOR } from '../utils/operation.js';

// ──────────────────────────────────────────────
// Guardian actions: direct calls signed by the guardian's own key (DESIGN.md P2-1 F-3, P2-9)
// ──────────────────────────────────────────────

/** Common inputs of the guardian's direct calls. The wallet must hold the GUARDIAN's key (never the owner's). */
export interface GuardianActionContext {
  publicClient: PublicClient<Transport, Chain>;
  /** Wallet of the guardian key. It pays its own gas: no UserOperation, no bundler, no account fee budget. */
  guardianWallet: WalletClient<Transport, Chain, Account>;
  guardianModule: `0x${string}`;
}

/** Build the clients for the guardian's direct calls from the GUARDIAN key (never the owner's key).
 *  The veto and the evacuation check on-chain that the key is the target account's guardian and refuse when it is
 *  the target account's owner; a key that owns OTHER accounts may guard this one.
 *  @param params.guardianKey - the guardian's private key (kept in memory only; never logged)
 *  @param params.ownerKey - optional: the owner key of the account to be guarded, when the caller knows it; when it
 *    equals the guardian key the call is refused at once */
export function createGuardianContext(params: {
  chain: SupportedChainName;
  guardianKey: `0x${string}`;
  ownerKey?: `0x${string}`;
  rpcUrl?: string;
  contractAddresses?: Partial<AzethContractAddresses>;
}): GuardianActionContext & { paymentAgreementModule: `0x${string}`; guardian: `0x${string}` } {
  if (!/^0x[0-9a-fA-F]{64}$/.test(params.guardianKey)) {
    throw new AzethError('Guardian key is malformed (0x followed by 64 hex characters)', 'UNAUTHORIZED');
  }
  if (params.ownerKey && params.ownerKey.toLowerCase() === params.guardianKey.toLowerCase()) {
    throw new AzethError(
      'The guardian key is the owner key. Guardian actions must be signed by a separate guardian key; an account '
      + 'whose guardian is its owner is unprotected.',
      'UNAUTHORIZED',
    );
  }
  const chain = resolveViemChain(params.chain);
  const transport = http(params.rpcUrl ?? SUPPORTED_CHAINS[params.chain].rpcDefault);
  const account = privateKeyToAccount(params.guardianKey);
  const addresses = resolveAddresses(params.chain, params.contractAddresses);
  return {
    publicClient: createPublicClient({ chain, transport }) as PublicClient<Transport, Chain>,
    guardianWallet: createWalletClient({ chain, transport, account }),
    guardianModule: addresses.guardianModule,
    paymentAgreementModule: addresses.paymentAgreementModule,
    guardian: account.address,
  };
}

async function readGuardrails(publicClient: PublicClient<Transport, Chain>, guardianModule: `0x${string}`, account: `0x${string}`): Promise<Guardrails> {
  return await publicClient.readContract({
    address: guardianModule, abi: GuardianModuleAbi, functionName: 'getGuardrails', args: [account],
  }) as Guardrails;
}

function requireGuardian(rails: Guardrails, guardian: `0x${string}`, account: `0x${string}`): void {
  if (rails.guardian === zeroAddress) {
    throw new AzethError(`Account ${account} has no guardrails on this GuardianModule (not an Azeth account of this generation?)`, 'ACCOUNT_NOT_FOUND', { account });
  }
  if (getAddress(rails.guardian) !== getAddress(guardian)) {
    throw new AzethError(
      `The guardian key does not belong to this account's guardian (${rails.guardian}); nothing was sent.`,
      'UNAUTHORIZED',
      { account, guardian: rails.guardian, signer: guardian },
    );
  }
}

/** Refuse when the signing key is the owner of the TARGET account (a guardian action by the owner key protects
 *  nothing). A key that owns other accounts may still guard this one. The owner is read from the GuardianModule;
 *  when it cannot be read the contract's own guardian check (above) decides. */
async function refuseTargetOwner(
  publicClient: PublicClient<Transport, Chain>, guardianModule: `0x${string}`, account: `0x${string}`, signer: `0x${string}`,
): Promise<void> {
  let owner: `0x${string}` | undefined;
  try {
    owner = await publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getOwner', args: [account] }) as `0x${string}`;
  } catch {
    owner = undefined;
  }
  if (owner && /^0x[0-9a-fA-F]{40}$/.test(owner) && getAddress(owner) === getAddress(signer)) {
    throw new AzethError(
      `The guardian key is the owner key of ${account}. Guardian actions must be signed by a separate guardian key; an account whose guardian is its owner is unprotected. Nothing was sent.`,
      'UNAUTHORIZED',
      { account, signer },
    );
  }
}

/** Result of a veto. */
export interface VetoResult {
  txHash: Hash;
  account: `0x${string}`;
  /** Hash of the vetoed change (`keccak256(abi.encode(newGuardrails))`). */
  changeHash: Hex;
}

/** Veto the account's pending guardrail change (`GuardianModule.vetoGuardrailChange(account)`), a direct call
 *  from the guardian key. Works during the 24 h delay and after it, until the change is executed. Simulated
 *  first: nothing is sent when it would revert.
 *  @throws AzethError UNAUTHORIZED (key is not the guardian), GUARDIAN_REJECTED (no pending change) */
export async function vetoGuardrailChange(ctx: GuardianActionContext, account: `0x${string}`): Promise<VetoResult> {
  const guardian = ctx.guardianWallet.account.address;
  requireGuardian(await readGuardrails(ctx.publicClient, ctx.guardianModule, account), guardian, account);
  await refuseTargetOwner(ctx.publicClient, ctx.guardianModule, account, guardian);
  const pending = await ctx.publicClient.readContract({
    address: ctx.guardianModule, abi: GuardianModuleAbi, functionName: 'getPendingChange', args: [account],
  }) as { changeHash: Hex; executeAfter: bigint; exists: boolean };
  if (!pending.exists) {
    throw new AzethError(`Account ${account} has no pending guardrail change to veto.`, 'GUARDIAN_REJECTED', { account, reason: 'NO_PENDING_CHANGE' });
  }
  try {
    const { request } = await ctx.publicClient.simulateContract({
      account: ctx.guardianWallet.account, address: ctx.guardianModule, abi: GuardianModuleAbi,
      functionName: 'vetoGuardrailChange', args: [account],
    });
    const txHash = await ctx.guardianWallet.writeContract(request);
    const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') throw new AzethError('Veto transaction reverted', 'CONTRACT_ERROR', { txHash });
    return { txHash, account, changeHash: pending.changeHash };
  } catch (err: unknown) {
    throw wrapContractError(err, 'CONTRACT_ERROR');
  }
}

/** Result of an evacuation. */
export interface EvacuationResult {
  txHash: Hash;
  account: `0x${string}`;
  /** Token evacuated (`0x0…0` = native). */
  token: `0x${string}`;
  /** Destination: the account's registered `emergencyWithdrawTo`. */
  to: `0x${string}`;
  /** Amount moved (token base units / wei). */
  amount: bigint;
}

/** Evacuate the account's whole balance of one token to its registered emergency address
 *  (`PaymentAgreementModule.guardianEvacuate(account, token)`), a direct call from the guardian key. Immediate,
 *  not limited, no oracle on its path; voids outstanding payment slots first. Simulated first.
 *  @param token - token address, or `0x0000000000000000000000000000000000000000` for the native currency
 *  @throws AzethError UNAUTHORIZED (key is not the guardian), INVALID_INPUT (no usable emergency address) */
export async function guardianEvacuate(
  ctx: GuardianActionContext & { paymentAgreementModule: `0x${string}` },
  account: `0x${string}`,
  token: `0x${string}`,
): Promise<EvacuationResult> {
  const guardian = ctx.guardianWallet.account.address;
  const rails = await readGuardrails(ctx.publicClient, ctx.guardianModule, account);
  requireGuardian(rails, guardian, account);
  await refuseTargetOwner(ctx.publicClient, ctx.guardianModule, account, guardian);
  if (rails.emergencyWithdrawTo === zeroAddress || getAddress(rails.emergencyWithdrawTo) === getAddress(account)) {
    throw new AzethError(
      'The account has no usable emergency address (unset or the account itself); evacuation is refused by the contract. Nothing was sent.',
      'INVALID_INPUT',
      { account, emergencyWithdrawTo: rails.emergencyWithdrawTo },
    );
  }
  try {
    const { request } = await ctx.publicClient.simulateContract({
      account: ctx.guardianWallet.account, address: ctx.paymentAgreementModule, abi: PaymentAgreementModuleAbi,
      functionName: 'guardianEvacuate', args: [account, token],
    });
    const txHash = await ctx.guardianWallet.writeContract(request);
    const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') throw new AzethError('Evacuation transaction reverted', 'CONTRACT_ERROR', { txHash });
    let amount = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== ctx.paymentAgreementModule.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: PaymentAgreementModuleAbi, data: log.data, topics: log.topics });
        if (ev.eventName === 'GuardianEvacuation') amount = ev.args.amount;
      } catch { /* other event */ }
    }
    return { txHash, account, token, to: getAddress(rails.emergencyWithdrawTo), amount };
  } catch (err: unknown) {
    throw wrapContractError(err, 'CONTRACT_ERROR');
  }
}

// ──────────────────────────────────────────────
// Watcher: pending guardrail changes the guardian may want to veto
// ──────────────────────────────────────────────

/** Pending change expiry window after `executeAfter` (GuardianModule.GUARDRAIL_CHANGE_EXPIRY). */
export const GUARDRAIL_CHANGE_EXPIRY_SECONDS = 72n * 3600n;

/** A pending guardrail change of one account. */
export interface PendingGuardrailChange {
  account: `0x${string}`;
  changeHash: Hex;
  /** Unix seconds after which the owner can execute it. */
  executeAfter: bigint;
  /** 'waiting' (in the 24 h delay), 'executable' (the owner can apply it now), 'expired' (can no longer be executed). */
  status: 'waiting' | 'executable' | 'expired';
  /** Seconds until executeAfter (0 once reached). */
  secondsUntilExecutable: bigint;
  current: Guardrails;
  /** The proposed guardrails, decoded from the proposal transaction and checked against `changeHash`;
   *  null when the proposal could not be found in the scanned blocks. */
  proposed: Guardrails | null;
  /** Fields that the change loosens or redirects (higher limits, new guardian, new emergency address). */
  loosens: string[];
}

/** Options of {@link getPendingGuardrailChanges}. */
export interface PendingChangeScanOptions {
  /** How many blocks back to look for the proposal event (to decode the proposed values). Default 50,000;
   *  0 disables the event scan. */
  lookbackBlocks?: bigint;
  /** Block range per `eth_getLogs` request. Default 10,000. */
  logChunk?: bigint;
}

const proposedEvent = parseAbiItem('event GuardrailChangeProposed(address indexed account, bytes32 indexed changeHash, uint256 executeAfter)');
const handleOpsAbi = parseAbi([
  'struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }',
  'function handleOps(PackedUserOperation[] ops, address beneficiary)',
]);
const GUARDRAILS_TUPLE = [{
  type: 'tuple',
  components: [
    { name: 'maxTxAmountUSD', type: 'uint256' }, { name: 'dailySpendLimitUSD', type: 'uint256' },
    { name: 'guardianMaxTxAmountUSD', type: 'uint256' }, { name: 'guardianDailySpendLimitUSD', type: 'uint256' },
    { name: 'guardian', type: 'address' }, { name: 'emergencyWithdrawTo', type: 'address' },
  ],
}] as const;

/** `keccak256(abi.encode(guardrails))` — the contract's changeHash. */
export function guardrailsChangeHash(g: Guardrails): Hex {
  return keccak256(encodeAbiParameters(GUARDRAILS_TUPLE, [g]));
}

/** Which fields of a proposal loosen the rails or redirect control (anything that is not strictly tightening). */
export function looseningFields(current: Guardrails, proposed: Guardrails): string[] {
  const out: string[] = [];
  if (proposed.maxTxAmountUSD > current.maxTxAmountUSD) out.push('maxTxAmountUSD');
  if (proposed.dailySpendLimitUSD > current.dailySpendLimitUSD) out.push('dailySpendLimitUSD');
  if (proposed.guardianMaxTxAmountUSD > current.guardianMaxTxAmountUSD) out.push('guardianMaxTxAmountUSD');
  if (proposed.guardianDailySpendLimitUSD > current.guardianDailySpendLimitUSD) out.push('guardianDailySpendLimitUSD');
  if (getAddress(proposed.guardian) !== getAddress(current.guardian)) out.push('guardian');
  if (getAddress(proposed.emergencyWithdrawTo) !== getAddress(current.emergencyWithdrawTo)) out.push('emergencyWithdrawTo');
  return out;
}

/** Decode `proposeGuardrailChange(newGuardrails)` from a handleOps transaction for `account`. */
function decodeProposalFromTx(input: Hex, account: `0x${string}`, changeHash: Hex): Guardrails | null {
  let ops: readonly { sender: `0x${string}`; callData: Hex }[];
  try {
    ops = decodeFunctionData({ abi: handleOpsAbi, data: input }).args[0] as readonly { sender: `0x${string}`; callData: Hex }[];
  } catch {
    return null;
  }
  for (const op of ops) {
    if (getAddress(op.sender) !== getAddress(account)) continue;
    if (op.callData.slice(0, 10).toLowerCase() !== EXECUTE_USER_OP_SELECTOR) continue;
    try {
      const inner = `0x${op.callData.slice(34)}` as Hex;
      const exec = decodeFunctionData({ abi: AzethAccountAbi, data: inner });
      if (exec.functionName !== 'execute') continue;
      const execData = exec.args[1] as Hex;
      const callData = `0x${execData.slice(2 + 40 + 64)}` as Hex; // target (20) ‖ value (32) ‖ data
      const call = decodeFunctionData({ abi: GuardianModuleAbi, data: callData });
      if (call.functionName !== 'proposeGuardrailChange') continue;
      const g = call.args[0] as Guardrails;
      if (guardrailsChangeHash(g) === changeHash) return g;
    } catch { /* not this op */ }
  }
  return null;
}

/** Report the pending guardrail changes of a list of accounts (polls `getPendingChange`; decodes the proposed
 *  values from the proposal transaction when it is within the scanned blocks). Accounts without a pending
 *  change are omitted. */
export async function getPendingGuardrailChanges(
  publicClient: PublicClient<Transport, Chain>,
  guardianModule: `0x${string}`,
  accounts: readonly `0x${string}`[],
  options?: PendingChangeScanOptions,
): Promise<PendingGuardrailChange[]> {
  const block = await publicClient.getBlock({ blockTag: 'latest' });
  const now = block.timestamp;
  const out: PendingGuardrailChange[] = [];
  for (const raw of accounts) {
    const account = getAddress(raw);
    const [pending, current] = await Promise.all([
      publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getPendingChange', args: [account] }) as Promise<{ changeHash: Hex; executeAfter: bigint; exists: boolean }>,
      readGuardrails(publicClient, guardianModule, account),
    ]);
    if (!pending.exists) continue;
    const status = now < pending.executeAfter ? 'waiting'
      : now <= pending.executeAfter + GUARDRAIL_CHANGE_EXPIRY_SECONDS ? 'executable' : 'expired';
    let proposed: Guardrails | null = null;
    const lookback = options?.lookbackBlocks ?? 50_000n;
    if (lookback > 0n) {
      proposed = await findProposal(publicClient, guardianModule, account, pending.changeHash, block.number, lookback, options?.logChunk ?? 10_000n);
    }
    out.push({
      account,
      changeHash: pending.changeHash,
      executeAfter: pending.executeAfter,
      status,
      secondsUntilExecutable: pending.executeAfter > now ? pending.executeAfter - now : 0n,
      current,
      proposed,
      loosens: proposed ? looseningFields(current, proposed) : [],
    });
  }
  return out;
}

async function findProposal(
  publicClient: PublicClient<Transport, Chain>, guardianModule: `0x${string}`, account: `0x${string}`, changeHash: Hex,
  latest: bigint, lookback: bigint, chunk: bigint,
): Promise<Guardrails | null> {
  const floor = latest > lookback ? latest - lookback : 0n;
  let size = chunk > 0n ? chunk : 10_000n;
  let to = latest;
  while (to >= floor) {
    const from = to - size + 1n > floor ? to - size + 1n : floor;
    let logs;
    try {
      logs = await publicClient.getLogs({
        address: guardianModule, event: proposedEvent, args: { account, changeHash }, fromBlock: from, toBlock: to,
      });
    } catch {
      // Range refused (too large, pruned, or not served): retry the same end with a smaller range
      if (size <= 16n) return null;
      size /= 2n;
      continue;
    }
    const last = logs.at(-1);
    if (last?.transactionHash) {
      try {
        const tx = await publicClient.getTransaction({ hash: last.transactionHash });
        return decodeProposalFromTx(tx.input, account, changeHash);
      } catch {
        return null;
      }
    }
    if (from === floor) break;
    to = from - 1n;
  }
  return null;
}

/** A running watcher; call `stop()` to end it. */
export interface GuardrailWatcher { stop(): void }

/** Poll {@link getPendingGuardrailChanges} every `intervalMs` and call `onChange` for every pending change that
 *  is new (or whose status changed) since the previous poll. Errors go to `onError` and polling continues. */
export function watchPendingGuardrailChanges(
  publicClient: PublicClient<Transport, Chain>,
  guardianModule: `0x${string}`,
  accounts: readonly `0x${string}`[],
  handlers: { onChange: (change: PendingGuardrailChange) => void | Promise<void>; onError?: (err: unknown) => void },
  options?: PendingChangeScanOptions & { intervalMs?: number },
): GuardrailWatcher {
  const seen = new Map<string, string>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async (): Promise<void> => {
    try {
      const changes = await getPendingGuardrailChanges(publicClient, guardianModule, accounts, options);
      for (const c of changes) {
        const k = `${c.account}:${c.changeHash}`;
        if (seen.get(k) !== c.status) {
          seen.set(k, c.status);
          await handlers.onChange(c);
        }
      }
    } catch (err: unknown) {
      handlers.onError?.(err);
    }
    if (!stopped) timer = setTimeout(() => { void tick(); }, options?.intervalMs ?? 60_000);
  };
  void tick();
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}
