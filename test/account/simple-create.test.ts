import { describe, it, expect, vi, beforeEach } from 'vitest';

// No network: both creation paths are mocked; the relay pre-read is stubbed per test.
const { mockCreateAccount, mockCreateAccountGasless } = vi.hoisted(() => ({ mockCreateAccount: vi.fn(), mockCreateAccountGasless: vi.fn() }));
vi.mock('../../src/account/create.js', async (orig) => ({ ...(await orig<typeof import('../../src/account/create.js')>()), createAccount: mockCreateAccount }));
vi.mock('../../src/account/gasless.js', () => ({ createAccountGasless: mockCreateAccountGasless }));

import { AZETH_CONTRACTS } from '@azeth/common';
import { AzethKit, classifyProtection } from '../../src/index.js';

const KEY = `0x${'11'.repeat(32)}` as `0x${string}`;
const OWNER = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
const SA = `0x${'dd'.repeat(20)}` as `0x${string}`;
const [G, E] = [`0x${'11'.repeat(20)}`, `0x${'22'.repeat(20)}`] as `0x${string}`[];
const base = { name: 'A', entityType: 'agent' as const, description: 'd' };
const guardrailsSent = () => mockCreateAccount.mock.calls[0]![3].guardrails;

describe('AzethKit.createAccount (simplified params)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateAccount.mockResolvedValue({ account: SA, tokenId: 1n, txHash: `0x${'ab'.repeat(32)}`, creationPath: 'direct' });
  });

  it('applies sub-dollar and fractional caps exactly, guardian tier 5x in wad', async () => {
    const kit = await AzethKit.create({ privateKey: KEY, chain: 'arcTestnet' });
    vi.spyOn(kit.publicClient, 'readContract').mockResolvedValue([]); // salt pre-read (no network)
    await kit.createAccount({ ...base, maxTxAmountUSD: 0.05, dailySpendLimitUSD: 1.5 });
    expect(guardrailsSent()).toMatchObject({
      maxTxAmountUSD: 5n * 10n ** 16n, dailySpendLimitUSD: 15n * 10n ** 17n,
      guardianMaxTxAmountUSD: 25n * 10n ** 16n, guardianDailySpendLimitUSD: 75n * 10n ** 17n,
    });
    await kit.destroy();
  });

  it.each([0, -1, Number.NaN, 0.0000001])('rejects cap %s with INVALID_INPUT, never a silent zero', async (v) => {
    const kit = await AzethKit.create({ privateKey: KEY, chain: 'arcTestnet' });
    await expect(kit.createAccount({ ...base, maxTxAmountUSD: v })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(kit.createAccount({ ...base, guardian: '0x123' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(mockCreateAccount).not.toHaveBeenCalled();
    await kit.destroy();
  });

  it('uses the chain defaults: testnet 100/1000, mainnet 50/500', async () => {
    const kit = await AzethKit.create({ privateKey: KEY, chain: 'base', contractAddresses: { ...AZETH_CONTRACTS.baseSepolia } });
    vi.spyOn(kit.publicClient, 'readContract').mockResolvedValue([]);
    mockCreateAccountGasless.mockResolvedValueOnce(null);
    await kit.createAccount(base);
    expect(guardrailsSent()).toMatchObject({ maxTxAmountUSD: 50n * 10n ** 18n, dailySpendLimitUSD: 500n * 10n ** 18n });
    await kit.destroy();
  });

  it('the gasless relay path and the direct fallback get identical resolved values (same address)', async () => {
    const kit = await AzethKit.create({ privateKey: KEY, chain: 'base', contractAddresses: { ...AZETH_CONTRACTS.baseSepolia } });
    vi.spyOn(kit.publicClient, 'readContract').mockResolvedValue([SA]);
    mockCreateAccountGasless.mockResolvedValueOnce(null);
    await kit.createAccount({ ...base, guardian: G, emergencyWithdrawTo: E });
    const relayed = mockCreateAccountGasless.mock.calls[0]![3];
    const direct = mockCreateAccount.mock.calls[0]![3];
    expect(direct).toEqual(relayed);
    expect(relayed).toMatchObject({ salt: `0x${'00'.repeat(31)}01`, protocols: [] });
    expect(relayed.tokens.length).toBeGreaterThan(0); // the chain default whitelist, on BOTH paths
    await kit.destroy();
  });

  it('labels owner defaults unprotected in the result; separate addresses are protected', async () => {
    const kit = await AzethKit.create({ privateKey: KEY, chain: 'arcTestnet' });
    vi.spyOn(kit.publicClient, 'readContract').mockResolvedValue([]); // salt pre-read (no network)
    const res = await kit.createAccount(base);
    expect(guardrailsSent()).toMatchObject({ guardian: OWNER, emergencyWithdrawTo: OWNER });
    expect(res.protection).toEqual(classifyProtection({ owner: OWNER, account: SA, guardian: OWNER, emergencyWithdrawTo: OWNER }));
    expect(res.protection.level).toBe('unprotected');
    expect((await kit.createAccount({ ...base, guardian: G, emergencyWithdrawTo: E })).protection).toEqual({ level: 'protected', reasons: [] });
    await kit.destroy();
  });
});
