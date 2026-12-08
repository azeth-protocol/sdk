import { describe, it, expect, vi } from 'vitest';
import { decodeFunctionData, getAddress, type Hex } from 'viem';
import { GuardianModuleAbi } from '@azeth/common/abis';
import {
  applyGuardrailChange, buildProposedGuardrails, cancelGuardrailChange, isStrictlyTightening, proposeGuardrailChange,
} from '../../src/account/limits.js';
import { cancelEmergencyWithdrawal, executeEmergencyWithdrawal, startEmergencyWithdrawal } from '../../src/account/emergency.js';

const ACCOUNT = getAddress('0x40dca1225b8785cd0a5e6112c63e7c00e3872535');
const GUARDIAN = getAddress('0x23073eacbc85d174ead13bd08d0738c925ee6899');
const EMERGENCY = getAddress('0x77dce0584bcbf62b7c6f6e28f4e2d67fe079d687');
const GM = getAddress('0x2500eedcb62768448b6a3a6421b83dd265b388b0');
const USDC = getAddress('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
const TX = ('0x' + 'ab'.repeat(32)) as Hex;
const WAD = 10n ** 18n;
const NOW = 1_800_000_000n;
const RAILS = {
  maxTxAmountUSD: 1n * WAD, dailySpendLimitUSD: 3n * WAD, guardianMaxTxAmountUSD: 5n * WAD,
  guardianDailySpendLimitUSD: 15n * WAD, guardian: GUARDIAN, emergencyWithdrawTo: EMERGENCY,
};
const NO_CHANGE = { changeHash: ('0x' + '00'.repeat(32)) as Hex, executeAfter: 0n, exists: false };

function ctx(state: {
  pending?: { changeHash: Hex; executeAfter: bigint; exists: boolean };
  pendingAfter?: { changeHash: Hex; executeAfter: bigint; exists: boolean };
  emergency?: { token: `0x${string}`; executeAfter: bigint; exists: boolean };
  balance?: bigint;
  now?: bigint;
} = {}) {
  let sent = 0;
  const sendOperation = vi.fn(async () => { sent += 1; return TX; });
  const publicClient = {
    chain: { id: 84532 },
    getBlock: vi.fn(async () => ({ timestamp: state.now ?? NOW })),
    getBalance: vi.fn(async () => state.balance ?? 0n),
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'getGuardrails') return RAILS;
      if (functionName === 'getPendingChange') return (sent > 0 ? state.pendingAfter : undefined) ?? state.pending ?? NO_CHANGE;
      if (functionName === 'getPendingEmergency') return state.emergency ?? { token: '0x0000000000000000000000000000000000000000', executeAfter: 0n, exists: false };
      if (functionName === 'balanceOf') return state.balance ?? 0n;
      throw new Error(functionName);
    }),
  };
  return { sendOperation, publicClient, c: { publicClient: publicClient as never, guardianModule: GM, sendOperation } };
}

function sentCall(sendOperation: ReturnType<typeof vi.fn>) {
  const call = sendOperation.mock.calls[0]![0] as { to: `0x${string}`; value: bigint; data: Hex };
  return { call, decoded: decodeFunctionData({ abi: GuardianModuleAbi, data: call.data }) };
}

describe('buildProposedGuardrails / isStrictlyTightening', () => {
  it('keeps unspecified fields and converts dollars to 18 decimals', () => {
    const p = buildProposedGuardrails(RAILS, { maxTxAmountUSD: 0.5 });
    expect(p).toEqual({ ...RAILS, maxTxAmountUSD: WAD / 2n });
    expect(isStrictlyTightening(RAILS, p)).toBe(true);
  });

  it('a higher limit, a new guardian or a new emergency address is not a tightening', () => {
    expect(isStrictlyTightening(RAILS, buildProposedGuardrails(RAILS, { dailySpendLimitUSD: 4 }))).toBe(false);
    expect(isStrictlyTightening(RAILS, buildProposedGuardrails(RAILS, { guardian: '0x1111111111111111111111111111111111111111' }))).toBe(false);
    expect(isStrictlyTightening(RAILS, buildProposedGuardrails(RAILS, { emergencyWithdrawTo: '0x1111111111111111111111111111111111111111' }))).toBe(false);
  });

  it('refuses no change, a zero address and a non-positive amount', () => {
    expect(() => buildProposedGuardrails(RAILS, { maxTxAmountUSD: 1 })).toThrow(/equal the current/);
    expect(() => buildProposedGuardrails(RAILS, { guardian: '0x0000000000000000000000000000000000000000' })).toThrow(/non-zero/);
    expect(() => buildProposedGuardrails(RAILS, { maxTxAmountUSD: 0 })).toThrow(/positive/);
  });
});

