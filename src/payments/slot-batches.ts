import { type Chain, type Hash, type PublicClient, type Transport, decodeEventLog, encodeFunctionData, getAddress, zeroAddress } from 'viem';
import { AzethError } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { chainTimeSeconds } from '../utils/operation.js';
import type { AccountOperationContext } from '../account/limits.js';
import { SLOT_RELEASE_CHUNK } from './slots.js';

// ──────────────────────────────────────────────
// Reserved payment-slot batches as recorded on-chain: list them and release the unused slots of expired ones.
// ──────────────────────────────────────────────

/** One reserved batch as the GuardianModule records it. */
export interface PaymentBatchInfo {
  batchId: bigint;
  token: `0x${string}`;
  count: number;
  /** Maximum value of one slot (token base units). */
  maxValue: bigint;
  /** Unix seconds: slots can be spent before this time; the batch can be released from this time. */
  expiry: bigint;
  /** Slots already checked by a release (== count when fully released). */
  released: number;
  revoked: boolean;
  /** Voided by a tightening, an applied change, an emergency start or the guardian (slots no longer spendable). */
  voided: boolean;
  /** Only payee, or null for any payee. */
  payee: `0x${string}` | null;
  /**
   * - `live`: spendable until `expiry`;
   * - `void`: not spendable any more, not yet expired (releasable after `expiry`);
   * - `releasable`: expired with unchecked slots — release it to free the unused slots' room;
   * - `released`: every slot checked.
   */
  status: 'live' | 'void' | 'releasable' | 'released';
}

/** Result of {@link listPaymentBatches}. */
export interface PaymentBatchList {
  account: `0x${string}`;
  /** Last batch id issued (0 = never reserved). */
  lastBatchId: bigint;
  /** Batches with id <= this are void. */
  voidedThroughId: bigint;
  /** Chain time the statuses refer to (unix seconds). */
  now: bigint;
  /** The most recent batches, newest first. */
  batches: PaymentBatchInfo[];
}

/** List the most recent reserved batches of an account (newest first) with their status.
 *  @param options.limit - how many of the most recent batches to read (default 20, max 100) */
export async function listPaymentBatches(
  publicClient: PublicClient<Transport, Chain>,
  guardianModule: `0x${string}`,
  account: `0x${string}`,
  options?: { limit?: number },
): Promise<PaymentBatchList> {
  const limit = BigInt(Math.max(1, Math.min(100, options?.limit ?? 20)));
  const [lastBatchId, voidedThroughId, now] = await Promise.all([
    publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getLastPaymentBatchId', args: [account] }) as Promise<bigint>,
    publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getPaymentSlotsVoidedThrough', args: [account] }) as Promise<bigint>,
    chainTimeSeconds(publicClient),
  ]);
  const ids: bigint[] = [];
  for (let id = lastBatchId; id >= 1n && BigInt(ids.length) < limit; id--) ids.push(id);
  const raw = await Promise.all(ids.map((id) => publicClient.readContract({
    address: guardianModule, abi: GuardianModuleAbi, functionName: 'getPaymentBatch', args: [account, id],
  }) as Promise<{ token: `0x${string}`; expiry: number | bigint; count: number; revoked: boolean; released: number; maxValue: bigint; payee: `0x${string}` }>));
  const batches = raw.map((b, i): PaymentBatchInfo => {
    const batchId = ids[i]!;
    const expiry = BigInt(b.expiry);
    const count = Number(b.count);
    const released = Number(b.released);
    const voided = batchId <= voidedThroughId;
    const status: PaymentBatchInfo['status'] = released >= count ? 'released'
      : now >= expiry ? 'releasable'
        : voided || b.revoked ? 'void' : 'live';
    return {
      batchId, token: getAddress(b.token), count, maxValue: BigInt(b.maxValue), expiry, released, revoked: b.revoked, voided,
      payee: getAddress(b.payee) === zeroAddress ? null : getAddress(b.payee), status,
    };
  });
  return { account, lastBatchId, voidedThroughId, now, batches };
}

/** One released batch. */
export interface ReleasedBatch {
  batchId: bigint;
  /** One transaction per 128 slots. */
  txHashes: Hash[];
  /** Slots found unused at the token. */
  unusedSlots: bigint;
  /** 18-decimal USD taken off the 24-hour window (0 once the reservation's hour has left the window). */
  freedUSD: bigint;
}

