import {
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
  type Account,
  type Hex,
  type Hash,
  http,
  createNonceManager,
  encodeFunctionData,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  toSmartAccount,
  type SmartAccount,
  entryPoint07Abi,
  entryPoint07Address,
  getUserOperationHash,
  estimateUserOperationGas,
  createBundlerClient,
  type BundlerClient,
  type UserOperationRequest,
  type EstimateUserOperationGasParameters,
  type UserOperation,
  formatUserOperationRequest,
  toPackedUserOperation,
} from 'viem/account-abstraction';
import { AzethAccountAbi } from '@azeth/common/abis';
import { createSmartAccountClient, type SmartAccountClient as PermissionlessSmartAccountClient } from 'permissionless';
import {
  AzethError,
  SUPPORTED_CHAINS,
  type ChainConfig,
  type EnvRecord,
  type SupportedChainName,
  getBundlerUrl,
  getPaymasterUrl,
  getServerBundlerUrl,
  hasHostedServer,
  resolveBundlerUrlFromEnv,
  resolvePaymasterUrlFromEnv,
  BUNDLER_ENV_KEYS,
} from '@azeth/common';
import { assertBundlerServesChain, resolveOperationFees } from './bundler.js';
import { decodeRevertData, getRevertData } from './errors.js';
import {
  CALL_GAS_HEADROOM,
  chainTimeSeconds,
  combineCosignedSignature,
  cosignedOwnerDigest,
  decodeOperationCall,
  encodeOperationCallData,
  operationRevertedError,
  operationWindow,
  preflightOperation,
  type OperationCall,
} from './operation.js';
import { createPaymasterMiddleware, createCirclePaymasterMiddleware, type PaymasterPolicy } from './paymaster.js';

/** SmartAccountClient type with concrete SmartAccount (not `SmartAccount | undefined`).
 *  This ensures sendTransaction() doesn't require explicit `account` parameter. */
export type AzethSmartAccountClient = PermissionlessSmartAccountClient<Transport, Chain, SmartAccount>;

export interface SmartAccountClientConfig {
  publicClient: PublicClient<Transport, Chain>;
  walletClient: WalletClient<Transport, Chain, Account>;
  smartAccountAddress: `0x${string}`;
  /** Bundler URL for the public client's chain. A bundler serves ONE chain. Resolution: this value >
   *  `AZETH_BUNDLER_URL_<CHAIN>` > `AZETH_BUNDLER_URL` (default chain only) > chain table + `PIMLICO_API_KEY`
   *  > Azeth server proxy. An explicit URL (the first three) is asked once for `eth_chainId` and refused
   *  when it serves another chain. */
  bundlerUrl?: string;
  /** Paymaster URL for the public client's chain. Resolution: this value > `AZETH_PAYMASTER_URL_<CHAIN>` >
   *  `AZETH_PAYMASTER_URL` (default chain only) > chain table + `PIMLICO_API_KEY`. */
  paymasterUrl?: string;
  /** Client-side sponsorship policy for paymaster gas sponsorship.
   *  Only applies when paymasterUrl is configured. */
  paymasterPolicy?: PaymasterPolicy;
  /** Circle Paymaster address: when set, every operation of this client pays its gas fee in USDC through
   *  it (takes precedence over `paymasterUrl`; no fallback to another way of paying). The account must
   *  have approved the paymaster for USDC beforehand. */
  circlePaymaster?: `0x${string}`;
  /** Optional guardian co-signing key. When set, every UserOperation gets the
   *  130-byte co-signed form (owner 65 bytes over the co-signed digest + guardian
   *  65 bytes over the userOpHash), enabling operations above the standard limits. */
  guardianKey?: `0x${string}`;
  /** Self-guardian path: when the account's on-chain guardian IS the owner EOA, the owner
   *  key produces both parts of the 130-byte co-signed layout GuardianModule expects for
   *  guardian-tier operations (above the standard limits, whitelist additions, stale-price
   *  transfers): the owner part over the co-signed digest and the guardian part over the
   *  userOpHash. Adds no security and removes none: the caller already holds the only key
   *  the guardian check verifies. Ignored when guardianKey is set. */
  selfGuardianCosign?: boolean;
  /** Azeth server URL. Used as bundler fallback on testnet — the server
   *  proxies bundler requests using its own PIMLICO_API_KEY so developers
   *  don't need their own key for getting started. */
  serverUrl?: string;
  /** GuardianModule address. When set, the pre-flight also checks the account's native gas-fee
   *  budget before sending (otherwise only the bundler/EntryPoint does, with an opaque AA24). */
  guardianModule?: `0x${string}`;
  /** Prepare operations for a guardian that signs ELSEWHERE (interactive approval): 130-byte stub signature
   *  and, when the bundler cannot estimate (it simulates without the guardian's signature), a local gas estimate
   *  from the inner call. Such a client only PREPARES operations; they are signed and sent once the guardian's
   *  signature has arrived. */
  externalGuardianCosign?: boolean;
  /** Length of the signed validity window in seconds (default 600; at most 1800). */
  operationValiditySeconds?: bigint;
}

