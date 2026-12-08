import crypto from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Chain,
  type PublicClient,
  type Transport,
  decodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  numberToHex,
  recoverMessageAddress,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import { entryPoint07Address, getUserOperationHash, type UserOperation } from 'viem/account-abstraction';
import { AzethError } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import type { XMTPClient } from '../messaging/xmtp.js';
import { chainTimeSeconds, combineCosignedSignature, decodeOperationCall } from '../utils/operation.js';

// ── Types ──────────────────────────────────────────────

/** Structured XMTP message sent from agent to guardian requesting co-signature.
 *  Version 1.1 carries the complete unsigned operation, so the guardian recomputes the hash it signs and decodes
 *  what the operation does (recipient, amount) instead of trusting the description. */
export interface GuardianApprovalRequest {
  type: 'azeth:guardian_request';
  version: '1.0' | '1.1';
  requestId: string;
  chainId: number;
  account: `0x${string}`;
  userOpHash: `0x${string}`;
  /** (1.1) EntryPoint the hash is computed for (v0.7). */
  entryPoint?: `0x${string}`;
  /** (1.1) The operation without its signature: the guardian recomputes `userOpHash` from it. */
  userOperation?: SerializedUserOperation;
  operation: {
    type: 'transfer' | 'whitelist_add' | 'agreement' | 'payment' | 'other';
    description: string;
    to?: string;
    amount?: string;
    usdValue?: string;
  };
  reason: string;
  limits: {
    maxTxAmountUSD: string;
    dailySpendLimitUSD: string;
    guardianMaxTxAmountUSD: string;
    guardianDailySpendLimitUSD: string;
    dailySpentUSD: string;
  };
  expiresAt: string;
}

/** Structured XMTP message sent from guardian back to agent with decision */
export interface GuardianApprovalResponse {
  type: 'azeth:guardian_response';
  version: '1.0';
  requestId: string;
  decision: 'approved' | 'rejected';
  signature?: `0x${string}`;
  reason?: string;
}

/** In-memory record of a pending guardian approval request */
export interface PendingApproval {
  requestId: string;
  userOpHash: `0x${string}`;
  ownerSignature: `0x${string}`;
  guardianAddress: `0x${string}`;
  operation: GuardianApprovalRequest['operation'];
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  guardianSignature?: `0x${string}`;
  rejectionReason?: string;
  createdAt: number;
  expiresAt: number;
}

/** Result of a guardian approval request */
export type GuardianApprovalResult =
  | { status: 'approved'; signature: `0x${string}`; combinedSignature: `0x${string}` }
  | { status: 'rejected'; reason?: string }
  | { status: 'timeout'; requestId: string }
  | { status: 'error'; message: string };

// ── Pending Approvals Store (in-memory, per-process) ──

/** Internal review #13 M-11 fix: Cap pending approvals to prevent unbounded memory growth */
const MAX_PENDING_APPROVALS = 1000;

const pendingApprovals = new Map<string, PendingApproval>();

/** Retrieve a pending approval by request ID. Auto-expires if past deadline. */
export function getPendingApproval(requestId: string): PendingApproval | undefined {
  const approval = pendingApprovals.get(requestId);
  if (approval && approval.status === 'pending' && Date.now() > approval.expiresAt) {
    approval.status = 'expired';
  }
  return approval;
}

/** Get all non-expired pending approvals. */
export function getAllPendingApprovals(): PendingApproval[] {
  return Array.from(pendingApprovals.values())
    .map(a => {
      if (a.status === 'pending' && Date.now() > a.expiresAt) a.status = 'expired';
      return a;
    })
    .filter(a => a.status === 'pending');
}

/** Remove all expired approvals from the store. */
export function clearExpiredApprovals(): void {
  for (const [id, approval] of pendingApprovals) {
    if (Date.now() > approval.expiresAt) pendingApprovals.delete(id);
  }
}

// ── Request Guardian Approval ──────────────────────────