describe('proposeGuardrailChange (owner)', () => {
  it('tightening: sends proposeGuardrailChange with the merged rails and reports it applied now', async () => {
    const { c, sendOperation } = ctx();
    const r = await proposeGuardrailChange(c, ACCOUNT, { maxTxAmountUSD: 0.5 });
    const { call, decoded } = sentCall(sendOperation);
    expect(call.to).toBe(GM);
    expect(decoded.functionName).toBe('proposeGuardrailChange');
    expect(decoded.args[0]).toMatchObject({ maxTxAmountUSD: WAD / 2n, dailySpendLimitUSD: 3n * WAD, guardian: GUARDIAN, emergencyWithdrawTo: EMERGENCY });
    expect(r.outcome).toBe('applied');
    expect(r.message).toMatch(/Applied now/);
    expect(r.loosens).toEqual([]);
  });

  it('loosening: pending, says when it takes effect and that the guardian can veto it', async () => {
    const executeAfter = NOW + 86_400n;
    const { c } = ctx({ pendingAfter: { changeHash: ('0x' + '77'.repeat(32)) as Hex, executeAfter, exists: true } });
    const r = await proposeGuardrailChange(c, ACCOUNT, { maxTxAmountUSD: 2 });
    expect(r.outcome).toBe('pending');
    expect(r.executeAfter).toBe(executeAfter);
    expect(r.loosens).toEqual(['maxTxAmountUSD']);
    expect(r.message).toContain(new Date(Number(executeAfter) * 1000).toISOString());
    expect(r.message).toMatch(/guardian \(0x2307.*\) can veto it/);
  });

  it('refuses any proposal (also a tightening) while a change is pending — nothing sent', async () => {
    const { c, sendOperation } = ctx({ pending: { changeHash: ('0x' + '77'.repeat(32)) as Hex, executeAfter: NOW + 100n, exists: true } });
    await expect(proposeGuardrailChange(c, ACCOUNT, { maxTxAmountUSD: 0.5 })).rejects.toMatchObject({ code: 'GUARDIAN_REJECTED', details: { reason: 'ChangeAlreadyPending' } });
    expect(sendOperation).not.toHaveBeenCalled();
  });

  it('an expired pending change no longer blocks (the contract clears it)', async () => {
    const { c, sendOperation } = ctx({ pending: { changeHash: ('0x' + '77'.repeat(32)) as Hex, executeAfter: NOW - 73n * 3600n, exists: true } });
    await proposeGuardrailChange(c, ACCOUNT, { maxTxAmountUSD: 0.5 });
    expect(sendOperation).toHaveBeenCalledOnce();
  });

  it('refuses a guardian tier below the standard tier (InvalidGuardrails) — nothing sent', async () => {
    const { c, sendOperation } = ctx();
    await expect(proposeGuardrailChange(c, ACCOUNT, { maxTxAmountUSD: 6 })).rejects.toMatchObject({ code: 'INVALID_INPUT', details: { reason: 'InvalidGuardrails' } });
    expect(sendOperation).not.toHaveBeenCalled();
  });
});

