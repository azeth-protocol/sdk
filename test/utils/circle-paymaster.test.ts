import { describe, it, expect, vi } from 'vitest';
import type { Chain, PublicClient, Transport } from 'viem';
import { CIRCLE_PAYMASTER_V07, EURC } from '@azeth/common';
import {
  createCirclePaymasterMiddleware,
  CIRCLE_PAYMASTER_POST_OP_MARGIN,
  CIRCLE_PAYMASTER_VERIFICATION_GAS,
} from '../../src/utils/paymaster.js';

describe('Circle Paymaster middleware', () => {
  it('knows the paymaster on Base and Base Sepolia only, and EURC on Arc testnet', () => {
    expect(Object.keys(CIRCLE_PAYMASTER_V07).sort()).toEqual(['base', 'baseSepolia']);
    expect(CIRCLE_PAYMASTER_V07.baseSepolia).toBe('0x31BE08D380A21fc740883c0BC434FcFc88740b58');
    expect(EURC.arcTestnet).toBe('0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a');
  });

  it('names the paymaster with no permit data and a post-operation limit above the paymaster minimum', async () => {
    const readContract = vi.fn(async () => 35_000);
    const publicClient = { readContract } as unknown as PublicClient<Transport, Chain>;
    const paymaster = CIRCLE_PAYMASTER_V07.baseSepolia!;
    const mw = createCirclePaymasterMiddleware(publicClient, paymaster);
    const expected = {
      paymaster,
      paymasterData: '0x',
      paymasterVerificationGasLimit: CIRCLE_PAYMASTER_VERIFICATION_GAS,
      paymasterPostOpGasLimit: 35_000n + CIRCLE_PAYMASTER_POST_OP_MARGIN,
    };
    expect(await mw.getPaymasterStubData({} as never)).toEqual(expected);
    expect(await mw.getPaymasterData({} as never)).toEqual(expected);
    // The paymaster's minimum is read once.
    expect(readContract).toHaveBeenCalledTimes(1);
  });
});