/**
 * Create a viem SmartAccount implementation for an existing deployed AzethAccount.
 *
 * This wraps a deployed AzethAccount v12 smart account as a viem SmartAccount
 * that can be used with permissionless's createSmartAccountClient to submit
 * UserOperations through ERC-4337 EntryPoint v0.7.
 *
 * The signing flow matches GuardianModule expectations:
 * - Computes getUserOperationHash (ERC-4337 standard)
 * - Owner-only: signs EIP-191(userOpHash) (65 bytes)
 * - Co-signed (guardianKey / selfGuardianCosign): owner signs EIP-191(cosignedOwnerDigest(userOpHash)),
 *   guardian signs EIP-191(userOpHash); owner part first (130 bytes)
 */
export async function createAzethSmartAccount(
  publicClient: PublicClient<Transport, Chain>,
  walletClient: WalletClient<Transport, Chain, Account>,
  smartAccountAddress: `0x${string}`,
  guardianKey?: `0x${string}`,
  estimateBundlerClient?: BundlerClient,
  selfGuardianCosign?: boolean,
  options?: { externalGuardianCosign?: boolean; operationValiditySeconds?: bigint },
): Promise<SmartAccount> {
  const externalGuardian = options?.externalGuardianCosign === true && !guardianKey && !selfGuardianCosign;
  const chainId = publicClient.chain?.id;
  if (!chainId) {
    throw new AzethError('Public client must have a chain configured', 'NETWORK_ERROR');
  }

  // Late-bound self-reference so the estimateGas hook (invoked later, inside
  // prepareUserOperation) can pass `account` to estimateUserOperationGas.
  let smartAccountRef: SmartAccount | undefined;

  const account = await toSmartAccount({
    client: publicClient,

    entryPoint: {
      abi: entryPoint07Abi,
      address: entryPoint07Address,
      version: '0.7',
    },

    // Override viem's default time-based nonce key manager.
    // viem defaults to Date.now() as the nonce key, which produces 192-bit
    // timestamp keys (e.g., key=1771722560333). Our EntryPoint nonces live
    // at key=0, so the SDK would sign a UserOp with nonce=(timestamp<<64|seq)
    // while the bundler/EntryPoint expects nonce=(0<<64|seq) — causing AA24.
    nonceKeyManager: createNonceManager({
      source: {
        get() { return 0; },
        set() {},
      },
    }),

    // Return the existing deployed account address
    getAddress: async () => smartAccountAddress,

    // Our account is already deployed — no factory needed
    getFactoryArgs: async () => ({
      factory: undefined,
      factoryData: undefined,
    }),

    // Encode the call into the operation format of this account generation (DESIGN.md P4-1):
    // executeUserOp.selector ‖ uint48 validAfter ‖ uint48 validUntil ‖ execute(bytes32(0), target ‖ value ‖ data).
    // The window is part of the signed userOpHash and enforced by the EntryPoint; it is taken from the
    // chain's clock (validAfter = now − 60 s, validUntil = validAfter + 10 min). One call per operation:
    // the account executes no batches (refused in execution — the op would revert and pay its fee).
    encodeCalls: async (calls) => {
      if (calls.length === 0) {
        throw new AzethError('At least one call is required', 'INVALID_INPUT');
      }
      if (calls.length > 1) {
        throw new AzethError(
          'Azeth accounts execute exactly one call per operation; send the calls as separate operations.',
          'INVALID_INPUT',
          { calls: calls.length },
        );
      }
      const call = calls[0]!;
      const window = operationWindow(await chainTimeSeconds(publicClient), options?.operationValiditySeconds);
      return encodeOperationCallData(
        { to: call.to as `0x${string}`, value: call.value ?? 0n, data: (call.data ?? '0x') as Hex },
        window,
      );
    },

    // Sign a personal message (EIP-191) via the owner EOA
    signMessage: async ({ message }) => {
      return walletClient.signMessage({ message });
    },

    // Sign a UserOperation: compute the ERC-4337 userOpHash and sign it
    signUserOperation: async (userOperation) => {
      const userOpForHash = {
        ...userOperation,
        sender: userOperation.sender ?? smartAccountAddress,
      };
      const hash = getUserOperationHash({
        chainId,
        entryPointAddress: entryPoint07Address,
        entryPointVersion: '0.7',
        userOperation: userOpForHash,
      });

      // Co-signed form (GuardianModule A3-4): the owner signs EIP-191 of
      // keccak256(COSIGNED_USER_OP_TAG ‖ userOpHash) and the guardian signs EIP-191 of userOpHash.
      // The owner part is useless as an owner-only signature, so a bundler cannot strip the guardian
      // part and have the operation included as owner-only.
      if (guardianKey) {
        const ownerSig = await walletClient.signMessage({ message: { raw: cosignedOwnerDigest(hash) } });
        const guardianAccount = privateKeyToAccount(guardianKey);
        const guardianSig = await guardianAccount.signMessage({ message: { raw: hash } });
        return combineCosignedSignature(ownerSig, guardianSig);
      }

      // Self-guardian: the guardian IS the owner EOA. The owner key signs both parts — the owner part
      // over the co-signed digest, the guardian part over the userOpHash (two different signatures).
      if (selfGuardianCosign) {
        const ownerSig = await walletClient.signMessage({ message: { raw: cosignedOwnerDigest(hash) } });
        const guardianSig = await walletClient.signMessage({ message: { raw: hash } });
        return combineCosignedSignature(ownerSig, guardianSig);
      }

      // Owner-only form: EIP-191 personal sign of the userOpHash,
      // sign(keccak256("\x19Ethereum Signed Message:\n32" + hash)) — GuardianModule recovers it from
      // userOpHash.toEthSignedMessageHash().
      return walletClient.signMessage({ message: { raw: hash } });
    },

    // Sign typed data via the owner EOA
    signTypedData: async (typedData) => {
      return walletClient.signTypedData(typedData as Parameters<typeof walletClient.signTypedData>[0]);
    },

    // 65-byte dummy signature for gas estimation.
    // Must be a well-formed ECDSA signature (r=1, s=1, v=27) so tryRecover runs its full
    // path. validateUserOp prices the fee budget even with an invalid signature (gas
    // estimation with stubs), so the estimate covers the validation work; the guardrail
    // checks themselves run in execution (enforceUserOp) and are covered by callGasLimit.
    getStubSignature: async () => {
      const stub65 = ('0x' + '00'.repeat(31) + '01' + '00'.repeat(31) + '01' + '1b') as Hex;
      if (guardianKey || selfGuardianCosign || externalGuardian) {
        // 130-byte stub: two valid ECDSA dummy signatures for owner + guardian —
        // estimation must exercise the same dual-signature validation path that
        // the real signature will take (guardian tier costs more verification gas).
        return (stub65 + stub65.slice(2)) as Hex;
      }
      return stub65;
    },

    // Apply the verification-gas buffer DURING estimation, via viem's account-level
    // estimateGas hook. viem's prepareUserOperation invokes this hook BEFORE it fetches
    // the sending-paymaster signature and BEFORE sendUserOperation signs the owner sig,
    // so the buffered verificationGasLimit is what BOTH signatures cover (no AA34/AA24).
    //
    // This replaces a trailing `client.extend(estimateUserOperationGas)` override that
    // was dead code: permissionless binds prepareUserOperation to the inner bundler
    // client, which a trailing client.extend never reaches — so the bundler's raw
    // (un-buffered) estimate was used and an account's FIRST value-spend of the day
    // (cold daily-spend SSTORE, gated behind the owner-sig check in GuardianModule)
    // deterministically reverted with AA26.
    //
    // Passing `account` to estimateUserOperationGas is recursion-safe: that action
    // re-runs prepareUserOperation WITHOUT the 'gas' property, so this hook is not
    // re-entered. On ANY failure (or when no bundler client is available) we return
    // undefined → viem's own (un-buffered) estimate runs, i.e. never worse than before.
    userOperation: {
      estimateGas: async (userOperation: UserOperationRequest) => {
        if (!smartAccountRef || !estimateBundlerClient) return undefined;
        try {
          const hasPaymaster = Boolean((userOperation as { paymaster?: `0x${string}` }).paymaster);
          const estimate = await estimateUserOperationGas(estimateBundlerClient, {
            account: smartAccountRef,
            // Mirror viem's own estimate call (prepareUserOperation gas step): zeroish
            // defaults so bundlers don't reject nullish gas, plus paymaster gas fields
            // only when a paymaster is present.
            callGasLimit: 0n,
            preVerificationGas: 0n,
            verificationGasLimit: 0n,
            ...(hasPaymaster
              ? { paymasterPostOpGasLimit: 0n, paymasterVerificationGasLimit: 0n }
              : {}),
            ...userOperation,
          } as EstimateUserOperationGasParameters);
          return {
            ...estimate,
            verificationGasLimit: applyVerificationGasBuffer(estimate.verificationGasLimit),
            callGasLimit: applyCallGasHeadroom(estimate.callGasLimit),
          };
        } catch {
          // Guardian-tier operations: the guardian co-signature is checked in EXECUTION against the
          // real userOpHash, so a bundler simulating with a stub signature sees the execution revert
          // and cannot estimate. When this client co-signs, estimate locally instead: execution gas by
          // simulating executeUserOp with a correctly co-signed provisional op.
          if (guardianKey || selfGuardianCosign) {
            try {
              return await estimateCosignedLocally(publicClient, smartAccountRef, userOperation);
            } catch {
              return undefined;
            }
          }
          // The guardian signs elsewhere: no co-signed provisional op can be simulated here. Estimate the inner
          // call from the account and add the execution-check headroom (the guardian's signature is checked at
          // completion by the pre-flight simulation of the real co-signed operation).
          if (externalGuardian) {
            try {
              return await estimateForExternalGuardian(publicClient, smartAccountRef, userOperation);
            } catch {
              return undefined;
            }
          }
          return undefined;
        }
      },
    },
  });

  smartAccountRef = account;
  return account;
}

