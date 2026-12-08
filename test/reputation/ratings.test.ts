import { describe, it, expect, vi, afterEach } from 'vitest';
import { decodeFunctionData, toFunctionSelector, type AbiFunction } from 'viem';
import { REP_V2_1_CONFIG, computeSellerReport, repInputsToJson, type RepInputs } from '@azeth/common';
import { ReputationModuleAbi } from '@azeth/common/abis';
import {
  getRating, getSellerReputation, normalizeRatingValue, rate, respondToRating, verifySellerReputation, withdrawRating,
} from '../../src/reputation/ratings.js';

const REP = '0x3da65dcdd6b652cc4b23324b545c3f93db346f3d' as const;
const ADDRESSES = { reputationModule: REP } as never;
const TX = ('0x' + 'ab'.repeat(32)) as `0x${string}`;

function sac() {
  return { sendTransaction: vi.fn().mockResolvedValue(TX) };
}

describe('ratings ABI (regenerated from the ratings contract)', () => {
  it('has rate / withdraw / respond / ratings with the coordinator\'s selectors', () => {
    const sel = (name: string) => toFunctionSelector(ReputationModuleAbi.find((x) => x.type === 'function' && x.name === name) as AbiFunction);
    expect(sel('rate')).toBe('0x52dfaa55');
    expect(sel('withdraw')).toBe('0x2e1a7d4d');
    expect(sel('respond')).toBe('0x28ecd549');
    expect(ReputationModuleAbi.some((x) => x.type === 'function' && x.name === 'ratings')).toBe(true);
    expect(ReputationModuleAbi.some((x) => x.type === 'function' && (x.name as string) === 'submitOpinion')).toBe(false);
  });
});

describe('normalizeRatingValue', () => {
  it('encodes numbers exactly with their decimals', () => {
    expect(normalizeRatingValue(85.5)).toEqual({ value: 855n, valueDecimals: 1 });
    expect(normalizeRatingValue(-40)).toEqual({ value: -40n, valueDecimals: 0 });
    expect(normalizeRatingValue(100)).toEqual({ value: 100n, valueDecimals: 0 });
    expect(normalizeRatingValue(5n * 10n ** 17n, 18)).toEqual({ value: 5n * 10n ** 17n, valueDecimals: 18 });
  });
  it('refuses values outside [-100, 100] and decimals above 18 (the contract would revert, paying a fee)', () => {
    expect(() => normalizeRatingValue(100.5)).toThrow(/\[-100, 100\]/);
    expect(() => normalizeRatingValue(-101)).toThrow();
    expect(() => normalizeRatingValue(1n, 19)).toThrow(/0 to 18/);
    expect(() => normalizeRatingValue(101n * 10n ** 18n, 18)).toThrow();
    expect(() => normalizeRatingValue(Number.NaN)).toThrow();
  });
});

