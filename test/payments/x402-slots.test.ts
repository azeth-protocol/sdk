import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetch402, type SlotPayer } from '../../src/payments/x402.js';
import { createMockPublicClient, createMockWalletClient, createMockResponse, TEST_ACCOUNT, TEST_SMART_ACCOUNT } from '../fixtures/mocks.js';

// Path choice for a configured smart account (DECISION.md §3.9):
//   Azeth-toolkit seller (azeth-pre-settled) → pay(token, payee, amount); any other "exact" EIP-3009 seller → slot;
//   otherwise a clear error; never the owner's plain key.
const URL_ = 'https://seller.example/data';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SELLER = '0x00000000000000000000000000000000005e11e2';
const SIG257 = ('0x' + '11'.repeat(65) + '22'.repeat(192)) as `0x${string}`;
const TX = ('0x' + 'cd'.repeat(32)) as `0x${string}`;

const accept = (over: Record<string, unknown> = {}) => ({
  scheme: 'exact', network: 'eip155:84532', asset: USDC, amount: '10000', payTo: SELLER, maxTimeoutSeconds: 300,
  extra: { name: 'USDC', version: '2' }, ...over,
});
const header402 = (acc: Record<string, unknown>, extensions?: Record<string, unknown>) => ({
  'PAYMENT-REQUIRED': btoa(JSON.stringify({ x402Version: 2, resource: { url: URL_ }, accepts: [acc], ...(extensions ? { extensions } : {}) })),
});

function slotPayer(): SlotPayer & { prepare: ReturnType<typeof vi.fn>; settled: ReturnType<typeof vi.fn> } {
  return {
    prepare: vi.fn().mockResolvedValue({
      authorization: { from: TEST_SMART_ACCOUNT, to: SELLER, value: '10000', validAfter: '1', validBefore: '2', nonce: '0x' + 'ee'.repeat(32) },
      signature: SIG257, batchId: 3n, index: 4n, reused: false,
    }),
    settled: vi.fn().mockResolvedValue(undefined),
  };
}