/** Result of {@link releasePaymentBatches}. */
export interface ReleasePaymentBatchesResult {
  account: `0x${string}`;
  released: ReleasedBatch[];
  /** Batches that cannot be released yet (not expired), with their expiry. */
  notExpired: { batchId: bigint; expiry: bigint; status: 'live' | 'void' }[];
}

/** Release the unused slots of expired batches (`GuardianModule.releasePaymentSlots`, one UserOperation per 128
 *  slots). A batch can be released only at or after its expiry; used slots stay counted at their full maximum.
 *  @param options.batchId - release only this batch (refused with a clear error when it has not expired)
 *  @param options.limit - how many recent batches to consider (default 20)
 *  @throws AzethError INVALID_INPUT (nothing sent) for an unknown batch, a batch not yet expired or one already released */
export async function releasePaymentBatches(
  ctx: AccountOperationContext,
  account: `0x${string}`,
  options?: { batchId?: bigint; limit?: number },
): Promise<ReleasePaymentBatchesResult> {
  const list = await listPaymentBatches(ctx.publicClient, ctx.guardianModule, account, { limit: options?.limit });
  let targets = list.batches;
  if (options?.batchId !== undefined) {
    const id = options.batchId;
    if (id < 1n || id > list.lastBatchId) {
      throw new AzethError(`Batch #${id} does not exist for ${account} (last batch: #${list.lastBatchId}). Nothing was sent.`, 'INVALID_INPUT', { batchId: id.toString() });
    }
    let batch = list.batches.find((b) => b.batchId === id);
    if (!batch) {
      const one = await listPaymentBatches(ctx.publicClient, ctx.guardianModule, account, { limit: Number(list.lastBatchId - id + 1n) });
      batch = one.batches.find((b) => b.batchId === id);
    }
    if (!batch) throw new AzethError(`Batch #${id} could not be read. Nothing was sent.`, 'INVALID_INPUT', { batchId: id.toString() });
    if (batch.status === 'released') {
      throw new AzethError(`Batch #${id} was already released (every slot checked). Nothing was sent.`, 'INVALID_INPUT', { batchId: id.toString(), reason: 'PaymentSlotsAlreadyReleased' });
    }
    if (batch.status === 'live' || batch.status === 'void') {
      const minutes = (batch.expiry - list.now + 59n) / 60n;
      throw new AzethError(
        `Batch #${id} has not expired yet: it expires at ${new Date(Number(batch.expiry) * 1000).toISOString()} (in about ${minutes} minutes). `
        + 'Unused slots can be released only after expiry (the contract refuses earlier). '
        + (batch.status === 'live' ? 'Until then its unused slots can still be spent. ' : 'Its slots can no longer be spent. ')
        + 'Nothing was sent.',
        'INVALID_INPUT',
        { reason: 'PaymentSlotsNotExpired', batchId: id.toString(), expiry: batch.expiry.toString() },
      );
    }
    targets = [batch];
  }

  const released: ReleasedBatch[] = [];
  for (const b of targets) {
    if (b.status !== 'releasable') continue;
    const txHashes: Hash[] = [];
    let unusedSlots = 0n;
    let freedUSD = 0n;
    for (let done = b.released; done < b.count; done += SLOT_RELEASE_CHUNK) {
      const txHash = await ctx.sendOperation({
        to: ctx.guardianModule, value: 0n,
        data: encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'releasePaymentSlots', args: [account, b.batchId, BigInt(SLOT_RELEASE_CHUNK)] }),
      });
      txHashes.push(txHash);
      try {
        const receipt = await ctx.publicClient.getTransactionReceipt({ hash: txHash });
        for (const log of receipt.logs) {
          if (log.address.toLowerCase() !== ctx.guardianModule.toLowerCase()) continue;
          try {
            const ev = decodeEventLog({ abi: GuardianModuleAbi, data: log.data, topics: log.topics });
            if (ev.eventName === 'PaymentSlotsReleased' && ev.args.batchId === b.batchId) {
              unusedSlots += ev.args.unusedSlots;
              freedUSD += ev.args.freedUSD;
            }
          } catch { /* other event */ }
        }
      } catch { /* receipt read failed: the release itself succeeded */ }
    }
    released.push({ batchId: b.batchId, txHashes, unusedSlots, freedUSD });
  }
  return {
    account,
    released,
    notExpired: list.batches
      .filter((b) => b.status === 'live' || b.status === 'void')
      .map((b) => ({ batchId: b.batchId, expiry: b.expiry, status: b.status as 'live' | 'void' })),
  };
}