/** Provisional limits used to sign the op for a local simulation (the hash covers them). */
const LOCAL_ESTIMATE_PROVISIONAL_CALL_GAS = 3_000_000n;
/** verificationGasLimit used for locally estimated (co-signed) operations: validation reads the owner
 *  signature, the fee ring (13 words) and writes one bucket — about 80–135k cold. Unused verification
 *  gas is not penalised by EntryPoint v0.7. */
export const LOCAL_VERIFICATION_GAS_LIMIT = 300_000n;
/** preVerificationGas used for locally estimated (co-signed) operations. A bundler may require more
 *  (it prices calldata and, on OP-stack chains, the L1 data fee); it then refuses the operation (no fee). */
export const LOCAL_PRE_VERIFICATION_GAS = 120_000n;

/** Estimate a co-signed operation without the bundler: sign a provisional version in the co-signed form
 *  (owner over the co-signed digest, guardian over its real userOpHash), simulate `executeUserOp` from the EntryPoint with `eth_estimateGas`, add the
 *  execution headroom. Throws when the simulation reverts (the operation would fail anyway). */
async function estimateCosignedLocally(
  publicClient: PublicClient<Transport, Chain>,
  account: SmartAccount,
  userOperation: UserOperationRequest,
): Promise<{ callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint;
  paymasterVerificationGasLimit?: bigint; paymasterPostOpGasLimit?: bigint }> {
  const hasPaymaster = Boolean((userOperation as { paymaster?: `0x${string}` }).paymaster);
  const provisional = {
    ...userOperation,
    sender: account.address,
    callGasLimit: LOCAL_ESTIMATE_PROVISIONAL_CALL_GAS,
    verificationGasLimit: LOCAL_VERIFICATION_GAS_LIMIT,
    preVerificationGas: LOCAL_PRE_VERIFICATION_GAS,
    // Zero fees: this provisional op is signed and handed to the RPC node for the simulation. If anyone
    // submitted it, it would perform exactly the intended call and pay no fee from the account.
    maxFeePerGas: 0n,
    maxPriorityFeePerGas: 0n,
    ...(hasPaymaster ? { paymasterVerificationGasLimit: 100_000n, paymasterPostOpGasLimit: 100_000n } : {}),
  } as UserOperation<'0.7'>;
  const chainId = publicClient.chain?.id;
  if (!chainId) throw new AzethError('Public client must have a chain configured', 'NETWORK_ERROR');
  const signature = await account.signUserOperation(provisional as Parameters<SmartAccount['signUserOperation']>[0]);
  const hash = getUserOperationHash({
    chainId, entryPointAddress: entryPoint07Address, entryPointVersion: '0.7', userOperation: provisional,
  });
  const gas = await publicClient.estimateGas({
    account: entryPoint07Address,
    to: account.address,
    data: encodeFunctionData({
      abi: AzethAccountAbi,
      functionName: 'executeUserOp',
      args: [toPackedUserOperation({ ...provisional, signature }), hash],
    }),
  });
  return {
    callGasLimit: applyCallGasHeadroom(gas),
    verificationGasLimit: LOCAL_VERIFICATION_GAS_LIMIT,
    preVerificationGas: LOCAL_PRE_VERIFICATION_GAS,
    ...(hasPaymaster ? { paymasterVerificationGasLimit: 100_000n, paymasterPostOpGasLimit: 100_000n } : {}),
  };
}

