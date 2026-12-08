import { describe, it, expect, vi } from 'vitest';
import { encodeErrorResult, toFunctionSelector, type AbiFunction } from 'viem';
import { AzethAccountAbi, GuardianModuleAbi } from '@azeth/common/abis';
import {
  EXECUTE_USER_OP_SELECTOR,
  decodeOperationWindow,
  encodeOperationCallData,
  maxSelfPaidFeeWei,
  operationRevertedError,
  operationWindow,
  preflightOperation,
} from '../../src/utils/operation.js';

const SENDER = '0xdddddddddddddddddddddddddddddddddddddddd' as const;
const TO = '0x2222222222222222222222222222222222222222' as const;

function op(overrides: Record<string, unknown> = {}) {
  return {
    sender: SENDER,
    nonce: 0n,
    callData: '0x8dd7712f' as `0x${string}`,
    callGasLimit: 300_000n,
    verificationGasLimit: 150_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 1_000_000n,
    maxPriorityFeePerGas: 1_000_000n,
    signature: ('0x' + 'ab'.repeat(65)) as `0x${string}`,
    ...overrides,
  } as Parameters<typeof preflightOperation>[0]['userOperation'];
}

function publicClient(overrides: Record<string, unknown> = {}) {
  return {
    chain: { id: 84532 },
    call: vi.fn().mockResolvedValue({ data: '0x' }),
    readContract: vi.fn().mockResolvedValue([10n ** 18n, 0n]),
    getBalance: vi.fn().mockResolvedValue(10n ** 18n),
    ...overrides,
  } as unknown as Parameters<typeof preflightOperation>[0]['publicClient'];
}

describe('operation format', () => {
  it('EXECUTE_USER_OP_SELECTOR is the selector of AzethAccount.executeUserOp in the generated ABI', () => {
    const fn = AzethAccountAbi.find((x) => x.type === 'function' && x.name === 'executeUserOp') as AbiFunction;
    expect(toFunctionSelector(fn)).toBe(EXECUTE_USER_OP_SELECTOR);
  });

  it('the default window is [now − 60 s, now + 540 s] (span 10 min, under the 30-min maximum)', () => {
    expect(operationWindow(10_000n)).toEqual({ validAfter: 9_940n, validUntil: 10_540n });
  });

  it('round-trips the window through the callData prefix', () => {
    const callData = encodeOperationCallData({ to: TO, value: 1n }, { validAfter: 100n, validUntil: 200n });
    expect(decodeOperationWindow(callData)).toEqual({ validAfter: 100n, validUntil: 200n });
    expect(decodeOperationWindow('0x12345678')).toBeUndefined();
  });

  it('refuses an empty, inverted or over-30-minute window (validation would refuse it)', () => {
    expect(() => encodeOperationCallData({ to: TO }, { validAfter: 100n, validUntil: 100n })).toThrow(/window/);
    expect(() => encodeOperationCallData({ to: TO }, { validAfter: 100n, validUntil: 50n })).toThrow(/window/);
    expect(() => encodeOperationCallData({ to: TO }, { validAfter: 0n, validUntil: 1801n })).toThrow(/30 minutes/);
    expect(() => encodeOperationCallData({ to: TO }, { validAfter: 0n, validUntil: 1800n })).not.toThrow();
  });
});

describe('maxSelfPaidFeeWei (EntryPoint v0.7 prefund, re-review N-1)', () => {
  it('counts (vgl + cgl + pvg) × maxFeePerGas without a paymaster', () => {
    expect(maxSelfPaidFeeWei(op())).toBe(500_000n * 1_000_000n);
  });

  it('is 0 when a real paymaster pays', () => {
    expect(maxSelfPaidFeeWei(op({ paymaster: TO, paymasterVerificationGasLimit: 1n, paymasterPostOpGasLimit: 1n }))).toBe(0n);
  });

  it('counts the paymaster gas limits when the paymaster field is the zero address (the account pays)', () => {
    const zeroPm = op({
      paymaster: '0x0000000000000000000000000000000000000000',
      paymasterVerificationGasLimit: 10_000n,
      paymasterPostOpGasLimit: 5_000n,
    });
    expect(maxSelfPaidFeeWei(zeroPm)).toBe(515_000n * 1_000_000n);
  });
});

