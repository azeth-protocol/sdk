import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeAbiParameters, decodeFunctionData, encodeAbiParameters, getAddress, keccak256,
  recoverTypedDataAddress, toHex, type Hex,
} from 'viem';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { PaymentSlotManager, paymentSlotNonce, SLOT_SIGNATURE_LENGTH } from '../../src/payments/slots.js';
import { FileSlotStore } from '../../src/payments/slot-store.js';
import { OWNER, ACCOUNT, USDC, SELLER, SELLER2, WAD, DOMAIN, setupSlotChain as setup } from '../fixtures/slot-chain.js';

const req = (over: Partial<Parameters<PaymentSlotManager['prepare']>[0]> = {}) => ({
  purchaseKey: keccak256(toHex('purchase-1')), token: USDC, payTo: SELLER, amount: 10_000n, maxAmount: 1_000_000n,
  maxTimeoutSeconds: 300, domain: DOMAIN, ...over,
});

function reservationArgs(data: Hex) {
  return decodeFunctionData({ abi: GuardianModuleAbi, data }).args as readonly [string, bigint, number, number, string, string, string, string];
}

describe('paymentSlotNonce', () => {
  it('is keccak256(abi.encode(keccak256("azeth.x402.slot.v1"), batchId, index)) and differs per slot', () => {
    const expected = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }],
      [keccak256(toHex('azeth.x402.slot.v1')), 3n, 7n],
    ));
    expect(paymentSlotNonce(3n, 7n)).toBe(expected);
    expect(paymentSlotNonce(3n, 8n)).not.toBe(expected);
  });
});

