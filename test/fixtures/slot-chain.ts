import { vi } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { PaymentSlotManager } from '../../src/payments/slots.js';
import { MemorySlotStore, type SlotStore } from '../../src/payments/slot-store.js';

// A mock chain for PaymentSlotManager: GuardianModule reads, USDC authorizationState, and reservation/release
// operations that emit the real PaymentSlotsReserved event.
export const OWNER = privateKeyToAccount('0x00000000000000000000000000000000000000000000000000000000000a11ce');
export const ACCOUNT = getAddress('0x8c5715daa0e9f0917dbe6a563c426f6c7da51dd6');
export const GM = getAddress('0x62e044a9449eeda268eb7976df306ec97987da82');
export const USDC = getAddress('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
export const SELLER = getAddress('0x00000000000000000000000000000000005e11e2');
export const SELLER2 = getAddress('0x00000000000000000000000000000000005e11e3');
export const WAD = 10n ** 18n;
export const DOMAIN = { name: 'USDC', version: '2' };

export interface ChainState {
  now: bigint;
  lastBatchId: bigint;
  voidedThrough: bigint;
  spentUSD: bigint;
  maxTxUSD: bigint;
  dailyUSD: bigint;
  used: Set<string>;
  batches: Map<bigint, { count: number; released: number; expiry: bigint }>;
}

export function setupSlotChain(store: SlotStore = new MemorySlotStore(), overrides: Partial<ChainState> = {}) {
  const chain: ChainState = {
    now: 1_800_000_000n, lastBatchId: 0n, voidedThrough: 0n, spentUSD: 0n,
    maxTxUSD: 10n * WAD, dailyUSD: 100n * WAD, used: new Set(), batches: new Map(), ...overrides,
  };
  const receipts = new Map<Hex, unknown>();
  const sent: { to: string; data: Hex }[] = [];

  const publicClient = {
    chain: { id: 84532 },
    getBlock: vi.fn(async () => ({ timestamp: chain.now })),
    readContract: vi.fn(async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      switch (functionName) {
        case 'getPaymentSlotsVoidedThrough': return chain.voidedThrough;
        case 'getGuardrails': return { maxTxAmountUSD: chain.maxTxUSD, dailySpendLimitUSD: chain.dailyUSD };
        case 'getDailySpentUSD': return chain.spentUSD;
        case 'authorizationState': return chain.used.has(String(args[1]));
        case 'getPaymentBatch': {
          const b = chain.batches.get(args[1] as bigint)!;
          return { released: b.released, count: b.count };
        }
        default: throw new Error(`unexpected read ${functionName}`);
      }
    }),
    getTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) => receipts.get(hash)),
  };

  const sendOperation = vi.fn(async (call: { to: `0x${string}`; data?: Hex }) => {
    sent.push({ to: call.to, data: call.data! });
    const decoded = decodeFunctionData({ abi: GuardianModuleAbi, data: call.data! });
    const hash = keccak256(toHex(`tx-${sent.length}`));
    if (decoded.functionName === 'reservePaymentSlots') {
      const [token, maxValue, count, lifetime, payee, signer] = decoded.args as readonly [string, bigint, number, number, string, string];
      const batchId = ++chain.lastBatchId;
      const expiry = chain.now + BigInt(lifetime);
      chain.batches.set(batchId, { count, released: 0, expiry });
      chain.spentUSD += maxValue * BigInt(count) * 10n ** 12n;
      const topics = encodeEventTopics({ abi: GuardianModuleAbi, eventName: 'PaymentSlotsReserved', args: { account: ACCOUNT, batchId, token: token as `0x${string}` } });
      const data = encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
        [BigInt(count), maxValue, expiry, payee as `0x${string}`, signer as `0x${string}`, maxValue * BigInt(count) * 10n ** 12n],
      );
      receipts.set(hash, { logs: [{ address: GM, topics, data }] });
    } else if (decoded.functionName === 'releasePaymentSlots') {
      const [, batchId, max] = decoded.args as readonly [string, bigint, bigint];
      const b = chain.batches.get(batchId)!;
      b.released = Math.min(b.count, b.released + Number(max));
      receipts.set(hash, { logs: [] });
    }
    return hash;
  });

  const walletClient = {
    account: OWNER,
    signTypedData: vi.fn((args: Parameters<typeof OWNER.signTypedData>[0]) => OWNER.signTypedData(args)),
  };
  const events: unknown[] = [];
  const manager = new PaymentSlotManager({
    publicClient: publicClient as never, walletClient: walletClient as never, account: ACCOUNT, guardianModule: GM,
    store, sendOperation, onEvent: (e) => { events.push(e); },
  });
  return { manager, chain, sent, sendOperation, walletClient, publicClient, events };
}