describe('fetch402 — reserved-slot path for standard x402 sellers', () => {
  const originalFetch = globalThis.fetch;
  let publicClient: ReturnType<typeof createMockPublicClient>;
  let walletClient: ReturnType<typeof createMockWalletClient>;
  beforeEach(() => { publicClient = createMockPublicClient(); walletClient = createMockWalletClient(); });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('pays a seller without the Azeth marker with a slot: standard v2 payload, 257-byte signature, path reported', async () => {
    const payer = slotPayer();
    const transfer = vi.fn();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, header402(accept())))
      .mockResolvedValueOnce(createMockResponse(200, { ok: true }, { 'PAYMENT-RESPONSE': btoa(JSON.stringify({ success: true, transaction: TX })) }));
    publicClient.getTransactionReceipt = vi.fn().mockResolvedValue({
      status: 'success',
      logs: [{ address: USDC, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '00'.repeat(32), '0x' + '00'.repeat(12) + SELLER.slice(2).toLowerCase()], data: '0x' + (10000).toString(16).padStart(64, '0') }],
    });

    const r = await fetch402(publicClient, walletClient, TEST_ACCOUNT, URL_, {
      smartAccount: TEST_SMART_ACCOUNT, smartAccountTransfer: transfer, slotPayer: payer,
    });

    expect(r).toMatchObject({ paymentMethod: 'smart-account-slot', paymentMade: true, txHash: TX, settlementVerified: true, slot: { batchId: 3n, index: 4n, reused: false } });
    expect(transfer).not.toHaveBeenCalled();           // no marker → not the module path
    expect(walletClient.signTypedData).not.toHaveBeenCalled(); // the owner key never signs an EOA authorisation
    const sent = JSON.parse(atob((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[1][1].headers.get('PAYMENT-SIGNATURE')));
    expect(sent).toMatchObject({ x402Version: 2, accepted: accept(), payload: { signature: SIG257, authorization: { from: TEST_SMART_ACCOUNT, to: SELLER, value: '10000' } } });
    expect(payer.prepare).toHaveBeenCalledWith(expect.objectContaining({
      token: USDC, payTo: SELLER, amount: 10000n, maxAmount: 10_000_000n, maxTimeoutSeconds: 300, domain: { name: 'USDC', version: '2' }, bindToPayee: true,
    }));
    expect(payer.settled).toHaveBeenCalledWith(USDC, payer.prepare.mock.calls[0][0].purchaseKey, TX);
  });

  it('prefers the module path for an Azeth-toolkit seller (marker) even when a slot payer exists', async () => {
    const payer = slotPayer();
    const transfer = vi.fn().mockResolvedValue(TX);
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, header402(accept(), { 'azeth-pre-settled': { version: 1 } })))
      .mockResolvedValueOnce(createMockResponse(200, { ok: true }));
    const r = await fetch402(publicClient, walletClient, TEST_ACCOUNT, URL_, { smartAccount: TEST_SMART_ACCOUNT, smartAccountTransfer: transfer, slotPayer: payer });
    expect(r.paymentMethod).toBe('smart-account');
    expect(payer.prepare).not.toHaveBeenCalled();
  });

  it('the same request twice uses the same purchase key (so a retry re-sends the same payload)', async () => {
    const payer = slotPayer();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, header402(accept())))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(createMockResponse(402, null, header402(accept())))
      .mockResolvedValueOnce(createMockResponse(200, { ok: true }));
    await expect(fetch402(publicClient, walletClient, TEST_ACCOUNT, URL_, { smartAccount: TEST_SMART_ACCOUNT, slotPayer: payer }))
      .rejects.toMatchObject({ code: 'NETWORK_ERROR', details: { path: 'slot', batchId: '3', index: '4' } });
    expect(payer.settled).not.toHaveBeenCalled();
    await fetch402(publicClient, walletClient, TEST_ACCOUNT, URL_, { smartAccount: TEST_SMART_ACCOUNT, slotPayer: payer });
    expect(payer.prepare.mock.calls[0][0].purchaseKey).toBe(payer.prepare.mock.calls[1][0].purchaseKey);
  });

  it('explains a facilitator that cannot verify contract-wallet signatures (nothing paid, path slot)', async () => {
    const payer = slotPayer();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, header402(accept())))
      .mockResolvedValueOnce(createMockResponse(402, null, { 'PAYMENT-REQUIRED': btoa(JSON.stringify({ error: 'invalid_exact_evm_payload_signature' })) }));
    await expect(fetch402(publicClient, walletClient, TEST_ACCOUNT, URL_, { smartAccount: TEST_SMART_ACCOUNT, slotPayer: payer }))
      .rejects.toMatchObject({ code: 'PAYMENT_FAILED', message: expect.stringContaining('does not accept contract wallets'), details: { path: 'slot' } });
    expect(payer.settled).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-"exact" scheme', accept({ scheme: 'upto' }), /scheme/],
    ['an asset that is not this chain\'s USDC', accept({ asset: '0x' + '99'.repeat(20) }), /asset/],
    ['another network', accept({ network: 'eip155:8453' }), /eip155:8453/],
    ['missing EIP-712 domain parameters', accept({ extra: {} }), /EIP-712/],
  ])('refuses %s before signing anything', async (_label, acc, msg) => {
    const payer = slotPayer();
    globalThis.fetch = vi.fn().mockResolvedValueOnce(createMockResponse(402, null, header402(acc)));
    await expect(fetch402(publicClient, walletClient, TEST_ACCOUNT, URL_, { smartAccount: TEST_SMART_ACCOUNT, slotPayer: payer }))
      .rejects.toMatchObject({ code: 'PAYMENT_FAILED', message: expect.stringMatching(msg) });
    expect(payer.prepare).not.toHaveBeenCalled();
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
  });

  it('passes the unbound opt-in through', async () => {
    const payer = slotPayer();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, header402(accept())))
      .mockResolvedValueOnce(createMockResponse(200, { ok: true }));
    await fetch402(publicClient, walletClient, TEST_ACCOUNT, URL_, { smartAccount: TEST_SMART_ACCOUNT, slotPayer: payer, bindSlotsToPayee: false });
    expect(payer.prepare.mock.calls[0][0].bindToPayee).toBe(false);
  });
});