describe('PaymentSlotManager.prepare', () => {
  it('reserves a payee-bound batch (count 5, 1 h, maxValue = min(per-tx cap, caller max)) and signs a 257-byte slot payment', async () => {
    const { manager, sent, chain } = setup();
    const p = await manager.prepare(req());

    expect(sent).toHaveLength(1);
    const [token, maxValue, count, lifetime, payee, signer, name, version] = reservationArgs(sent[0]!.data);
    expect([getAddress(token), maxValue, count, lifetime, getAddress(payee), signer, name, version])
      .toEqual([USDC, 1_000_000n, 5, 3600, SELLER, '0x0000000000000000000000000000000000000000', 'USDC', '2']);

    expect(p).toMatchObject({ batchId: 1n, index: 0n, reused: false });
    expect((p.signature.length - 2) / 2).toBe(SLOT_SIGNATURE_LENGTH);
    expect(p.authorization).toEqual({
      from: ACCOUNT, to: SELLER, value: '10000', validAfter: String(chain.now - 600n),
      validBefore: String(chain.now + 300n), nonce: paymentSlotNonce(1n, 0n),
    });
    // ownerSig over the standard TransferWithAuthorization, then the ABI-encoded fields
    const sig65 = p.signature.slice(0, 132) as Hex;
    const recovered = await recoverTypedDataAddress({
      domain: { ...DOMAIN, chainId: 84532, verifyingContract: USDC },
      types: { TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ] },
      primaryType: 'TransferWithAuthorization',
      message: { from: ACCOUNT, to: SELLER, value: 10_000n, validAfter: chain.now - 600n, validBefore: chain.now + 300n, nonce: paymentSlotNonce(1n, 0n) },
      signature: sig65,
    });
    expect(recovered).toBe(OWNER.address);
    const tail = decodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
      `0x${p.signature.slice(132)}`,
    );
    expect(tail).toEqual([1n, 0n, SELLER, 10_000n, chain.now - 600n, chain.now + 300n]);
  });

  it('never hands out a slot index twice: a second purchase gets the next index of the same batch', async () => {
    const { manager, sent } = setup();
    const a = await manager.prepare(req());
    const b = await manager.prepare(req({ purchaseKey: keccak256(toHex('purchase-2')) }));
    expect(sent).toHaveLength(1);
    expect([a.batchId, a.index, b.batchId, b.index]).toEqual([1n, 0n, 1n, 1n]);
    expect(b.authorization.nonce).not.toBe(a.authorization.nonce);
  });

  it('concurrent purchases still get distinct slots (allocation is serialised)', async () => {
    const { manager } = setup();
    const all = await Promise.all([1, 2, 3, 4].map((i) => manager.prepare(req({ purchaseKey: keccak256(toHex(`c-${i}`)) }))));
    expect(new Set(all.map((p) => `${p.batchId}:${p.index}`)).size).toBe(4);
  });

  it('a retry of the same purchase re-sends the SAME payload (no new signature, no new slot)', async () => {
    const { manager, walletClient } = setup();
    const a = await manager.prepare(req());
    const b = await manager.prepare(req());
    expect(b).toMatchObject({ reused: true, signature: a.signature, authorization: a.authorization, index: a.index });
    expect(walletClient.signTypedData).toHaveBeenCalledOnce();
  });

  it('after the authorisation expired UNUSED, the same purchase gets a new slot', async () => {
    const { manager, chain } = setup();
    const a = await manager.prepare(req());
    chain.now += 301n;
    const b = await manager.prepare(req());
    expect(b.reused).toBe(false);
    expect(b.index).toBe(a.index + 1n);
  });

  it('after the authorisation expired but was USED, no second payment is signed', async () => {
    const { manager, chain, walletClient } = setup();
    const a = await manager.prepare(req());
    chain.used.add(a.authorization.nonce);
    chain.now += 301n;
    await expect(manager.prepare(req())).rejects.toMatchObject({ code: 'PAYMENT_FAILED', details: { reason: 'ALREADY_SETTLED' } });
    expect(walletClient.signTypedData).toHaveBeenCalledOnce();
  });

  it('while the old authorisation can still settle (last seconds), no second slot is signed', async () => {
    const { manager, chain } = setup();
    await manager.prepare(req());
    chain.now += 290n; // validBefore − 10 s
    await expect(manager.prepare(req())).rejects.toMatchObject({ details: { reason: 'PRIOR_AUTHORISATION_LIVE' } });
  });

  it('refuses to sign above the caller maximum (nothing reserved, nothing signed)', async () => {
    const { manager, sendOperation, walletClient } = setup();
    await expect(manager.prepare(req({ amount: 2_000_000n, maxAmount: 1_000_000n }))).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(sendOperation).not.toHaveBeenCalled();
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
  });

  it('refuses an amount above the per-transaction cap (the slot maximum)', async () => {
    const { manager, sendOperation } = setup(undefined, { maxTxUSD: 1n * WAD });
    await expect(manager.prepare(req({ amount: 1_500_000n, maxAmount: 5_000_000n }))).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(sendOperation).not.toHaveBeenCalled();
  });

  it('refuses an amount above an existing batch maximum by reserving a fitting batch, never signing above maxValue', async () => {
    const { manager, sent } = setup();
    await manager.prepare(req({ maxAmount: 50_000n }));                                         // batch maxValue 50k
    const p = await manager.prepare(req({ purchaseKey: keccak256(toHex('big')), amount: 80_000n, maxAmount: 100_000n }));
    expect(sent).toHaveLength(2);
    expect(reservationArgs(sent[1]!.data)[1]).toBe(100_000n);
    expect(p.batchId).toBe(2n);
  });

  it('binds batches to the payee by default: another seller gets its own batch', async () => {
    const { manager, sent } = setup();
    await manager.prepare(req());
    await manager.prepare(req({ purchaseKey: keccak256(toHex('p2')), payTo: SELLER2 }));
    expect(sent).toHaveLength(2);
    expect(getAddress(reservationArgs(sent[1]!.data)[4])).toBe(SELLER2);
  });

  it('reserves an unbound batch only on explicit opt-in', async () => {
    const { manager, sent } = setup();
    await manager.prepare(req({ bindToPayee: false }));
    expect(reservationArgs(sent[0]!.data)[4]).toBe('0x0000000000000000000000000000000000000000');
  });

  it('does not reuse a voided batch', async () => {
    const { manager, chain, sent } = setup();
    await manager.prepare(req());
    chain.voidedThrough = 1n;
    const p = await manager.prepare(req({ purchaseKey: keccak256(toHex('p2')) }));
    expect(sent).toHaveLength(2);
    expect(p.batchId).toBe(2n);
  });

  it('uses a fresh batch when the current one is within 60 s of expiry, and bounds validBefore by expiry − 30', async () => {
    const { manager, chain, sent } = setup();
    await manager.prepare(req());
    chain.now += 3600n - 50n; // expiry − 50 s
    const p = await manager.prepare(req({ purchaseKey: keccak256(toHex('late')) }));
    expect(sent).toHaveLength(2);
    expect(BigInt(p.authorization.validBefore)).toBe(chain.now + 300n);
    const b2 = chain.batches.get(2n)!;
    expect(BigInt(p.authorization.validBefore)).toBeLessThanOrEqual(b2.expiry - 30n);
  });

  it('caps the batch size at a quarter of the remaining 24-hour room, and doubles it after a batch is used up', async () => {
    const tight = setup(undefined, { dailyUSD: 2n * WAD, maxTxUSD: 1n * WAD });           // room $2 → quarter $0.50 → 1 slot of $1? no: count 1
    await tight.manager.prepare(req({ maxAmount: 1_000_000n }));
    expect(reservationArgs(tight.sent[0]!.data)[2]).toBe(1);

    const wide = setup(undefined, { dailyUSD: 1000n * WAD, maxTxUSD: 1n * WAD });
    for (let i = 0; i < 5; i++) await wide.manager.prepare(req({ purchaseKey: keccak256(toHex(`w${i}`)) }));
    await wide.manager.prepare(req({ purchaseKey: keccak256(toHex('w5')) }));
    expect(reservationArgs(wide.sent[0]!.data)[2]).toBe(5);
    expect(reservationArgs(wide.sent[1]!.data)[2]).toBe(10);
  });

  it('refuses when even one slot does not fit the remaining room', async () => {
    const { manager, sendOperation } = setup(undefined, { spentUSD: 100n * WAD - 1n });
    await expect(manager.prepare(req())).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED', details: { reason: 'SLOT_ROOM' } });
    expect(sendOperation).not.toHaveBeenCalled();
  });

  it('reports events to the caller', async () => {
    const { manager, events } = setup();
    await manager.prepare(req());
    await manager.settled(USDC, req().purchaseKey);
    expect(events.map((e) => (e as { type: string }).type)).toEqual(['reserved', 'signed', 'settled']);
  });

  it('after settled(), an identical request is a NEW purchase (next slot)', async () => {
    const { manager } = setup();
    const a = await manager.prepare(req());
    await manager.settled(USDC, req().purchaseKey);
    const b = await manager.prepare(req());
    expect(b.reused).toBe(false);
    expect(b.index).toBe(a.index + 1n);
  });
});