/**
 * Send a guardian approval request via XMTP and poll for the response.
 *
 * The agent sends a structured JSON message to the guardian's address,
 * then polls XMTP for a response until timeout. On approval, the guardian's
 * signature is combined with the owner's signature (owner 65 bytes + guardian 65 bytes).
 *
 * @param xmtpClient - Initialized XMTPClient instance
 * @param guardianAddress - Ethereum address of the guardian
 * @param userOpHash - The UserOperation hash that needs co-signing
 * @param ownerSignature - The owner's part of the co-signed form: EIP-191 signature of
 *   `cosignedOwnerDigest(userOpHash)` (NOT of the userOpHash — an owner-only signature with a guardian
 *   signature appended is refused by the GuardianModule). The guardian signs EIP-191 of the userOpHash.
 * @param chainId - The chain ID for the operation
 * @param account - The smart account address
 * @param operation - Human-readable operation details
 * @param reason - Why guardian approval is needed (e.g., EXCEEDS_TX_LIMIT)
 * @param limits - Current guardrail limits for context
 * @param options - Polling options (timeoutMs, pollIntervalMs)
 * @returns The approval result with combined signature, rejection reason, or timeout
 * @throws AzethError INVALID_INPUT when ownerSignature is not 65 bytes; NETWORK_ERROR when XMTP send fails
 */
export async function requestGuardianApproval(
  xmtpClient: XMTPClient,
  guardianAddress: `0x${string}`,
  userOpHash: `0x${string}`,
  ownerSignature: `0x${string}`,
  chainId: number,
  account: `0x${string}`,
  operation: GuardianApprovalRequest['operation'],
  reason: string,
  limits: GuardianApprovalRequest['limits'],
  options?: { timeoutMs?: number; pollIntervalMs?: number },
): Promise<GuardianApprovalResult> {
  if (!/^0x[0-9a-fA-F]{130}$/.test(ownerSignature)) {
    throw new AzethError('ownerSignature must be the 65-byte owner part of the co-signed form', 'INVALID_INPUT');
  }
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const pollIntervalMs = options?.pollIntervalMs ?? 2_000;
  const requestId = crypto.randomUUID();
  const expiresAt = Date.now() + 5 * 60 * 1000; // 5 min expiry

  // Internal review #13 M-11 fix: Auto-cleanup expired entries and enforce size cap
  clearExpiredApprovals();
  if (pendingApprovals.size >= MAX_PENDING_APPROVALS) {
    // Evict oldest entries (Map iterates in insertion order)
    const evictCount = Math.ceil(MAX_PENDING_APPROVALS * 0.1);
    let removed = 0;
    for (const key of pendingApprovals.keys()) {
      if (removed >= evictCount) break;
      pendingApprovals.delete(key);
      removed++;
    }
  }

  // Store pending approval
  const pending: PendingApproval = {
    requestId,
    userOpHash,
    ownerSignature,
    guardianAddress,
    operation,
    reason,
    status: 'pending',
    createdAt: Date.now(),
    expiresAt,
  };
  pendingApprovals.set(requestId, pending);

  // Build request message
  const request: GuardianApprovalRequest = {
    type: 'azeth:guardian_request',
    version: '1.0',
    requestId,
    chainId,
    account,
    userOpHash,
    operation,
    reason,
    limits,
    expiresAt: new Date(expiresAt).toISOString(),
  };

  // Send via XMTP
  try {
    await xmtpClient.sendMessage({
      to: guardianAddress,
      content: JSON.stringify(request),
    });
  } catch (err) {
    pendingApprovals.delete(requestId);
    throw new AzethError(
      `Failed to send guardian approval request via XMTP: ${err instanceof Error ? err.message : String(err)}`,
      'NETWORK_ERROR',
    );
  }

  // Poll for response
  const startTime = Date.now();
  const deadline = startTime + timeoutMs;

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));

    const result = await checkForGuardianResponse(xmtpClient, guardianAddress, requestId, startTime);
    if (result) {
      if (result.decision === 'approved' && result.signature) {
        pending.status = 'approved';
        pending.guardianSignature = result.signature;
        // Combine: owner part (65 bytes, co-signed digest) + guardian part (65 bytes, userOpHash)
        const combinedSignature = combineCosignedSignature(ownerSignature, result.signature);
        return { status: 'approved', signature: result.signature, combinedSignature };
      } else {
        pending.status = 'rejected';
        pending.rejectionReason = result.reason;
        return { status: 'rejected', reason: result.reason };
      }
    }
  }

  // Timeout — approval stays pending for later retrieval via azeth_guardian_status
  return { status: 'timeout', requestId };
}

// ── Check for Response ─────────────────────────────────