/** Extra call gas for an operation co-signed by a guardian that signs elsewhere: the guardian signature check in
 *  execution (ECDSA recovery, guardian-tier window read) on top of {@link CALL_GAS_HEADROOM}. */
export const EXTERNAL_COSIGN_CALL_GAS_EXTRA = 60_000n;

/** Estimate an operation whose guardian signature is not available here: `eth_estimateGas` of the inner call from
 *  the account (which includes the 21,000 intrinsic gas, kept as margin) plus the execution-check headroom. Throws
 *  when the inner call itself would revert. */
async function estimateForExternalGuardian(
  publicClient: PublicClient<Transport, Chain>,
  account: SmartAccount,
  userOperation: UserOperationRequest,
): Promise<{ callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint;
  paymasterVerificationGasLimit?: bigint; paymasterPostOpGasLimit?: bigint }> {
  const decoded = decodeOperationCall((userOperation as { callData: Hex }).callData);
  if (!decoded) throw new AzethError('Cannot decode the operation call for a local gas estimate', 'INVALID_INPUT');
  const hasPaymaster = Boolean((userOperation as { paymaster?: `0x${string}` }).paymaster);
  const innerGas = await publicClient.estimateGas({
    account: account.address,
    to: decoded.call.to,
    value: decoded.call.value,
    data: decoded.call.data,
  });
  return {
    callGasLimit: applyCallGasHeadroom(innerGas) + EXTERNAL_COSIGN_CALL_GAS_EXTRA,
    verificationGasLimit: LOCAL_VERIFICATION_GAS_LIMIT,
    preVerificationGas: LOCAL_PRE_VERIFICATION_GAS,
    ...(hasPaymaster ? { paymasterVerificationGasLimit: 100_000n, paymasterPostOpGasLimit: 100_000n } : {}),
  };
}