describe('preflightOperation', () => {
  it('passes and reports the worst-case fee and budget', async () => {
    const res = await preflightOperation({ publicClient: publicClient(), userOperation: op(), guardianModule: TO });
    expect(res.maxFeeWei).toBe(5n * 10n ** 11n);
    expect(res.feeBudget).toEqual({ budgetWei: 10n ** 18n, usedWei: 0n, remainingWei: 10n ** 18n });
  });

  it('decodes an execution-phase refusal into a refused (not sent, no fee) error', async () => {
    const data = encodeErrorResult({ abi: GuardianModuleAbi, errorName: 'UserOpRefused' });
    const pc = publicClient({ call: vi.fn().mockRejectedValue(Object.assign(new Error('execution reverted'), { data })) });
    await expect(preflightOperation({ publicClient: pc, userOperation: op() }))
      .rejects.toMatchObject({ code: 'GUARDIAN_REJECTED', details: { stage: 'preflight', feePaid: false, reason: 'UserOpRefused' } });
  });

  it('decodes a token Error(string) revert (e.g. insufficient balance)', async () => {
    const data = encodeErrorResult({
      abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
      errorName: 'Error',
      args: ['ERC20: transfer amount exceeds balance'],
    });
    const pc = publicClient({ call: vi.fn().mockRejectedValue(Object.assign(new Error('execution reverted'), { data })) });
    await expect(preflightOperation({ publicClient: pc, userOperation: op() }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE', details: { feePaid: false } });
  });

  it('does not treat an RPC failure as a pass: NETWORK_ERROR, nothing sent', async () => {
    const pc = publicClient({ call: vi.fn().mockRejectedValue(new Error('fetch failed: ECONNRESET')) });
    await expect(preflightOperation({ publicClient: pc, userOperation: op() }))
      .rejects.toMatchObject({ code: 'NETWORK_ERROR', details: { stage: 'preflight', feePaid: false } });
  });

  it('refuses a native send that leaves no room for the fee prefunded from the balance', async () => {
    // fee 5e11, no EntryPoint deposit, balance 1e12, sending 6e11 → 6e11 + 5e11 > 1e12
    const readContract = vi.fn()
      .mockResolvedValueOnce([10n ** 18n, 0n]) // getFeeBudget
      .mockResolvedValueOnce(0n);              // EntryPoint deposit
    const pc = publicClient({ readContract, getBalance: vi.fn().mockResolvedValue(10n ** 12n) });
    await expect(preflightOperation({ publicClient: pc, userOperation: op(), guardianModule: TO, callValue: 6n * 10n ** 11n }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE', details: { feePaid: false } });
  });

  it('skips the fee-budget read when a paymaster pays (fee 0)', async () => {
    const readContract = vi.fn();
    const pc = publicClient({ readContract });
    await preflightOperation({ publicClient: pc, userOperation: op({ paymaster: TO }), guardianModule: TO });
    expect(readContract).not.toHaveBeenCalled();
  });
});

describe('operationRevertedError', () => {
  it('states that the fee was paid and decodes the reason', () => {
    const reason = encodeErrorResult({ abi: GuardianModuleAbi, errorName: 'UserOpExceedsLimits' });
    const err = operationRevertedError({
      success: false, userOpHash: ('0x' + '01'.repeat(32)) as `0x${string}`, actualGasCost: 10n ** 15n, reason,
      receipt: { transactionHash: ('0x' + '02'.repeat(32)) as `0x${string}` },
    });
    expect(err.code).toBe('OPERATION_REVERTED');
    expect(err.details).toMatchObject({ feePaid: true, feePaidWei: '1000000000000000', reason: 'UserOpExceedsLimits', underlyingCode: 'BUDGET_EXCEEDED' });
    expect(err.message).toMatch(/fee of 0\.001 .* was paid/);
  });
});