/**
 * Check XMTP messages from the guardian for a response to a specific request.
 *
 * Reads recent messages from the guardian's conversation and looks for a
 * matching `azeth:guardian_response` message.
 *
 * @param xmtpClient - Initialized XMTPClient instance
 * @param guardianAddress - Guardian's Ethereum address
 * @param requestId - The approval request ID to match
 * @param afterTimestamp - Only consider messages after this timestamp (ms)
 * @returns The parsed response, or null if no matching response found
 */
export async function checkForGuardianResponse(
  xmtpClient: XMTPClient,
  guardianAddress: `0x${string}`,
  requestId: string,
  afterTimestamp?: number,
): Promise<GuardianApprovalResponse | null> {
  try {
    // Use getMessagesByPeer to read messages from the guardian
    const messages = await xmtpClient.getMessagesByPeer(guardianAddress, 20);

    for (const msg of messages) {
      // Skip messages from before our request
      if (afterTimestamp && msg.timestamp < afterTimestamp) continue;

      const parsed = tryParseGuardianResponse(msg.content);
      if (parsed && parsed.requestId === requestId) {
        return parsed;
      }
    }
  } catch {
    // XMTP read failure — non-fatal, will retry on next poll
  }
  return null;
}

// ── Parse Guardian Response ────────────────────────────

/** Try to parse a message string as a GuardianApprovalResponse. Returns null if not a valid response. */
export function tryParseGuardianResponse(content: string): GuardianApprovalResponse | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed.type !== 'azeth:guardian_response') return null;
    if (parsed.version !== '1.0') return null;
    if (typeof parsed.requestId !== 'string') return null;
    if (parsed.decision !== 'approved' && parsed.decision !== 'rejected') return null;

    return {
      type: 'azeth:guardian_response',
      version: '1.0',
      requestId: parsed.requestId,
      decision: parsed.decision,
      // Internal review #13 H-6 fix: Validate signature format (0x + 130 hex chars = 65 bytes)
      signature: (typeof parsed.signature === 'string'
        && /^0x[0-9a-fA-F]{130}$/.test(parsed.signature))
        ? parsed.signature as `0x${string}` : undefined,
      reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
    };
  } catch {
    return null;
  }
}

// ── Parse Guardian Request ─────────────────────────────

/** Try to parse a message string as a GuardianApprovalRequest. Returns null if not a valid request. */
export function tryParseGuardianRequest(content: string): GuardianApprovalRequest | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed.type !== 'azeth:guardian_request') return null;
    if (parsed.version !== '1.0' && parsed.version !== '1.1') return null;
    if (typeof parsed.requestId !== 'string') return null;
    if (typeof parsed.userOpHash !== 'string') return null;
    if (typeof parsed.chainId !== 'number') return null;
    if (typeof parsed.account !== 'string') return null;
    if (typeof parsed.operation !== 'object' || parsed.operation === null) return null;
    if (typeof parsed.reason !== 'string') return null;
    if (typeof parsed.limits !== 'object' || parsed.limits === null) return null;
    if (typeof parsed.expiresAt !== 'string') return null;

    return parsed as unknown as GuardianApprovalRequest;
  } catch {
    return null;
  }
}

// ══════════════════════════════════════════════════════════════════════
// Interactive co-signature: the owner prepares and signs its part of ONE exact operation, sends the complete
// operation to the guardian over XMTP and waits; the guardian checks what it is asked to sign (hash recomputed
// from the operation, call decoded, its own role on-chain) and returns its signature; the owner completes.
// ══════════════════════════════════════════════════════════════════════

/** A UserOperation (EntryPoint v0.7) without its signature, every number as a hex string (JSON-safe). */
export interface SerializedUserOperation {
  sender: `0x${string}`;
  nonce: `0x${string}`;
  callData: `0x${string}`;
  callGasLimit: `0x${string}`;
  verificationGasLimit: `0x${string}`;
  preVerificationGas: `0x${string}`;
  maxFeePerGas: `0x${string}`;
  maxPriorityFeePerGas: `0x${string}`;
  factory?: `0x${string}`;
  factoryData?: `0x${string}`;
  paymaster?: `0x${string}`;
  paymasterVerificationGasLimit?: `0x${string}`;
  paymasterPostOpGasLimit?: `0x${string}`;
  paymasterData?: `0x${string}`;
}