/**
 * Multiplier (numerator / denominator) applied to the bundler's estimated
 * `verificationGasLimit`.
 *
 * GuardianModule.validateUserOp burns a STATE-DEPENDENT amount of verification
 * gas: oracle staticcalls, a daily-spend SSTORE (cold ~20k / warm ~5k), and a
 * conditional epoch reset. The bundler estimates against on-chain state at
 * estimation time, but that slot can be cold (or the epoch can roll over) by
 * execution time, so the real verification cost can exceed a tight point
 * estimate — deterministically reverting with `AA26 over verificationGasLimit`.
 * A 1.5x buffer absorbs that variance; unused gas is refunded by the EntryPoint,
 * so over-provisioning is safe. This restores the headroom lost when the flat
 * 300K override was removed alongside the v22 GuardianModule estimation fix, but
 * as a proportional multiplier rather than a magic constant.
 *
 * The buffer is applied at GAS-ESTIMATION time (via the smart account's estimateGas
 * hook), NOT as a post-prepare mutation: prepareUserOperation fetches the
 * sending paymaster sponsorship signature and signs the owner signature AFTER the
 * gas step, so bumping verificationGasLimit afterwards would invalidate the
 * paymaster signature (AA34) and the owner signature (AA24). Buffering during
 * estimation means both are computed over the buffered value.
 */
const VERIFICATION_GAS_BUFFER_NUMERATOR = 3n;
const VERIFICATION_GAS_BUFFER_DENOMINATOR = 2n;

/** Apply the verification-gas safety buffer to a bundler estimate.
 *  See {@link VERIFICATION_GAS_BUFFER_NUMERATOR} for why this is needed. */
