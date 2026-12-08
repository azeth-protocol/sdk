import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// No network: permissionless, the bundler clients and the bundler questions (chain id, gas price) are mocked.
const {
  mockCreateSmartAccountClient,
  mockCreatePimlicoClient,
  mockAssertBundlerServesChain,
  mockResolveOperationFees,
} = vi.hoisted(() => ({
  mockCreateSmartAccountClient: vi.fn().mockImplementation(() => ({ sendTransaction: vi.fn() })),
  mockCreatePimlicoClient: vi.fn().mockReturnValue({ getPaymasterData: vi.fn(), getPaymasterStubData: vi.fn() }),
  mockAssertBundlerServesChain: vi.fn(),
  mockResolveOperationFees: vi.fn(),
}));

vi.mock('permissionless', () => ({ createSmartAccountClient: mockCreateSmartAccountClient }));
vi.mock('permissionless/clients/pimlico', () => ({ createPimlicoClient: mockCreatePimlicoClient }));
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return { ...actual, http: vi.fn((url: string) => ({ url, type: 'http' })) };
});
vi.mock('viem/account-abstraction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem/account-abstraction')>();
  return {
    ...actual,
    toSmartAccount: vi.fn().mockResolvedValue({ address: '0xdddddddddddddddddddddddddddddddddddddddd', type: 'smart' }),
    createBundlerClient: vi.fn().mockReturnValue({}),
  };
});
vi.mock('../../src/utils/bundler.js', () => ({
  assertBundlerServesChain: mockAssertBundlerServesChain,
  resolveOperationFees: mockResolveOperationFees,
}));

import type { PublicClient, WalletClient, Transport, Chain, Account } from 'viem';
import { AzethError } from '@azeth/common';
import { createAzethSmartAccountClient } from '../../src/utils/userop.js';

const SA = '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' as `0x${string}`;
const BASE_SEPOLIA = 84532;
const ETH_SEPOLIA = 11155111;
const ARC = 5042002;
// The founder's configuration that triggered the bug: a Base Sepolia bundler in the generic variable.
const GENERIC_BUNDLER = 'https://api.pimlico.io/v2/84532/rpc?apikey=generic-key';
const GENERIC_PAYMASTER = 'https://paymaster.example/base-sepolia?apikey=generic-key';

const client = (id: number) => ({ chain: { id } }) as unknown as PublicClient<Transport, Chain>;
const wallet = { account: { address: '0x1111111111111111111111111111111111111111' } } as unknown as WalletClient<Transport, Chain, Account>;

interface CapturedConfig {
  bundlerTransport: { url: string };
  paymaster?: unknown;
  userOperation?: { estimateFeesPerGas?: () => Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> };
}
const captured = (): CapturedConfig => mockCreateSmartAccountClient.mock.calls[0]![0] as CapturedConfig;
const paymasterUrl = (): string | undefined =>
  (mockCreatePimlicoClient.mock.calls[0]?.[0] as { transport: { url: string } } | undefined)?.transport.url;

const create = (chainId: number, extra: { bundlerUrl?: string; paymasterUrl?: string } = {}) =>
  createAzethSmartAccountClient({ publicClient: client(chainId), walletClient: wallet, smartAccountAddress: SA, ...extra });