describe('rate / withdrawRating / respondToRating', () => {
  it('rate sends ReputationModule.rate with all eight fields', async () => {
    const c = sac();
    await rate(c as never, ADDRESSES, { agentId: 7n, value: -60, tag1: 'quality', feedbackURI: 'https://x/why' });
    const call = c.sendTransaction.mock.calls[0]![0];
    expect(call.to).toBe(REP);
    const d = decodeFunctionData({ abi: ReputationModuleAbi, data: call.data });
    expect(d.functionName).toBe('rate');
    expect(d.args).toEqual([7n, -60n, 0, 'quality', '', '', 'https://x/why', '0x' + '00'.repeat(32)]);
  });

  it('rate refuses an out-of-range value before sending', async () => {
    const c = sac();
    await expect(rate(c as never, ADDRESSES, { agentId: 7n, value: 120 })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(c.sendTransaction).not.toHaveBeenCalled();
  });

  it('withdrawRating and respondToRating encode the right calls', async () => {
    const c = sac();
    await withdrawRating(c as never, ADDRESSES, 7n);
    expect(decodeFunctionData({ abi: ReputationModuleAbi, data: c.sendTransaction.mock.calls[0]![0].data }).functionName).toBe('withdraw');
    await respondToRating(c as never, ADDRESSES, { agentId: 7n, client: '0x00000000000000000000000000000000000000c1', feedbackIndex: 3n, responseURI: 'https://x/a' });
    const d = decodeFunctionData({ abi: ReputationModuleAbi, data: c.sendTransaction.mock.calls[1]![0].data });
    expect(d.functionName).toBe('respond');
    expect([d.args![0], String(d.args![1]).toLowerCase(), d.args![2], d.args![3], d.args![4]]).toEqual([7n, '0x00000000000000000000000000000000000000c1', 3n, 'https://x/a', '0x' + '00'.repeat(32)]);
  });

  it('getRating reads ratings(rater, agentId)', async () => {
    const pc = { readContract: vi.fn().mockResolvedValue([3n, true]) };
    expect(await getRating(pc as never, ADDRESSES, '0x00000000000000000000000000000000000000c1', 7n)).toEqual({ feedbackIndex: 3n, active: true });
    expect(pc.readContract.mock.calls[0]![0]).toMatchObject({ address: REP, functionName: 'ratings' });
  });
});

describe('reading reputation through the server (rule rep-v2.1)', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  const buyer = '0x00000000000000000000000000000000000000b1' as const;
  const seller = '0x00000000000000000000000000000000000000a1' as const;
  const usdc = '0x036cbd53842c5426634e7929541ec2318f3dcf7e' as const;
  const asOf = 1_800_000_000;
  const inputs: RepInputs = {
    ruleVersion: REP_V2_1_CONFIG.version, chainId: 84532, asOf,
    transfers: [{ chainId: 84532, emitter: usdc, txHash: ('0x' + '01'.repeat(32)) as `0x${string}`, blockNumber: 10n, logIndex: 0, timestamp: asOf - 1000, from: buyer, to: seller, value: 5_000_000n }],
    ratings: [], responses: [],
    agentWallets: [{ chainId: 84532, agentId: 7n, wallet: seller, timestamp: asOf - 5000, blockNumber: 1n, logIndex: 0 }],
    agentOwners: [{ chainId: 84532, agentId: 7n, owner: seller, timestamp: asOf - 5000, blockNumber: 1n, logIndex: 1 }],
    accounts: [], lists: { operatorServices: { addresses: [], agentIds: [] }, infrastructure: [] },
  };
  const jsonSafe = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

  function serve(report: unknown) {
    globalThis.fetch = vi.fn(async (url: string) => {
      const body = url.includes('/inputs')
        ? { data: { agentId: '7', buyer, ruleVersion: REP_V2_1_CONFIG.version, config: REP_V2_1_CONFIG, inputs: repInputsToJson(inputs) } }
        : { data: report };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
  }

  it('getSellerReputation passes the buyer and chain', async () => {
    const local = computeSellerReport(inputs, { buyer, agentId: 7n }, REP_V2_1_CONFIG);
    serve(jsonSafe(local));
    const r = await getSellerReputation('https://api.example', 7n, { buyer, chain: 'baseSepolia' });
    expect(String((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toBe(`https://api.example/api/v1/reputation/7?buyer=${buyer}&chain=baseSepolia`);
    expect(r.complaints).toBeDefined();
  });

  it('verifySellerReputation recomputes locally with the open rule and reports a match', async () => {
    const local = computeSellerReport(inputs, { buyer, agentId: 7n }, REP_V2_1_CONFIG);
    serve(jsonSafe(local));
    const v = await verifySellerReputation('https://api.example', 7n, { buyer });
    expect(v.matches).toBe(true);
    const asked = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(asked[1]).toContain(`asOf=${asOf}`); // the served result is fetched at the inputs' asOf
  });

  it('verifySellerReputation reports a mismatch when the served result differs from the recomputation', async () => {
    const local = jsonSafe(computeSellerReport(inputs, { buyer, agentId: 7n }, REP_V2_1_CONFIG)) as { publicFacts: { volumeAllTimeUsd: number } };
    local.publicFacts.volumeAllTimeUsd += 1000;
    serve(local);
    expect((await verifySellerReputation('https://api.example', 7n, { buyer })).matches).toBe(false);
  });

  it('maps server errors (unreachable → SERVER_UNAVAILABLE)', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    await expect(getSellerReputation('https://api.example', 7n)).rejects.toMatchObject({ code: 'SERVER_UNAVAILABLE' });
  });
});