export function applyVerificationGasBuffer(verificationGasLimit: bigint): bigint {
  return (verificationGasLimit * VERIFICATION_GAS_BUFFER_NUMERATOR) / VERIFICATION_GAS_BUFFER_DENOMINATOR;
}

/** Add the execution-check headroom ({@link CALL_GAS_HEADROOM}) to a bundler `callGasLimit` estimate.
 *  The guardrail checks run in execution since the validation/execution split; their cost depends on
 *  storage that may be cold at inclusion time, and running out of call gas means "included, reverted,
 *  fee paid". */
export function applyCallGasHeadroom(callGasLimit: bigint): bigint {
  return callGasLimit + CALL_GAS_HEADROOM;
}

/**
 * Create a permissionless SmartAccountClient for an AzethAccount.
 *
 * The SmartAccountClient handles the full ERC-4337 flow:
 * 1. Encodes calls via account.encodeCalls()
 * 2. Gets nonce from EntryPoint
 * 3. Estimates gas via bundler
 * 4. Signs UserOp via account.signUserOperation()
 * 5. Submits to bundler via eth_sendUserOperation
 * 6. Waits for receipt and returns transaction hash
 *
 * @param config - Configuration with clients, smart account address, and bundler URL
 * @returns A SmartAccountClient that can be used for sendTransaction/writeContract
 */
