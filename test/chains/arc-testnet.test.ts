import { describe, it, expect, vi } from 'vitest';
import { createPublicClient, custom, isAddress, numberToHex } from 'viem';
import { estimateFeesPerGas } from 'viem/actions';
import {
  AZETH_CONTRACTS,
  ERC8004_REGISTRY,
  ERC8004_REPUTATION_REGISTRY,
  RPC_ENV_KEYS,
  SUPPORTED_CHAINS,
  TOKENS,
  applyMinFeePerGas,
  arcTestnetChain,
  chainIdToName,
  getBundlerUrl,
  getMinMaxFeePerGas,
  getNativeErc20Alias,
  getNativeSymbol,
  hasHostedServer,
  isTestnetChain,
  resolveChainAlias,
  resolveViemChain,
  validateChainName,
} from '@azeth/common';
import { getDefaultTokenWhitelist } from '../../src/account/create.js';
import { getAllBalances } from '../../src/account/balance.js';
import { createMockPublicClient, TEST_FACTORY, TEST_OWNER, TEST_SMART_ACCOUNT } from '../fixtures/mocks.js';

const GWEI = 1_000_000_000n;
const NATIVE = '0x0000000000000000000000000000000000000000';
const ARC_USDC = '0x3600000000000000000000000000000000000000';

describe('arcTestnet: chain resolution and aliases', () => {
  it('resolves the canonical name, aliases (case-insensitive) and chain id', () => {
    for (const alias of ['arcTestnet', 'arctestnet', 'arc-testnet', 'arc', 'ARC', 'Arc-Testnet']) {
      expect(resolveChainAlias(alias)).toBe('arcTestnet');
    }
    expect(validateChainName('arc')).toBe('arcTestnet');
    expect(chainIdToName(5042002)).toBe('arcTestnet');
  });

  it('maps to a viem chain with native USDC (18 decimals), Arc RPC and explorer', () => {
    const chain = resolveViemChain('arcTestnet');
    expect(chain).toBe(arcTestnetChain);
    expect(chain.id).toBe(5042002);
    expect(chain.nativeCurrency).toEqual({ name: 'USDC', symbol: 'USDC', decimals: 18 });
    expect(chain.rpcUrls.default.http).toEqual(['https://rpc.testnet.arc.io']);
    expect(chain.blockExplorers?.default.url).toBe('https://explorer.testnet.arc.io');
    expect(RPC_ENV_KEYS.arcTestnet).toBe('AZETH_RPC_URL_ARC_TESTNET');
  });

  it('is a testnet; the four existing chains keep their classification', () => {
    expect(isTestnetChain('arcTestnet')).toBe(true);
    expect(isTestnetChain('baseSepolia')).toBe(true);
    expect(isTestnetChain('ethereumSepolia')).toBe(true);
    expect(isTestnetChain('base')).toBe(false);
    expect(isTestnetChain('ethereum')).toBe(false);
  });
});

describe('arcTestnet: constants', () => {
  it('has the deployed v2.0 CREATE2 addresses, identical to baseSepolia', () => {
    expect(AZETH_CONTRACTS.arcTestnet).toEqual(AZETH_CONTRACTS.baseSepolia);
    // The cross-chain reader is not part of generation v2.0: the field no longer exists.
    expect('trustL2Reader' in AZETH_CONTRACTS.arcTestnet).toBe(false);
    for (const [name, addr] of Object.entries(AZETH_CONTRACTS.arcTestnet)) {
      expect(isAddress(addr), name).toBe(true);
    }
    expect(AZETH_CONTRACTS.arcTestnet.factory).toBe('0x8e53Cd20652De970f399447fd36DF4fA39C8B7D2');
  });

  it('uses the testnet ERC-8004 registries, Arc tokens and the Pimlico bundler', () => {
    expect(ERC8004_REGISTRY.arcTestnet).toBe('0x8004A818BFB912233c491871b3d84c89A494BD9e');
    expect(ERC8004_REPUTATION_REGISTRY.arcTestnet).toBe('0x8004B663056A597Dffe9eCcC1965A193B7388713');
    expect(TOKENS.arcTestnet.USDC).toBe(ARC_USDC);
    expect(TOKENS.arcTestnet.WETH).toBe('0x2c4047028a72803939b6fb674D01bC059B5C4961');
    expect(SUPPORTED_CHAINS.arcTestnet.id).toBe(5042002);
    expect(getBundlerUrl('arcTestnet', 'k')).toBe('https://api.pimlico.io/v2/5042002/rpc?apikey=k');
  });

  it('declares native USDC, its ERC-20 alias, the 20 gwei floor and no hosted server', () => {
    expect(getNativeSymbol('arcTestnet')).toBe('USDC');
    expect(getNativeErc20Alias('arcTestnet')).toBe(ARC_USDC);
    expect(getMinMaxFeePerGas('arcTestnet')).toBe(20n * GWEI);
    expect(hasHostedServer('arcTestnet')).toBe(false);
    for (const c of ['base', 'baseSepolia', 'ethereumSepolia', 'ethereum'] as const) {
      expect(getNativeSymbol(c)).toBe('ETH');
      expect(getNativeErc20Alias(c)).toBeUndefined();
      expect(getMinMaxFeePerGas(c)).toBeUndefined();
      expect(hasHostedServer(c)).toBe(true);
    }
  });
});

