import { describe, it, expect, vi } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem';
import { GuardianModuleAbi, PaymentAgreementModuleAbi } from '@azeth/common/abis';
import {
  createGuardianContext, getPendingGuardrailChanges, guardianEvacuate, guardrailsChangeHash, looseningFields,
  vetoGuardrailChange, watchPendingGuardrailChanges,
} from '../../src/account/guardian-actions.js';
import { encodeOperationCallData } from '../../src/utils/operation.js';

const ACCOUNT = getAddress('0x8c5715daa0e9f0917dbe6a563c426f6c7da51dd6');
const GUARDIAN = getAddress('0x1111111111111111111111111111111111111111');
const OTHER = getAddress('0x2222222222222222222222222222222222222222');
const EMERGENCY = getAddress('0x000000000000000000000000000000000000e3e3');
const GM = getAddress('0x62e044a9449eeda268eb7976df306ec97987da82');
const PAM = getAddress('0x285496c6a1251dbe823a05119ad06d88c8edd048');
const TX = ('0x' + 'ab'.repeat(32)) as Hex;
const WAD = 10n ** 18n;
const RAILS = {
  maxTxAmountUSD: 10n * WAD, dailySpendLimitUSD: 100n * WAD, guardianMaxTxAmountUSD: 50n * WAD,
  guardianDailySpendLimitUSD: 500n * WAD, guardian: GUARDIAN, emergencyWithdrawTo: EMERGENCY,
};

function ctx(over: { rails?: typeof RAILS; pending?: { changeHash: Hex; executeAfter: bigint; exists: boolean }; signer?: `0x${string}`; logs?: unknown[] } = {}) {
  const publicClient = {
    chain: { id: 84532 },
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'getGuardrails') return over.rails ?? RAILS;
      if (functionName === 'getPendingChange') return over.pending ?? { changeHash: ('0x' + '00'.repeat(32)) as Hex, executeAfter: 0n, exists: false };
      throw new Error(functionName);
    }),
    simulateContract: vi.fn(async (args: unknown) => ({ request: args })),
    waitForTransactionReceipt: vi.fn(async () => ({ status: 'success', logs: over.logs ?? [] })),
  };
  const guardianWallet = { account: { address: over.signer ?? GUARDIAN }, writeContract: vi.fn(async () => TX) };
  return { publicClient, guardianWallet, c: { publicClient: publicClient as never, guardianWallet: guardianWallet as never, guardianModule: GM, paymentAgreementModule: PAM } };
}