export async function createAzethSmartAccountClient(
  config: SmartAccountClientConfig,
): Promise<AzethSmartAccountClient> {
  const { publicClient, walletClient, smartAccountAddress, bundlerUrl, paymasterPolicy } = config;

  const chainId = publicClient.chain?.id;
  if (!chainId) {
    throw new AzethError('Public client must have a chain configured', 'NETWORK_ERROR');
  }

  // Resolve chain name from chain ID for URL resolution
  const chainName = (Object.entries(SUPPORTED_CHAINS) as [SupportedChainName, ChainConfig][])
    .find(([, c]) => c.id === chainId)?.[0];

  const env: EnvRecord = (typeof globalThis.process !== 'undefined' ? globalThis.process.env : undefined) ?? {};

  // Resolve bundler URL: explicit config > per-chain env var > generic env var (default chain only)
  // > chain base URL + API key > server proxy > error.
  // A bundler URL serves ONE chain: the generic AZETH_BUNDLER_URL is never applied to another chain.
  let resolvedBundlerUrl = bundlerUrl;
  // `explicitBundler` is set when the URL was given (config or environment) rather than derived from the
  // chain table: only then can it belong to another chain, so only then is the bundler asked for its chain.
  let explicitBundler: { envKey?: string } | undefined = bundlerUrl ? {} : undefined;
  if (!resolvedBundlerUrl && chainName) {
    const fromEnv = resolveBundlerUrlFromEnv(chainName, env);
    if (fromEnv) {
      resolvedBundlerUrl = fromEnv.url;
      explicitBundler = { envKey: fromEnv.envKey };
    } else {
      resolvedBundlerUrl = getBundlerUrl(chainName, env['PIMLICO_API_KEY']);
    }
  }
  // Fallback: use Azeth server bundler proxy (testnet gas sponsorship).
  // Skipped on chains the hosted server does not serve (Arc testnet): a Pimlico key is required.
  const proxyAvailable = !chainName || hasHostedServer(chainName);
  if (!resolvedBundlerUrl && config.serverUrl && proxyAvailable) {
    resolvedBundlerUrl = getServerBundlerUrl(config.serverUrl, chainId);
  }
  if (!resolvedBundlerUrl && !proxyAvailable && chainName) {
    throw new AzethError(
      `No bundler configured for ${SUPPORTED_CHAINS[chainName].name} (chain ${chainId}): the Azeth server ` +
      'has no bundler proxy for this chain. Set PIMLICO_API_KEY (Pimlico supports this chain) or ' +
      `${BUNDLER_ENV_KEYS[chainName]}, or pass bundlerUrl in AzethKitConfig. Get a free key at https://dashboard.pimlico.io.`,
      'INVALID_INPUT',
      { chainId, chain: chainName },
    );
  }
  if (!resolvedBundlerUrl) {
    throw new AzethError(
      'bundlerUrl is required for UserOperation submission. ' +
      `Set PIMLICO_API_KEY or ${chainName ? BUNDLER_ENV_KEYS[chainName] : 'AZETH_BUNDLER_URL'} env var, or pass bundlerUrl in AzethKitConfig. ` +
      'Get a free key at https://dashboard.pimlico.io or https://portal.cdp.coinbase.com.',
      'INVALID_INPUT',
      { chainId },
    );
  }

  // Defence in depth: an explicitly configured bundler is asked once which chain it serves. A bundler of
  // another chain would answer every operation with "AA20 account not deployed".
  if (explicitBundler) {
    await assertBundlerServesChain({ bundlerUrl: resolvedBundlerUrl, chainId, envKey: explicitBundler.envKey });
  }

  // Resolve paymaster URL: explicit config > per-chain env var > generic env var (default chain only)
  // > chain default (same endpoint as the bundler for Pimlico)
  let resolvedPaymasterUrl = config.paymasterUrl;
  if (!resolvedPaymasterUrl && chainName) {
    resolvedPaymasterUrl = resolvePaymasterUrlFromEnv(chainName, env)?.url
      ?? getPaymasterUrl(chainName, env['PIMLICO_API_KEY']);
  }

  // Bundler client used by the smart account's estimateGas hook to apply the
  // verification-gas buffer during estimation (see createAzethSmartAccount).
  const estimateBundlerClient = createBundlerClient({
    client: publicClient,
    transport: http(resolvedBundlerUrl),
  });

  const smartAccount = await createAzethSmartAccount(
    publicClient,
    walletClient,
    smartAccountAddress,
    config.guardianKey,
    estimateBundlerClient,
    config.selfGuardianCosign,
    { externalGuardianCosign: config.externalGuardianCosign, operationValiditySeconds: config.operationValiditySeconds },
  );

  const bundlerUrlForFees = resolvedBundlerUrl;

  // Build SmartAccountClient config with optional paymaster
  const clientConfig: Parameters<typeof createSmartAccountClient>[0] = {
    account: smartAccount,
    chain: publicClient.chain,
    bundlerTransport: http(resolvedBundlerUrl),
    client: publicClient,
    // Fees: the bundler's own price when it quotes one (hosted bundlers refuse fees below their minimum,
    // which can be far above the chain's estimate), otherwise twice the chain estimate (viem's default).
    // prepareUserOperation runs this hook before gas estimation, the paymaster and the signature, so the
    // signed operation and the pre-flight's fee-budget check see the same values.
    userOperation: {
      estimateFeesPerGas: async () => {
        const fees = await resolveOperationFees(publicClient, bundlerUrlForFees);
        return { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
      },
    },
  };

  // Wire paymaster middleware when URL is available.
  // The middleware handles graceful fallback: if the paymaster rejects or is
  // unreachable, the UserOp falls back to self-paid gas (no crash).
  if (config.circlePaymaster) {
    clientConfig.paymaster = createCirclePaymasterMiddleware(publicClient, config.circlePaymaster);
  } else if (resolvedPaymasterUrl) {
    clientConfig.paymaster = createPaymasterMiddleware(resolvedPaymasterUrl, paymasterPolicy);
  }

  const client = createSmartAccountClient(clientConfig);

  // Every state-changing SDK call goes through sendTransaction. It is replaced by a flow that
  // pre-flights the SIGNED operation (fee budget + execution simulation) before it is sent, and
  // that reports an included-but-reverted operation (fee paid) as an error instead of a tx hash.
  // permissionless' own sendTransaction returns the hash even when UserOperationEvent.success is false.
  const sendTransaction = async (args: SendOperationArgs): Promise<Hash> => sendAzethOperation(
    client as unknown as AzethOperationClient,
    publicClient,
    toOperationCall(args),
    { guardianModule: config.guardianModule },
  );
  Object.assign(client, { sendTransaction });

  // The verification-gas buffer is applied via the smart account's estimateGas hook
  // (see createAzethSmartAccount), NOT a trailing client.extend: permissionless binds
  // sendUserOperation/prepareUserOperation to the inner bundler client, so a trailing
  // client.extend's estimateUserOperationGas override is never consulted (dead code →
  // AA26 on cold daily-spend slots). The hook runs inside prepareUserOperation, before
  // the paymaster and owner signatures, so the buffered limit is covered by both.
  return client as AzethSmartAccountClient;
}

/** Arguments accepted by the Azeth smart account client's `sendTransaction`: a single call, either
 *  flat (`{ to, value, data }`) or as a one-element `calls` array. */
export type SendOperationArgs =
  | { to: `0x${string}`; value?: bigint; data?: Hex }
  | { calls: readonly { to: `0x${string}`; value?: bigint; data?: Hex }[] };

function toOperationCall(args: SendOperationArgs): OperationCall {
  if ('calls' in args) {
    if (args.calls.length !== 1) {
      throw new AzethError(
        'Azeth accounts execute exactly one call per operation; send the calls as separate operations.',
        'INVALID_INPUT',
        { calls: args.calls.length },
      );
    }
    const call = args.calls[0]!;
    return { to: call.to, value: call.value ?? 0n, data: call.data ?? '0x' };
  }
  return { to: args.to, value: args.value ?? 0n, data: args.data ?? '0x' };
}

/** The bundler-client surface {@link sendAzethOperation} needs. */
export interface AzethOperationClient {
  account: SmartAccount;
  prepareUserOperation: (args: { calls: readonly OperationCall[] }) => Promise<UserOperation<'0.7'>>;
  request: (args: { method: 'eth_sendUserOperation'; params: [unknown, `0x${string}`] }, options?: { retryCount?: number }) => Promise<Hash>;
  waitForUserOperationReceipt: (args: { hash: Hash }) => Promise<{
    success: boolean;
    userOpHash: Hash;
    actualGasCost: bigint;
    reason?: string | undefined;
    receipt: { transactionHash: Hash };
  }>;
}

/** Send one call as a UserOperation: prepare (bundler estimate) → sign → pre-flight → send → wait.
 *
 *  - Pre-flight ({@link preflightOperation}) runs on the exact signed operation; a failure throws with
 *    `details.feePaid = false` and nothing is sent.
 *  - An operation that is included but reverts throws `OPERATION_REVERTED` with `details.feePaid = true`
 *    and the fee actually paid.
 *
 *  @returns The transaction hash of the bundle that included the successful operation
 */
export async function sendAzethOperation(
  client: AzethOperationClient,
  publicClient: PublicClient<Transport, Chain>,
  call: OperationCall,
  options?: { guardianModule?: `0x${string}` },
): Promise<Hash> {
  let prepared: UserOperation<'0.7'>;
  try {
    prepared = await client.prepareUserOperation({ calls: [call] });
  } catch (err: unknown) {
    // The bundler simulates execution while estimating gas: a decodable revert there is the same
    // refusal the pre-flight would report — nothing was sent, no fee.
    const revertData = getRevertData(err);
    const decoded = revertData ? decodeRevertData(revertData) : undefined;
    if (decoded) {
      throw new AzethError(
        `${decoded.message} Not sent: if included it would revert and still pay its gas fee.`,
        decoded.code,
        { stage: 'preflight', feePaid: false, reason: decoded.errorName, revertData },
      );
    }
    throw err;
  }
  const signature = await client.account.signUserOperation(prepared as Parameters<SmartAccount['signUserOperation']>[0]);
  const signed = { ...prepared, signature } as UserOperation<'0.7'>;
  return submitSignedOperation(client, publicClient, signed, { guardianModule: options?.guardianModule, callValue: call.value ?? 0n });
}

/** Pre-flight and send an operation that is already fully signed, then wait for it: the same checks as
 *  {@link sendAzethOperation} (nothing is sent when the simulation fails; an included-but-reverted operation throws
 *  `OPERATION_REVERTED`). Used to complete an operation co-signed by a guardian that signed elsewhere.
 *  @returns The transaction hash of the bundle that included the successful operation */
export async function submitSignedOperation(
  client: Pick<AzethOperationClient, 'request' | 'waitForUserOperationReceipt'>,
  publicClient: PublicClient<Transport, Chain>,
  signed: UserOperation<'0.7'>,
  options?: { guardianModule?: `0x${string}`; callValue?: bigint },
): Promise<Hash> {
  await preflightOperation({
    publicClient,
    userOperation: signed,
    guardianModule: options?.guardianModule,
    callValue: options?.callValue ?? 0n,
  });

  const userOpHash = await client.request(
    {
      method: 'eth_sendUserOperation',
      params: [formatUserOperationRequest(signed), entryPoint07Address],
    },
    { retryCount: 0 },
  );
  const receipt = await client.waitForUserOperationReceipt({ hash: userOpHash });
  if (!receipt.success) throw operationRevertedError(receipt);
  return receipt.receipt.transactionHash;
}