/** Serialize an operation for a request (the signature is not included). */
export function serializeUserOperation(op: UserOperation<'0.7'>): SerializedUserOperation {
  const out: SerializedUserOperation = {
    sender: getAddress(op.sender),
    nonce: numberToHex(op.nonce),
    callData: op.callData,
    callGasLimit: numberToHex(op.callGasLimit),
    verificationGasLimit: numberToHex(op.verificationGasLimit),
    preVerificationGas: numberToHex(op.preVerificationGas),
    maxFeePerGas: numberToHex(op.maxFeePerGas),
    maxPriorityFeePerGas: numberToHex(op.maxPriorityFeePerGas),
  };
  if (op.factory) { out.factory = op.factory; out.factoryData = op.factoryData ?? '0x'; }
  if (op.paymaster && getAddress(op.paymaster) !== zeroAddress) {
    out.paymaster = getAddress(op.paymaster);
    out.paymasterVerificationGasLimit = numberToHex(op.paymasterVerificationGasLimit ?? 0n);
    out.paymasterPostOpGasLimit = numberToHex(op.paymasterPostOpGasLimit ?? 0n);
    out.paymasterData = op.paymasterData ?? '0x';
  }
  return out;
}

/** Rebuild an operation from its serialized form (signature `0x`).
 *  @throws AzethError INVALID_INPUT for a malformed field */
export function deserializeUserOperation(s: SerializedUserOperation): UserOperation<'0.7'> {
  const hex = (v: unknown, field: string): `0x${string}` => {
    if (typeof v !== 'string' || !/^0x[0-9a-fA-F]*$/.test(v)) throw new AzethError(`Malformed operation field ${field}`, 'INVALID_INPUT', { field });
    return v as `0x${string}`;
  };
  const num = (v: unknown, field: string): bigint => BigInt(hex(v, field) === '0x' ? '0x0' : hex(v, field));
  const op: UserOperation<'0.7'> = {
    sender: getAddress(hex(s.sender, 'sender')),
    nonce: num(s.nonce, 'nonce'),
    callData: hex(s.callData, 'callData'),
    callGasLimit: num(s.callGasLimit, 'callGasLimit'),
    verificationGasLimit: num(s.verificationGasLimit, 'verificationGasLimit'),
    preVerificationGas: num(s.preVerificationGas, 'preVerificationGas'),
    maxFeePerGas: num(s.maxFeePerGas, 'maxFeePerGas'),
    maxPriorityFeePerGas: num(s.maxPriorityFeePerGas, 'maxPriorityFeePerGas'),
    signature: '0x',
  };
  if (s.factory) { op.factory = getAddress(hex(s.factory, 'factory')); op.factoryData = hex(s.factoryData ?? '0x', 'factoryData'); }
  if (s.paymaster) {
    op.paymaster = getAddress(hex(s.paymaster, 'paymaster'));
    op.paymasterVerificationGasLimit = num(s.paymasterVerificationGasLimit ?? '0x0', 'paymasterVerificationGasLimit');
    op.paymasterPostOpGasLimit = num(s.paymasterPostOpGasLimit ?? '0x0', 'paymasterPostOpGasLimit');
    op.paymasterData = hex(s.paymasterData ?? '0x', 'paymasterData');
  }
  return op;
}

/** What an operation does, decoded from its callData (never from the requester's description). */
export interface DecodedOperationAction {
  kind: 'native_transfer' | 'token_transfer' | 'whitelist_add' | 'whitelist_remove' | 'guardian_module_call' | 'other';
  /** Contract or address the account calls. */
  target: `0x${string}`;
  /** Recipient of a transfer. */
  recipient?: `0x${string}`;
  /** Token of a token transfer, or the whitelisted address of a whitelist change. */
  token?: `0x${string}`;
  /** Amount in base units (wei for the native currency). */
  amount?: bigint;
  /** Amount with decimals and symbol, when the token is known (e.g. "0.7 USDC"). */
  amountFormatted?: string;
  /** 4-byte selector of the inner call (absent for a plain native transfer). */
  selector?: `0x${string}`;
}

const SET_TOKEN_WHITELIST_SEL = toFunctionSelector('setTokenWhitelist(address,bool)');
const SET_PROTOCOL_WHITELIST_SEL = toFunctionSelector('setProtocolWhitelist(address,bool)');