describe('bundler and paymaster URLs are chosen per chain (bug 1)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAssertBundlerServesChain.mockResolvedValue(undefined);
    process.env = { ...originalEnv };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('AZETH_BUNDLER_URL') || key.startsWith('AZETH_PAYMASTER_URL')) delete process.env[key];
    }
    delete process.env['AZETH_CHAIN'];
    process.env['PIMLICO_API_KEY'] = 'table-key';
    process.env['AZETH_BUNDLER_URL'] = GENERIC_BUNDLER;
    process.env['AZETH_PAYMASTER_URL'] = GENERIC_PAYMASTER;
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it('the generic AZETH_BUNDLER_URL is used on the default chain (baseSepolia) and checked for its chain', async () => {
    await create(BASE_SEPOLIA);
    expect(captured().bundlerTransport.url).toBe(GENERIC_BUNDLER);
    expect(mockAssertBundlerServesChain).toHaveBeenCalledWith({
      bundlerUrl: GENERIC_BUNDLER, chainId: BASE_SEPOLIA, envKey: 'AZETH_BUNDLER_URL',
    });
  });

  it('the generic AZETH_BUNDLER_URL is NOT used on arcTestnet: the chain table decides', async () => {
    await create(ARC);
    expect(captured().bundlerTransport.url).toBe('https://api.pimlico.io/v2/5042002/rpc?apikey=table-key');
    expect(mockAssertBundlerServesChain).not.toHaveBeenCalled();
  });

  it('the generic AZETH_BUNDLER_URL is NOT used on ethereumSepolia: the chain table decides', async () => {
    await create(ETH_SEPOLIA);
    expect(captured().bundlerTransport.url).toBe('https://api.pimlico.io/v2/11155111/rpc?apikey=table-key');
    expect(mockAssertBundlerServesChain).not.toHaveBeenCalled();
  });

  it('the generic variables follow AZETH_CHAIN', async () => {
    process.env['AZETH_CHAIN'] = 'arc-testnet';
    await create(ARC);
    expect(captured().bundlerTransport.url).toBe(GENERIC_BUNDLER);
    expect(paymasterUrl()).toBe(GENERIC_PAYMASTER);

    vi.clearAllMocks();
    mockAssertBundlerServesChain.mockResolvedValue(undefined);
    await create(BASE_SEPOLIA);
    expect(captured().bundlerTransport.url).toBe('https://api.pimlico.io/v2/84532/rpc?apikey=table-key');
    expect(paymasterUrl()).toBe('https://api.pimlico.io/v2/84532/rpc?apikey=table-key');
  });

  it('a per-chain variable overrides the table and is checked for its chain', async () => {
    process.env['AZETH_BUNDLER_URL_ARC_TESTNET'] = 'https://arc-bundler.example/rpc';
    await create(ARC);
    expect(captured().bundlerTransport.url).toBe('https://arc-bundler.example/rpc');
    expect(mockAssertBundlerServesChain).toHaveBeenCalledWith({
      bundlerUrl: 'https://arc-bundler.example/rpc', chainId: ARC, envKey: 'AZETH_BUNDLER_URL_ARC_TESTNET',
    });
  });

  it('an explicit bundlerUrl wins over the environment and is checked for its chain', async () => {
    await create(ETH_SEPOLIA, { bundlerUrl: 'https://explicit.example/rpc' });
    expect(captured().bundlerTransport.url).toBe('https://explicit.example/rpc');
    expect(mockAssertBundlerServesChain).toHaveBeenCalledWith({
      bundlerUrl: 'https://explicit.example/rpc', chainId: ETH_SEPOLIA, envKey: undefined,
    });
  });

  it('an explicit bundler of another chain is refused before any client is created', async () => {
    mockAssertBundlerServesChain.mockRejectedValue(new AzethError('The configured bundler serves Base Sepolia', 'INVALID_INPUT'));
    await expect(create(ARC, { bundlerUrl: GENERIC_BUNDLER })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(mockCreateSmartAccountClient).not.toHaveBeenCalled();
  });

  it('the generic AZETH_PAYMASTER_URL is used on the default chain only', async () => {
    await create(BASE_SEPOLIA);
    expect(paymasterUrl()).toBe(GENERIC_PAYMASTER);

    vi.clearAllMocks();
    mockAssertBundlerServesChain.mockResolvedValue(undefined);
    await create(ARC);
    expect(paymasterUrl()).toBe('https://api.pimlico.io/v2/5042002/rpc?apikey=table-key');
  });

  it('no paymaster on another chain when neither a per-chain variable nor a Pimlico key exists', async () => {
    delete process.env['PIMLICO_API_KEY'];
    await create(ETH_SEPOLIA, { bundlerUrl: 'https://explicit.example/rpc' });
    expect(mockCreatePimlicoClient).not.toHaveBeenCalled();
    expect(captured().paymaster).toBeUndefined();
  });

  it('a per-chain paymaster variable is used on its chain', async () => {
    process.env['AZETH_PAYMASTER_URL_ETH_SEPOLIA'] = 'https://pm.example/eth-sepolia';
    await create(ETH_SEPOLIA);
    expect(paymasterUrl()).toBe('https://pm.example/eth-sepolia');
  });
});

