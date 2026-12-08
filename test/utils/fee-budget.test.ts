import { describe, it, expect, vi } from 'vitest';
import { encodeErrorResult, type Chain, type PublicClient, type Transport, type WalletClient, type Account } from 'viem';
import { GuardianModuleAbi } from '@azeth/common/abis';
import { FEE_BUDGET_ZERO_NOTICE } from '@azeth/common';
import { refreshFeeBudget } from '../../src/utils/operation.js';

const GM = '0x7777777777777777777777777777777777777777' as const;
const ACCOUNT = '0xdddddddddddddddddddddddddddddddddddddddd' as const;
const TX = ('0x' + 'ab'.repeat(32)) as `0x${string}`;

function clients(opts: { budgets: bigint[]; simulate?: ReturnType<typeof vi.fn> }) {
  const reads = [...opts.budgets];
  const publicClient = {
    readContract: vi.fn(async () => [reads.length > 1 ? reads.shift()! : reads[0]!, 0n] as const),
    simulateContract: opts.simulate ?? vi.fn(async (req: Record<string, unknown>) => ({ request: req })),
    waitForTransactionReceipt: vi.fn(async () => ({ status: 'success' })),
  } as unknown as PublicClient<Transport, Chain>;
  const wallet = {
    account: { address: '0x1111111111111111111111111111111111111111' },
    writeContract: vi.fn(async () => TX),
  } as unknown as WalletClient<Transport, Chain, Account>;
  return { publicClient, wallet };
}

describe('refreshFeeBudget — GuardianModule.refreshFeeBudget(account), a direct call anyone can make', () => {
  it('simulates, sends, and returns the budget that is now set', async () => {
    const { publicClient, wallet } = clients({ budgets: [0n, 5n * 10n ** 15n] });
    const res = await refreshFeeBudget(publicClient, wallet, GM, ACCOUNT);
    expect(publicClient.simulateContract).toHaveBeenCalledWith(expect.objectContaining({ address: GM, functionName: 'refreshFeeBudget', args: [ACCOUNT] }));
    expect(wallet.writeContract).toHaveBeenCalledOnce();
    expect(res).toMatchObject({ txHash: TX, account: ACCOUNT, feeBudget: { budgetWei: 5n * 10n ** 15n } });
  });

  it('refuses without sending when the budget is already set', async () => {
    const { publicClient, wallet } = clients({ budgets: [10n ** 15n] });
    await expect(refreshFeeBudget(publicClient, wallet, GM, ACCOUNT)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(publicClient.simulateContract).not.toHaveBeenCalled();
    expect(wallet.writeContract).not.toHaveBeenCalled();
  });

  it('reports FeeBudgetNotRefreshable (price not fresh yet) with a clear message, nothing sent', async () => {
    const data = encodeErrorResult({ abi: GuardianModuleAbi, errorName: 'FeeBudgetNotRefreshable' });
    const simulate = vi.fn().mockRejectedValue(Object.assign(new Error('execution reverted'), { data }));
    const { publicClient, wallet } = clients({ budgets: [0n], simulate });
    const err = await refreshFeeBudget(publicClient, wallet, GM, ACCOUNT).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'GUARDIAN_REJECTED' });
    expect((err as Error).message).toMatch(/native price is not fresh yet/);
    expect(wallet.writeContract).not.toHaveBeenCalled();
  });

  it('the zero-budget notice says it plainly and names the call', () => {
    expect(FEE_BUDGET_ZERO_NOTICE).toMatch(/^fee budget is 0: no operation that pays its own fee will validate; it can be set once the native price is fresh/);
    expect(FEE_BUDGET_ZERO_NOTICE).toContain('refreshFeeBudget(account)');
  });
});
