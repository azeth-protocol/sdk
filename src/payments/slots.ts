import {
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  type Account,
  concat,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  toHex,
  zeroAddress,
} from 'viem';
import { AzethError } from '@azeth/common';
import { AzethOracleAbi, GuardianModuleAbi } from '@azeth/common/abis';
import { chainTimeSeconds, type OperationCall } from '../utils/operation.js';
import type { SlotStore, SlotState, SlotBatchRecord, SlotPurchaseRecord } from './slot-store.js';

// ──────────────────────────────────────────────
// Reserved x402 payment slots: batches of pre-counted transfer authorisations for standard x402 "exact" sellers
// ──────────────────────────────────────────────

/** Length of a slot signature: 65-byte signer signature ‖ abi.encode(batchId, index, to, value, validAfter, validBefore). */
export const SLOT_SIGNATURE_LENGTH = 257;

/** First batch size; doubles when a batch is used up within its lifetime (capped by the room rule and 1024). */
export const SLOT_INITIAL_COUNT = 5;
/** Contract maximum slots per batch. */
export const SLOT_MAX_COUNT = 1024;
/** Batch lifetime in seconds (the contract maximum, 1 hour). */
export const SLOT_LIFETIME_SECONDS = 3600;
/** A batch is used only while `expiry − 30 ≥ now + 30`, and `validBefore ≤ expiry − 30`. */
export const SLOT_EXPIRY_MARGIN_SECONDS = 30;
/** `validAfter = now − 600` (same as the reference x402 client). */
export const SLOT_VALID_AFTER_SKEW_SECONDS = 600;
/** Slots checked per release call (contract maximum). */
export const SLOT_RELEASE_CHUNK = 128;

const SLOT_NONCE_DOMAIN = keccak256(toHex('azeth.x402.slot.v1'));

/** Nonce of slot `index` of batch `batchId` (mirrors X402SlotLib.slotNonce):
 *  `keccak256(abi.encode(keccak256("azeth.x402.slot.v1"), batchId, index))`. */
export function paymentSlotNonce(batchId: bigint, index: bigint): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }],
    [SLOT_NONCE_DOMAIN, batchId, index],
  ));
}

const TWA_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const authorizationStateAbi = parseAbi(['function authorizationState(address authorizer, bytes32 nonce) view returns (bool)']);

/** The EIP-3009 authorisation of one slot payment, as sent in the x402 payload (decimal strings). */
export interface SlotAuthorization {
  from: `0x${string}`;
  to: `0x${string}`;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
}

/** What the caller wants to pay with a slot. */
export interface SlotPaymentRequest {
  /** Identity of the purchase (same request = same key). A retry with the same key re-sends the same payload. */
  purchaseKey: Hex;
  /** EIP-3009 token (the x402 requirement's asset). */
  token: `0x${string}`;
  /** Seller (the requirement's payTo). */
  payTo: `0x${string}`;
  /** Amount in token base units (the requirement's amount). */
  amount: bigint;
  /** Caller's maximum for this payment; the SDK refuses to sign above it. */
  maxAmount: bigint;
  /** Seller's maxTimeoutSeconds (bounds validBefore). */
  maxTimeoutSeconds: number;
  /** EIP-712 domain of the token (requirement.extra). */
  domain: { name: string; version: string };
  /** Bind a NEW batch to this payee (default true). Unbound batches let any payee be paid with the slots. */
  bindToPayee?: boolean;
}

/** A signed slot payment, ready for the x402 payload. */
export interface SlotPayment {
  authorization: SlotAuthorization;
  /** 257 bytes: signerSig ‖ abi.encode(batchId, index, to, value, validAfter, validBefore). */
  signature: Hex;
  batchId: bigint;
  index: bigint;
  /** True when the same payload was re-sent for a retry of the same purchase. */
  reused: boolean;
  /** Set when this call reserved a new batch first (the reservation UserOp's tx hash). */
  reservationTxHash?: Hash;
  /** Set when expired batches were released first to make room for the new reservation (one tx hash per
   *  release operation). The release frees the unused slots' amount in the 24-hour window. */
  releaseTxHashes?: Hash[];
}

/** Events reported to the caller. */
export type SlotEvent =
  | { type: 'reserved'; account: `0x${string}`; token: `0x${string}`; batchId: bigint; count: number; maxValue: bigint;
    expiry: number; payee: `0x${string}` | null; txHash: Hash }
  | { type: 'signed'; account: `0x${string}`; batchId: bigint; index: bigint; payTo: `0x${string}`; amount: bigint; reused: boolean }
  | { type: 'settled'; account: `0x${string}`; batchId: bigint; index: bigint; txHash?: Hash }
  | { type: 'released'; account: `0x${string}`; batchId: bigint; txHash: Hash };

