import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFunctionData, erc20Abi, getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getUserOperationHash, entryPoint07Address, type UserOperation } from 'viem/account-abstraction';
import { GuardianModuleAbi } from '@azeth/common/abis';
import {
  FileGuardianRequestStore, buildGuardianRequest, decodeOperationAction, deserializeUserOperation, isGuardianSignature,
  reviewGuardianRequest, serializeUserOperation, signGuardianApproval, tryParseGuardianRequest,
  type GuardianRequestRecord,
} from '../../src/account/guardian-approval.js';
import { decodeOperationCall, encodeOperationCallData, operationWindow, MAX_USER_OP_VALIDITY_SECONDS } from '../../src/utils/operation.js';

const GUARDIAN_KEY = ('0x' + '5d'.repeat(32)) as Hex;
const OWNER_KEY = ('0x' + '0a'.repeat(32)) as Hex;
const guardian = privateKeyToAccount(GUARDIAN_KEY);
const owner = privateKeyToAccount(OWNER_KEY);
const ACCOUNT = getAddress('0x40dca1225b8785cd0a5e6112c63e7c00e3872535');
const RECIPIENT = getAddress('0xad8cbf952f3016124f0e8bc4da8d7c94b5b5116c');
const GM = getAddress('0x2500eedcb62768448b6a3a6421b83dd265b388b0');
const USDC = getAddress('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
const CHAIN = 84532;
const NOW = 1_800_000_000n;
const WAD = 10n ** 18n;

function op(validUntil = NOW + 1400n, amount = 700_000n): UserOperation<'0.7'> {
  return {
    sender: ACCOUNT, nonce: 7n,
    callData: encodeOperationCallData(
      { to: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [RECIPIENT, amount] }) },
      { validAfter: NOW - 60n, validUntil },
    ),
    callGasLimit: 300_000n, verificationGasLimit: 300_000n, preVerificationGas: 120_000n,
    maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 1_000_000n,
    paymaster: getAddress('0x777777777777ec8c7a4c1f8b1b6e2fa25fba6a6e'), paymasterVerificationGasLimit: 100_000n,
    paymasterPostOpGasLimit: 100_000n, paymasterData: '0x1234', signature: '0x',
  };
}

function requestFor(o: UserOperation<'0.7'>, over: Partial<GuardianRequestRecord> = {}) {
  const userOpHash = getUserOperationHash({ chainId: CHAIN, entryPointAddress: entryPoint07Address, entryPointVersion: '0.7', userOperation: o });
  const record: GuardianRequestRecord = {
    requestId: '11111111-2222-3333-4444-555555555555', chainId: CHAIN, account: ACCOUNT, guardian: guardian.address,
    userOperation: serializeUserOperation(o), userOpHash, ownerSignature: ('0x' + '11'.repeat(65)) as Hex,
    operation: { type: 'transfer', description: 'Transfer of $0.70' }, reason: 'EXCEEDS_TX_LIMIT', callValue: '0',
    createdAt: 0, expiresAt: Date.now() + 60_000, status: 'waiting', ...over,
  };
  return { record, request: buildGuardianRequest(record, { maxTxAmountUSD: '$0.5', dailySpendLimitUSD: '$3', guardianMaxTxAmountUSD: '$5', guardianDailySpendLimitUSD: '$15', dailySpentUSD: '$0' }) };
}

function chain(rails: { guardian: `0x${string}` } = { guardian: guardian.address }, accountOwner: `0x${string}` = owner.address) {
  return {
    chain: { id: CHAIN },
    getBlock: vi.fn(async () => ({ timestamp: NOW })),
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'getGuardrails') return rails;
      if (functionName === 'getOwner') return accountOwner;
      if (functionName === 'checkOperation') return [2, { usdValue: (7n * WAD) / 10n }];
      throw new Error(functionName);
    }),
  } as never;
}
const TOKENS = [{ address: USDC, symbol: 'USDC', decimals: 6 }];

