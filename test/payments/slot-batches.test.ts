import { describe, it, expect, vi } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, type Hex } from 'viem';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { listPaymentBatches, releasePaymentBatches } from '../../src/payments/slot-batches.js';

const ACCOUNT = getAddress('0x40dca1225b8785cd0a5e6112c63e7c00e3872535');
const GM = getAddress('0x2500eedcb62768448b6a3a6421b83dd265b388b0');
const USDC = getAddress('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
const PAYEE = getAddress('0x209693bc6afc0c5328ba36faf03c514ef312287c');
const TX = ('0x' + 'cd'.repeat(32)) as Hex;
const NOW = 1_800_000_000n;

type Batch = { expiry: bigint; count: number; released: number; revoked?: boolean };

function ctx(batches: Record<number, Batch>, voidedThrough = 0n) {
  const last = BigInt(Math.max(0, ...Object.keys(batches).map(Number)));
  const sendOperation = vi.fn(async () => TX);
  const releasedTopics = (id: bigint) => encodeEventTopics({ abi: GuardianModuleAbi, eventName: 'PaymentSlotsReleased', args: { account: ACCOUNT, batchId: id } });
  const publicClient = {
    chain: { id: 84532 },
    getBlock: vi.fn(async () => ({ timestamp: NOW })),
    readContract: vi.fn(async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      if (functionName === 'getLastPaymentBatchId') return last;
      if (functionName === 'getPaymentSlotsVoidedThrough') return voidedThrough;
      if (functionName === 'getPaymentBatch') {
        const b = batches[Number(args[1] as bigint)]!;
        return { domainSeparator: '0x' + '00'.repeat(32), token: USDC, expiry: b.expiry, count: b.count, revoked: b.revoked ?? false, released: b.released, signer: ACCOUNT, maxValue: 1_000_000n, payee: PAYEE, slotUSD: 10n ** 18n };
      }
      throw new Error(functionName);
    }),
    getTransactionReceipt: vi.fn(async () => {
      const call = sendOperation.mock.calls.at(-1)![0] as { data: Hex };
      const id = decodeFunctionData({ abi: GuardianModuleAbi, data: call.data }).args![1] as bigint;
      return {
        logs: [{
          address: GM, topics: releasedTopics(id),
          data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [0n, 5n, 4n, 4n * 10n ** 18n]),
        }],
      };
    }),
  };
  return { sendOperation, publicClient, c: { publicClient: publicClient as never, guardianModule: GM, sendOperation } };
}

describe('listPaymentBatches', () => {
  it('reports live, void, releasable and released batches, newest first', async () => {
    const { publicClient } = ctx({
      1: { expiry: NOW - 10n, count: 5, released: 5 },
      2: { expiry: NOW - 10n, count: 5, released: 0 },
      3: { expiry: NOW + 600n, count: 5, released: 0 },
      4: { expiry: NOW + 900n, count: 10, released: 0 },
    }, 3n);
    const list = await listPaymentBatches(publicClient as never, GM, ACCOUNT);
    expect(list.batches.map((b) => [b.batchId, b.status])).toEqual([[4n, 'live'], [3n, 'void'], [2n, 'releasable'], [1n, 'released']]);
    expect(list.batches[0]).toMatchObject({ payee: PAYEE, token: USDC, count: 10 });
  });
});

describe('releasePaymentBatches', () => {
  it('a batch that has not expired is refused with its expiry — nothing sent', async () => {
    const { c, sendOperation } = ctx({ 1: { expiry: NOW + 1800n, count: 5, released: 0 } });
    const err = await releasePaymentBatches(c, ACCOUNT, { batchId: 1n }).catch((e: unknown) => e) as { code: string; message: string; details: Record<string, unknown> };
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.details.reason).toBe('PaymentSlotsNotExpired');
    expect(err.message).toContain(new Date(Number(NOW + 1800n) * 1000).toISOString());
    expect(err.message).toContain('in about 30 minutes');
    expect(err.message).toContain('Nothing was sent');
    expect(sendOperation).not.toHaveBeenCalled();
  });

  it('refuses an unknown and an already released batch', async () => {
    const { c } = ctx({ 1: { expiry: NOW - 1n, count: 5, released: 5 } });
    await expect(releasePaymentBatches(c, ACCOUNT, { batchId: 7n })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(releasePaymentBatches(c, ACCOUNT, { batchId: 1n })).rejects.toMatchObject({ details: { reason: 'PaymentSlotsAlreadyReleased' } });
  });

  it('releases every expired batch (releasePaymentSlots per 128 slots) and reports what was freed; lists live ones', async () => {
    const { c, sendOperation } = ctx({
      1: { expiry: NOW - 10n, count: 200, released: 0 },
      2: { expiry: NOW + 600n, count: 5, released: 0 },
    });
    const r = await releasePaymentBatches(c, ACCOUNT);
    expect(sendOperation).toHaveBeenCalledTimes(2);
    const d = decodeFunctionData({ abi: GuardianModuleAbi, data: (sendOperation.mock.calls[0]![0] as { data: Hex }).data });
    expect(d).toMatchObject({ functionName: 'releasePaymentSlots', args: [ACCOUNT, 1n, 128n] });
    expect(r.released).toEqual([{ batchId: 1n, txHashes: [TX, TX], unusedSlots: 8n, freedUSD: 8n * 10n ** 18n }]);
    expect(r.notExpired).toEqual([{ batchId: 2n, expiry: NOW + 600n, status: 'live' }]);
  });
});