describe('release of unused slots', () => {
  it('after expiry, releases every expired batch in chunks of 128 until released == count', async () => {
    const { manager, chain, sent } = setup();
    await manager.prepare(req());
    chain.now += 3601n;
    const hashes = await manager.releaseExpired(USDC);
    expect(hashes).toHaveLength(1);
    const decoded = decodeFunctionData({ abi: GuardianModuleAbi, data: sent[1]!.data });
    expect(decoded.functionName).toBe('releasePaymentSlots');
    expect(decoded.args).toEqual([ACCOUNT, 1n, 128n]);
    expect(chain.batches.get(1n)!.released).toBe(5);
    expect(await manager.releaseExpired(USDC)).toEqual([]); // nothing left
  });

  it('does not release before expiry', async () => {
    const { manager } = setup();
    await manager.prepare(req());
    expect(await manager.releaseExpired(USDC)).toEqual([]);
  });

  it('releases expired batches first when the room is too small for a new reservation', async () => {
    const { manager, chain, sent } = setup(undefined, { dailyUSD: 6n * WAD, maxTxUSD: 1n * WAD });
    await manager.prepare(req({ maxAmount: 1_000_000n }));  // 1 slot (quarter of $6 → 1)
    chain.now += 3601n;
    chain.spentUSD = 6n * WAD;                              // window full (still counting the batch)
    // simulate the contract freeing the unused slot's room on release
    const origSend = sent.length;
    const p = manager.prepare(req({ purchaseKey: keccak256(toHex('n2')), maxAmount: 1_000_000n }));
    await expect(p).rejects.toMatchObject({ details: { reason: 'SLOT_ROOM' } });
    const fns = sent.slice(origSend).map((x) => decodeFunctionData({ abi: GuardianModuleAbi, data: x.data }).functionName);
    expect(fns).toEqual(['releasePaymentSlots']);
  });
});

