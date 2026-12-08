import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PublicClient, Transport, Chain } from 'viem';
import { AzethError } from '@azeth/common';
import {
  assertBundlerServesChain,
  getBundlerChainId,
  getBundlerGasPrice,
  redactEndpoint,
  redactUrlsInText,
  resetBundlerCaches,
  resolveOperationFees,
} from '../../src/utils/bundler.js';

const SECRET = 'pim_SECRETKEY123';
const BASE_SEPOLIA_BUNDLER = `https://api.bundler.example/v2/84532/rpc?apikey=${SECRET}`;

type RpcHandler = (method: string) => { result?: unknown; error?: { code: number; message: string } } | 'network-error';

/** Replace global fetch with a JSON-RPC responder; returns the list of methods that were asked. */
function stubRpc(handler: RpcHandler): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string };
    asked.push(body.method);
    const answer = handler(body.method);
    if (answer === 'network-error') throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...answer }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }));
  return asked;
}

const gasPrice = (slow: bigint, standard: bigint, fast: bigint, priority: bigint) => {
  const tier = (maxFee: bigint) => ({ maxFeePerGas: `0x${maxFee.toString(16)}`, maxPriorityFeePerGas: `0x${priority.toString(16)}` });
  return { slow: tier(slow), standard: tier(standard), fast: tier(fast) };
};

function publicClient(chainId: number, estimate?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) {
  const estimateFeesPerGas = vi.fn().mockResolvedValue(estimate ?? { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n });
  return {
    client: { chain: { id: chainId }, estimateFeesPerGas } as unknown as PublicClient<Transport, Chain>,
    estimateFeesPerGas,
  };
}

beforeEach(() => {
  resetBundlerCaches();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('redactUrlsInText', () => {
  it('drops path and query of every URL in an error text, so no API key is logged', () => {
    const text = 'HTTP request failed. URL: https://api.vendor.example/v2/84532/rpc?apikey=SECRETKEY Details: timeout (see https://docs.vendor.example/errors/PATHKEY).';
    const out = redactUrlsInText(text);
    expect(out).not.toContain('SECRETKEY');
    expect(out).not.toContain('PATHKEY');
    expect(out).toContain('https://api.vendor.example');
    expect(out).toContain('Details: timeout');
  });

  it('leaves a text without URLs unchanged', () => {
    expect(redactUrlsInText('AA21 did not pay prefund')).toBe('AA21 did not pay prefund');
  });
});

describe('redactEndpoint', () => {
  it('keeps scheme and host only: no path, no query string', () => {
    expect(redactEndpoint(BASE_SEPOLIA_BUNDLER)).toBe('https://api.bundler.example');
    expect(redactEndpoint('https://eth.vendor.example/v2/PATHKEY')).toBe('https://eth.vendor.example');
    expect(redactEndpoint('not a url')).toBe('(unparseable URL)');
  });
});

describe('bundler chain check (bug 1 defence in depth)', () => {
  it('asks eth_chainId once per URL and caches the answer', async () => {
    const asked = stubRpc(() => ({ result: '0x14a34' }));
    expect(await getBundlerChainId(BASE_SEPOLIA_BUNDLER)).toBe(84532);
    expect(await getBundlerChainId(BASE_SEPOLIA_BUNDLER)).toBe(84532);
    await assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 84532 });
    expect(asked).toEqual(['eth_chainId']);
  });

  it('passes when the bundler serves the operation chain', async () => {
    stubRpc(() => ({ result: '0x14a34' }));
    await expect(assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 84532 })).resolves.toBeUndefined();
  });

  it('refuses a bundler of another chain: INVALID_INPUT naming both chains and the variable to set', async () => {
    stubRpc(() => ({ result: '0x14a34' })); // Base Sepolia bundler
    const run = assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 5042002, envKey: 'AZETH_BUNDLER_URL' });
    const err = await run.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(AzethError);
    const azethErr = err as AzethError;
    expect(azethErr.code).toBe('INVALID_INPUT');
    expect(azethErr.message).toContain('serves Base Sepolia (chain 84532)');
    expect(azethErr.message).toContain('this operation is for Arc Testnet (chain 5042002)');
    expect(azethErr.message).toContain('from AZETH_BUNDLER_URL');
    expect(azethErr.message).toContain('Set AZETH_BUNDLER_URL_ARC_TESTNET');
    expect(azethErr.details).toMatchObject({
      reason: 'BUNDLER_CHAIN_MISMATCH', bundlerChainId: 84532, operationChainId: 5042002,
      setEnvKey: 'AZETH_BUNDLER_URL_ARC_TESTNET', feePaid: false,
    });
  });

  it('never puts the API key, the query string or the path into the error', async () => {
    stubRpc(() => ({ result: '0x14a34' }));
    const err = await assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 11155111 })
      .then(() => undefined, (e: unknown) => e) as AzethError;
    const text = `${err.message} ${JSON.stringify(err.details)}`;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('apikey');
    expect(text).not.toContain('?');
    expect(text).not.toContain('/v2/84532');
    expect(text).toContain('https://api.bundler.example');
    expect(err.message).toContain('passed as bundlerUrl');
    expect(err.message).toContain('Set AZETH_BUNDLER_URL_ETH_SEPOLIA');
  });

  it('does not block when the bundler does not answer eth_chainId, and asks again next time', async () => {
    const asked = stubRpc(() => 'network-error');
    await expect(assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 5042002 })).resolves.toBeUndefined();
    await expect(assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 5042002 })).resolves.toBeUndefined();
    expect(asked).toEqual(['eth_chainId', 'eth_chainId']);
  });

  it('does not block when the bundler refuses the method', async () => {
    stubRpc(() => ({ error: { code: -32601, message: 'Method not found' } }));
    await expect(assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 5042002 })).resolves.toBeUndefined();
  });

  it('gives a plain remedy for a chain without a per-chain variable', async () => {
    stubRpc(() => ({ result: '0x14a34' }));
    const err = await assertBundlerServesChain({ bundlerUrl: BASE_SEPOLIA_BUNDLER, chainId: 99999 })
      .then(() => undefined, (e: unknown) => e) as AzethError;
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.message).toContain('this operation is for chain 99999');
    expect(err.message).toContain('Pass a bundlerUrl that serves chain 99999');
  });
});

