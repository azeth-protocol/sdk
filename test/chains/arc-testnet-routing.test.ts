import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// No network: account creation paths, permissionless and the bundler client are mocked.
const { mockCreateAccount, mockCreateAccountGasless, mockCreateSmartAccountClient } = vi.hoisted(() => ({
  mockCreateAccount: vi.fn(),
  mockCreateAccountGasless: vi.fn(),
  mockCreateSmartAccountClient: vi.fn().mockReturnValue({ sendTransaction: vi.fn() }),
}));

vi.mock('../../src/account/create.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/account/create.js')>()),
  createAccount: mockCreateAccount,
}));
vi.mock('../../src/account/gasless.js', () => ({ createAccountGasless: mockCreateAccountGasless }));
vi.mock('permissionless', () => ({ createSmartAccountClient: mockCreateSmartAccountClient }));
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  // Real transport, tagged with its URL so tests can see where UserOperations would go.
  return { ...actual, http: vi.fn((url?: string) => Object.assign(actual.http(url), { url })) };
});
vi.mock('viem/account-abstraction', () => ({
  toSmartAccount: vi.fn().mockResolvedValue({ address: '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' }),
  entryPoint07Abi: [],
  entryPoint07Address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  getUserOperationHash: vi.fn(),
  estimateUserOperationGas: vi.fn(),
  createBundlerClient: vi.fn().mockReturnValue({}),
}));

import type { PublicClient, WalletClient, Transport, Chain, Account } from 'viem';
import { AzethKit } from '../../src/client.js';
import { createAzethSmartAccountClient } from '../../src/utils/userop.js';
import type { CreateAccountParams } from '../../src/account/create.js';

const KEY = `0x${'11'.repeat(32)}` as `0x${string}`;
const OWNER = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A' as `0x${string}`;
const SA = '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' as `0x${string}`;
const RESULT = { account: SA, tokenId: 1n, txHash: `0x${'ab'.repeat(32)}` as `0x${string}` };

const params: CreateAccountParams = {
  owner: OWNER,
  salt: `0x${'00'.repeat(32)}`,
  guardrails: {
    maxTxAmountUSD: 10n ** 18n,
    dailySpendLimitUSD: 10n * 10n ** 18n,
    guardianMaxTxAmountUSD: 5n * 10n ** 18n,
    guardianDailySpendLimitUSD: 50n * 10n ** 18n,
    guardian: OWNER,
    emergencyWithdrawTo: OWNER,
  },
};

describe('arcTestnet: no gasless relay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateAccount.mockResolvedValue({ ...RESULT, creationPath: 'direct' });
    mockCreateAccountGasless.mockResolvedValue({ ...RESULT, creationPath: 'gasless-relay' });
  });

  it('goes straight to the direct transaction on Arc, even with a server URL', async () => {
    const kit = await AzethKit.create({ privateKey: KEY, chain: 'arcTestnet', serverUrl: 'https://api.azeth.ai' });
    const res = await kit.createAccount({ ...params });
    expect(mockCreateAccountGasless).not.toHaveBeenCalled();
    expect(mockCreateAccount).toHaveBeenCalledTimes(1);
    expect(res.creationPath).toBe('direct');
    await kit.destroy();
  });

  it('still tries the relay first on baseSepolia (unchanged)', async () => {
    const kit = await AzethKit.create({ privateKey: KEY, chain: 'baseSepolia' });
    await kit.createAccount({ ...params });
    expect(mockCreateAccountGasless).toHaveBeenCalledTimes(1);
    expect(mockCreateAccount).not.toHaveBeenCalled();
    await kit.destroy();
  });
});

describe('arcTestnet: no bundler-proxy fallback', () => {
  const originalEnv = process.env;
  const client = (id: number) => ({ chain: { id } }) as unknown as PublicClient<Transport, Chain>;
  const wallet = { account: { address: OWNER } } as unknown as WalletClient<Transport, Chain, Account>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env['PIMLICO_API_KEY'];
    delete process.env['AZETH_PAYMASTER_URL'];
    delete process.env['AZETH_BUNDLER_URL'];
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it('throws an actionable error when no Pimlico key is configured', async () => {
    const run = createAzethSmartAccountClient({
      publicClient: client(5042002), walletClient: wallet, smartAccountAddress: SA, serverUrl: 'https://api.azeth.ai',
    });
    await expect(run).rejects.toThrow(/Arc Testnet.*no bundler proxy.*PIMLICO_API_KEY/s);
    expect(mockCreateSmartAccountClient).not.toHaveBeenCalled();
  });

  it('uses the Pimlico bundler for chain 5042002 when PIMLICO_API_KEY is set', async () => {
    process.env['PIMLICO_API_KEY'] = 'test-key';
    await createAzethSmartAccountClient({
      publicClient: client(5042002), walletClient: wallet, smartAccountAddress: SA, serverUrl: 'https://api.azeth.ai',
    });
    const cfg = mockCreateSmartAccountClient.mock.calls[0]![0] as { bundlerTransport: { url: string } };
    expect(cfg.bundlerTransport.url).toBe('https://api.pimlico.io/v2/5042002/rpc?apikey=test-key');
  });

  it('keeps the server proxy fallback on baseSepolia (unchanged)', async () => {
    await expect(createAzethSmartAccountClient({
      publicClient: client(84532), walletClient: wallet, smartAccountAddress: SA, serverUrl: 'https://api.azeth.ai',
    })).resolves.toBeDefined();
    const cfg = mockCreateSmartAccountClient.mock.calls[0]![0] as { bundlerTransport: { url: string } };
    expect(cfg.bundlerTransport.url).toBe('https://api.azeth.ai/api/v1/bundler/rpc?chainId=84532');
  });
});
