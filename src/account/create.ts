import {
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
  type Account,
  keccak256,
  toBytes,
  pad,
  toHex,
} from 'viem';
import { AzethFactoryAbi } from '@azeth/common/abis';
import { AzethError, chainIdToName, getDefaultTokenWhitelist as defaultWhitelistFor, type Guardrails, type AzethContractAddresses } from '@azeth/common';
import { requireAddress } from '../utils/addresses.js';
import { withRetry } from '../utils/retry.js';
import { wrapContractError } from '../utils/errors.js';
import { buildAgentURI, type RegisterParams } from '../registry/register.js';

const ETH_ADDRESS = '0x0000000000000000000000000000000000000000' as `0x${string}`;

/** Derive default token whitelist from chain ID.
 *  Includes the native token (address(0)), USDC, and WETH (not on Arc testnet) so that payment
 *  agreements and other executor-module operations work without manual whitelisting. */
export function getDefaultTokenWhitelist(chainId?: number): `0x${string}`[] {
  const chainName = chainId === undefined ? undefined : chainIdToName(chainId);
  if (chainName) return defaultWhitelistFor(chainName);
  return [ETH_ADDRESS]; // fallback: at least whitelist the native token
}

export interface CreateAccountParams {
  owner: `0x${string}`;
  salt?: `0x${string}`;
  guardrails: Guardrails;
  /** Initial spender (protocol) whitelist; part of the address. Default [] */
  protocols?: readonly `0x${string}`[];
  /** Initial token whitelist; part of the address. Default: the chain's default token whitelist */
  tokens?: readonly `0x${string}`[];
  /** Registry metadata for ERC-8004 trust registry registration.
   *  Pass undefined to skip registration (tokenId will be 0). */
  registry?: RegisterParams;
}

export interface CreateAccountResult {
  account: `0x${string}`;
  tokenId: bigint;
  txHash: `0x${string}`;
  /** How the creation transaction was funded:
   *  'gasless-relay' — the Azeth server relay sponsored gas (createAccountWithSignature);
   *  'direct'        — the owner EOA paid gas with a direct factory transaction
   *                    (fallback when the relay is unreachable or rate-limited). */
  creationPath?: 'gasless-relay' | 'direct';
}

/** The values the account address commits to (the factory's `getAddress` inputs).
 *
 *  The address is derived from owner, salt AND the initial configuration: the guardrails struct
 *  (limits, guardian tiers, guardian, emergency address) and the initial spender (protocol) and
 *  token whitelists, in the order given. The same owner and salt with different limits, guardian
 *  or emergency address give a different address. It matches on another chain only if every one of
 *  these values is identical; token addresses differ between chains, so an account created with the
 *  default token list has a different address on each chain. Never send funds to an address on a chain
 *  where the account has not been created; ask for the address on that chain. The agent URI is not
 *  part of the address. */
export interface AccountAddressParams {
  owner: `0x${string}`;
  salt: `0x${string}`;
  guardrails: Guardrails;
  /** Initial spender (protocol) whitelist, in order */
  protocols: readonly `0x${string}`[];
  /** Initial token whitelist, in order */
  tokens: readonly `0x${string}`[];
}

/** Creation parameters with every value that determines the address filled in. */
export interface ResolvedCreateAccountParams extends AccountAddressParams {
  registry?: RegisterParams;
  /** The agent URI built from `registry` ('' = no registry registration) */
  agentURI: string;
}

/** Fill in the defaults of a creation request once, so the gasless relay path and the direct path
 *  sign, submit and predict the same values (and therefore the same address).
 *
 *  - salt: the number of accounts the owner already has on this chain, when omitted
 *    (one EOA can create up to MAX_ACCOUNTS_PER_OWNER = 100 accounts)
 *  - protocols: [] when omitted
 *  - tokens: the chain's default token whitelist when omitted (native token, USDC, WETH where listed) */