describe('bundler gas price (bug 2)', () => {
  // Live values of 2026-12-05 on Ethereum Sepolia: the chain estimate is far below the bundler's minimum.
  const SEPOLIA_QUOTE = gasPrice(110_276_316n, 115_790_131n, 121_303_947n, 110_000_000n);

  it('returns the bundler\'s "fast" tier from pimlico_getUserOperationGasPrice', async () => {
    const asked = stubRpc(() => ({ result: SEPOLIA_QUOTE }));
    expect(await getBundlerGasPrice(BASE_SEPOLIA_BUNDLER)).toEqual({
      maxFeePerGas: 121_303_947n, maxPriorityFeePerGas: 110_000_000n,
    });
    expect(asked).toEqual(['pimlico_getUserOperationGasPrice']);
  });

  it('returns undefined when the bundler does not offer the method, and stops asking that URL', async () => {
    const asked = stubRpc(() => ({ error: { code: -32601, message: 'Method not found' } }));
    expect(await getBundlerGasPrice(BASE_SEPOLIA_BUNDLER)).toBeUndefined();
    expect(await getBundlerGasPrice(BASE_SEPOLIA_BUNDLER)).toBeUndefined();
    expect(asked).toEqual(['pimlico_getUserOperationGasPrice']);
  });

  it('uses the bundler price as quoted: no multiplier on top (the fee budget is charged with the maximum)', async () => {
    stubRpc(() => ({ result: SEPOLIA_QUOTE }));
    const { client, estimateFeesPerGas } = publicClient(11155111, { maxFeePerGas: 352_311n, maxPriorityFeePerGas: 2n });
    expect(await resolveOperationFees(client, BASE_SEPOLIA_BUNDLER)).toEqual({
      maxFeePerGas: 121_303_947n, maxPriorityFeePerGas: 110_000_000n, source: 'bundler',
    });
    // 704622 (= 2 × the chain estimate) is what the bundler refused; the chain estimate is not consulted.
    expect(estimateFeesPerGas).not.toHaveBeenCalled();
  });

  it('falls back to twice the chain estimate when the bundler quotes no price (other vendors)', async () => {
    stubRpc(() => ({ error: { code: -32601, message: 'Method not found' } }));
    const { client, estimateFeesPerGas } = publicClient(84532, { maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n });
    expect(await resolveOperationFees(client, BASE_SEPOLIA_BUNDLER)).toEqual({
      maxFeePerGas: 14_000_000n, maxPriorityFeePerGas: 2_000_000n, source: 'chain',
    });
    expect(estimateFeesPerGas).toHaveBeenCalledWith({ type: 'eip1559' });
  });

  it('falls back when the bundler is unreachable or answers nonsense', async () => {
    const { client } = publicClient(84532, { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n });
    stubRpc(() => 'network-error');
    expect((await resolveOperationFees(client, 'https://down.example/rpc')).source).toBe('chain');
    stubRpc(() => ({ result: gasPrice(0n, 0n, 0n, 0n) }));
    expect((await resolveOperationFees(client, 'https://zero.example/rpc')).source).toBe('chain');
  });

  it('raises a quote below the chain minimum to the minimum (Arc: 20 gwei) and keeps priority <= max', async () => {
    stubRpc(() => ({ result: gasPrice(1_000_000_000n, 1_000_000_000n, 1_000_000_000n, 1_000_000_000n) }));
    const { client } = publicClient(5042002);
    expect(await resolveOperationFees(client, 'https://arc.example/rpc')).toEqual({
      maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, source: 'bundler',
    });
  });

  it('keeps an Arc quote above the minimum unchanged', async () => {
    stubRpc(() => ({ result: gasPrice(29_000_000_000n, 30_450_000_000n, 31_900_000_000n, 5_500_000_000n) }));
    const { client } = publicClient(5042002);
    expect(await resolveOperationFees(client, 'https://arc.example/rpc')).toEqual({
      maxFeePerGas: 31_900_000_000n, maxPriorityFeePerGas: 5_500_000_000n, source: 'bundler',
    });
  });
});