// Coordinator follow-up: real PaymentSlotManager behind fetch402, against sellers that misbehave.
import { setupSlotChain, USDC as CHAIN_USDC, SELLER as CHAIN_SELLER, WAD } from '../fixtures/slot-chain.js';

describe('fetch402 + PaymentSlotManager against misbehaving sellers', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });
  const URL2 = 'https://seller.example/item';
  const acc = (amount: string) => ({ scheme: 'exact', network: 'eip155:84532', asset: CHAIN_USDC, amount, payTo: CHAIN_SELLER, maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' } });
  const h402 = (amount: string, error?: string) => ({ 'PAYMENT-REQUIRED': btoa(JSON.stringify({ x402Version: 2, resource: { url: URL2 }, accepts: [acc(amount)], ...(error ? { error } : {}) })) });
  const sigOf = (call: unknown[]) => JSON.parse(atob((call[1] as { headers: Headers }).headers.get('PAYMENT-SIGNATURE')!)).payload;

  it('#3866: a seller that inflates the price on the retry is refused above the caller maximum — nothing new is signed', async () => {
    const { manager, walletClient } = setupSlotChain();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, h402('10000')))
      .mockResolvedValueOnce(createMockResponse(402, null, h402('2000000', 'invalid_exact_evm_payload_authorization_value')))
      .mockResolvedValueOnce(createMockResponse(402, null, h402('2000000')));
    const opts = { smartAccount: TEST_SMART_ACCOUNT, slotPayer: manager, maxAmount: 1_000_000n };
    await expect(fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL2, opts)).rejects.toMatchObject({ code: 'PAYMENT_FAILED' });
    expect(walletClient.signTypedData).toHaveBeenCalledTimes(1);   // only the original 0.01 USDC
    await expect(fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL2, opts)).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(walletClient.signTypedData).toHaveBeenCalledTimes(1);   // the inflated price was never signed
  });

  it('#3866: an inflated price within the caller maximum but above the slot maximum (per-transaction limit) is refused', async () => {
    const { manager, walletClient, sendOperation } = setupSlotChain(undefined, { maxTxUSD: 1n * WAD });
    globalThis.fetch = vi.fn().mockResolvedValueOnce(createMockResponse(402, null, h402('3000000')));
    await expect(fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL2, { smartAccount: TEST_SMART_ACCOUNT, slotPayer: manager, maxAmount: 5_000_000n }))
      .rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
    expect(sendOperation).not.toHaveBeenCalled();
  });

  it('#4367: a timeout after sending → the retry re-presents the same nonce; if the first attempt settled, the caller is told so', async () => {
    const { manager } = setupSlotChain();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, h402('10000')))
      .mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(createMockResponse(402, null, h402('10000')))
      .mockResolvedValueOnce(createMockResponse(402, null, h402('10000', 'invalid_exact_evm_nonce_already_used')));
    const opts = { smartAccount: TEST_SMART_ACCOUNT, slotPayer: manager };
    await expect(fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL2, opts)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    const err = await fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL2, opts).catch((e: unknown) => e) as { code: string; message: string; details: Record<string, unknown> };
    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
    expect(sigOf(calls[3]).authorization.nonce).toBe(sigOf(calls[1]).authorization.nonce);
    expect(sigOf(calls[3]).signature).toBe(sigOf(calls[1]).signature);
    expect(err.code).toBe('PAYMENT_FAILED');
    expect(err.message).toContain('an earlier attempt for this same purchase already settled it');
    expect(err.details['priorAttemptMayHaveSettled']).toBe(true);
  });

  it('#4367: a successful retry says the same signed payment was re-sent (at most one settlement)', async () => {
    const { manager } = setupSlotChain();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(createMockResponse(402, null, h402('10000')))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(createMockResponse(402, null, h402('10000')))
      .mockResolvedValueOnce(createMockResponse(200, { ok: true }));
    const opts = { smartAccount: TEST_SMART_ACCOUNT, slotPayer: manager };
    await expect(fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL2, opts)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    const r = await fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL2, opts);
    expect(r.slot).toMatchObject({ reused: true, note: expect.stringContaining('at most once') });
  });
});