describe('operation (de)serialization and decoding', () => {
  it('round-trips an operation without its signature; the hash is unchanged', () => {
    const o = op();
    const back = deserializeUserOperation(JSON.parse(JSON.stringify(serializeUserOperation(o))));
    const h = (x: UserOperation<'0.7'>) => getUserOperationHash({ chainId: CHAIN, entryPointAddress: entryPoint07Address, entryPointVersion: '0.7', userOperation: x });
    expect(h(back)).toBe(h(o));
  });

  it('decodes the single call and the window; the window is capped at 30 minutes', () => {
    const d = decodeOperationCall(op().callData)!;
    expect(d.validUntil).toBe(NOW + 1400n);
    expect(d.call.to).toBe(USDC);
    expect(decodeOperationAction(d.call, { tokens: TOKENS })).toMatchObject({ kind: 'token_transfer', recipient: RECIPIENT, amount: 700_000n, amountFormatted: '0.7 USDC' });
    const w = operationWindow(NOW, 99_999n);
    expect(w.validUntil - w.validAfter).toBe(MAX_USER_OP_VALIDITY_SECONDS);
  });

  it('decodes a whitelist addition and a native transfer', () => {
    const wl = decodeOperationAction({ to: GM, value: 0n, data: encodeFunctionData({ abi: GuardianModuleAbi, functionName: 'setTokenWhitelist', args: [USDC, true] }) }, { guardianModule: GM });
    expect(wl).toMatchObject({ kind: 'whitelist_add', token: USDC });
    expect(decodeOperationAction({ to: RECIPIENT, value: 5n, data: '0x' }, {})).toMatchObject({ kind: 'native_transfer', recipient: RECIPIENT, amount: 5n });
  });

  it('the request message parses back (protocol 1.1, operation included)', () => {
    const { request } = requestFor(op());
    const parsed = tryParseGuardianRequest(JSON.stringify(request))!;
    expect(parsed.version).toBe('1.1');
    expect(parsed.userOperation?.callData).toBe(op().callData);
  });
});

describe('reviewGuardianRequest (the guardian checks before signing)', () => {
  it('verified: hash recomputed, call decoded, dollar value read, signer is the guardian and not the owner', async () => {
    const { request } = requestFor(op());
    const r = await reviewGuardianRequest(chain(), GM, request, guardian.address, TOKENS);
    expect(r.problems).toEqual([]);
    expect(r.verified).toBe(true);
    expect(r.action).toMatchObject({ kind: 'token_transfer', recipient: RECIPIENT, amountFormatted: '0.7 USDC' });
    expect(r.usdValue).toBe((7n * WAD) / 10n);
    expect(r.validUntil).toBe(NOW + 1400n);
  });

  it('a hash that does not match the carried operation is not verified (the description cannot lie)', async () => {
    const { request } = requestFor(op());
    const tampered = { ...request, userOperation: serializeUserOperation(op(NOW + 1400n, 4_000_000n)) };
    const r = await reviewGuardianRequest(chain(), GM, tampered, guardian.address, TOKENS);
    expect(r.verified).toBe(false);
    expect(r.problems.join(' ')).toMatch(/does not match/);
  });

  it('not the guardian, the owner key, an expired operation, or no operation (1.0): not verified', async () => {
    const { request } = requestFor(op());
    expect((await reviewGuardianRequest(chain({ guardian: RECIPIENT }), GM, request, guardian.address)).problems.join(' ')).toMatch(/not the guardian/);
    expect((await reviewGuardianRequest(chain({ guardian: guardian.address }, guardian.address), GM, request, guardian.address)).problems.join(' ')).toMatch(/owner key/);
    const expired = requestFor(op(NOW - 1n)).request;
    expect((await reviewGuardianRequest(chain(), GM, expired, guardian.address)).problems.join(' ')).toMatch(/expired/);
    const legacy = { ...request, version: '1.0' as const, userOperation: undefined };
    expect((await reviewGuardianRequest(chain(), GM, legacy, guardian.address)).verified).toBe(false);
  });

  it('signs only a verified review; the signature is recognised as the guardian\'s over the hash', async () => {
    const { request } = requestFor(op());
    const ok = await reviewGuardianRequest(chain(), GM, request, guardian.address);
    const sig = await signGuardianApproval(ok, guardian);
    expect(await isGuardianSignature(ok.userOpHash, sig, guardian.address)).toBe(true);
    expect(await isGuardianSignature(ok.userOpHash, sig, owner.address)).toBe(false);
    const bad = await reviewGuardianRequest(chain({ guardian: RECIPIENT }), GM, request, guardian.address);
    await expect(signGuardianApproval(bad, guardian)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('FileGuardianRequestStore', () => {
  it('persists a request across instances and refuses a malformed id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'azeth-greq-'));
    try {
      const { record } = requestFor(op());
      await new FileGuardianRequestStore(dir).save(record);
      expect(await new FileGuardianRequestStore(dir).load(record.requestId)).toEqual(record);
      expect(await new FileGuardianRequestStore(dir).load('99999999-0000-0000-0000-000000000000')).toBeUndefined();
      await expect(new FileGuardianRequestStore(dir).load('../etc/passwd')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