/** Dependencies of {@link PaymentSlotManager}. */
export interface PaymentSlotManagerConfig {
  publicClient: PublicClient<Transport, Chain>;
  /** Owner wallet: the batch signer (batches are reserved with signer = owner). */
  walletClient: WalletClient<Transport, Chain, Account>;
  /** The smart account that pays. */
  account: `0x${string}`;
  guardianModule: `0x${string}`;
  /** Oracle, for the dollar value of a slot (optional; a $1 token is assumed without it). */
  priceOracle?: `0x${string}`;
  /** Persisted allocation per account, chain and token. */
  store: SlotStore;
  /** Sends one call from the account as a UserOperation (pre-flighted); returns the tx hash. */
  sendOperation: (call: OperationCall) => Promise<Hash>;
  /** Optional event sink. */
  onEvent?: (event: SlotEvent) => void | Promise<void>;
}

/** Keys the persisted state by chain, account and token. */
export function slotStateKey(chainId: number, account: `0x${string}`, token: `0x${string}`): string {
  return `${chainId}-${account.toLowerCase()}-${token.toLowerCase()}`;
}

function emptyState(): SlotState {
  return { version: 1, nextCount: SLOT_INITIAL_COUNT, batches: [], purchases: {} };
}

/** Slot manager for one smart account: reserves batches, allocates slots (never the same index twice),
 *  signs slot payments, applies the retry rule and releases unused slots after expiry.
 *
 *  Rules (DECISION.md §3.9): batches are bound to the payee by default; the SDK refuses to sign above the
 *  caller's maximum or the slot maximum; a retry of the same purchase re-sends the same payload; a second slot
 *  for the same purchase is used only after the first authorisation expired AND the token reports it unused. */
export class PaymentSlotManager {
  constructor(private readonly cfg: PaymentSlotManagerConfig) {}

  private get chainId(): number {
    const id = this.cfg.publicClient.chain?.id;
    if (!id) throw new AzethError('Public client must have a chain configured', 'NETWORK_ERROR');
    return id;
  }

  private async emit(event: SlotEvent): Promise<void> {
    try { await this.cfg.onEvent?.(event); } catch { /* listeners never break a payment */ }
  }