describe('applyGuardrailChange / cancelGuardrailChange (owner)', () => {
  const hash = ('0x' + '77'.repeat(32)) as Hex;

  it('refuses before the 24-hour delay has passed, with the due time — nothing sent', async () => {
    const { c, sendOperation } = ctx({ pending: { changeHash: hash, executeAfter: NOW + 600n, exists: true } });
    await expect(applyGuardrailChange(c, ACCOUNT)).rejects.toMatchObject({ code: 'GUARDIAN_REJECTED', details: { reason: 'TimelockNotExpired' } });
    expect(sendOperation).not.toHaveBeenCalled();
  });

  it('refuses an expired change and when nothing is pending', async () => {
    await expect(applyGuardrailChange(ctx({ pending: { changeHash: hash, executeAfter: NOW - 73n * 3600n, exists: true } }).c, ACCOUNT))
      .rejects.toMatchObject({ details: { reason: 'GuardrailChangeExpired' } });
    await expect(applyGuardrailChange(ctx().c, ACCOUNT)).rejects.toMatchObject({ details: { reason: 'NoPendingChange' } });
  });

  it('applies a due change with executeGuardrailChange()', async () => {
    const { c, sendOperation } = ctx({ pending: { changeHash: hash, executeAfter: NOW - 10n, exists: true } });
    const r = await applyGuardrailChange(c, ACCOUNT);
    expect(sentCall(sendOperation).decoded.functionName).toBe('executeGuardrailChange');
    expect(r.txHash).toBe(TX);
  });

  it('cancels a pending change with cancelGuardrailChange(); refuses when none', async () => {
    const { c, sendOperation } = ctx({ pending: { changeHash: hash, executeAfter: NOW + 600n, exists: true } });
    const r = await cancelGuardrailChange(c, ACCOUNT);
    expect(sentCall(sendOperation).decoded.functionName).toBe('cancelGuardrailChange');
    expect(r.cancelledChangeHash).toBe(hash);
    await expect(cancelGuardrailChange(ctx().c, ACCOUNT)).rejects.toMatchObject({ details: { reason: 'NoPendingChange' } });
  });
});

describe('emergency withdrawal (owner)', () => {
  it('start: initiateEmergencyWithdraw(account, token); reports destination and the one-hour delay', async () => {
    const { c, sendOperation } = ctx({ emergency: undefined });
    const r = await startEmergencyWithdrawal(c, ACCOUNT, USDC);
    const { decoded } = sentCall(sendOperation);
    expect(decoded.functionName).toBe('initiateEmergencyWithdraw');
    expect(decoded.args).toEqual([ACCOUNT, USDC]);
    expect(r.destination).toBe(EMERGENCY);
    expect(r.executeAfter).toBe(NOW + 3600n);
    expect(r.message).toMatch(/only to the registered emergency address/);
  });

  it('start: refused while one is waiting — nothing sent', async () => {
    const { c, sendOperation } = ctx({ emergency: { token: USDC, executeAfter: NOW + 100n, exists: true } });
    await expect(startEmergencyWithdrawal(c, ACCOUNT, USDC)).rejects.toMatchObject({ details: { reason: 'ChangeAlreadyPending' } });
    expect(sendOperation).not.toHaveBeenCalled();
  });

  it('execute: refused before it is due; when due sends the whole token balance to the emergency address', async () => {
    await expect(executeEmergencyWithdrawal(ctx({ emergency: { token: USDC, executeAfter: NOW + 100n, exists: true }, balance: 5n }).c, ACCOUNT))
      .rejects.toMatchObject({ details: { reason: 'TimelockNotExpired' } });
    const { c, sendOperation } = ctx({ emergency: { token: USDC, executeAfter: NOW - 100n, exists: true }, balance: 900_000n });
    const r = await executeEmergencyWithdrawal(c, ACCOUNT);
    const call = sendOperation.mock.calls[0]![0] as { to: `0x${string}`; data: Hex };
    expect(call.to).toBe(USDC);
    expect(call.data.startsWith('0xa9059cbb')).toBe(true);
    expect(call.data.toLowerCase()).toContain(EMERGENCY.slice(2).toLowerCase());
    expect(r).toMatchObject({ to: EMERGENCY, amount: 900_000n, token: USDC });
  });

  it('cancel: cancelEmergencyWithdraw(account); refused when nothing is pending', async () => {
    const { c, sendOperation } = ctx({ emergency: { token: USDC, executeAfter: NOW + 100n, exists: true } });
    await cancelEmergencyWithdrawal(c, ACCOUNT);
    expect(sentCall(sendOperation).decoded).toMatchObject({ functionName: 'cancelEmergencyWithdraw', args: [ACCOUNT] });
    await expect(cancelEmergencyWithdrawal(ctx().c, ACCOUNT)).rejects.toMatchObject({ details: { reason: 'NoPendingEmergency' } });
  });
});