describe('vetoGuardrailChange (direct call by the guardian key)', () => {
  const pending = { changeHash: ('0x' + '77'.repeat(32)) as Hex, executeAfter: 123n, exists: true };

  it('sends vetoGuardrailChange(account) from the guardian wallet after a simulation', async () => {
    const { c, publicClient, guardianWallet } = ctx({ pending });
    const r = await vetoGuardrailChange(c, ACCOUNT);
    expect(r).toEqual({ txHash: TX, account: ACCOUNT, changeHash: pending.changeHash });
    expect(publicClient.simulateContract).toHaveBeenCalledWith(expect.objectContaining({ address: GM, functionName: 'vetoGuardrailChange', args: [ACCOUNT] }));
    expect(guardianWallet.writeContract).toHaveBeenCalledOnce();
  });

  it('refuses a key that is not the account guardian (nothing sent)', async () => {
    const { c, guardianWallet } = ctx({ pending, signer: OTHER });
    await expect(vetoGuardrailChange(c, ACCOUNT)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(guardianWallet.writeContract).not.toHaveBeenCalled();
  });

  it('refuses when nothing is pending', async () => {
    const { c, guardianWallet } = ctx();
    await expect(vetoGuardrailChange(c, ACCOUNT)).rejects.toMatchObject({ code: 'GUARDIAN_REJECTED', details: { reason: 'NO_PENDING_CHANGE' } });
    expect(guardianWallet.writeContract).not.toHaveBeenCalled();
  });
});

describe('guardianEvacuate (direct call by the guardian key)', () => {
  it('evacuates and reports the amount from the GuardianEvacuation event', async () => {
    const topics = encodeEventTopics({ abi: PaymentAgreementModuleAbi, eventName: 'GuardianEvacuation', args: { account: ACCOUNT, token: '0x0000000000000000000000000000000000000000', to: EMERGENCY } });
    const data = encodeAbiParameters([{ type: 'uint256' }], [42n]);
    const { c, publicClient } = ctx({ logs: [{ address: PAM, topics, data }] });
    const r = await guardianEvacuate(c, ACCOUNT, '0x0000000000000000000000000000000000000000');
    expect(r).toEqual({ txHash: TX, account: ACCOUNT, token: '0x0000000000000000000000000000000000000000', to: EMERGENCY, amount: 42n });
    expect(publicClient.simulateContract).toHaveBeenCalledWith(expect.objectContaining({ address: PAM, functionName: 'guardianEvacuate' }));
  });

  it.each([['unset', '0x0000000000000000000000000000000000000000'], ['the account itself', ACCOUNT]])(
    'refuses when the emergency address is %s', async (_l, to) => {
      const { c, guardianWallet } = ctx({ rails: { ...RAILS, emergencyWithdrawTo: to as `0x${string}` } });
      await expect(guardianEvacuate(c, ACCOUNT, '0x0000000000000000000000000000000000000000')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(guardianWallet.writeContract).not.toHaveBeenCalled();
    },
  );

  it('refuses a key that is not the guardian', async () => {
    const { c } = ctx({ signer: OTHER });
    await expect(guardianEvacuate(c, ACCOUNT, '0x0000000000000000000000000000000000000000')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('createGuardianContext', () => {
  const key = ('0x' + '5d'.repeat(32)) as `0x${string}`;
  it('refuses when the guardian key is the owner key', () => {
    expect(() => createGuardianContext({ chain: 'baseSepolia', guardianKey: key, ownerKey: key })).toThrow(/owner key/);
  });
  it('refuses a malformed key without echoing it', () => {
    try { createGuardianContext({ chain: 'baseSepolia', guardianKey: '0x1234' as `0x${string}` }); } catch (e) {
      expect(String((e as Error).message)).not.toContain('0x1234');
    }
  });
  it('derives the guardian address and the module addresses', () => {
    const g = createGuardianContext({ chain: 'baseSepolia', guardianKey: key });
    expect(g.guardian).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(g.guardianModule).toMatch(/^0x/);
    expect(g.paymentAgreementModule).toMatch(/^0x/);
  });
});

describe('getPendingGuardrailChanges (watcher)', () => {
  const proposed = { ...RAILS, dailySpendLimitUSD: 1000n * WAD, emergencyWithdrawTo: OTHER };
  const changeHash = guardrailsChangeHash(proposed);

  function proposalTxInput(): Hex {
    const call = encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'proposeGuardrailChange', args: [proposed] });
    const callData = encodeOperationCallData({ to: GM, value: 0n, data: call }, { validAfter: 1n, validUntil: 601n });
    return encodeFunctionData({
      abi: parseAbi([
        'struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }',
        'function handleOps(PackedUserOperation[] ops, address beneficiary)',
      ]),
      functionName: 'handleOps',
      args: [[{ sender: ACCOUNT, nonce: 0n, initCode: '0x', callData, accountGasLimits: ('0x' + '00'.repeat(32)) as Hex, preVerificationGas: 0n, gasFees: ('0x' + '00'.repeat(32)) as Hex, paymasterAndData: '0x', signature: '0x' }], OTHER],
    });
  }

  function chainClient(now: bigint, executeAfter: bigint, getLogs: () => Promise<unknown[]>) {
    return {
      getBlock: vi.fn(async () => ({ timestamp: now, number: 1_000_000n })),
      readContract: vi.fn(async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
        if (functionName === 'getGuardrails') return RAILS;
        if (functionName === 'getPendingChange') {
          return getAddress(args[0] as string) === ACCOUNT ? { changeHash, executeAfter, exists: true } : { changeHash: ('0x' + '00'.repeat(32)) as Hex, executeAfter: 0n, exists: false };
        }
        throw new Error(functionName);
      }),
      getLogs: vi.fn(getLogs),
      getTransaction: vi.fn(async () => ({ input: proposalTxInput() })),
    };
  }

  it('reports the pending change, its status and the decoded loosening; omits accounts without one', async () => {
    const pc = chainClient(1000n, 1000n + 3600n, async () => [{ transactionHash: TX }]);
    const r = await getPendingGuardrailChanges(pc as never, GM, [ACCOUNT, OTHER]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ account: ACCOUNT, changeHash, status: 'waiting', secondsUntilExecutable: 3600n, proposed, loosens: ['dailySpendLimitUSD', 'emergencyWithdrawTo'] });
  });

  it('marks executable and expired changes', async () => {
    const executable = await getPendingGuardrailChanges(chainClient(5000n, 4000n, async () => []) as never, GM, [ACCOUNT], { lookbackBlocks: 0n });
    expect(executable[0]).toMatchObject({ status: 'executable', proposed: null, loosens: [] });
    const expired = await getPendingGuardrailChanges(chainClient(4000n + 72n * 3600n + 1n, 4000n, async () => []) as never, GM, [ACCOUNT], { lookbackBlocks: 0n });
    expect(expired[0]!.status).toBe('expired');
  });

  it('still reports the change when the RPC refuses the log range (proposed: null)', async () => {
    const r = await getPendingGuardrailChanges(chainClient(1000n, 2000n, async () => { throw new Error('range too large'); }) as never, GM, [ACCOUNT]);
    expect(r[0]).toMatchObject({ status: 'waiting', proposed: null });
  });

  it('shrinks the log range when the RPC refuses it, and still decodes the proposal', async () => {
    let calls = 0;
    const pc = chainClient(1000n, 2000n, async () => {
      calls += 1;
      if (calls <= 2) throw new Error('block range too large');
      return [{ transactionHash: TX }];
    });
    const r = await getPendingGuardrailChanges(pc as never, GM, [ACCOUNT], { lookbackBlocks: 50_000n, logChunk: 10_000n });
    expect(r[0]!.proposed).toEqual(proposed);
    const ranges = pc.getLogs.mock.calls.map((c) => (c[0] as { toBlock: bigint; fromBlock: bigint }).toBlock - (c[0] as { fromBlock: bigint }).fromBlock + 1n);
    expect(ranges).toEqual([10_000n, 5_000n, 2_500n]);
  });

  it('looseningFields lists only what loosens or redirects', () => {
    expect(looseningFields(RAILS, { ...RAILS, maxTxAmountUSD: 1n })).toEqual([]);
    expect(looseningFields(RAILS, { ...RAILS, guardian: OTHER })).toEqual(['guardian']);
  });

  it('watchPendingGuardrailChanges reports a change once per status and stops', async () => {
    const pc = chainClient(1000n, 2000n, async () => []);
    const seen: string[] = [];
    await new Promise<void>((resolve) => {
      const w = watchPendingGuardrailChanges(pc as never, GM, [ACCOUNT], {
        onChange: (c) => { seen.push(c.status); },
      }, { intervalMs: 5, lookbackBlocks: 0n });
      setTimeout(() => { w.stop(); resolve(); }, 60);
    });
    expect(seen).toEqual(['waiting']);
    expect(pc.readContract.mock.calls.length).toBeGreaterThan(2); // it kept polling
  });
});

describe('guardian actions refuse only when the key is the TARGET account\'s owner', () => {
  const pending = { changeHash: ('0x' + '77'.repeat(32)) as Hex, executeAfter: 123n, exists: true };
  function withOwner(owner: `0x${string}`) {
    const publicClient = {
      chain: { id: 84532 },
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === 'getGuardrails') return { ...RAILS, guardian: GUARDIAN };
        if (functionName === 'getPendingChange') return pending;
        if (functionName === 'getOwner') return owner;
        throw new Error(functionName);
      }),
      simulateContract: vi.fn(async (args: unknown) => ({ request: args })),
      waitForTransactionReceipt: vi.fn(async () => ({ status: 'success', logs: [] })),
    };
    const guardianWallet = { account: { address: GUARDIAN }, writeContract: vi.fn(async () => TX) };
    return { guardianWallet, c: { publicClient: publicClient as never, guardianWallet: guardianWallet as never, guardianModule: GM, paymentAgreementModule: PAM } };
  }

  it('a key that owns OTHER accounts may veto for an account it guards', async () => {
    const { c, guardianWallet } = withOwner(OTHER);
    await vetoGuardrailChange(c, ACCOUNT);
    expect(guardianWallet.writeContract).toHaveBeenCalledOnce();
  });

  it('refuses veto and evacuation when the guardian key owns the target account (nothing sent)', async () => {
    const { c, guardianWallet } = withOwner(GUARDIAN);
    await expect(vetoGuardrailChange(c, ACCOUNT)).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: expect.stringContaining('owner key of') });
    await expect(guardianEvacuate(c, ACCOUNT, '0x0000000000000000000000000000000000000000')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(guardianWallet.writeContract).not.toHaveBeenCalled();
  });
});
