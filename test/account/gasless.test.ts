import { describe, it, expect, vi } from 'vitest';
import {
  concatHex,
  encodeAbiParameters,
  keccak256,
  pad,
  recoverAddress,
  toBytes,
  type Chain,
  type PublicClient,
  type Transport,
  type WalletClient,
  type Account,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { signCreateAccount } from '../../src/account/gasless.js';
import type { ResolvedCreateAccountParams } from '../../src/account/create.js';
import { TEST_ADDRESSES } from '../fixtures/mocks.js';

// The type strings exactly as AzethFactory.sol defines them (GUARDRAILS_TYPEHASH / CREATE_ACCOUNT_TYPEHASH)
const GUARDRAILS_TYPE = 'Guardrails(uint256 maxTxAmountUSD,uint256 dailySpendLimitUSD,uint256 guardianMaxTxAmountUSD,uint256 guardianDailySpendLimitUSD,address guardian,address emergencyWithdrawTo)';
const CREATE_ACCOUNT_TYPE = 'CreateAccount(address owner,bytes32 salt,Guardrails guardrails,bytes32 protocolsHash,bytes32 tokensHash,bytes32 agentURIHash,uint256 nonce)' + GUARDRAILS_TYPE;

const owner = privateKeyToAccount(('0x' + '11'.repeat(32)) as `0x${string}`);
const FACTORY = TEST_ADDRESSES.factory as `0x${string}`;

function packedArrayHash(a: readonly `0x${string}`[]): `0x${string}` {
  return a.length === 0 ? keccak256(new Uint8Array(0)) : keccak256(concatHex(a.map((x) => pad(x, { size: 32 }))));
}

/** The digest AzethFactory.createAccountWithSignature recovers the owner from, rebuilt from the contract source. */
function contractDigest(p: ResolvedCreateAccountParams, chainId: number, nonce: bigint): `0x${string}` {
  const g = p.guardrails;
  const guardrailsHash = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }],
    [keccak256(toBytes(GUARDRAILS_TYPE)), g.maxTxAmountUSD, g.dailySpendLimitUSD, g.guardianMaxTxAmountUSD, g.guardianDailySpendLimitUSD, g.guardian, g.emergencyWithdrawTo],
  ));
  const structHash = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }],
    [keccak256(toBytes(CREATE_ACCOUNT_TYPE)), p.owner, p.salt, guardrailsHash, packedArrayHash(p.protocols), packedArrayHash(p.tokens), keccak256(toBytes(p.agentURI)), nonce],
  ));
  const domainSeparator = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
    [
      keccak256(toBytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
      keccak256(toBytes('AzethFactory')), keccak256(toBytes('1.1')), BigInt(chainId), FACTORY,
    ],
  ));
  return keccak256(concatHex(['0x1901', domainSeparator, structHash]));
}

describe('signCreateAccount — the gasless creation message (EIP-712 type unchanged by A3-1)', () => {
  const params: ResolvedCreateAccountParams = {
    owner: owner.address,
    salt: ('0x' + '00'.repeat(31) + '03') as `0x${string}`,
    guardrails: {
      maxTxAmountUSD: 10n ** 18n, dailySpendLimitUSD: 10n ** 19n, guardianMaxTxAmountUSD: 5n * 10n ** 18n,
      guardianDailySpendLimitUSD: 5n * 10n ** 19n,
      guardian: '0x2222222222222222222222222222222222222222', emergencyWithdrawTo: '0x3333333333333333333333333333333333333333',
    },
    protocols: ['0x4444444444444444444444444444444444444444'],
    tokens: ['0x0000000000000000000000000000000000000000', '0x5555555555555555555555555555555555555555'],
    agentURI: 'data:application/json,{}',
  };

  it('signs the digest the factory rebuilds: owner, salt, guardrails, both whitelists, agent URI and nonce', async () => {
    const publicClient = {
      chain: { id: 84532 },
      readContract: vi.fn().mockResolvedValue(7n),
    } as unknown as PublicClient<Transport, Chain>;
    const walletClient = {
      signTypedData: vi.fn((args: Parameters<typeof owner.signTypedData>[0]) => owner.signTypedData(args)),
    } as unknown as WalletClient<Transport, Chain, Account>;

    const { signature, nonce } = await signCreateAccount(walletClient, publicClient, TEST_ADDRESSES, params);
    expect(nonce).toBe(7n);
    expect(await recoverAddress({ hash: contractDigest(params, 84532, 7n), signature })).toBe(owner.address);
    // A different whitelist (hence a different address) needs a different signature
    const other = { ...params, tokens: [params.tokens[0]!] };
    expect(await recoverAddress({ hash: contractDigest(other, 84532, 7n), signature })).not.toBe(owner.address);
  });
});
