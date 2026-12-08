import { describe, it, expect, vi } from 'vitest';
import { recoverMessageAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { requestGuardianApproval } from '../../src/account/guardian-approval.js';
import { cosignedOwnerDigest } from '../../src/utils/operation.js';
import type { XMTPClient } from '../../src/messaging/xmtp.js';

const owner = privateKeyToAccount(('0x' + '11'.repeat(32)) as Hex);
const guardian = privateKeyToAccount(('0x' + '22'.repeat(32)) as Hex);
const USER_OP_HASH = ('0x' + '5a'.repeat(32)) as Hex;
const ACCOUNT = ('0x' + 'dd'.repeat(20)) as `0x${string}`;
const LIMITS = { maxTxAmountUSD: '1', dailySpendLimitUSD: '1', guardianMaxTxAmountUSD: '1', guardianDailySpendLimitUSD: '1', dailySpentUSD: '0' };

/** XMTP stand-in: the "guardian" answers every request by signing EIP-191(userOpHash), as azeth_guardian_approve does. */
function guardianOverXmtp(): XMTPClient {
  const inbox: { content: string; timestamp: number }[] = [];
  return {
    sendMessage: vi.fn(async ({ content }: { content: string }) => {
      const req = JSON.parse(content) as { requestId: string; userOpHash: Hex };
      const signature = await guardian.signMessage({ message: { raw: req.userOpHash } });
      inbox.push({ content: JSON.stringify({ type: 'azeth:guardian_response', version: '1.0', requestId: req.requestId, decision: 'approved', signature }), timestamp: Date.now() + 1 });
    }),
    getMessagesByPeer: vi.fn(async () => inbox),
  } as unknown as XMTPClient;
}

describe('requestGuardianApproval — co-signed form over messaging (A3-4)', () => {
  it('combines the owner part (co-signed digest) with the guardian part (userOpHash) into a valid 130-byte signature', async () => {
    const ownerPart = await owner.signMessage({ message: { raw: cosignedOwnerDigest(USER_OP_HASH) } });
    const result = await requestGuardianApproval(
      guardianOverXmtp(), guardian.address, USER_OP_HASH, ownerPart, 84532, ACCOUNT,
      { type: 'transfer', description: 'over-limit transfer' }, 'EXCEEDS_TX_LIMIT', LIMITS, { timeoutMs: 2_000, pollIntervalMs: 5 },
    );
    expect(result.status).toBe('approved');
    if (result.status !== 'approved') return;
    const sig = result.combinedSignature;
    expect(sig.length).toBe(2 + 130 * 2);
    expect(await recoverMessageAddress({ message: { raw: cosignedOwnerDigest(USER_OP_HASH) }, signature: sig.slice(0, 132) as Hex })).toBe(owner.address);
    expect(await recoverMessageAddress({ message: { raw: USER_OP_HASH }, signature: ('0x' + sig.slice(132)) as Hex })).toBe(guardian.address);
  });

  it('refuses a malformed owner signature before sending anything', async () => {
    const xmtp = guardianOverXmtp();
    await expect(requestGuardianApproval(
      xmtp, guardian.address, USER_OP_HASH, '0xabcd', 84532, ACCOUNT,
      { type: 'transfer', description: 'over-limit transfer' }, 'EXCEEDS_TX_LIMIT', LIMITS,
    )).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(xmtp.sendMessage).not.toHaveBeenCalled();
  });
});
