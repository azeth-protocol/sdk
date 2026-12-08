import type { PublicClient, Chain, Transport } from 'viem';
import { classifyProtection, type AzethContractAddresses, type ProtectionClassification } from '@azeth/common';
import { AzethAccountAbi, GuardianModuleAbi } from '@azeth/common/abis';
import { requireAddress } from '../utils/addresses.js';

/** On-chain owner, guardian and emergency address of an account, with their classification. */
export interface AccountProtection extends ProtectionClassification {
  owner: `0x${string}`; guardian: `0x${string}`; emergencyWithdrawTo: `0x${string}`;
}

/** Read an account's owner (`getOwner`) and guardrails (`getGuardrails`) from the chain in parallel
 *  and classify them with `classifyProtection`. Nothing comes from local state.
 *  @param publicClient - Client for the account's chain
 *  @param addresses - Azeth contract addresses (needs guardianModule)
 *  @param account - Smart account to inspect */
export async function getAccountProtection(
  publicClient: PublicClient<Transport, Chain>, addresses: AzethContractAddresses, account: `0x${string}`,
): Promise<AccountProtection> {
  const guardianModule = requireAddress(addresses, 'guardianModule');
  const [owner, guardrails] = await Promise.all([
    publicClient.readContract({ address: account, abi: AzethAccountAbi, functionName: 'getOwner' }),
    publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getGuardrails', args: [account] }),
  ]);
  const { guardian, emergencyWithdrawTo } = guardrails as { guardian: `0x${string}`; emergencyWithdrawTo: `0x${string}` };
  return { owner, guardian, emergencyWithdrawTo, ...classifyProtection({ owner, account, guardian, emergencyWithdrawTo }) };
}