describe('arcTestnet: fee floor (never below 20 gwei)', () => {
  it('applyMinFeePerGas raises low EIP-1559 and legacy fees, keeps higher ones', () => {
    expect(applyMinFeePerGas({ maxFeePerGas: 2n * GWEI, maxPriorityFeePerGas: GWEI }, 20n * GWEI))
      .toEqual({ maxFeePerGas: 20n * GWEI, maxPriorityFeePerGas: GWEI });
    expect(applyMinFeePerGas({ maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: GWEI }, 20n * GWEI))
      .toEqual({ maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: GWEI });
    expect(applyMinFeePerGas({ gasPrice: 5n * GWEI }, 20n * GWEI)).toEqual({ gasPrice: 20n * GWEI });
  });

  /** Public client on the Arc chain with an in-memory transport (no network). */
  function arcClient(baseFee: bigint) {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === 'eth_getBlockByNumber') {
        return { number: '0x1', hash: `0x${'11'.repeat(32)}`, baseFeePerGas: numberToHex(baseFee), transactions: [] };
      }
      if (method === 'eth_maxPriorityFeePerGas') return numberToHex(GWEI);
      if (method === 'eth_gasPrice') return numberToHex(baseFee);
      throw new Error(`unexpected ${method}`);
    });
    return createPublicClient({ chain: arcTestnetChain, transport: custom({ request }) });
  }

  it('floors the estimate used by direct transactions and UserOperations', async () => {
    const fees = await estimateFeesPerGas(arcClient(1n * GWEI));
    expect(fees.maxFeePerGas).toBe(20n * GWEI);
    expect(fees.maxPriorityFeePerGas).toBe(GWEI);
    const legacy = await estimateFeesPerGas(arcClient(1n * GWEI), { type: 'legacy' });
    expect(legacy.gasPrice).toBe(20n * GWEI);
  });

  it('leaves estimates above the floor untouched', async () => {
    const fees = await estimateFeesPerGas(arcClient(50n * GWEI));
    expect(fees.maxFeePerGas).toBe(50n * GWEI * 12n / 10n + GWEI);
  });
});

describe('arcTestnet: default token whitelist', () => {
  it('is native + USDC ERC-20 on Arc (no WETH); unchanged elsewhere', () => {
    expect(getDefaultTokenWhitelist(5042002)).toEqual([NATIVE, ARC_USDC]);
    expect(getDefaultTokenWhitelist(84532)).toEqual([NATIVE, TOKENS.baseSepolia.USDC, TOKENS.baseSepolia.WETH]);
    expect(getDefaultTokenWhitelist(8453)).toEqual([NATIVE, TOKENS.base.USDC, TOKENS.base.WETH]);
    expect(getDefaultTokenWhitelist(11155111)).toEqual([NATIVE, TOKENS.ethereumSepolia.USDC, TOKENS.ethereumSepolia.WETH]);
    expect(getDefaultTokenWhitelist(1)).toEqual([NATIVE, TOKENS.ethereum.USDC, TOKENS.ethereum.WETH]);
    expect(getDefaultTokenWhitelist(99999)).toEqual([NATIVE]);
  });
});

describe('arcTestnet: aggregated balances (oracle mocked)', () => {
  const USD = 10n ** 18n;
  /** Oracle answer: 5 USDC held natively AND visible via the 0x3600 ERC-20 view, both priced at $5. */
  function oracleResult(nativeUSD: bigint, aliasUSD: bigint) {
    return [
      [
        { account: TEST_OWNER, balances: [{ token: NATIVE, balance: 0n, usdValue: 0n }], totalUSD: 0n },
        {
          account: TEST_SMART_ACCOUNT,
          balances: [
            { token: NATIVE, balance: 5n * USD, usdValue: nativeUSD },
            { token: ARC_USDC, balance: 5_000_000n, usdValue: aliasUSD },
          ],
          totalUSD: nativeUSD + aliasUSD,
        },
      ],
      nativeUSD + aliasUSD,
    ] as const;
  }

  it('counts the native balance and its ERC-20 view once, and labels native as USDC', async () => {
    const pc = createMockPublicClient({ chain: arcTestnetChain, readContract: vi.fn().mockResolvedValue(oracleResult(5n * USD, 5n * USD)) });
    const res = await getAllBalances(pc, 'arcTestnet', TEST_FACTORY, TEST_OWNER);
    expect(res.grandTotalUSD).toBe(5n * USD);
    expect(res.grandTotalUSDFormatted).toBe('$5');
    expect(res.accounts[1]!.totalUSD).toBe(5n * USD);
    expect(res.accounts[1]!.balances.map((b) => b.symbol)).toEqual(['USDC', 'USDC']);
    expect(res.accounts[1]!.balances[1]!.balanceFormatted).toBe('5');
  });

  it('keeps the oracle total when only one view is priced', async () => {
    const pc = createMockPublicClient({ chain: arcTestnetChain, readContract: vi.fn().mockResolvedValue(oracleResult(0n, 5n * USD)) });
    const res = await getAllBalances(pc, 'arcTestnet', TEST_FACTORY, TEST_OWNER);
    expect(res.grandTotalUSD).toBe(5n * USD);
  });

  it('does not alter totals on chains without a native ERC-20 alias', async () => {
    const pc = createMockPublicClient({ readContract: vi.fn().mockResolvedValue(oracleResult(5n * USD, 5n * USD)) });
    const res = await getAllBalances(pc, 'baseSepolia', TEST_FACTORY, TEST_OWNER);
    expect(res.grandTotalUSD).toBe(10n * USD);
    expect(res.accounts[1]!.balances[0]!.symbol).toBe('ETH');
  });
});