/** Decode the single call of an operation into a plain action. */
export function decodeOperationAction(
  call: { to: `0x${string}`; value: bigint; data: `0x${string}` },
  context: { guardianModule?: `0x${string}`; tokens?: { address: `0x${string}`; symbol: string; decimals: number }[] },
): DecodedOperationAction {
  const target = getAddress(call.to);
  if (call.data === '0x' || call.data.length < 10) {
    return { kind: 'native_transfer', target, recipient: target, amount: call.value, amountFormatted: `${formatUnits(call.value, 18)} (native)` };
  }
  const selector = call.data.slice(0, 10).toLowerCase() as `0x${string}`;
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
    if (decoded.functionName === 'transfer') {
      const [recipient, amount] = decoded.args as readonly [`0x${string}`, bigint];
      const known = context.tokens?.find((t) => getAddress(t.address) === target);
      return {
        kind: 'token_transfer', target, token: target, recipient: getAddress(recipient), amount, selector,
        ...(known ? { amountFormatted: `${formatUnits(amount, known.decimals)} ${known.symbol}` } : {}),
      };
    }
  } catch { /* not an ERC-20 call */ }
  if (context.guardianModule && target === getAddress(context.guardianModule)) {
    if (selector === SET_TOKEN_WHITELIST_SEL || selector === SET_PROTOCOL_WHITELIST_SEL) {
      const d = decodeFunctionData({ abi: GuardianModuleAbi, data: call.data });
      const [addr, allowed] = d.args as readonly [`0x${string}`, boolean];
      return { kind: allowed ? 'whitelist_add' : 'whitelist_remove', target, token: getAddress(addr), selector };
    }
    return { kind: 'guardian_module_call', target, selector };
  }
  return { kind: 'other', target, selector, ...(call.value > 0n ? { amount: call.value } : {}) };
}

/** The guardian's check of a request, done BEFORE it signs anything. */
export interface GuardianRequestReview {
  requestId: string;
  account: `0x${string}`;
  chainId: number;
  /** The hash the guardian would sign, recomputed from the operation. */
  userOpHash: `0x${string}`;
  /** True only when every check passed: only then may the guardian sign. */
  verified: boolean;
  /** Why it is not verified (empty when verified). */
  problems: string[];
  /** Unix seconds after which the operation is no longer valid (from its signed window). */
  validUntil?: bigint;
  action?: DecodedOperationAction;
  /** Dollar value of the action as the GuardianModule prices it now (18 decimals). */
  usdValue?: bigint;
  /** The account's owner and guardian as read on-chain. */
  owner?: `0x${string}`;
  guardian?: `0x${string}`;
}

/** Check a request as the guardian: the operation's hash is recomputed from the operation itself (it must equal
 *  the hash to be signed), the call is decoded (recipient, amount, token), the operation must be from the named
 *  account and chain and still valid, the signer must be the account's guardian on-chain and must not be its
 *  owner. Reads the chain; signs nothing. */