  /** Prepare (or re-send) the slot payment for one purchase. Persists the allocation before signing. */
  async prepare(req: SlotPaymentRequest): Promise<SlotPayment> {
    if (req.amount <= 0n) throw new AzethError('Payment amount must be positive', 'PAYMENT_FAILED', { field: 'amount' });
    if (req.amount > req.maxAmount) {
      throw new AzethError(
        `Refusing to sign: the seller asks ${req.amount} (token base units), above your maximum of ${req.maxAmount}.`,
        'BUDGET_EXCEEDED',
        { amount: req.amount.toString(), maxAmount: req.maxAmount.toString(), path: 'slot' },
      );
    }
    const token = getAddress(req.token);
    const payTo = getAddress(req.payTo);
    const key = slotStateKey(this.chainId, this.cfg.account, token);

    return this.cfg.store.withLock(key, async () => {
      const state = (await this.cfg.store.load(key)) ?? emptyState();
      const now = Number(await chainTimeSeconds(this.cfg.publicClient));

      // ── Retry rule ──
      const prior = state.purchases[req.purchaseKey];
      if (prior) {
        // The key covers the request and the seller's terms, so the same key means the same payment.
        if (prior.validBefore > now + SLOT_EXPIRY_MARGIN_SECONDS) {
          await this.emit({ type: 'signed', account: this.cfg.account, batchId: BigInt(prior.batchId), index: BigInt(prior.index), payTo, amount: req.amount, reused: true });
          return { authorization: prior.authorization, signature: prior.signature, batchId: BigInt(prior.batchId), index: BigInt(prior.index), reused: true };
        }
        if (prior.validBefore > now) {
          // Still redeemable for a few seconds: never sign a second slot while the first can settle.
          throw new AzethError(
            'The previous payment authorisation for this purchase expires in a few seconds and could still settle; '
            + 'retry after it expired. No second payment was signed.',
            'PAYMENT_FAILED',
            { path: 'slot', reason: 'PRIOR_AUTHORISATION_LIVE', batchId: prior.batchId, index: prior.index, validBefore: prior.validBefore },
          );
        }
        // Expired: a second slot only if the token reports the first authorisation unused.
        const used = await this.cfg.publicClient.readContract({
          address: token, abi: authorizationStateAbi, functionName: 'authorizationState', args: [this.cfg.account, prior.authorization.nonce],
        }) as boolean;
        delete state.purchases[req.purchaseKey];
        if (used) {
          await this.cfg.store.save(key, state);
          throw new AzethError(
            'This purchase was already paid with a reserved slot (the token reports the authorisation as used); '
            + 'no second payment was signed.',
            'PAYMENT_FAILED',
            { path: 'slot', reason: 'ALREADY_SETTLED', batchId: prior.batchId, index: prior.index },
          );
        }
      }

      // ── Choose or reserve a batch ──
      const voidedThrough = await this.readVoidedThrough();
      const bind = req.bindToPayee !== false;
      let batch = state.batches.find((b) => this.usable(b, token, payTo, req.amount, req.domain, voidedThrough, now, bind));
      let reservationTxHash: Hash | undefined;
      let releaseTxHashes: Hash[] = [];
      if (!batch) {
        const reserved = await this.reserve(state, key, token, payTo, req, now, bind);
        batch = reserved.batch;
        reservationTxHash = reserved.txHash;
        releaseTxHashes = reserved.releaseTxHashes;
      }

      // ── Allocate (write-ahead: the index is persisted before anything is signed). The signed authorisation is
      // recorded for this purchase BEFORE prepare() returns, i.e. before the request carrying it is sent: a crash
      // after sending can never lead to a fresh slot for the same purchase. (A crash between signing and recording
      // loses a slot that never left the process; it is released after expiry.) ──
      const index = batch.nextIndex;
      batch.nextIndex += 1;
      if (batch.nextIndex >= batch.count && batch.expiry > now) {
        state.nextCount = Math.min(batch.count * 2, SLOT_MAX_COUNT); // used up within its lifetime
      }
      await this.cfg.store.save(key, state);

      const batchId = BigInt(batch.batchId);
      const nonce = paymentSlotNonce(batchId, BigInt(index));
      const validAfter = BigInt(Math.max(0, now - SLOT_VALID_AFTER_SKEW_SECONDS));
      const validBefore = BigInt(Math.min(now + Math.max(1, req.maxTimeoutSeconds || 300), batch.expiry - SLOT_EXPIRY_MARGIN_SECONDS));
      if (validBefore <= BigInt(now)) {
        throw new AzethError('Payment slot batch is too close to expiry', 'PAYMENT_FAILED', { path: 'slot', batchId: batch.batchId });
      }

      const account = this.cfg.walletClient.account;
      const sig65 = await this.cfg.walletClient.signTypedData({
        account,
        domain: { name: req.domain.name, version: req.domain.version, chainId: this.chainId, verifyingContract: token },
        types: TWA_TYPES,
        primaryType: 'TransferWithAuthorization',
        message: { from: getAddress(this.cfg.account), to: payTo, value: req.amount, validAfter, validBefore, nonce },
      });
      const signature = concat([
        sig65,
        encodeAbiParameters(
          [{ type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
          [batchId, BigInt(index), payTo, req.amount, validAfter, validBefore],
        ),
      ]);
      if ((signature.length - 2) / 2 !== SLOT_SIGNATURE_LENGTH) {
        throw new AzethError('Malformed slot signature (expected 257 bytes)', 'INTERNAL_ERROR', { length: (signature.length - 2) / 2 });
      }

      const authorization: SlotAuthorization = {
        from: getAddress(this.cfg.account), to: payTo, value: req.amount.toString(),
        validAfter: validAfter.toString(), validBefore: validBefore.toString(), nonce,
      };
      const record: SlotPurchaseRecord = {
        batchId: batch.batchId, index, authorization, signature, validBefore: Number(validBefore), createdAt: now,
      };
      state.purchases[req.purchaseKey] = record;
      await this.cfg.store.save(key, state);
      await this.emit({ type: 'signed', account: this.cfg.account, batchId, index: BigInt(index), payTo, amount: req.amount, reused: false });
      return {
        authorization, signature, batchId, index: BigInt(index), reused: false,
        ...(reservationTxHash ? { reservationTxHash } : {}),
        ...(releaseTxHashes.length > 0 ? { releaseTxHashes } : {}),
      };
    });
  }

  /** The seller accepted the payment: the purchase is complete (a new identical request is a new purchase). */
  async settled(token: `0x${string}`, purchaseKey: Hex, txHash?: Hash): Promise<void> {
    const key = slotStateKey(this.chainId, this.cfg.account, getAddress(token));
    await this.cfg.store.withLock(key, async () => {
      const state = await this.cfg.store.load(key);
      const rec = state?.purchases[purchaseKey];
      if (!state || !rec) return;
      delete state.purchases[purchaseKey];
      await this.cfg.store.save(key, state);
      await this.emit({ type: 'settled', account: this.cfg.account, batchId: BigInt(rec.batchId), index: BigInt(rec.index), ...(txHash ? { txHash } : {}) });
    });
  }

  /** Release the unused slots of every expired batch of this token (one UserOperation per 128 slots;
   *  `releasePaymentSlots` is permissionless, sent here as a $0 management call from the account).
   *  @returns the transaction hashes of the release operations */
  async releaseExpired(token: `0x${string}`): Promise<Hash[]> {
    const t = getAddress(token);
    const key = slotStateKey(this.chainId, this.cfg.account, t);
    return this.cfg.store.withLock(key, async () => {
      const state = await this.cfg.store.load(key);
      if (!state) return [];
      return this.releaseExpiredLocked(state, key);
    });
  }

  // ── internals ──

  private usable(
    b: SlotBatchRecord, token: `0x${string}`, payTo: `0x${string}`, amount: bigint,
    domain: { name: string; version: string }, voidedThrough: bigint, now: number, bind: boolean,
  ): boolean {
    if (getAddress(b.token) !== token) return false;
    if (BigInt(b.batchId) <= voidedThrough) return false;
    if (b.nextIndex >= b.count) return false;
    if (BigInt(b.maxValue) < amount) return false;
    if (b.expiry - SLOT_EXPIRY_MARGIN_SECONDS < now + SLOT_EXPIRY_MARGIN_SECONDS) return false;
    if (b.domainName !== domain.name || b.domainVersion !== domain.version) return false;
    // An existing unbound batch (explicit opt-in earlier) can pay anyone; a bound one only its payee.
    // `bind` only decides how a NEW batch is reserved.
    void bind;
    if (b.payee === null) return true;
    return getAddress(b.payee) === payTo;
  }

  private async readVoidedThrough(): Promise<bigint> {
    return await this.cfg.publicClient.readContract({
      address: this.cfg.guardianModule, abi: GuardianModuleAbi,
      functionName: 'getPaymentSlotsVoidedThrough', args: [this.cfg.account],
    }) as bigint;
  }

  private async slotUSD(token: `0x${string}`, maxValue: bigint): Promise<bigint> {
    if (this.cfg.priceOracle) {
      try {
        return await this.cfg.publicClient.readContract({
          address: this.cfg.priceOracle, abi: AzethOracleAbi, functionName: 'normalizeToUSD', args: [token, maxValue],
        }) as bigint;
      } catch { /* fall through to the $1 assumption */ }
    }
    return maxValue * 10n ** 12n; // 6-decimal dollar token
  }

  private async reserve(
    state: SlotState, key: string, token: `0x${string}`, payTo: `0x${string}`, req: SlotPaymentRequest, now: number, bind: boolean,
  ): Promise<{ batch: SlotBatchRecord; txHash: Hash; releaseTxHashes: Hash[] }> {
    const rails = await this.cfg.publicClient.readContract({
      address: this.cfg.guardianModule, abi: GuardianModuleAbi, functionName: 'getGuardrails', args: [this.cfg.account],
    }) as { maxTxAmountUSD: bigint; dailySpendLimitUSD: bigint };

    // maxValue = min(per-tx cap in token units, caller's maximum); the request must fit under it.
    const oneToken = await this.slotUSD(token, 1_000_000n);
    const capTokens = oneToken > 0n ? (rails.maxTxAmountUSD * 1_000_000n) / oneToken : 0n;
    const maxValue = capTokens < req.maxAmount ? capTokens : req.maxAmount;
    if (req.amount > maxValue) {
      throw new AzethError(
        `Refusing to sign: ${req.amount} (token base units) is above the account's per-transaction limit for one payment slot.`,
        'BUDGET_EXCEEDED',
        { amount: req.amount.toString(), slotMaximum: maxValue.toString(), path: 'slot' },
      );
    }
    const maxValue96 = maxValue > (1n << 96n) - 1n ? (1n << 96n) - 1n : maxValue;
    const slotUSD = await this.slotUSD(token, maxValue96);

    let room = await this.room(rails.dailySpendLimitUSD);
    let releaseTxHashes: Hash[] = [];
    if (room < slotUSD) {
      // Not enough room: release the unused slots of expired batches first (reported in the result)
      releaseTxHashes = await this.releaseExpiredLocked(state, key);
      room = await this.room(rails.dailySpendLimitUSD);
    }
    if (slotUSD === 0n || room < slotUSD) {
      throw new AzethError(
        'Not enough room left in the spending limit for the last 24 hours to reserve a payment slot. Nothing was sent.',
        'BUDGET_EXCEEDED',
        { path: 'slot', reason: 'SLOT_ROOM', roomUSD: room.toString(), slotUSD: slotUSD.toString() },
      );
    }
    const byRoom = Number((room / 4n) / slotUSD);
    const fitting = Number(room / slotUSD);
    let count = Math.min(state.nextCount, byRoom, SLOT_MAX_COUNT);
    if (count < 1) count = 1;
    if (count > fitting) count = fitting;

    const payee = bind ? payTo : zeroAddress;
    const call: OperationCall = {
      to: this.cfg.guardianModule,
      value: 0n,
      data: encodeFunctionData({
        abi: GuardianModuleAbi,
        functionName: 'reservePaymentSlots',
        args: [token, maxValue96, count, SLOT_LIFETIME_SECONDS, payee, zeroAddress, req.domain.name, req.domain.version],
      }),
    };
    const txHash = await this.cfg.sendOperation(call);
    const receipt = await this.cfg.publicClient.getTransactionReceipt({ hash: txHash });
    let batchId: bigint | undefined;
    let expiry: bigint | undefined;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== this.cfg.guardianModule.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: GuardianModuleAbi, data: log.data, topics: log.topics });
        if (ev.eventName === 'PaymentSlotsReserved' && getAddress(ev.args.account) === getAddress(this.cfg.account)) {
          batchId = ev.args.batchId;
          expiry = ev.args.expiry;
        }
      } catch { /* other event */ }
    }
    if (batchId === undefined || expiry === undefined) {
      throw new AzethError('Reservation was sent but no PaymentSlotsReserved event was found', 'CONTRACT_ERROR', { txHash });
    }
    const batch: SlotBatchRecord = {
      batchId: batchId.toString(), token, payee: bind ? payTo : null, maxValue: maxValue96.toString(), count,
      expiry: Number(expiry), nextIndex: 0, domainName: req.domain.name, domainVersion: req.domain.version,
      reservedAt: now, releasedThrough: 0,
    };
    state.batches.push(batch);
    await this.cfg.store.save(key, state);
    await this.emit({ type: 'reserved', account: this.cfg.account, token, batchId, count, maxValue: maxValue96, expiry: Number(expiry), payee: batch.payee, txHash });
    return { batch, txHash, releaseTxHashes };
  }

  private async room(dailyLimit: bigint): Promise<bigint> {
    const spent = await this.cfg.publicClient.readContract({
      address: this.cfg.guardianModule, abi: GuardianModuleAbi, functionName: 'getDailySpentUSD', args: [this.cfg.account],
    }) as bigint;
    return spent >= dailyLimit ? 0n : dailyLimit - spent;
  }

  private async releaseExpiredLocked(state: SlotState, key: string): Promise<Hash[]> {
    const now = Number(await chainTimeSeconds(this.cfg.publicClient));
    const hashes: Hash[] = [];
    for (const b of state.batches) {
      if (b.expiry > now || b.releasedThrough >= b.count) continue;
      const onChain = await this.cfg.publicClient.readContract({
        address: this.cfg.guardianModule, abi: GuardianModuleAbi, functionName: 'getPaymentBatch', args: [this.cfg.account, BigInt(b.batchId)],
      }) as { released: number; count: number };
      let released = Number(onChain.released);
      while (released < Number(onChain.count)) {
        const txHash = await this.cfg.sendOperation({
          to: this.cfg.guardianModule,
          value: 0n,
          data: encodeFunctionData({
            abi: GuardianModuleAbi, functionName: 'releasePaymentSlots',
            args: [this.cfg.account, BigInt(b.batchId), BigInt(SLOT_RELEASE_CHUNK)],
          }),
        });
        hashes.push(txHash);
        released = Math.min(Number(onChain.count), released + SLOT_RELEASE_CHUNK);
        await this.emit({ type: 'released', account: this.cfg.account, batchId: BigInt(b.batchId), txHash });
      }
      b.releasedThrough = b.count;
    }
    // Drop fully released batches and stale purchase records of expired batches
    state.batches = state.batches.filter((b) => !(b.expiry <= now && b.releasedThrough >= b.count));
    for (const [k, p] of Object.entries(state.purchases)) {
      if (p.validBefore <= now && !state.batches.some((b) => b.batchId === p.batchId)) delete state.purchases[k];
    }
    await this.cfg.store.save(key, state);
    return hashes;
  }
}