describe('automatic release before a reservation is explicit in the result', () => {
  it('reports the release transactions that made room for the new reservation', async () => {
    const { manager, chain, sendOperation } = setup(undefined, { dailyUSD: 6n * WAD, maxTxUSD: 1n * WAD });
    await manager.prepare(req({ maxAmount: 1_000_000n }));
    chain.now += 3601n;
    chain.spentUSD = 6n * WAD;
    const inner = sendOperation.getMockImplementation()!;
    sendOperation.mockImplementation(async (call: { to: `0x${string}`; data?: `0x${string}` }) => {
      const hash = await inner(call);
      // the contract frees the unused slot's room on release
      if (decodeFunctionData({ abi: GuardianModuleAbi, data: call.data! }).functionName === 'releasePaymentSlots') chain.spentUSD = 0n;
      return hash;
    });
    const p = await manager.prepare(req({ purchaseKey: keccak256(toHex('after-release')), maxAmount: 1_000_000n }));
    expect(p.releaseTxHashes).toHaveLength(1);
    expect(p.reservationTxHash).toBeDefined();
    expect(p.batchId).toBe(2n);
  });
});

describe('FileSlotStore persistence (survives a restart)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'azeth-slots-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('a new manager on the same directory continues the allocation and re-sends a pending payload', async () => {
    const first = setup(new FileSlotStore(dir));
    const a = await first.manager.prepare(req());

    const second = setup(new FileSlotStore(dir), { lastBatchId: 1n, now: first.chain.now, batches: first.chain.batches, spentUSD: first.chain.spentUSD });
    const retry = await second.manager.prepare(req());
    expect(retry).toMatchObject({ reused: true, signature: a.signature });
    const next = await second.manager.prepare(req({ purchaseKey: keccak256(toHex('after-restart')) }));
    expect([next.batchId, next.index]).toEqual([1n, 1n]);
    expect(second.sendOperation).not.toHaveBeenCalled();

    const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(1);
    expect((await stat(join(dir, files[0]!))).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).some((f) => f.endsWith('.lock'))).toBe(false);
  });

  it('touches nothing on disk before the first payment', async () => {
    const nested = join(dir, 'not-yet');
    new FileSlotStore(nested);
    await expect(stat(nested)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// Coordinator follow-up (x402 issue #4367: sellers settling both of two identical purchase intents).
describe('retry safety (#4367)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'azeth-slots-crash-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('the purchase record is persisted BEFORE prepare() returns: a crash after sending re-presents the SAME authorisation after restart', async () => {
    const first = setup(new FileSlotStore(dir));
    const sent = await first.manager.prepare(req());           // ← the caller sends this; then the process "crashes"
    const afterCrash = setup(new FileSlotStore(dir), { lastBatchId: 1n, now: first.chain.now + 5n, batches: first.chain.batches, spentUSD: first.chain.spentUSD });
    const again = await afterCrash.manager.prepare(req());
    expect(again).toMatchObject({ reused: true, signature: sent.signature });
    expect(again.authorization.nonce).toBe(sent.authorization.nonce); // same nonce → the token settles it at most once
    expect(afterCrash.walletClient.signTypedData).not.toHaveBeenCalled();
    expect(afterCrash.sendOperation).not.toHaveBeenCalled();
  });

  it('after restart, a second slot is issued only once validBefore passed AND the token reports the first unused', async () => {
    const first = setup(new FileSlotStore(dir));
    const a = await first.manager.prepare(req());
    const later = setup(new FileSlotStore(dir), { lastBatchId: 1n, now: first.chain.now + 301n, batches: first.chain.batches, spentUSD: first.chain.spentUSD });
    later.chain.used.add(a.authorization.nonce);                // the first attempt DID settle
    await expect(later.manager.prepare(req())).rejects.toMatchObject({ details: { reason: 'ALREADY_SETTLED' } });
    later.chain.used.delete(a.authorization.nonce);
    const b = await later.manager.prepare(req());              // record was consumed by the check above: a new purchase
    expect(b.authorization.nonce).not.toBe(a.authorization.nonce);
  });
});
