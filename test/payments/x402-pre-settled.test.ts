import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetch402 } from '../../src/payments/x402.js';
import { createMockPublicClient, createMockWalletClient, createMockResponse, TEST_ACCOUNT, TEST_SMART_ACCOUNT } from '../fixtures/mocks.js';

// C2: a smart-account payment settles on-chain BEFORE the retry, so it must only happen for a seller
// that accepts the X-Payment-Tx proof (Azeth provider toolkit, advertised as "azeth-pre-settled").
const URL_ = 'https://api.example.com/data';
const TX = `0x${'ab'.repeat(32)}` as `0x${string}`;
const requirement = (extensions?: Record<string, unknown>) => ({
  scheme: 'exact', network: 'base-sepolia', maxAmountRequired: '10000', resource: URL_, description: 'd',
  mimeType: 'application/json', payTo: '0x' + 'aa'.repeat(20), maxTimeoutSeconds: 300,
  asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', extra: { name: 'USD Coin', version: '2' },
  ...(extensions ? { extensions } : {}),
});
/** A seller that always answers 402 (an ordinary x402 seller ignores X-Payment-Tx / X-Payment-From). */
const seller402 = (extensions?: Record<string, unknown>) => vi.fn().mockImplementation(async () =>
  createMockResponse(402, null, { 'X-Payment-Required': JSON.stringify(requirement(extensions)) }));

describe('fetch402 smart-account path: only pay sellers that accept the proof (C2)', () => {
  const originalFetch = globalThis.fetch;
  let pay: ReturnType<typeof vi.fn>;
  const run = () => fetch402(createMockPublicClient(), createMockWalletClient(), TEST_ACCOUNT, URL_, { smartAccount: TEST_SMART_ACCOUNT, smartAccountTransfer: pay });
  beforeEach(() => { pay = vi.fn().mockResolvedValue(TX); }); afterEach(() => { globalThis.fetch = originalFetch; });

  it('an ordinary x402 seller (no marker) is refused before any money moves', async () => {
    globalThis.fetch = seller402();
    await expect(run()).rejects.toMatchObject({ code: 'PAYMENT_FAILED', message: expect.stringContaining('does not accept payments from a smart account') });
    expect(pay).not.toHaveBeenCalled();
  });

  it('a marked seller that still answers 402 after payment is reported as paid-but-rejected, with the tx hash', async () => {
    globalThis.fetch = seller402({ 'azeth-pre-settled': { version: 1 } });
    const r = await run();
    expect(pay).toHaveBeenCalledOnce();
    expect({ ...r, status: r.response.status }).toMatchObject({ paymentMade: true, txHash: TX, sellerRejectedPayment: true, status: 402 });
  });
});