describe('operation fees come from the bundler the operation is sent to (bug 2)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAssertBundlerServesChain.mockResolvedValue(undefined);
    process.env = { ...originalEnv };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('AZETH_BUNDLER_URL') || key.startsWith('AZETH_PAYMASTER_URL')) delete process.env[key];
    }
    delete process.env['AZETH_CHAIN'];
    process.env['PIMLICO_API_KEY'] = 'table-key';
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it('installs a fee hook that asks the resolved bundler and returns exactly its two fee fields', async () => {
    mockResolveOperationFees.mockResolvedValue({ maxFeePerGas: 121_303_947n, maxPriorityFeePerGas: 110_000_000n, source: 'bundler' });
    const publicClient = client(ETH_SEPOLIA);
    await createAzethSmartAccountClient({ publicClient, walletClient: wallet, smartAccountAddress: SA });

    const hook = captured().userOperation?.estimateFeesPerGas;
    expect(hook).toBeTypeOf('function');
    expect(await hook!()).toEqual({ maxFeePerGas: 121_303_947n, maxPriorityFeePerGas: 110_000_000n });
    expect(mockResolveOperationFees).toHaveBeenCalledWith(publicClient, 'https://api.pimlico.io/v2/11155111/rpc?apikey=table-key');
  });

  // The account's fee budget is charged with the MAXIMUM fee an operation authorises. The pre-flight must
  // therefore judge the budget with the very fee that is signed and sent, i.e. the bundler's price.
  describe('signed fee = pre-flighted fee = sent fee', () => {
    const SENDER = SA.toLowerCase() as `0x${string}`;
    const GUARDIAN_MODULE = '0x3333333333333333333333333333333333333333' as const;
    const SIG = ('0x' + 'ab'.repeat(65)) as `0x${string}`;
    const OP_HASH = ('0x' + 'ef'.repeat(32)) as `0x${string}`;
    const TX = ('0x' + 'cd'.repeat(32)) as `0x${string}`;
    const QUOTE = 121_303_947n; // the bundler's price on Ethereum Sepolia
    const GAS = 150_000n + 300_000n + 50_000n;

    async function setup(feeBudget: readonly [bigint, bigint]) {
      mockResolveOperationFees.mockResolvedValue({ maxFeePerGas: QUOTE, maxPriorityFeePerGas: 110_000_000n, source: 'bundler' });
      const request = vi.fn().mockResolvedValue(OP_HASH);
      const signUserOperation = vi.fn().mockResolvedValue(SIG);
      // Stand-in for viem's prepareUserOperation: it fills the fee fields from the configured hook.
      mockCreateSmartAccountClient.mockImplementationOnce((config: CapturedConfig) => ({
        account: { address: SENDER, signUserOperation, entryPoint: { address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032' } },
        prepareUserOperation: async () => ({
          sender: SENDER, nonce: 1n, callData: '0x8dd7712f' as `0x${string}`,
          callGasLimit: 300_000n, verificationGasLimit: 150_000n, preVerificationGas: 50_000n,
          ...(await config.userOperation!.estimateFeesPerGas!()),
          signature: '0x' as `0x${string}`,
        }),
        request,
        waitForUserOperationReceipt: vi.fn().mockResolvedValue({
          success: true, userOpHash: OP_HASH, actualGasCost: 1n, receipt: { transactionHash: TX },
        }),
      }));
      const publicClient = {
        chain: { id: ETH_SEPOLIA },
        call: vi.fn().mockResolvedValue({ data: '0x' }),
        readContract: vi.fn().mockResolvedValue(feeBudget),
        getBalance: vi.fn().mockResolvedValue(10n ** 18n),
      } as unknown as PublicClient<Transport, Chain>;
      const sac = await createAzethSmartAccountClient({
        publicClient, walletClient: wallet, smartAccountAddress: SENDER, guardianModule: GUARDIAN_MODULE,
      });
      return { sac, request, signUserOperation };
    }

    it('sends the operation with the bundler-quoted fee when it fits the fee budget', async () => {
      const { sac, request, signUserOperation } = await setup([10n ** 14n, 0n]);
      await expect(sac.sendTransaction({ to: '0x2222222222222222222222222222222222222222' })).resolves.toBe(TX);
      expect((signUserOperation.mock.calls[0]![0] as { maxFeePerGas: bigint }).maxFeePerGas).toBe(QUOTE);
      const sent = request.mock.calls[0]![0].params[0] as { maxFeePerGas: string; maxPriorityFeePerGas: string };
      expect(BigInt(sent.maxFeePerGas)).toBe(QUOTE);
      expect(BigInt(sent.maxPriorityFeePerGas)).toBe(110_000_000n);
    });

    it('refuses (nothing sent, no fee) when gas limits x the bundler-quoted fee exceed the remaining budget', async () => {
      const maxFee = GAS * QUOTE; // 60_651_973_500_000 wei
      const { sac, request } = await setup([10n ** 14n, 10n ** 14n - maxFee + 1n]); // remaining = maxFee - 1
      await expect(sac.sendTransaction({ to: '0x2222222222222222222222222222222222222222' })).rejects.toMatchObject({
        code: 'BUDGET_EXCEEDED',
        details: { reason: 'FEE_BUDGET_EXCEEDED', feePaid: false, maxFeeWei: maxFee.toString() },
      });
      expect(request).not.toHaveBeenCalled();
    });
  });
});