export async function reviewGuardianRequest(
  publicClient: PublicClient<Transport, Chain>,
  guardianModule: `0x${string}`,
  request: GuardianApprovalRequest,
  signer: `0x${string}`,
  tokens?: { address: `0x${string}`; symbol: string; decimals: number }[],
): Promise<GuardianRequestReview> {
  const problems: string[] = [];
  const review: GuardianRequestReview = {
    requestId: request.requestId, account: request.account, chainId: request.chainId, userOpHash: request.userOpHash,
    verified: false, problems,
  };
  if (!request.userOperation) {
    problems.push('The request does not carry the operation (protocol 1.0): what would be signed cannot be checked. Ask the owner to update and resend.');
    return review;
  }
  if (publicClient.chain?.id !== request.chainId) {
    problems.push(`The request is for chain ${request.chainId}; this tool is connected to chain ${publicClient.chain?.id ?? 'unknown'}. Use the request's chain.`);
    return review;
  }
  let op: UserOperation<'0.7'>;
  try {
    op = deserializeUserOperation(request.userOperation);
  } catch {
    problems.push('The operation in the request is malformed.');
    return review;
  }
  const hash = getUserOperationHash({ chainId: request.chainId, entryPointAddress: entryPoint07Address, entryPointVersion: '0.7', userOperation: op });
  review.userOpHash = hash;
  if (hash.toLowerCase() !== request.userOpHash.toLowerCase()) problems.push('The hash in the request does not match the operation it carries.');
  if (request.entryPoint && getAddress(request.entryPoint) !== getAddress(entryPoint07Address)) problems.push('Unexpected EntryPoint.');
  if (!/^0x[0-9a-fA-F]{40}$/.test(request.account) || getAddress(op.sender) !== getAddress(request.account)) {
    problems.push('The operation is not from the account named in the request.');
  }
  const decoded = decodeOperationCall(op.callData);
  if (!decoded) {
    problems.push('The operation call cannot be decoded (not a single call of an Azeth account).');
    return review;
  }
  review.validUntil = decoded.validUntil;
  review.action = decodeOperationAction(decoded.call, { guardianModule, tokens });
  const [rails, owner, now] = await Promise.all([
    publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getGuardrails', args: [op.sender] }) as Promise<{ guardian: `0x${string}` }>,
    publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getOwner', args: [op.sender] }) as Promise<`0x${string}`>,
    chainTimeSeconds(publicClient),
  ]);
  review.guardian = getAddress(rails.guardian);
  review.owner = getAddress(owner);
  if (now >= decoded.validUntil) problems.push(`The operation expired at ${new Date(Number(decoded.validUntil) * 1000).toISOString()}.`);
  if (review.guardian !== getAddress(signer)) problems.push(`This key (${getAddress(signer)}) is not the guardian of ${op.sender} (guardian: ${review.guardian}).`);
  if (review.owner === getAddress(signer)) problems.push('This key is the owner key of the account: a co-signature by the owner adds no protection.');
  const a = review.action;
  if (a.kind === 'native_transfer' || a.kind === 'token_transfer') {
    try {
      const [, details] = await publicClient.readContract({
        address: guardianModule, abi: GuardianModuleAbi, functionName: 'checkOperation',
        args: [op.sender, a.target, a.amount ?? 0n, a.kind === 'token_transfer' ? a.target : zeroAddress],
      }) as readonly [number, { usdValue: bigint }];
      review.usdValue = details.usdValue;
    } catch { /* no price: shown without a dollar value */ }
  } else if (a.kind === 'whitelist_add' || a.kind === 'whitelist_remove') {
    review.usdValue = 0n;
  }
  review.verified = problems.length === 0;
  return review;
}

/** Sign a verified request as the guardian: EIP-191 signature of the recomputed userOpHash (the guardian part of the
 *  co-signed form). Refuses anything that is not verified.
 *  @throws AzethError UNAUTHORIZED when the review is not verified */
export async function signGuardianApproval(
  review: GuardianRequestReview,
  guardian: { address: `0x${string}`; signMessage: (args: { message: { raw: `0x${string}` } }) => Promise<`0x${string}`> },
): Promise<`0x${string}`> {
  if (!review.verified) {
    throw new AzethError(`Refusing to sign: ${review.problems.join(' ') || 'the request was not verified.'}`, 'UNAUTHORIZED', { requestId: review.requestId });
  }
  return guardian.signMessage({ message: { raw: review.userOpHash } });
}

/** Owner-side record of a request, persisted until it is completed (it survives process restarts). */
export interface GuardianRequestRecord {
  requestId: string;
  chainId: number;
  account: `0x${string}`;
  guardian: `0x${string}`;
  userOperation: SerializedUserOperation;
  userOpHash: `0x${string}`;
  /** The owner's part of the co-signed form (65 bytes, over the co-signed digest). Useless without the guardian's. */
  ownerSignature: `0x${string}`;
  operation: GuardianApprovalRequest['operation'];
  reason: string;
  /** Native value of the call (decimal string), for the pre-flight's balance check. */
  callValue: string;
  createdAt: number;
  /** Unix ms after which the request is void (before the operation's window closes). */
  expiresAt: number;
  status: 'waiting' | 'submitted' | 'rejected' | 'expired';
  txHash?: `0x${string}`;
  rejectionReason?: string;
}

/** Storage of the owner's pending requests. */
export interface GuardianRequestStore {
  load(requestId: string): Promise<GuardianRequestRecord | undefined>;
  save(record: GuardianRequestRecord): Promise<void>;
}

