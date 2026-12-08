import { describe, it, expect, vi } from 'vitest';
import { getAccountProtection } from '../../src/account/protection.js';
import { createMockPublicClient, TEST_OWNER, TEST_ACCOUNT, TEST_RECIPIENT, TEST_ADDRESSES } from '../fixtures/mocks.js';

const GUARDIAN = '0x9999999999999999999999999999999999999999';
const chain = (guardian: string, emergencyWithdrawTo: string) => createMockPublicClient({
  readContract: vi.fn().mockImplementation(async ({ functionName }: { functionName: string }) =>
    functionName === 'getOwner' ? TEST_OWNER : { guardian, emergencyWithdrawTo }),
});
const read = (pc: unknown) => getAccountProtection(pc as never, TEST_ADDRESSES, TEST_ACCOUNT);

describe('getAccountProtection', () => {
  it('reads owner + guardrails from the chain and reports a protected account', async () => {
    const pc = chain(GUARDIAN, TEST_RECIPIENT);
    expect(await read(pc)).toEqual({ owner: TEST_OWNER, guardian: GUARDIAN, emergencyWithdrawTo: TEST_RECIPIENT, level: 'protected', reasons: [] });
    expect(pc.readContract).toHaveBeenCalledWith(expect.objectContaining({ address: TEST_ACCOUNT, functionName: 'getOwner' }));
    expect(pc.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'getGuardrails', args: [TEST_ACCOUNT] }));
  });

  it('reports owner defaults and emergency = account as unprotected', async () => {
    // guardian = owner, emergency = owner, guardian = emergency (the last added by the A3 label rule)
    expect((await read(chain(TEST_OWNER, TEST_OWNER))).reasons).toHaveLength(3);
    expect((await read(chain(GUARDIAN, TEST_ACCOUNT))).level).toBe('unprotected');
  });
});