export async function resolveCreateAccountParams(
  publicClient: PublicClient<Transport, Chain>,
  addresses: AzethContractAddresses,
  params: CreateAccountParams,
): Promise<ResolvedCreateAccountParams> {
  let salt: `0x${string}`;
  if (params.salt) {
    salt = params.salt;
  } else {
    const factoryAddress = requireAddress(addresses, 'factory');
    const existing = await withRetry(() => publicClient.readContract({
      address: factoryAddress,
      abi: AzethFactoryAbi,
      functionName: 'getAccountsByOwner',
      args: [params.owner],
    })) as readonly `0x${string}`[];
    salt = pad(toHex(existing.length), { size: 32 });
  }
  return {
    owner: params.owner,
    salt,
    guardrails: params.guardrails,
    protocols: params.protocols ?? [],
    tokens: params.tokens ?? getDefaultTokenWhitelist(publicClient.chain?.id),
    registry: params.registry,
    agentURI: params.registry ? buildAgentURI(params.registry) : '',
  };
}

/** Deploy a new Azeth smart account via the AzethFactory (one-call setup).
 *
 *  Single atomic transaction: deploys ERC-1967 proxy, installs all 4 modules,
 *  registers on ERC-8004 trust registry (optional), and permanently revokes factory access.
 *  The address commits to owner, salt, guardrails and the initial whitelists (see AccountAddressParams).
 */
export async function createAccount(
  publicClient: PublicClient<Transport, Chain>,
  walletClient: WalletClient<Transport, Chain, Account>,
  addresses: AzethContractAddresses,
  params: CreateAccountParams,
): Promise<CreateAccountResult> {
  const factoryAddress = requireAddress(addresses, 'factory');
  const resolved = await resolveCreateAccountParams(publicClient, addresses, params);

  let txHash: `0x${string}`;
  try {
    txHash = await walletClient.writeContract({
      address: factoryAddress,
      abi: AzethFactoryAbi,
      functionName: 'createAccount',
      args: [
        resolved.owner,
        resolved.salt,
        resolved.guardrails,
        resolved.protocols,
        resolved.tokens,
        resolved.agentURI,
      ],
    });
  } catch (err: unknown) {
    throw wrapContractError(err, 'NETWORK_ERROR');
  }

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });

  if (receipt.status === 'reverted') {
    throw new AzethError('Transaction reverted', 'NETWORK_ERROR', { txHash });
  }

  // Parse AccountCreated event from receipt
  // Event: AccountCreated(address indexed account, address indexed owner, bytes32 salt, uint256 tokenId)
  const ACCOUNT_CREATED_TOPIC = keccak256(toBytes('AccountCreated(address,address,bytes32,uint256)'));
  let account: `0x${string}` = '0x0000000000000000000000000000000000000000';
  let tokenId = 0n;

  for (const log of receipt.logs) {
    if (
      log.address.toLowerCase() === factoryAddress.toLowerCase()
      && log.topics[0] === ACCOUNT_CREATED_TOPIC
      && log.topics.length >= 3
    ) {
      // account is the first indexed topic (padded to 32 bytes)
      account = ('0x' + (log.topics[1] ?? '').slice(26)) as `0x${string}`;
      // tokenId is in the data field (non-indexed)
      if (log.data && log.data.length >= 130) {
        // data contains: salt (bytes32) + tokenId (uint256)
        // tokenId is at offset 32 bytes (64 hex chars) after 0x prefix
        tokenId = BigInt('0x' + log.data.slice(66, 130));
      }
      break;
    }
  }

  if (account === '0x0000000000000000000000000000000000000000') {
    // Fallback: the factory's prediction for exactly the values submitted
    account = await getAccountAddress(publicClient, addresses, resolved);
  }

  return { account, tokenId, txHash, creationPath: 'direct' };
}

/** Compute the address an account will have, without deploying it (the factory's `getAddress`).
 *
 *  The address commits to owner, salt, the guardrails struct and the initial protocol and token
 *  whitelists: change any of them and the address changes. It matches on another chain only if every
 *  one of these values is identical (same factory); never send funds to it on a chain where the
 *  account has not been created.
 *  @throws AzethError NETWORK_ERROR when the factory read fails */
export async function getAccountAddress(
  publicClient: PublicClient<Transport, Chain>,
  addresses: AzethContractAddresses,
  params: AccountAddressParams,
): Promise<`0x${string}`> {
  const factoryAddress = requireAddress(addresses, 'factory');

  try {
    return await withRetry(() => publicClient.readContract({
      address: factoryAddress,
      abi: AzethFactoryAbi,
      functionName: 'getAddress',
      args: [params.owner, params.salt, params.guardrails, params.protocols, params.tokens],
    })) as `0x${string}`;
  } catch (err: unknown) {
    throw wrapContractError(err, 'NETWORK_ERROR');
  }
}