/** In-memory store (one process). */
export class MemoryGuardianRequestStore implements GuardianRequestStore {
  private readonly records = new Map<string, GuardianRequestRecord>();
  async load(requestId: string): Promise<GuardianRequestRecord | undefined> {
    const r = this.records.get(requestId);
    return r ? { ...r } : undefined;
  }
  async save(record: GuardianRequestRecord): Promise<void> {
    this.records.set(record.requestId, { ...record });
  }
}

/** File store: one JSON file per request in `dir` (created with mode 0700, files 0600). */
export class FileGuardianRequestStore implements GuardianRequestStore {
  constructor(private readonly dir: string) {}
  private file(requestId: string): string {
    if (!/^[0-9a-zA-Z-]{8,64}$/.test(requestId)) throw new AzethError('Malformed request id', 'INVALID_INPUT', { requestId });
    return join(this.dir, `${requestId}.json`);
  }
  async load(requestId: string): Promise<GuardianRequestRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.file(requestId), 'utf8')) as GuardianRequestRecord;
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'ENOENT') return undefined;
      if (err instanceof AzethError) throw err;
      throw new AzethError('Guardian request file is unreadable', 'INTERNAL_ERROR', { requestId });
    }
  }
  async save(record: GuardianRequestRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(record.requestId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    await rename(tmp, target);
  }
}

/** Margin between the end of a request and the end of its operation's signed window. */
export const GUARDIAN_REQUEST_EXPIRY_MARGIN_SECONDS = 120n;
/** Signed window of an operation that waits for the guardian (the contract allows at most 30 minutes). */
export const GUARDIAN_REQUEST_VALIDITY_SECONDS = 1500n;

/** Build the request message for a prepared, owner-signed operation. */
export function buildGuardianRequest(record: GuardianRequestRecord, limits: GuardianApprovalRequest['limits']): GuardianApprovalRequest {
  return {
    type: 'azeth:guardian_request',
    version: '1.1',
    requestId: record.requestId,
    chainId: record.chainId,
    account: record.account,
    userOpHash: record.userOpHash,
    entryPoint: entryPoint07Address,
    userOperation: record.userOperation,
    operation: record.operation,
    reason: record.reason,
    limits,
    expiresAt: new Date(record.expiresAt).toISOString(),
  };
}

/** Verify a guardian's response signature against the hash and the expected guardian (never trust the message).
 *  @returns true when `signature` is the guardian's EIP-191 signature of `userOpHash` */
export async function isGuardianSignature(userOpHash: `0x${string}`, signature: `0x${string}`, guardian: `0x${string}`): Promise<boolean> {
  try {
    const recovered = await recoverMessageAddress({ message: { raw: userOpHash }, signature });
    return getAddress(recovered) === getAddress(guardian);
  } catch {
    return false;
  }
}

/** Result of asking the guardian to co-sign one operation: nothing is sent until the guardian has signed. */
export interface GuardianCosignRequest {
  status: 'waiting';
  requestId: string;
  account: `0x${string}`;
  guardian: `0x${string}`;
  userOpHash: `0x${string}`;
  /** ISO time after which the request is void (the operation's signed window closes shortly after). */
  expiresAt: string;
  operation: GuardianApprovalRequest['operation'];
}

/** State of a request when the owner completes it. */
export type GuardianCosignCompletion =
  | { status: 'submitted'; requestId: string; account: `0x${string}`; txHash: `0x${string}`; operation: GuardianApprovalRequest['operation'] }
  | { status: 'waiting'; requestId: string; account: `0x${string}`; guardian: `0x${string}`; expiresAt: string; operation: GuardianApprovalRequest['operation'] }
  | { status: 'rejected'; requestId: string; account: `0x${string}`; reason?: string; operation: GuardianApprovalRequest['operation'] }
  | { status: 'expired'; requestId: string; account: `0x${string}`; reason: string; operation: GuardianApprovalRequest['operation'] };

/** A request found in the guardian's inbox, with the guardian's own check of it. */
export interface InboxGuardianRequest {
  request: GuardianApprovalRequest;
  /** Address the request came from (the conversation peer). */
  from: `0x${string}` | string;
  review: GuardianRequestReview;
  /** Set when this guardian already answered the request in the same conversation. */
  answered?: 'approved' | 'rejected';
}
