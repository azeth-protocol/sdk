import {
  createPublicClient,
  createWalletClient,
  http,
  hexToBytes,
  bytesToHex,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
  type Account,
} from 'viem';
import { base, baseSepolia, sepolia as ethereumSepoliaChain, mainnet as ethereumChain } from 'viem/chains';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { entryPoint07Abi, entryPoint07Address, getUserOperationHash, type UserOperation } from 'viem/account-abstraction';
import crypto from 'node:crypto';
import {
  AzethError,
  AZETH_CONTRACTS,
  formatTokenAmount,
  SUPPORTED_CHAINS,
  TOKENS,
  CIRCLE_PAYMASTER_V07,
  arcTestnetChain,
  classifyProtection,
  defaultSpendingLimitsUSD,
  hasHostedServer,
  resolveProtectionAddresses,
  spendingLimitsToWad,
  type ProtectionClassification,
  type SupportedChainName,
  type AzethContractAddresses,
  type RegistryEntry,
  type DiscoveryParams,
  type PaymentAgreement,
  type MessageHandler,
  type XMTPConfig,
  type XMTPConversation,
  type XMTPMessage,
} from '@azeth/common';
import { validateAddress, validateUrl, validatePositiveAmount } from './utils/validation.js';
import { resolveAddresses, requireAddress } from './utils/addresses.js';
import { withRetry } from './utils/retry.js';
import { AzethFactoryAbi, GuardianModuleAbi, PaymentAgreementModuleAbi, TrustRegistryModuleAbi } from '@azeth/common/abis';
import { createAccount, getAccountAddress, resolveCreateAccountParams, type CreateAccountParams, type CreateAccountResult } from './account/create.js';
import { createAccountGasless } from './account/gasless.js';
import { setTokenWhitelist as setTokenWhitelistFn, setProtocolWhitelist as setProtocolWhitelistFn } from './account/guardian.js';
import { getAccountProtection as getAccountProtectionFn, type AccountProtection } from './account/protection.js';
import { getBalance, getAllBalances, type BalanceResult } from './account/balance.js';
import type { AggregatedBalanceResult } from '@azeth/common';
import { transfer, type TransferParams, type TransferResult } from './account/transfer.js';
import { getHistory, type HistoryParams, type TransactionRecord, type HistoryResult } from './account/history.js';
import { deposit, type DepositParams, type DepositResult } from './account/deposit.js';
import { registerOnRegistry, updateMetadata, updateMetadataBatch, type RegisterParams, type RegisterResult, type MetadataUpdate } from './registry/register.js';
import {
  rate as rateFn,
  withdrawRating as withdrawRatingFn,
  respondToRating as respondToRatingFn,
  getRating as getRatingFn,
  getSellerReputation as getSellerReputationFn,
  verifySellerReputation as verifySellerReputationFn,
  type RateParams,
  type RespondParams,
  type RatingRecord,
  type ReputationReadOptions,
  type SellerReportJson,
  type VerifiedReputation,
} from './reputation/ratings.js';
import { discoverServices, getRegistryEntry } from './registry/discover.js';
import { fetch402, type Fetch402Options, type Fetch402Result, type SmartAccountTransferCallback } from './payments/x402.js';
import { smartFetch402 as smartFetch402Fn, type SmartFetch402Options, type SmartFetch402Result } from './payments/smart-fetch.js';
import { createDefaultSsrfGuard } from './payments/ssrf-guard.js';
import { createPaymentAgreement, getAgreement, executeAgreement, executeAgreementAsKeeper, cancelAgreement as cancelAgreementFn, findAgreementWithPayee, getAgreementCount as getAgreementCountFn, canExecutePayment as canExecutePaymentFn, getNextExecutionTime as getNextExecutionTimeFn, getAgreementData as getAgreementDataFn, type CreateAgreementParams, type AgreementResult } from './payments/agreements.js';
import { createSignedFetch } from './auth/erc8128.js';
import { XMTPClient, type SendMessageParams } from './messaging/xmtp.js';
import { AzethEventEmitter, type AzethEventName, type AzethEventListener, type AzethEventMap } from './events/emitter.js';
import { BudgetManager, type BudgetConfig, type BudgetCheckResult, type BudgetTierInput } from './payments/budget.js';
import { createAzethSmartAccountClient, type AzethSmartAccountClient } from './utils/userop.js';
import { readFeeBudget, refreshFeeBudget as refreshFeeBudgetFn, type FeeBudget, type RefreshFeeBudgetResult } from './utils/operation.js';
import { PaymentSlotManager } from './payments/slots.js';
import { listPaymentBatches as listPaymentBatchesFn, releasePaymentBatches as releasePaymentBatchesFn, type PaymentBatchList, type ReleasePaymentBatchesResult } from './payments/slot-batches.js';
import {
  applyGuardrailChange, cancelGuardrailChange, proposeGuardrailChange, readGuardrails,
  type AccountOperationContext, type ApplyGuardrailChangeResult, type CancelGuardrailChangeResult,
  type GuardrailChangeInput, type ProposeGuardrailChangeResult,
} from './account/limits.js';
import {
  cancelEmergencyWithdrawal as cancelEmergencyFn, executeEmergencyWithdrawal as executeEmergencyFn,
  startEmergencyWithdrawal as startEmergencyFn,
  type ExecuteEmergencyWithdrawalResult, type StartEmergencyWithdrawalResult,
} from './account/emergency.js';
import { getPendingGuardrailChanges, type PendingGuardrailChange } from './account/guardian-actions.js';
import {
  FileGuardianRequestStore, GUARDIAN_REQUEST_EXPIRY_MARGIN_SECONDS, GUARDIAN_REQUEST_VALIDITY_SECONDS,
  MemoryGuardianRequestStore, buildGuardianRequest, checkForGuardianResponse, deserializeUserOperation,
  isGuardianSignature, reviewGuardianRequest, serializeUserOperation, signGuardianApproval,
  tryParseGuardianRequest, tryParseGuardianResponse,
  type GuardianApprovalRequest, type GuardianApprovalResponse, type GuardianCosignCompletion, type GuardianCosignRequest,
  type GuardianRequestRecord, type GuardianRequestStore, type InboxGuardianRequest,
} from './account/guardian-approval.js';
import { submitSignedOperation, type AzethOperationClient } from './utils/userop.js';
import { chainTimeSeconds, combineCosignedSignature, cosignedOwnerDigest, decodeOperationCall, type OperationCall } from './utils/operation.js';
import { decodeRevertData, getRevertData } from './utils/errors.js';
import { FileSlotStore, MemorySlotStore, type SlotStore } from './payments/slot-store.js';
import type { PaymasterPolicy } from './utils/paymaster.js';
/** viem Chain objects per supported chain name */
const VIEM_CHAINS: Record<SupportedChainName, Chain> = {
  base,
  baseSepolia,
  ethereumSepolia: ethereumSepoliaChain,
  ethereum: ethereumChain,
  arcTestnet: arcTestnetChain,
};

export interface AzethKitConfig {
  /** The account owner's private key */
  privateKey: `0x${string}`;
  /** Chain to connect to */
  chain: SupportedChainName;
  /** Custom RPC URL (optional) */
  rpcUrl?: string;
  /** Azeth server URL for indexed data and message relay */
  serverUrl?: string;
  /** ERC-4337 bundler URL for UserOperation submission.
   *  Required for state-changing smart account operations (transfers, payments, reputation).
   *  A bundler URL serves ONE chain — pass the bundler of `chain`.
   *  Resolution: explicit value > AZETH_BUNDLER_URL_<CHAIN> env (e.g. AZETH_BUNDLER_URL_ETH_SEPOLIA) >
   *  AZETH_BUNDLER_URL env (only when `chain` is the default chain: AZETH_CHAIN, or baseSepolia when unset) >
   *  SUPPORTED_CHAINS default + PIMLICO_API_KEY > error. An explicit URL that serves another chain is refused
   *  before the first operation (INVALID_INPUT).
   *  Get a free key at https://dashboard.pimlico.io or https://portal.cdp.coinbase.com. */
  bundlerUrl?: string;
  /** ERC-4337 paymaster URL for gas sponsorship (optional).
   *  When provided, the paymaster will sponsor gas for UserOperations.
   *  Resolution: explicit value > AZETH_PAYMASTER_URL_<CHAIN> env > AZETH_PAYMASTER_URL env (default chain
   *  only, as for the bundler) > SUPPORTED_CHAINS default.
   *  When not configured, UserOps use self-paid gas (no single point of failure). */
  paymasterUrl?: string;
  /** Client-side sponsorship policy for paymaster gas sponsorship (optional).
   *  Defense-in-depth layer on top of the paymaster's server-side policies.
   *  Only applies when a paymaster is configured. */
  paymasterPolicy?: PaymasterPolicy;
  /** Pay the gas fee of every operation in USDC through Circle Paymaster (EntryPoint v0.7; Base and Base
   *  Sepolia). The account must first allow the paymaster as a spender (`setProtocolWhitelist`, needs the
   *  guardian) and approve it for USDC (`approveUsdcGas`); that approval counts against the limits when
   *  granted. Creating the client fails on a chain without this paymaster. */
  gasInUsdc?: boolean;
  /** Override contract addresses (merged with chain defaults) */
  contractAddresses?: Partial<AzethContractAddresses>;
  /** XMTP messaging configuration (optional — messaging lazy-initializes on first use) */
  xmtp?: XMTPConfig;
  /** Budget configuration for x402 payments.
   *  When provided, enables reputation-aware spending limits. */
  budget?: BudgetConfig;
  /** Optional guardian co-signing key.
   *  Used to derive the guardian address for account creation and for interactive XMTP approval.
   *  Only auto-signs UserOperations when `guardianAutoSign` is also set to `true`.
   *  The address derived from this key must match the guardian set in the account's guardrails. */
  guardianKey?: `0x${string}`;
  /** When true AND guardianKey is set, the SDK auto-appends a guardian co-signature
   *  to every UserOperation, enabling operations that exceed standard spending limits.
   *  Must be explicitly set to `true` — defaults to `false` (guardian must confirm via XMTP). */
  guardianAutoSign?: boolean;
  /** Where reserved payment-slot allocation is persisted (per account, chain and token). Default: in memory.
   *  Short-lived processes (one client per call) must pass a persistent store such as `FileSlotStore`, or the
   *  retry rule (a retry re-sends the same signed payment) cannot work across calls. */
  slotStore?: SlotStore;
  /** Shorthand for `slotStore: new FileSlotStore(slotStoreDir)` (ignored when `slotStore` is set). */
  slotStoreDir?: string;
  /** Where the owner's pending guardian co-signature requests are kept until completed. Default: in memory.
   *  Short-lived processes (one client per call) must pass a persistent store, or a request cannot be completed
   *  from another call. */
  guardianRequestStore?: GuardianRequestStore;
  /** Shorthand for `guardianRequestStore: new FileGuardianRequestStore(guardianRequestDir)`. */
  guardianRequestDir?: string;
}

/** Simplified account creation — auto-fills owner, guardrails, and wraps into registry.
 *  Use this when you want sensible defaults without manual guardrail configuration. */
export interface SimpleCreateAccountParams {
  /** Display name for the trust registry entry */
  name: string;
  /** Entity type: 'agent', 'service', or 'infrastructure' */
  entityType: 'agent' | 'service' | 'infrastructure';
  /** Human-readable description */
  description: string;
  /** Service capabilities for discovery (e.g., ['weather-data', 'price-feed']) */
  capabilities?: string[];
  /** Service endpoint URL */
  endpoint?: string;
  /** Max per-transaction amount in USD; fractions down to $0.000001 are kept exactly
   *  (default: 100 on testnets, 50 on mainnets). Guardian tier: 5x. */
  maxTxAmountUSD?: number;
  /** Spending limit in USD for any 24 hours (rolling; default: 1000 on testnets, 500 on mainnets). Guardian tier: 5x. */
  dailySpendLimitUSD?: number;
  /** Guardian address for co-signing high-value txs (default: the owner, which makes the account
   *  UNPROTECTED; see `protection` in the result) */
  guardian?: `0x${string}`;
  /** Emergency withdrawal destination (default: the owner, which makes the account UNPROTECTED) */
  emergencyWithdrawTo?: `0x${string}`;
}

/** Result of `AzethKit.createAccount()`: the created account plus its protection classification
 *  (`level: 'unprotected'` when the guardian or emergency address is the owner, or the emergency
 *  address is the account itself; the owner key alone can then move all funds). */
export type KitCreateAccountResult = CreateAccountResult & { protection: ProtectionClassification };

/** Attach the protection classification of the guardrails just deployed. */
function withProtection(result: CreateAccountResult, params: CreateAccountParams): KitCreateAccountResult {
  const { guardian, emergencyWithdrawTo } = params.guardrails;
  return { ...result, protection: classifyProtection({ owner: params.owner, account: result.account, guardian, emergencyWithdrawTo }) };
}

/** Result from pay() — fetch402 result with auto-parsed response body */
export interface PayResult {
  /** Parsed response body (JSON object or raw text string) */
  data: unknown;
  /** Raw HTTP response (body already consumed) */
  response: Response;
  /** Whether an x402 payment was made */
  paymentMade: boolean;
  /** Payment amount in token base units (e.g., USDC with 6 decimals) */
  amount?: bigint;
  /** On-chain transaction hash of the payment */
  txHash?: `0x${string}`;
  /** Response time in milliseconds */
  responseTimeMs?: number;
  /** Whether on-chain settlement was verified */
  settlementVerified: boolean;
  /** How access was obtained — see Fetch402Result.paymentMethod.
   *  'agreement' = access granted via an active on-chain payment agreement. */
  paymentMethod: 'x402' | 'smart-account' | 'smart-account-slot' | 'session' | 'agreement' | 'none';
  /** Slot details when the payment used a reserved payment slot. */
  slot?: { batchId: bigint; index: bigint; reused: boolean; reservationTxHash?: `0x${string}`; releaseTxHashes?: `0x${string}`[]; note?: string };
}

/** AzethKit -- Trust Infrastructure SDK for the Machine Economy
 *
 *  Provides Phase 0 methods for machine participants:
 *  - create: Deploy a smart account + trust registry entry
 *  - transfer: Send ETH or tokens to another participant
 *  - getBalance: Check account balances
 *  - getHistory: Get transaction history
 *  - fetch402: Pay for x402-gated services (with budget enforcement)
 *  - publishService: Register on the trust registry
 *  - discoverServices: Find services by capability + reputation
 *  - createPaymentAgreement: Set up recurring payments
 *  - rate / withdrawRating / respondToRating: ratings through the ReputationModule
 *  - getReputation / verifyReputation: a seller's standing under the open rule rep-v2.1
 *  - sendMessage: Send XMTP encrypted messages
 *  - onMessage: Listen for incoming messages
 *  - canReach: Check if an address is reachable on XMTP
 *
 *  Events: on('beforePayment'), on('afterPayment'), on('paymentError'),
 *          on('beforeTransfer'), on('afterTransfer'), on('transferError')
 */
export class AzethKit {
  readonly address: `0x${string}`;
  readonly chainName: SupportedChainName;
  readonly addresses: AzethContractAddresses;
  readonly publicClient: PublicClient<Transport, Chain>;
  private readonly walletClient: WalletClient<Transport, Chain, Account>;
  readonly serverUrl: string;

  /** All smart account addresses owned by this EOA, resolved from factory.
   *  null until createAccount() is called or resolveSmartAccount() resolves them. */
  private _smartAccounts: `0x${string}`[] | null = null;

  /** H-2 fix: Private key stored as Uint8Array for proper zeroing in destroy() */
  private _privateKeyBytes: Uint8Array;
  /** MEDIUM-7 fix: Track destroyed state to prevent use-after-destroy.
   *  H-6 fix (internal review #8): All state-changing methods now check this flag. */
  private _destroyed = false;
  private readonly _xmtpConfig: XMTPConfig | undefined;
  private _messaging: XMTPClient | null = null;
  private _messagingInitPromise: Promise<void> | null = null;

  /** Event emitter for lifecycle hooks */
  readonly events: AzethEventEmitter;

  /** Budget manager for x402 spending limits */
  readonly budget: BudgetManager;

  /** ERC-4337 bundler URL for UserOperation submission */
  private readonly _bundlerUrl: string | undefined;
  /** ERC-4337 paymaster URL for gas sponsorship */
  private readonly _paymasterUrl: string | undefined;
  /** Client-side paymaster sponsorship policy */
  private readonly _paymasterPolicy: PaymasterPolicy | undefined;
  /** Circle Paymaster of this chain when operations pay their gas fee in USDC (config `gasInUsdc`). */
  private _circlePaymaster: `0x${string}` | undefined;
  /** Guardian co-signing key — used for address derivation and optional auto-signing */
  private readonly _guardianKey: `0x${string}` | undefined;
  /** When true, auto-append guardian co-signature to every UserOp */
  private readonly _guardianAutoSign: boolean;
  /** Cached SmartAccountClient instances keyed by smart account address */
  private readonly _smartAccountClients: Map<string, AzethSmartAccountClient> = new Map();
  /** Cache of per-account self-guardian detection (guardian == owner EOA).
   *  Guardian changes require a 24h on-chain timelock, so a per-instance cache
   *  cannot go stale within a kit's lifetime in any practical scenario. */
  private readonly _selfGuardianCache: Map<string, boolean> = new Map();
  /** Persisted reserved-slot allocation (memory by default; MCP/CLI pass a FileSlotStore). */
  private readonly _slotStore: SlotStore;
  /** Payment slot managers per smart account. */
  private readonly _slotManagers: Map<string, PaymentSlotManager> = new Map();
  /** Owner's pending guardian co-signature requests. */
  private readonly _guardianRequests: GuardianRequestStore;
  /** Clients that prepare operations for a guardian signing elsewhere, per smart account. */
  private readonly _externalGuardianClients: Map<string, AzethSmartAccountClient> = new Map();

  private constructor(
    address: `0x${string}`,
    chainName: SupportedChainName,
    addresses: AzethContractAddresses,
    publicClient: PublicClient<Transport, Chain>,
    walletClient: WalletClient<Transport, Chain, Account>,
    serverUrl: string,
    privateKey: `0x${string}`,
    xmtpConfig?: XMTPConfig,
    budgetConfig?: BudgetConfig,
    bundlerUrl?: string,
    paymasterUrl?: string,
    paymasterPolicy?: PaymasterPolicy,
    guardianKey?: `0x${string}`,
    guardianAutoSign?: boolean,
    slotStore?: SlotStore,
    guardianRequestStore?: GuardianRequestStore,
  ) {
    this.address = address;
    this.chainName = chainName;
    this.addresses = addresses;
    this.publicClient = publicClient;
    this.walletClient = walletClient;
    this.serverUrl = serverUrl;
    this._privateKeyBytes = hexToBytes(privateKey);
    this._xmtpConfig = xmtpConfig;
    this.events = new AzethEventEmitter();
    this.budget = new BudgetManager(budgetConfig);
    this._bundlerUrl = bundlerUrl;
    this._paymasterUrl = paymasterUrl;
    this._paymasterPolicy = paymasterPolicy;
    this._guardianKey = guardianKey;
    this._guardianAutoSign = guardianAutoSign === true;
    this._slotStore = slotStore ?? new MemorySlotStore();
    this._guardianRequests = guardianRequestStore ?? new MemoryGuardianRequestStore();
  }

  /** Create an AzethKit instance from a private key
   *
   *  This connects to the chain and sets up clients for the owner's address.
   *  Call publishService() to register on the trust registry if not already registered.
   */
  static async create(config: AzethKitConfig): Promise<AzethKit> {
    // LOW-1 fix: Validate private key format before viem's privateKeyToAccount,
    // which gives an unhelpful error for malformed keys.
    if (!/^0x[0-9a-fA-F]{64}$/.test(config.privateKey)) {
      throw new AzethError(
        'Invalid private key format — expected 0x-prefixed 32-byte hex string (66 chars total)',
        'INVALID_INPUT',
        { field: 'privateKey' },
      );
    }

    const chain = VIEM_CHAINS[config.chain];
    const rpcUrl = config.rpcUrl ?? SUPPORTED_CHAINS[config.chain].rpcDefault;

    const account = privateKeyToAccount(config.privateKey);
    const addresses = resolveAddresses(config.chain, config.contractAddresses);

    const publicClient = createPublicClient({
      chain,
      transport: http(rpcUrl),
    }) as PublicClient<Transport, Chain>;

    const walletClient = createWalletClient({
      account,
      chain,
      transport: http(rpcUrl),
    }) as WalletClient<Transport, Chain, Account>;

    const serverUrl = config.serverUrl ?? 'https://api.azeth.ai';

    // Validate server URL format
    if (config.serverUrl) {
      try {
        const parsed = new URL(config.serverUrl);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new AzethError('Server URL must use HTTP or HTTPS', 'INVALID_INPUT', { field: 'serverUrl' });
        }
      } catch (e) {
        if (e instanceof AzethError) throw e;
        throw new AzethError('Invalid server URL format', 'INVALID_INPUT', { field: 'serverUrl' });
      }
    }

    const circlePaymaster = config.gasInUsdc ? CIRCLE_PAYMASTER_V07[config.chain] : undefined;
    if (config.gasInUsdc && !circlePaymaster) {
      throw new AzethError(
        `Gas in USDC is not available on ${config.chain}: Circle Paymaster for EntryPoint v0.7 exists on Base and Base Sepolia only.`,
        'INVALID_INPUT', { field: 'gasInUsdc', chain: config.chain },
      );
    }

    const kit = new AzethKit(
      account.address,
      config.chain,
      addresses,
      publicClient,
      walletClient,
      serverUrl,
      config.privateKey,
      config.xmtp,
      config.budget,
      config.bundlerUrl,
      config.paymasterUrl,
      config.paymasterPolicy,
      config.guardianKey,
      config.guardianAutoSign,
      config.slotStore ?? (config.slotStoreDir ? new FileSlotStore(config.slotStoreDir) : undefined),
      config.guardianRequestStore ?? (config.guardianRequestDir ? new FileGuardianRequestStore(config.guardianRequestDir) : undefined),
    );
    kit._circlePaymaster = circlePaymaster;
    return kit;
  }

  // ──────────────────────────────────────────────
  // Event system
  // ──────────────────────────────────────────────

  /** Subscribe to a lifecycle event. Returns an unsubscribe function. */
  on<K extends AzethEventName>(
    event: K,
    listener: AzethEventListener<AzethEventMap[K]>,
  ): () => void {
    return this.events.on(event, listener);
  }

  /** Subscribe to a lifecycle event for a single firing. */
  once<K extends AzethEventName>(
    event: K,
    listener: AzethEventListener<AzethEventMap[K]>,
  ): () => void {
    return this.events.once(event, listener);
  }

  // ──────────────────────────────────────────────
  // Account operations
  // ──────────────────────────────────────────────

  /** H-6 fix (internal review #8): Guard all state-changing methods against use-after-destroy.
   *  After destroy(), the walletClient may still hold a working key copy in memory.
   *  This prevents accidental operations on a "destroyed" instance. */
  private _requireNotDestroyed(): void {
    if (this._destroyed) {
      throw new AzethError('AzethKit instance has been destroyed', 'INVALID_INPUT');
    }
  }

  /** The first (default) smart account address owned by this EOA, or null if not yet resolved */
  get smartAccount(): `0x${string}` | null {
    return this._smartAccounts?.[0] ?? null;
  }

  /** All smart account addresses owned by this EOA, or null if not yet resolved */
  get smartAccounts(): readonly `0x${string}`[] | null {
    return this._smartAccounts;
  }

  /** Resolve all smart account addresses from the on-chain factory.
   *  Queries factory.getAccountsByOwner(ownerAddress).
   *  Caches the result for subsequent calls.
   *
   *  @returns Array of smart account addresses owned by this EOA
   */
  async getSmartAccounts(): Promise<readonly `0x${string}`[]> {
    if (this._smartAccounts) return this._smartAccounts;
    this._requireNotDestroyed();

    const factoryAddress = requireAddress(this.addresses, 'factory');

    const accounts = await withRetry(() => this.publicClient.readContract({
      address: factoryAddress,
      abi: AzethFactoryAbi,
      functionName: 'getAccountsByOwner',
      args: [this.address],
    }));

    this._smartAccounts = [...(accounts ?? [])];
    return this._smartAccounts;
  }

  /** Resolve the default (first) smart account address from the on-chain factory.
   *  Caches the result for subsequent calls.
   *
   *  @throws AzethError if no account is found for this owner
   */
  async resolveSmartAccount(): Promise<`0x${string}`> {
    const accounts = await this.getSmartAccounts();

    if (accounts.length === 0) {
      throw new AzethError(
        'No smart account found for this owner. Call createAccount() first.',
        'ACCOUNT_NOT_FOUND',
        { owner: this.address },
      );
    }

    return accounts[0];
  }

  /** Set the active smart account for subsequent operations (payments, transfers, etc.).
   *  Reorders the internal accounts array so the specified address becomes the default.
   *  All methods that use `resolveSmartAccount()` or `_smartAccounts[0]` will use it.
   *
   *  @param address - Address of one of your smart accounts (must already be in the accounts list)
   *  @throws AzethError if no accounts are loaded or the address is not found
   */
  setActiveAccount(address: `0x${string}`): void {
    if (!this._smartAccounts || this._smartAccounts.length === 0) {
      throw new AzethError(
        'No smart accounts loaded. Call getSmartAccounts() first.',
        'ACCOUNT_NOT_FOUND',
      );
    }
    const normalized = getAddress(address);
    const idx = this._smartAccounts.findIndex(a => getAddress(a) === normalized);
    if (idx === -1) {
      throw new AzethError(
        `Address ${address} is not one of your smart accounts.`,
        'ACCOUNT_NOT_FOUND',
        { address },
      );
    }
    if (idx > 0) {
      const [target] = this._smartAccounts.splice(idx, 1);
      this._smartAccounts.unshift(target!);
    }
  }

  /** Deploy a new Azeth smart account via the AzethFactory v11 (one-call setup).
   *
   *  Single atomic transaction: deploys ERC-1967 proxy, installs all 4 modules,
   *  registers on ERC-8004 trust registry (optional), and permanently revokes factory access.
   *
   *  Accepts either full params (CreateAccountParams) or simplified params
   *  (SimpleCreateAccountParams) that auto-fill owner, guardrails, and registry.
   *
   *  @example Simplified (recommended for most cases):
   *  ```typescript
   *  await agent.createAccount({
   *    name: 'WeatherOracle',
   *    entityType: 'service',
   *    description: 'Real-time weather data',
   *    capabilities: ['weather-data'],
   *    endpoint: 'http://localhost:3402',
   *  });
   *  ```
   *
   *  @example Full control:
   *  ```typescript
   *  await agent.createAccount({
   *    owner: agent.address,
   *    guardrails: { maxTxAmountUSD: 500n * 10n**18n, ... },
   *    registry: { name: 'WeatherOracle', entityType: 'service', ... },
   *  });
   *  ```
   *
   *  Simplified params default the guardian and emergency address to the owner; the result's
   *  `protection` reports such an account as 'unprotected' (no console output).
   *  @throws AzethError INVALID_INPUT for a non-positive, non-finite or sub-micro-dollar cap,
   *    or a malformed guardian / emergency address
   */
  async createAccount(params: CreateAccountParams | SimpleCreateAccountParams): Promise<KitCreateAccountResult> {
    this._requireNotDestroyed();

    let fullParams: CreateAccountParams;
    if ('owner' in params) {
      fullParams = params;
    } else {
      const defaults = defaultSpendingLimitsUSD(this.chainName);
      const { guardian, emergencyWithdrawTo } = resolveProtectionAddresses({
        owner: this.address, guardian: params.guardian, emergencyWithdrawTo: params.emergencyWithdrawTo,
      });
      fullParams = {
        owner: this.address,
        guardrails: {
          ...spendingLimitsToWad(params.maxTxAmountUSD ?? defaults.maxTxUSD, params.dailySpendLimitUSD ?? defaults.dailyUSD),
          guardian,
          emergencyWithdrawTo,
        },
        registry: {
          name: params.name,
          description: params.description,
          entityType: params.entityType,
          capabilities: params.capabilities ?? [],
          endpoint: params.endpoint,
        },
      };
    }

    // Resolve salt, whitelists and agent URI ONCE: the address commits to owner, salt, guardrails and
    // the initial whitelists, so the relay path and the direct fallback must submit identical values.
    const resolved = await resolveCreateAccountParams(this.publicClient, this.addresses, fullParams);

    // Try gasless creation via relay first (if serverUrl is configured).
    // The relay pays gas using createAccountWithSignature. Falls back to direct tx
    // if relay is unavailable (503), rate-limited (429), or any network error occurs.
    // Chains the hosted server does not serve (Arc testnet) go straight to the direct path.
    if (this.serverUrl && hasHostedServer(this.chainName)) {
      const gaslessResult = await createAccountGasless(
        this.publicClient, this.walletClient, this.addresses,
        resolved, this.serverUrl, this.chainName,
      );
      if (gaslessResult) {
        if (!this._smartAccounts) {
          this._smartAccounts = [gaslessResult.account];
        } else {
          this._smartAccounts.push(gaslessResult.account);
        }
        return withProtection(gaslessResult, fullParams);
      }
    }

    const result = await createAccount(this.publicClient, this.walletClient, this.addresses, resolved);
    // Cache the newly created account
    if (!this._smartAccounts) {
      this._smartAccounts = [result.account];
    } else {
      this._smartAccounts.push(result.account);
    }
    return withProtection(result, fullParams);
  }

  /** Compute the address an account will have, without deploying it (the factory's `getAddress`).
   *
   *  The address commits to owner, salt AND the initial configuration: the guardrails (limits,
   *  guardian tiers, guardian, emergency address) and the initial protocol and token whitelists.
   *  The same owner and salt with different limits, guardian or emergency address give a different
   *  address. It matches on another chain only if every one of these values is identical (token addresses
   *  differ between chains, so the default token list gives a different address on each chain); never send
   *  funds to an address on a chain where the account has not been created. Pass the same
   *  parameters you will pass to `createAccount` (full form); omitted salt / whitelists are filled
   *  in exactly as `createAccount` fills them (salt = number of existing accounts, default token
   *  whitelist of this chain), so the prediction matches the account that call would create.
   *  @throws AzethError NETWORK_ERROR when the factory read fails */
  async getAccountAddress(params: Omit<CreateAccountParams, 'owner'> & { owner?: `0x${string}` }): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolved = await resolveCreateAccountParams(this.publicClient, this.addresses, {
      ...params, owner: params.owner ?? this.address,
    });
    return getAccountAddress(this.publicClient, this.addresses, resolved);
  }

  /** Transfer ETH or ERC-20 tokens from a smart account to another address.
   *
   *  Executes via AzethAccount.execute() so transfers go through the smart account,
   *  not the EOA directly. Defaults to the first smart account if none specified.
   *
   *  @param params - Transfer parameters (to, amount, token)
   *  @param fromAccount - Optional: specific smart account to transfer from (defaults to first)
   */
  async transfer(params: TransferParams, fromAccount?: `0x${string}`): Promise<TransferResult> {
    this._requireNotDestroyed();
    validateAddress(params.to, 'to');
    if (params.amount <= 0n) {
      throw new AzethError('Transfer amount must be positive', 'INVALID_INPUT', { field: 'amount' });
    }

    await this.events.emit('beforeTransfer', {
      to: params.to,
      amount: params.amount,
      token: params.token,
    });

    let result: TransferResult;
    try {
      const account = fromAccount ?? await this.resolveSmartAccount();
      const smartAccountClient = await this._getSmartAccountClient(account);
      const guardianCosignAvailable = await this._guardianCosignAvailable(account);
      result = await transfer(smartAccountClient, account, params, this.publicClient, this.addresses, guardianCosignAvailable);
    } catch (err: unknown) {
      await this.events.emit('transferError', {
        operation: 'transfer',
        error: err instanceof Error ? err : new Error(String(err)),
        context: { to: params.to, amount: params.amount.toString() },
      });
      throw err;
    }

    await this.events.emit('afterTransfer', {
      to: params.to,
      amount: params.amount,
      token: params.token,
      txHash: result.txHash,
    });

    return result;
  }

  /** Get ETH and token balances for the smart account (primary) and EOA (gas).
   *
   *  @param forAccount - Optional: specific smart account to check (defaults to first)
   */
  async getBalance(forAccount?: `0x${string}`): Promise<BalanceResult> {
    const account = forAccount ?? await this.resolveSmartAccount();
    return getBalance(this.publicClient, this.chainName, account, this.address);
  }

  /** Get balances for ALL accounts (EOA + all smart accounts) with USD values.
   *  Single RPC call via AzethFactory.getOwnerBalancesAndUSD().
   *
   *  Returns: EOA at index 0, smart accounts at index 1+.
   *  Each account has per-token balances with USD values and a total.
   *  Grand total USD sums across all accounts.
   */
  async getAllBalances(): Promise<AggregatedBalanceResult> {
    const factoryAddress = requireAddress(this.addresses, 'factory');
    return getAllBalances(this.publicClient, this.chainName, factoryAddress, this.address);
  }

  /** Get transaction history for a smart account.
   *
   *  @param params - History params (limit, offset)
   *  @param forAccount - Optional: specific smart account (defaults to first)
   */
  async getHistory(params?: HistoryParams, forAccount?: `0x${string}`): Promise<HistoryResult> {
    const account = forAccount ?? await this.resolveSmartAccount();
    // Pass known token addresses for ERC-20 deposit tracking
    const { TOKENS } = await import('@azeth/common');
    const tokens = TOKENS[this.chainName];
    const tokenAddresses = [tokens.USDC, tokens.WETH].filter(Boolean) as `0x${string}`[];
    return getHistory(this.publicClient, account, this.serverUrl, params, this.addresses.reputationModule, tokenAddresses);
  }

  /** Deposit ETH or ERC-20 tokens from the owner EOA to a self-owned smart account.
   *
   *  SECURITY: On-chain validation ensures the target is:
   *  1. A real Azeth smart account (factory.isAzethAccount)
   *  2. Owned by this EOA (factory.getOwnerOf)
   */
  async deposit(params: DepositParams): Promise<DepositResult> {
    this._requireNotDestroyed();
    validateAddress(params.to, 'to');
    if (params.amount <= 0n) {
      throw new AzethError('Deposit amount must be positive', 'INVALID_INPUT', { field: 'amount' });
    }

    await this.events.emit('beforeDeposit', {
      to: params.to,
      amount: params.amount,
      token: params.token,
    });

    let result: DepositResult;
    try {
      result = await deposit(
        this.publicClient, this.walletClient, this.addresses, this.address, params,
      );
    } catch (err: unknown) {
      await this.events.emit('depositError', {
        operation: 'deposit',
        error: err instanceof Error ? err : new Error(String(err)),
        context: { to: params.to, amount: params.amount.toString() },
      });
      throw err;
    }

    await this.events.emit('afterDeposit', {
      to: params.to,
      amount: params.amount,
      token: params.token,
      txHash: result.txHash,
    });

    return result;
  }

  /** Deposit ETH or ERC-20 tokens to this account's smart account.
   *  Convenience wrapper that auto-resolves the smart account address. */
  async depositToSelf(params: Omit<DepositParams, 'to'>): Promise<DepositResult> {
    const account = await this.resolveSmartAccount();
    return this.deposit({ ...params, to: account });
  }

  // ──────────────────────────────────────────────
  // Guardian management
  // ──────────────────────────────────────────────

  /** Read an account's owner, guardian and emergency address from the chain and classify it ('unprotected' =
   *  the owner key alone can move all funds; simplified createAccount() params default both to the owner).
   *  @param account - Optional: specific smart account (defaults to first) */
  async getAccountProtection(account?: `0x${string}`): Promise<AccountProtection> {
    this._requireNotDestroyed();
    return getAccountProtectionFn(this.publicClient, this.addresses, account ?? await this.resolveSmartAccount());
  }

  /** Read the account's native gas-fee budget for any 24 hours. Validation refuses an operation whose
   *  worst-case fee exceeds the remaining budget (gas fees have their own budget: a budget per 24 hours, set at one tenth of
   *  the daily limit when the limits are set, in native units at the
   *  price when the limits were set). Operations sponsored by a paymaster do not use it.
   *  @param account - Optional: specific smart account (defaults to first) */
  async getFeeBudget(account?: `0x${string}`): Promise<FeeBudget> {
    this._requireNotDestroyed();
    return readFeeBudget(
      this.publicClient,
      requireAddress(this.addresses, 'guardianModule'),
      account ?? await this.resolveSmartAccount(),
    );
  }

  /** Set an account's native gas-fee budget when it reads 0 (`GuardianModule.refreshFeeBudget`). A budget of 0
   *  means no operation that pays its own fee will validate; it can be set once the native price is fresh. This is
   *  a direct call from the kit's key (it pays the gas; anyone may make it), simulated first.
   *  @param account - Optional: specific smart account (defaults to first)
   *  @throws AzethError INVALID_INPUT (budget already set, nothing sent), GUARDIAN_REJECTED (native price not fresh yet) */
  async refreshFeeBudget(account?: `0x${string}`): Promise<RefreshFeeBudgetResult> {
    this._requireNotDestroyed();
    return refreshFeeBudgetFn(
      this.publicClient,
      this.walletClient,
      requireAddress(this.addresses, 'guardianModule'),
      account ?? await this.resolveSmartAccount(),
    );
  }

  /** Update the token whitelist on the GuardianModule.
   *  Tokens must be whitelisted for executor-module operations (e.g., PaymentAgreementModule).
   *
   *  @param token - Token address (use 0x0...0 for native ETH)
   *  @param allowed - true to whitelist, false to remove
   *  @param account - Optional: specific smart account (defaults to first)
   */
  async setTokenWhitelist(
    token: `0x${string}`,
    allowed: boolean,
    account?: `0x${string}`,
  ): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    const smartAccountClient = await this._getSmartAccountClient(resolvedAccount);
    return setTokenWhitelistFn(smartAccountClient, this.addresses, token, allowed);
  }

  /** Update the protocol whitelist on the GuardianModule.
   *  Protocols must be whitelisted for executor-module operations.
   *
   *  @param protocol - Protocol/contract address
   *  @param allowed - true to whitelist, false to remove
   *  @param account - Optional: specific smart account (defaults to first)
   */
  async setProtocolWhitelist(
    protocol: `0x${string}`,
    allowed: boolean,
    account?: `0x${string}`,
  ): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    const smartAccountClient = await this._getSmartAccountClient(resolvedAccount);
    return setProtocolWhitelistFn(smartAccountClient, this.addresses, protocol, allowed);
  }

  /** Approve Circle Paymaster to take up to `amount` USDC (6 decimals) from the account for gas fees.
   *
   *  The paymaster must be an allowed spender of the account first (`setProtocolWhitelist`, needs the
   *  guardian). The approval counts in full against the per-payment cap and the 24-hour limit when it is
   *  granted. This operation itself does not pay its gas in USDC.
   *
   *  @param amount - Allowance in USDC base units (replaces the current allowance)
   *  @param account - Optional: specific smart account (defaults to first)
   *  @returns Transaction hash
   */
  async approveUsdcGas(amount: bigint, account?: `0x${string}`): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const paymaster = this._requireCirclePaymaster();
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    // A client that does not use the USDC paymaster: the first approval cannot be paid from an allowance.
    const client = await createAzethSmartAccountClient({
      publicClient: this.publicClient,
      walletClient: this.walletClient,
      smartAccountAddress: resolvedAccount,
      bundlerUrl: this._bundlerUrl,
      paymasterUrl: this._paymasterUrl,
      paymasterPolicy: this._paymasterPolicy,
      serverUrl: this.serverUrl,
      guardianModule: this.addresses.guardianModule || undefined,
    });
    return client.sendTransaction({
      to: TOKENS[this.chainName].USDC,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [paymaster, amount] }),
    });
  }

  /** What Circle Paymaster may still take from the account for gas fees: its USDC allowance (base units)
   *  and the paymaster's address on this chain.
   *
   *  @param account - Optional: specific smart account (defaults to first)
   */
  async getUsdcGasAllowance(account?: `0x${string}`): Promise<{ paymaster: `0x${string}`; allowance: bigint }> {
    this._requireNotDestroyed();
    const paymaster = this._requireCirclePaymaster();
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    const allowance = await this.publicClient.readContract({
      address: TOKENS[this.chainName].USDC, abi: erc20Abi, functionName: 'allowance', args: [resolvedAccount, paymaster],
    });
    return { paymaster, allowance };
  }

  private _requireCirclePaymaster(): `0x${string}` {
    const paymaster = CIRCLE_PAYMASTER_V07[this.chainName];
    if (!paymaster) {
      throw new AzethError(
        `Circle Paymaster for EntryPoint v0.7 does not exist on ${this.chainName} (Base and Base Sepolia only).`,
        'INVALID_INPUT', { chain: this.chainName },
      );
    }
    return paymaster;
  }

  // ──────────────────────────────────────────────
  // x402 payments
  // ──────────────────────────────────────────────

  /** Fetch a URL, automatically paying x402 requirements.
   *
   *  If the service returns 402, the SDK signs an ERC-3009 payment authorization,
   *  retries the request with the payment proof.
   *
   *  Budget checking: If a BudgetManager is configured (default), the payment amount is
   *  checked against reputation-aware spending tiers before signing.
   *
   *  @param url - Service URL to fetch
   *  @param options - Fetch options including budget overrides
   *  @param serviceReputation - Optional standing of the seller for the budget tier lookup: your own-view
   *    score ([−100, 100]) or `{ ownViewScore, avoidForNewAgents }` (see BudgetManager.resolveTier)
   */
  async fetch402(
    url: string,
    options?: Fetch402Options,
    serviceReputation?: BudgetTierInput,
  ): Promise<Fetch402Result> {
    this._requireNotDestroyed();
    validateUrl(url, 'url');
    const method = options?.method ?? 'GET';

    // C-1 fix: Wrap budget check + payment + recordSpend in an atomic lock
    // to prevent concurrent async payments from bypassing limits (TOCTOU race).
    return this.budget.acquireBudgetLock(async () => {
      // Pre-flight: only check session-level budget capacity.
      // Reputation-tier per-tx limits are deferred to post-402 when the actual
      // price is known — the pre-flight effectiveMaxAmount ($10 default) would
      // always exceed the unknown-reputation tier limit ($0.10), blocking all
      // payments to unrated services.
      const effectiveMaxAmount = options?.maxAmount ?? 10_000_000n; // DEFAULT_MAX_AMOUNT from x402.ts
      const sessionRemaining = this.budget.getRemaining();
      if (effectiveMaxAmount > sessionRemaining) {
        throw new AzethError(
          `Session budget insufficient: ${effectiveMaxAmount} requested, ${sessionRemaining} remaining`,
          'BUDGET_EXCEEDED',
          { sessionRemaining: sessionRemaining.toString() },
        );
      }

      // Internal review #13 M-13 fix: Pre-payment budget tier estimate check.
      // Advisory only — emits event if the maxAmount would exceed the tier limit.
      // The on-chain maxAmount is the hard limit; this gives early UX feedback.
      if (options?.maxAmount && serviceReputation !== undefined) {
        const preTierCheck = this.budget.checkBudget(options.maxAmount, serviceReputation);
        if (!preTierCheck.allowed) {
          await this.events.emit('paymentError', {
            operation: 'budget_tier_pre_check',
            error: new Error(preTierCheck.reason ?? 'Pre-payment tier check: maxAmount may exceed tier limit'),
            context: { url, maxAmount: options.maxAmount.toString(), tier: preTierCheck.tier },
          });
        }
      }

      await this.events.emit('beforePayment', { url, method });

      const startTime = Date.now();
      // Lazily resolve smart account for SIWx identity.
      // Uses cached _smartAccounts if available, otherwise makes one on-chain call
      // to the factory (getAccountsByOwner). Catches gracefully — if no smart account
      // exists yet, SIWx is skipped and the agent pays directly via EOA.
      let smartAccount = this._smartAccounts?.[0];
      if (smartAccount === undefined) {
        try {
          smartAccount = await this.resolveSmartAccount();
        } catch {
          // No smart account found — proceed without SIWx
        }
      }

      // Build smartAccountTransfer callback when smart account + bundler are available.
      // Routes x402 payments through PaymentAgreementModule.pay(token, payee, amount): the module
      // checks the guardian limits (recordExecutorSpend), transfers to the payee from the account
      // and adds the protocol fee. No authorisation is signed for this path.
      // Accept serverUrl as a bundler source — the server proxies bundler requests
      // via its own Pimlico key, so MCP users don't need AZETH_BUNDLER_URL.
      let smartAccountTransfer: SmartAccountTransferCallback | undefined;
      const payModuleAddr = this.addresses.paymentAgreementModule;
      const hasBundler = !!(this._bundlerUrl || this.serverUrl);
      if (smartAccount && hasBundler && payModuleAddr) {
        smartAccountTransfer = async (params) => {
          const sac = await this._getSmartAccountClient(smartAccount);
          const payData = encodeFunctionData({
            abi: PaymentAgreementModuleAbi,
            functionName: 'pay',
            args: [
              getAddress(params.usdcAddress),
              getAddress(params.payTo),
              params.amount,
            ],
          });
          return sac.sendTransaction({
            to: getAddress(payModuleAddr),
            value: 0n,
            data: payData,
          });
        };
      }

      // F11: SDK-direct callers are secure by default — inject the SSRF guard for the
      // (untrusted) target URL unless the caller supplied their own or explicitly opted out.
      const secureGuard = options?.secureGuard
        ?? (options?.unsafelyDisableSsrfGuard ? undefined : createDefaultSsrfGuard());

      let result: Fetch402Result;
      try {
        result = await fetch402(this.publicClient, this.walletClient, this.address, url, {
          ...options,
          secureGuard,
          smartAccount,
          smartAccountTransfer,
          slotPayer: options?.slotPayer ?? (smartAccount && hasBundler ? this._getSlotManager(smartAccount) : undefined),
        });
      } catch (err: unknown) {
        await this.events.emit('paymentError', {
          operation: 'fetch402',
          error: err instanceof Error ? err : new Error(String(err)),
          context: { url, method },
        });
        throw err;
      }

      const responseTimeMs = result.responseTimeMs ?? (Date.now() - startTime);

      await this.events.emit('afterPayment', {
        url,
        method,
        paymentMade: result.paymentMade,
        statusCode: result.response.status,
        responseTimeMs,
        amount: result.amount,
        txHash: result.txHash,
        chainId: this.publicClient.chain?.id,
      });

      // Record spending in budget manager (inside lock for atomicity).
      // Post-payment tier check: now that the actual amount is known, validate
      // against reputation-aware tiers. This is advisory — the on-chain maxAmount
      // in fetch402 is the hard limit. We still record the spend either way.
      if (result.paymentMade && result.amount) {
        const tierCheck = this.budget.checkBudget(result.amount, serviceReputation);
        if (!tierCheck.allowed) {
          // Log for observability but don't throw — payment already signed.
          await this.events.emit('paymentError', {
            operation: 'budget_tier_exceeded',
            error: new Error(tierCheck.reason ?? 'Post-payment tier check failed'),
            context: { url, amount: result.amount.toString(), tier: tierCheck.tier },
          });
        }
        this.budget.recordSpend(result.amount, url);
      }

      return result;
    });
  }

  /** Release the unused slots of expired payment-slot batches (frees their room in the 24-hour window).
   *  One UserOperation per 128 slots; `releasePaymentSlots` itself is permissionless.
   *  @param token - Slot token (default: this chain's USDC)
   *  @param account - Optional: specific smart account (defaults to first)
   *  @returns transaction hashes of the release operations (empty when nothing had expired) */
  async releasePaymentSlots(token?: `0x${string}`, account?: `0x${string}`): Promise<`0x${string}`[]> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    const manager = this._getSlotManager(resolved);
    if (!manager) throw new AzethError('GuardianModule address is not configured', 'INVALID_INPUT');
    return manager.releaseExpired(token ?? TOKENS[this.chainName].USDC);
  }

  /** List the account's most recent reserved payment-slot batches as recorded on-chain (newest first), with their
   *  status: `live`, `void`, `releasable` (expired with unchecked slots) or `released`.
   *  @param options.account - Optional: specific smart account (defaults to first)
   *  @param options.limit - how many recent batches to read (default 20, max 100) */
  async listPaymentBatches(options?: { account?: `0x${string}`; limit?: number }): Promise<PaymentBatchList> {
    this._requireNotDestroyed();
    return listPaymentBatchesFn(
      this.publicClient, requireAddress(this.addresses, 'guardianModule'),
      options?.account ?? await this.resolveSmartAccount(), { limit: options?.limit },
    );
  }

  /** Release the unused slots of expired payment-slot batches found on-chain (one UserOperation per 128 slots).
   *  With `batchId`, only that batch — refused with a clear error (nothing sent) when it has not expired yet.
   *  @param options.account - Optional: specific smart account (defaults to first) */
  async releasePaymentBatches(options?: { account?: `0x${string}`; batchId?: bigint; limit?: number }): Promise<ReleasePaymentBatchesResult> {
    this._requireNotDestroyed();
    const account = options?.account ?? await this.resolveSmartAccount();
    return releasePaymentBatchesFn(await this._accountOperationContext(account), account, { batchId: options?.batchId, limit: options?.limit });
  }

  // ──────────────────────────────────────────────
  // Limit changes, emergency withdrawal (owner)
  // ──────────────────────────────────────────────

  /** Propose new limits (unspecified fields keep their current value). A change that only lowers limits and keeps
   *  the guardian and the emergency address applies at once; anything else waits 24 hours, can be vetoed by the
   *  guardian, and must then be applied with {@link applyLimitsChange}. No proposal is accepted while another
   *  change is pending (not even a tightening).
   *  @param account - Optional: specific smart account (defaults to first) */
  async proposeLimits(changes: GuardrailChangeInput, account?: `0x${string}`): Promise<ProposeGuardrailChangeResult> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    return proposeGuardrailChange(await this._accountOperationContext(resolved), resolved, changes);
  }

  /** Apply the pending limit change once its 24-hour delay has passed (within 72 hours after that).
   *  @param account - Optional: specific smart account (defaults to first) */
  async applyLimitsChange(account?: `0x${string}`): Promise<ApplyGuardrailChangeResult> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    const result = await applyGuardrailChange(await this._accountOperationContext(resolved), resolved);
    // The guardian may have changed: forget what was derived from the old one
    this._selfGuardianCache.delete(resolved.toLowerCase());
    this._smartAccountClients.delete(resolved.toLowerCase());
    return result;
  }

  /** Cancel the pending limit change (owner).
   *  @param account - Optional: specific smart account (defaults to first) */
  async cancelLimitsChange(account?: `0x${string}`): Promise<CancelGuardrailChangeResult> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    return cancelGuardrailChange(await this._accountOperationContext(resolved), resolved);
  }

  /** The account's pending limit change with the proposed values decoded (null when none is pending).
   *  @param account - Optional: specific smart account (defaults to first) */
  async getPendingLimitsChange(account?: `0x${string}`): Promise<PendingGuardrailChange | null> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    const changes = await getPendingGuardrailChanges(this.publicClient, requireAddress(this.addresses, 'guardianModule'), [resolved]);
    return changes[0] ?? null;
  }

  /** Start an emergency withdrawal of one token to the registered emergency address (executable after one hour,
   *  within the following 24 hours; voids outstanding payment-slot batches; the guardian can cancel it).
   *  @param token - token address, `0x0…0` for the native currency (default: this chain's USDC)
   *  @param account - Optional: specific smart account (defaults to first) */
  async startEmergencyWithdrawal(token?: `0x${string}`, account?: `0x${string}`): Promise<StartEmergencyWithdrawalResult> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    if (token !== undefined) validateAddress(token, 'token');
    return startEmergencyFn(await this._accountOperationContext(resolved), resolved, token ?? TOKENS[this.chainName].USDC);
  }

  /** Execute a due emergency withdrawal: the whole balance of the pending token (or `amount`) to the registered
   *  emergency address, outside the spending limits.
   *  @param options.account - Optional: specific smart account (defaults to first) */
  async executeEmergencyWithdrawal(options?: { amount?: bigint; account?: `0x${string}` }): Promise<ExecuteEmergencyWithdrawalResult> {
    this._requireNotDestroyed();
    const resolved = options?.account ?? await this.resolveSmartAccount();
    return executeEmergencyFn(await this._accountOperationContext(resolved), resolved, options?.amount);
  }

  /** Cancel the pending emergency withdrawal (owner).
   *  @param account - Optional: specific smart account (defaults to first) */
  async cancelEmergencyWithdrawal(account?: `0x${string}`): Promise<{ txHash: `0x${string}`; account: `0x${string}`; token: `0x${string}` }> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    return cancelEmergencyFn(await this._accountOperationContext(resolved), resolved);
  }

  // ──────────────────────────────────────────────
  // Guardian co-signature without sharing keys (interactive, over XMTP)
  // ──────────────────────────────────────────────

  /** Ask the account's guardian to co-sign ONE operation. The operation is prepared and signed by the owner here
   *  (owner part of the co-signed form), the complete operation is sent to the guardian's address over XMTP and the
   *  request is stored. Nothing is sent on-chain until the guardian has signed: complete it with
   *  {@link completeGuardianCosignature}. The request expires shortly before the operation's signed window closes
   *  (about 23 minutes); another operation from the account in between makes it void (nonce).
   *  @throws AzethError INVALID_INPUT when the guardian is the owner itself; RECIPIENT_UNREACHABLE when the guardian
   *    is not reachable over XMTP; NETWORK_ERROR when the request could not be delivered */
  async requestGuardianCosignature(
    call: OperationCall,
    params: { account?: `0x${string}`; operation: GuardianApprovalRequest['operation']; reason: string },
  ): Promise<GuardianCosignRequest> {
    this._requireNotDestroyed();
    const account = params.account ?? await this.resolveSmartAccount();
    const guardianModule = requireAddress(this.addresses, 'guardianModule');
    const [rails, spent] = await Promise.all([
      readGuardrails(this.publicClient, guardianModule, account),
      this.publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'getDailySpentUSD', args: [account] }) as Promise<bigint>,
    ]);
    const guardian = getAddress(rails.guardian);
    if (guardian === getAddress(this.address)) {
      throw new AzethError('The guardian of this account is the owner key itself: operations are co-signed automatically; there is nobody to ask.', 'INVALID_INPUT', { account });
    }
    const messaging = await this._ensureMessaging();
    if (!(await messaging.canReach(guardian))) {
      throw new AzethError(
        `The guardian ${guardian} is not reachable over XMTP: it must have used XMTP at least once with its key (e.g. start its Azeth MCP server or CLI with that key). Nothing was prepared or sent.`,
        'RECIPIENT_UNREACHABLE', { guardian },
      );
    }

    const client = await this._getExternalGuardianClient(account);
    let prepared: UserOperation<'0.7'>;
    try {
      prepared = await (client as unknown as AzethOperationClient).prepareUserOperation({ calls: [call] });
    } catch (err: unknown) {
      const revertData = getRevertData(err);
      const decoded = revertData ? decodeRevertData(revertData) : undefined;
      throw new AzethError(
        `Could not prepare the operation for the guardian: ${decoded?.message ?? (err instanceof Error ? err.message : String(err))} Nothing was sent.`,
        decoded?.code ?? 'CONTRACT_ERROR', { stage: 'prepare', feePaid: false },
      );
    }
    const chainId = this.publicClient.chain.id;
    const op = { ...prepared, sender: account, signature: '0x' } as UserOperation<'0.7'>;
    const userOpHash = getUserOperationHash({ chainId, entryPointAddress: entryPoint07Address, entryPointVersion: '0.7', userOperation: op });
    const ownerSignature = await this.walletClient.signMessage({ message: { raw: cosignedOwnerDigest(userOpHash) } });
    const window = decodeOperationCall(op.callData);
    const now = await chainTimeSeconds(this.publicClient);
    const secondsLeft = window ? window.validUntil - now - GUARDIAN_REQUEST_EXPIRY_MARGIN_SECONDS : 0n;
    if (secondsLeft <= 0n) throw new AzethError('The prepared operation has no time left in its signed window. Retry.', 'INTERNAL_ERROR');
    const record: GuardianRequestRecord = {
      requestId: crypto.randomUUID(),
      chainId, account: getAddress(account), guardian,
      userOperation: serializeUserOperation(op), userOpHash, ownerSignature,
      operation: params.operation, reason: params.reason,
      callValue: (call.value ?? 0n).toString(),
      createdAt: Date.now(), expiresAt: Date.now() + Number(secondsLeft) * 1000,
      status: 'waiting',
    };
    await this._guardianRequests.save(record);
    const fmt = (v: bigint) => `$${formatTokenAmount(v, 18, 2)}`;
    const message = buildGuardianRequest(record, {
      maxTxAmountUSD: fmt(rails.maxTxAmountUSD), dailySpendLimitUSD: fmt(rails.dailySpendLimitUSD),
      guardianMaxTxAmountUSD: fmt(rails.guardianMaxTxAmountUSD), guardianDailySpendLimitUSD: fmt(rails.guardianDailySpendLimitUSD),
      dailySpentUSD: fmt(spent),
    });
    try {
      await messaging.sendMessage({ to: guardian, content: JSON.stringify(message) });
    } catch (err: unknown) {
      await this._guardianRequests.save({ ...record, status: 'expired', rejectionReason: 'not delivered' });
      throw new AzethError(
        `Could not deliver the request to the guardian over XMTP: ${err instanceof Error ? err.message : String(err)}. Nothing was sent on-chain.`,
        'NETWORK_ERROR', { cause: 'xmtp', guardian },
      );
    }
    return {
      status: 'waiting', requestId: record.requestId, account: record.account, guardian, userOpHash,
      expiresAt: new Date(record.expiresAt).toISOString(), operation: record.operation,
    };
  }

  /** Ask the guardian to co-sign a transfer that the standard limits refuse but the guardian tier allows (or that
   *  needs the guardian because a price is stale). Checked first with `GuardianModule.checkOperation`.
   *  @throws AzethError GUARDIAN_REJECTED when the transfer fits the standard limits already, or does not fit even
   *    the guardian tier; INVALID_INPUT for a token that is not allowed */
  async requestTransferCosignature(params: TransferParams, fromAccount?: `0x${string}`): Promise<GuardianCosignRequest> {
    this._requireNotDestroyed();
    validateAddress(params.to, 'to');
    if (params.amount <= 0n) throw new AzethError('Transfer amount must be positive', 'INVALID_INPUT', { field: 'amount' });
    const account = fromAccount ?? await this.resolveSmartAccount();
    const guardianModule = requireAddress(this.addresses, 'guardianModule');
    const target = params.token ?? params.to;
    const token = params.token ?? '0x0000000000000000000000000000000000000000';
    const [[reason, details], rails] = await Promise.all([
      this.publicClient.readContract({ address: guardianModule, abi: GuardianModuleAbi, functionName: 'checkOperation', args: [account, target, params.amount, token] }) as Promise<readonly [number, { usdValue: bigint; dailySpentUSD: bigint }]>,
      readGuardrails(this.publicClient, guardianModule, account),
    ]);
    const fmt = (v: bigint) => `$${formatTokenAmount(v, 18, 2)}`;
    if (reason === 0) {
      throw new AzethError('This transfer fits the standard limits: send it directly, no guardian needed. Nothing was requested.', 'GUARDIAN_REJECTED', { reason: 'OK' });
    }
    if (reason === 1 || reason === 4) {
      throw new AzethError(
        reason === 1 ? `Smart account ${account} is not initialized with GuardianModule` : `Token ${target} is not allowed for this account; the guardian's co-signature does not change that (whitelist it first).`,
        'GUARDIAN_REJECTED', { reason: reason === 1 ? 'ACCOUNT_NOT_INITIALIZED' : 'TARGET_NOT_WHITELISTED' },
      );
    }
    if (details.usdValue > rails.guardianMaxTxAmountUSD || details.dailySpentUSD + details.usdValue > rails.guardianDailySpendLimitUSD) {
      throw new AzethError(
        `Transfer of ${fmt(details.usdValue)} does not fit even the guardian tier (up to ${fmt(rails.guardianMaxTxAmountUSD)} per payment, ${fmt(rails.guardianDailySpendLimitUSD)} in any 24 hours; spent: ${fmt(details.dailySpentUSD)}). Nothing was requested.`,
        'GUARDIAN_REJECTED', { reason: 'EXCEEDS_GUARDIAN_TIER', usdValue: fmt(details.usdValue) },
      );
    }
    const call: OperationCall = params.token
      ? { to: params.token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [params.to, params.amount] }) }
      : { to: params.to, value: params.amount, data: '0x' };
    const why = ['', '', 'EXCEEDS_TX_LIMIT', 'EXCEEDS_DAILY_LIMIT', '', 'ORACLE_STALE', 'GUARDIAN_REQUIRED'][reason] ?? 'GUARDIAN_REQUIRED';
    return this.requestGuardianCosignature(call, {
      account,
      operation: {
        type: 'transfer',
        description: `Transfer of ${fmt(details.usdValue)} from ${account} to ${params.to}`,
        to: params.to,
        amount: params.amount.toString(),
        usdValue: fmt(details.usdValue),
      },
      reason: why,
    });
  }

  /** Complete a co-signature request: when the guardian has approved, its signature is checked against the account's
   *  guardian on-chain, the co-signed operation is simulated (pre-flight) and sent. Otherwise reports the state.
   *  @throws AzethError INVALID_INPUT for an unknown request id; UNAUTHORIZED when the returned signature is not the
   *    guardian's; the pre-flight errors when the operation would fail now (nothing sent) */
  async completeGuardianCosignature(requestId: string): Promise<GuardianCosignCompletion> {
    this._requireNotDestroyed();
    const record = await this._guardianRequests.load(requestId);
    if (!record) {
      throw new AzethError(`No guardian request "${requestId}" was found in this client's request store.`, 'INVALID_INPUT', { requestId });
    }
    const base = { requestId, account: record.account, operation: record.operation };
    if (record.chainId !== this.publicClient.chain.id) {
      throw new AzethError(`Request "${requestId}" is for chain ${record.chainId}; this client is on chain ${this.publicClient.chain.id}.`, 'INVALID_INPUT', { requestId });
    }
    if (record.status === 'submitted' && record.txHash) return { status: 'submitted', ...base, txHash: record.txHash };
    if (record.status === 'rejected') return { status: 'rejected', ...base, ...(record.rejectionReason ? { reason: record.rejectionReason } : {}) };
    if (record.status === 'expired') return { status: 'expired', ...base, reason: record.rejectionReason ?? 'the request expired' };
    if (Date.now() > record.expiresAt) {
      await this._guardianRequests.save({ ...record, status: 'expired', rejectionReason: 'the request expired before the guardian approved it' });
      return { status: 'expired', ...base, reason: 'the request expired before the guardian approved it; repeat the operation to send a new request' };
    }
    const op = deserializeUserOperation(record.userOperation);
    const nonce = await this.publicClient.readContract({
      address: entryPoint07Address, abi: entryPoint07Abi, functionName: 'getNonce', args: [op.sender, 0n],
    }) as bigint;
    if (nonce !== op.nonce) {
      const reason = 'another operation of the account was sent after this request was prepared (nonce used); repeat the operation to send a new request';
      await this._guardianRequests.save({ ...record, status: 'expired', rejectionReason: reason });
      return { status: 'expired', ...base, reason };
    }
    const messaging = await this._ensureMessaging();
    const response = await checkForGuardianResponse(messaging, record.guardian, requestId, record.createdAt - 120_000);
    if (!response) {
      return { status: 'waiting', ...base, guardian: record.guardian, expiresAt: new Date(record.expiresAt).toISOString() };
    }
    if (response.decision === 'rejected' || !response.signature) {
      await this._guardianRequests.save({ ...record, status: 'rejected', ...(response.reason ? { rejectionReason: response.reason } : {}) });
      return { status: 'rejected', ...base, ...(response.reason ? { reason: response.reason } : {}) };
    }
    const rails = await readGuardrails(this.publicClient, requireAddress(this.addresses, 'guardianModule'), record.account);
    if (!(await isGuardianSignature(record.userOpHash, response.signature, rails.guardian))) {
      throw new AzethError(
        `The approval for "${requestId}" carries a signature that is not from the account's guardian (${rails.guardian}). Nothing was sent.`,
        'UNAUTHORIZED', { requestId },
      );
    }
    const signed = { ...op, signature: combineCosignedSignature(record.ownerSignature, response.signature) } as UserOperation<'0.7'>;
    const sac = await this._getSmartAccountClient(record.account);
    const txHash = await submitSignedOperation(sac as unknown as AzethOperationClient, this.publicClient, signed, {
      guardianModule: this.addresses.guardianModule || undefined,
      callValue: BigInt(record.callValue),
    });
    await this._guardianRequests.save({ ...record, status: 'submitted', txHash });
    return { status: 'submitted', ...base, txHash };
  }

  /** Guardian side: the co-signature requests in this key's XMTP inbox, each checked by
   *  {@link reviewGuardianRequest} (the hash recomputed from the operation, the call decoded, this key's role
   *  on-chain). The signing key is the configured guardian key when it is the account's guardian, else this kit's
   *  own key when that is (a key that owns other accounts may guard this one). */
  async listGuardianRequests(): Promise<InboxGuardianRequest[]> {
    this._requireNotDestroyed();
    const messaging = await this._ensureMessaging();
    const conversations = await messaging.getConversations();
    const self = this.address.toLowerCase();
    const found = new Map<string, { request: GuardianApprovalRequest; from: string; answered?: 'approved' | 'rejected' }>();
    const answers = new Map<string, GuardianApprovalResponse>();
    for (const conv of conversations) {
      let messages;
      try { messages = await messaging.getMessages(conv.id, 50); } catch { continue; }
      for (const msg of messages) {
        const response = tryParseGuardianResponse(msg.content);
        if (response) { answers.set(response.requestId, response); continue; }
        const request = tryParseGuardianRequest(msg.content);
        if (!request || msg.sender.toLowerCase() === self || found.has(request.requestId)) continue;
        found.set(request.requestId, { request, from: conv.peerAddress });
      }
    }
    const out: InboxGuardianRequest[] = [];
    for (const { request, from } of found.values()) {
      const review = await this._reviewAsGuardian(request, from);
      const answer = answers.get(request.requestId);
      out.push({ request, from, review, ...(answer ? { answered: answer.decision } : {}) });
    }
    return out;
  }

  /** Guardian side: approve one request — only when the check passes — and send the signature to the requester.
   *  @throws AzethError INVALID_INPUT (not found), UNAUTHORIZED (the check failed: nothing signed) */
  async approveGuardianRequest(requestId: string): Promise<{ requestId: string; sentTo: string; review: InboxGuardianRequest['review'] }> {
    const entry = await this._findInboxRequest(requestId);
    const signer = this._guardianSignerFor(entry.review.guardian);
    if (!signer) throw new AzethError(`Refusing to sign: ${entry.review.problems.join(' ') || 'no key of this client is the guardian.'}`, 'UNAUTHORIZED', { requestId });
    const signature = await signGuardianApproval(entry.review, signer);
    const response: GuardianApprovalResponse = { type: 'azeth:guardian_response', version: '1.0', requestId, decision: 'approved', signature };
    const messaging = await this._ensureMessaging();
    await messaging.sendMessage({ to: entry.from as `0x${string}`, content: JSON.stringify(response) });
    return { requestId, sentTo: entry.from, review: entry.review };
  }

  /** Guardian side: reject one request (sends the rejection to the requester; nothing is signed). */
  async rejectGuardianRequest(requestId: string, reason?: string): Promise<{ requestId: string; sentTo: string; review: InboxGuardianRequest['review'] }> {
    const entry = await this._findInboxRequest(requestId);
    const response: GuardianApprovalResponse = { type: 'azeth:guardian_response', version: '1.0', requestId, decision: 'rejected', ...(reason ? { reason } : {}) };
    const messaging = await this._ensureMessaging();
    await messaging.sendMessage({ to: entry.from as `0x${string}`, content: JSON.stringify(response) });
    return { requestId, sentTo: entry.from, review: entry.review };
  }

  /** Discover a service for a capability and pay it in one call.
   *
   *  Given a capability (e.g., "price-feed"), discovers services (ranked by this account's
   *  own view when it has payment history), pays one via x402 and falls back to
   *  alternatives on failure. No rating is written automatically: use rate() explicitly.
   *
   *  Budget lock: Held for the entire retry sequence to prevent concurrent calls
   *  from exhausting budget between retries.
   *
   *  @param capability - Service capability to discover (e.g., 'price-feed', 'market-data')
   *  @param options - Smart fetch options (minReputation, maxRetries, etc.)
   */
  async smartFetch402(
    capability: string,
    options?: SmartFetch402Options,
  ): Promise<SmartFetch402Result> {
    this._requireNotDestroyed();

    return this.budget.acquireBudgetLock(async () => {
      // Pre-flight: only check session-level budget capacity.
      // Same rationale as fetch402 — actual amount unknown until 402 response.
      const effectiveMaxAmount = options?.maxAmount ?? 10_000_000n;
      const sessionRemaining = this.budget.getRemaining();
      if (effectiveMaxAmount > sessionRemaining) {
        throw new AzethError(
          `Session budget insufficient: ${effectiveMaxAmount} requested, ${sessionRemaining} remaining`,
          'BUDGET_EXCEEDED',
          { sessionRemaining: sessionRemaining.toString() },
        );
      }

      // Resolve smart account for SIWx identity
      let smartAccount = this._smartAccounts?.[0];
      if (smartAccount === undefined) {
        try {
          smartAccount = await this.resolveSmartAccount();
        } catch {
          // No smart account — proceed without SIWx, feedback will be skipped
        }
      }

      // Build smartAccountTransfer callback — routes through pay(token, payee, amount) for fee capture
      let smartAccountTransfer: SmartAccountTransferCallback | undefined;
      const payModuleAddr2 = this.addresses.paymentAgreementModule;
      const hasBundler2 = !!(this._bundlerUrl || this.serverUrl);
      if (smartAccount && hasBundler2 && payModuleAddr2) {
        smartAccountTransfer = async (params) => {
          const sac = await this._getSmartAccountClient(smartAccount);
          const payData = encodeFunctionData({
            abi: PaymentAgreementModuleAbi,
            functionName: 'pay',
            args: [
              getAddress(params.usdcAddress),
              getAddress(params.payTo),
              params.amount,
            ],
          });
          return sac.sendTransaction({
            to: getAddress(payModuleAddr2),
            value: 0n,
            data: payData,
          });
        };
      }

      // F11: secure-by-default — inject the SSRF guard for the (untrusted, registry-discovered)
      // endpoints unless the caller supplied their own guard or explicitly opted out.
      const secureGuard = options?.secureGuard
        ?? (options?.unsafelyDisableSsrfGuard ? undefined : createDefaultSsrfGuard());

      const result = await smartFetch402Fn(
        this.publicClient,
        this.walletClient,
        this.address,
        this.serverUrl,
        capability,
        {
          ...options,
          secureGuard,
          smartAccount,
          smartAccountTransfer,
          slotPayer: options?.slotPayer ?? (smartAccount && hasBundler2 ? this._getSlotManager(smartAccount) : undefined),
        },
        this.chainName,
      );

      await this.events.emit('afterPayment', {
        url: result.service.endpoint ?? '',
        method: options?.method ?? 'GET',
        paymentMade: result.paymentMade,
        statusCode: result.response.status,
        responseTimeMs: result.responseTimeMs ?? 0,
        amount: result.amount,
        txHash: result.txHash,
        chainId: this.publicClient.chain?.id,
      });

      // Record spending in budget manager (inside lock for atomicity)
      if (result.paymentMade && result.amount) {
        this.budget.recordSpend(result.amount, result.service.endpoint ?? capability);
      }

      // No automatic ratings: a rating is a public statement weighted by what this account paid (a negative one is
      // a public complaint), so it is never written on the caller's behalf. Use rate() explicitly.
      return result;
    });
  }

  /** Pay for an x402-gated service and return parsed response data.
   *
   *  Convenience wrapper around fetch402 that auto-parses the response body.
   *  Returns JSON objects for JSON responses, raw text for others.
   *
   *  @param url - Service URL to fetch and pay for
   *  @param options - Fetch options (method, body, maxAmount, etc.)
   *  @returns PayResult with parsed `data` field
   *
   *  @example
   *  ```typescript
   *  const result = await agent.pay('https://api.example.com/data');
   *  console.log(result.data); // parsed JSON response
   *  ```
   */
  async pay(url: string, options?: Fetch402Options): Promise<PayResult> {
    const result = await this.fetch402(url, options);
    const text = await result.response.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { ...result, data };
  }

  // ──────────────────────────────────────────────
  // Trust registry
  // ──────────────────────────────────────────────

  /** Register on the ERC-8004 trust registry, or update metadata if already registered.
   *
   *  If the smart account is already registered (e.g., via createAccount with registry params),
   *  this method gracefully falls back to updating the metadata fields instead of reverting.
   */
  async publishService(params: RegisterParams): Promise<RegisterResult> {
    this._requireNotDestroyed();
    const account = await this.resolveSmartAccount();
    const smartAccountClient = await this._getSmartAccountClient(account);

    // Check if already registered to avoid AlreadyRegistered revert
    const moduleAddress = this.addresses.trustRegistryModule;
    if (moduleAddress) {
      let isRegistered = false;
      try {
        isRegistered = await this.publicClient.readContract({
          address: moduleAddress,
          abi: TrustRegistryModuleAbi,
          functionName: 'isRegistered',
          args: [account],
        }) as boolean;
      } catch {
        // If check fails, proceed with registration attempt
      }

      if (isRegistered) {
        // Already registered — update metadata instead
        const updates: MetadataUpdate[] = [];
        if (params.name) updates.push({ key: 'name', value: params.name });
        if (params.description) updates.push({ key: 'description', value: params.description });
        if (params.capabilities.length > 0) {
          updates.push({ key: 'capabilities', value: JSON.stringify(params.capabilities) });
        }
        if (params.endpoint) updates.push({ key: 'endpoint', value: params.endpoint });

        let txHash = '0x' as `0x${string}`;
        if (updates.length > 0) {
          txHash = await updateMetadataBatch(
            this.publicClient, smartAccountClient, this.addresses, this.address, updates,
          );
        }

        return { tokenId: 0n, txHash };
      }
    }

    return registerOnRegistry(
      this.publicClient, smartAccountClient, this.addresses, this.address, params,
    );
  }

  /** Discover services by capability and reputation */
  async discoverServices(params: DiscoveryParams): Promise<RegistryEntry[]> {
    // Clamp limit to [1, 100] and offset to >= 0
    const clamped = { ...params };
    if (clamped.limit !== undefined) {
      clamped.limit = Math.max(1, Math.min(100, clamped.limit));
    }
    if (clamped.offset !== undefined) {
      clamped.offset = Math.max(0, clamped.offset);
    }
    // Rank by THIS account's own view by default (rule rep-v2.1); an explicit buyer wins
    if (!clamped.buyer && (clamped.sortByReputation || clamped.minReputation !== undefined)) {
      const buyer = await this._smartAccountOrUndefined();
      if (buyer) clamped.buyer = buyer;
    }
    return discoverServices(this.serverUrl, clamped);
  }

  /** Update metadata for this account's trust registry entry.
   *
   *  @param key - Metadata key (e.g., 'endpoint', 'description', 'capabilities')
   *  @param value - Metadata value as string (will be hex-encoded internally)
   *  @returns Transaction hash
   */
  async updateServiceMetadata(key: string, value: string): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const account = await this.resolveSmartAccount();
    const smartAccountClient = await this._getSmartAccountClient(account);
    return updateMetadata(
      this.publicClient, smartAccountClient, this.addresses, this.address, key, value,
    );
  }

  /** Update multiple metadata fields in a single batch transaction.
   *
   *  @param updates - Array of { key, value } pairs to update
   *  @returns Transaction hash of the batch UserOp
   */
  async updateServiceMetadataBatch(updates: MetadataUpdate[]): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const account = await this.resolveSmartAccount();
    const smartAccountClient = await this._getSmartAccountClient(account);
    return updateMetadataBatch(
      this.publicClient, smartAccountClient, this.addresses, this.address, updates,
    );
  }

  // ──────────────────────────────────────────────
  // Payment agreements
  // ──────────────────────────────────────────────

  /** Create a recurring payment agreement */
  async createPaymentAgreement(params: CreateAgreementParams): Promise<AgreementResult> {
    this._requireNotDestroyed();
    validateAddress(params.payee, 'payee');
    validatePositiveAmount(params.amount, 'amount');
    const account = await this.resolveSmartAccount();
    const smartAccountClient = await this._getSmartAccountClient(account);
    return createPaymentAgreement(
      this.publicClient, smartAccountClient, this.addresses, this.address, params,
    );
  }

  /** Find an active payment agreement with a specific payee.
   *  Searches from newest to oldest, returning the first match.
   *
   *  @param payee - The payee address to search for
   *  @param token - Optional token address to filter by
   *  @returns The first matching active agreement, or null
   */
  async findAgreementWithPayee(
    payee: `0x${string}`,
    token?: `0x${string}`,
  ): Promise<PaymentAgreement | null> {
    validateAddress(payee, 'payee');
    const account = await this.resolveSmartAccount();
    return findAgreementWithPayee(
      this.publicClient, this.addresses, account, payee, token,
    );
  }

  /** Get details of a specific payment agreement */
  async getAgreement(agreementId: bigint, account?: `0x${string}`): Promise<PaymentAgreement> {
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    return getAgreement(this.publicClient, this.addresses, resolvedAccount, agreementId);
  }

  /** Execute a due payment agreement.
   *
   *  Auto-detects own vs foreign account:
   *  - Own account: executes via UserOp from the payer's smart account (self-execution)
   *  - Foreign account: executes as keeper — routes via the caller's own smart account
   *    or falls back to direct EOA call if the caller has no smart account
   */
  async executeAgreement(agreementId: bigint, account?: `0x${string}`): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolvedAccount = account ?? await this.resolveSmartAccount();

    // Check if this is our own account or a foreign one
    const ownAccounts = await this.getSmartAccounts();
    const isOwnAccount = ownAccounts.some(
      (a) => a.toLowerCase() === resolvedAccount.toLowerCase(),
    );

    if (isOwnAccount) {
      // Self-execution: build UserOp from the payer's own smart account
      const smartAccountClient = await this._getSmartAccountClient(resolvedAccount);
      return executeAgreement(
        this.publicClient, smartAccountClient, this.addresses, resolvedAccount, agreementId,
      );
    }

    // Keeper execution: the resolved account belongs to someone else.
    // Route via the caller's own smart account if available, else direct EOA.
    let keeperSmartAccountClient: AzethSmartAccountClient | null = null;
    if (ownAccounts.length > 0) {
      keeperSmartAccountClient = await this._getSmartAccountClient(ownAccounts[0]);
    }

    return executeAgreementAsKeeper(
      this.publicClient,
      keeperSmartAccountClient,
      this.walletClient,
      this.addresses,
      resolvedAccount,
      agreementId,
    );
  }

  /** Cancel an active payment agreement. Only the payer can cancel.
   *  @param account - Optional: specific smart account that owns the agreement (defaults to first)
   */
  async cancelAgreement(agreementId: bigint, account?: `0x${string}`): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    const smartAccountClient = await this._getSmartAccountClient(resolvedAccount);
    return cancelAgreementFn(
      this.publicClient, smartAccountClient, this.addresses, agreementId,
    );
  }

  /** Get the total number of agreements for an account */
  async getAgreementCount(account?: `0x${string}`): Promise<bigint> {
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    return getAgreementCountFn(this.publicClient, this.addresses, resolvedAccount);
  }

  /** Check if a payment agreement can be executed right now */
  async canExecutePayment(
    agreementId: bigint,
    account?: `0x${string}`,
  ): Promise<{ executable: boolean; reason: string }> {
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    return canExecutePaymentFn(this.publicClient, this.addresses, resolvedAccount, agreementId);
  }

  /** Get the next execution timestamp for a payment agreement */
  async getNextExecutionTime(
    agreementId: bigint,
    account?: `0x${string}`,
  ): Promise<bigint> {
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    return getNextExecutionTimeFn(this.publicClient, this.addresses, resolvedAccount, agreementId);
  }

  /** Get comprehensive agreement data in a single RPC call.
   *  Combines agreement details + executability + isDue + nextExecutionTime + count. */
  async getAgreementData(
    agreementId: bigint,
    account?: `0x${string}`,
  ): Promise<{
    agreement: PaymentAgreement;
    executable: boolean;
    reason: string;
    isDue: boolean;
    nextExecutionTime: bigint;
    count: bigint;
  }> {
    const resolvedAccount = account ?? await this.resolveSmartAccount();
    return getAgreementDataFn(this.publicClient, this.addresses, resolvedAccount, agreementId);
  }

  // ──────────────────────────────────────────────
  // Ratings and reputation (open rule rep-v2.1, docs/reputation.md)
  // ──────────────────────────────────────────────

  /** Rate a seller from the smart account (`ReputationModule.rate`). `value` in [−100, 100]; below 0 is a public
   *  complaint. A live earlier rating of the same agent is replaced. The rating weighs, in any reader's view, what
   *  this account paid the seller in the 90 days before rating; nothing paid, no weight.
   *  @param account - Optional: specific smart account (defaults to first) */
  async rate(params: RateParams, account?: `0x${string}`): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    return rateFn(await this._getSmartAccountClient(resolved), this.addresses, params);
  }

  /** Withdraw this account's live rating of a seller (`ReputationModule.withdraw`).
   *  @param account - Optional: specific smart account (defaults to first) */
  async withdrawRating(agentId: bigint, account?: `0x${string}`): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    return withdrawRatingFn(await this._getSmartAccountClient(resolved), this.addresses, agentId);
  }

  /** Answer a rating about this account's own service (`ReputationModule.respond` → ERC-8004 `appendResponse`).
   *  @param account - Optional: the seller's smart account (defaults to first) */
  async respondToRating(params: RespondParams, account?: `0x${string}`): Promise<`0x${string}`> {
    this._requireNotDestroyed();
    const resolved = account ?? await this.resolveSmartAccount();
    return respondToRatingFn(await this._getSmartAccountClient(resolved), this.addresses, params);
  }

  /** Read the ratings contract's record of a rating (`ratings(rater, agentId)`).
   *  @param rater - Defaults to this kit's first smart account */
  async getRating(agentId: bigint, rater?: `0x${string}`): Promise<RatingRecord> {
    this._requireNotDestroyed();
    return getRatingFn(this.publicClient, this.addresses, rater ?? await this.resolveSmartAccount(), agentId);
  }

  /** A seller's standing as served by the Azeth server under rule rep-v2.1: this account's own view (score from
   *  its own payment history; none without history), the public complaints and the labelled public facts
   *  (unverified activity, never a score). The buyer defaults to this kit's first smart account; pass
   *  `{ buyer: undefined }` explicitly for the anonymous view. */
  async getReputation(agentId: bigint, options?: ReputationReadOptions): Promise<SellerReportJson> {
    this._requireNotDestroyed();
    // An explicit `buyer: undefined` asks for the anonymous view (no score)
    const buyer = options && 'buyer' in options ? options.buyer : await this._smartAccountOrUndefined();
    return getSellerReputationFn(this.serverUrl, agentId, { ...options, buyer });
  }

  /** Recompute {@link getReputation} locally from the server's published inputs and compare with the served
   *  result (checks the arithmetic, not the completeness of the inputs). */
  async verifyReputation(agentId: bigint, options?: ReputationReadOptions): Promise<VerifiedReputation> {
    this._requireNotDestroyed();
    // An explicit `buyer: undefined` asks for the anonymous view (no score)
    const buyer = options && 'buyer' in options ? options.buyer : await this._smartAccountOrUndefined();
    return verifySellerReputationFn(this.serverUrl, agentId, { ...options, buyer });
  }

  private async _smartAccountOrUndefined(): Promise<`0x${string}` | undefined> {
    try { return await this.resolveSmartAccount(); } catch { return undefined; }
  }

  // ──────────────────────────────────────────────
  // Messaging
  // ──────────────────────────────────────────────

  /** Send an encrypted message via XMTP.
   *
   *  Lazy-initializes the XMTP client on first call.
   *
   *  @param params - Message parameters (to, content)
   *  @returns The conversation ID
   */
  async sendMessage(params: SendMessageParams): Promise<string> {
    this._requireNotDestroyed();
    validateAddress(params.to, 'to');
    const client = await this._ensureMessaging();
    return client.sendMessage(params);
  }

  /** Listen for incoming XMTP messages.
   *
   *  The handler is registered immediately. If the XMTP client has not been
   *  initialized yet, it will be initialized asynchronously when the first
   *  handler is registered.
   *
   *  @param handler - Async function called for each incoming message
   *  @returns Unsubscribe function
   */
  onMessage(handler: MessageHandler): () => void {
    this._requireNotDestroyed();
    const client = this._getOrCreateMessaging();
    const unsub = client.onMessage(handler);

    // Kick off initialization if not already started
    if (!client.isReady()) {
      void this._ensureMessaging();
    }

    return unsub;
  }

  /** Check if an address is reachable on the XMTP network.
   *
   *  @param address - Ethereum address to check
   *  @returns Whether the address can receive XMTP messages
   */
  async canReach(address: `0x${string}`): Promise<boolean> {
    validateAddress(address, 'address');
    const client = await this._ensureMessaging();
    return client.canReach(address);
  }

  /** List active XMTP conversations.
   *
   *  Lazy-initializes the XMTP client on first call.
   *
   *  @returns Array of conversation summaries with peer address and creation time
   */
  async getConversations(): Promise<XMTPConversation[]> {
    this._requireNotDestroyed();
    const client = await this._ensureMessaging();
    return client.getConversations();
  }

  /** Read recent messages from a conversation with a peer.
   *
   *  @param peerAddress - Ethereum address of the conversation peer
   *  @param limit - Max messages to return (default 20, max 100)
   *  @returns Array of messages sorted by timestamp
   */
  async getMessages(peerAddress: `0x${string}`, limit?: number): Promise<XMTPMessage[]> {
    this._requireNotDestroyed();
    validateAddress(peerAddress, 'peerAddress');
    const client = await this._ensureMessaging();
    return client.getMessagesByPeer(peerAddress, limit);
  }

  // ──────────────────────────────────────────────
  // Auth helpers
  // ──────────────────────────────────────────────

  /** Get a fetch function that automatically adds ERC-8128 auth headers */
  getSignedFetch(): typeof fetch {
    return createSignedFetch(this.walletClient, this.address);
  }

  // ──────────────────────────────────────────────
  // Cleanup
  // ──────────────────────────────────────────────

  /** Clean up resources (XMTP agent, timers, etc.) and zero sensitive material.
   *  IMPORTANT: Call this when done with the AzethKit instance to zero private key
   *  bytes from memory. Use in a try/finally block for safety. */
  async destroy(): Promise<void> {
    this._destroyed = true;
    this.events.removeAllListeners();
    if (this._messaging) {
      await this._messaging.destroy();
      this._messaging = null;
      this._messagingInitPromise = null;
    }
    // H-2 fix: Zero the private key bytes in-place (Uint8Array.fill mutates the buffer)
    this._privateKeyBytes.fill(0);
    // H-6 fix (internal review #8): walletClient retains its own internal copy of the key.
    // Nulling it ensures subsequent calls throw rather than silently succeeding.
    // Note: JS strings are immutable and cannot be reliably zeroed — zeroing of
    // _privateKeyBytes is best-effort defense-in-depth, not a guarantee.
    (this as Record<string, unknown>)['walletClient'] = null;
    // _smartAccountClients wrap the owner signer: drop them so no working signer object survives destroy().
    this._smartAccountClients.clear();
  }

  // ──────────────────────────────────────────────
  // Private
  // ──────────────────────────────────────────────

  /** Get or create a SmartAccountClient for a specific smart account address.
   *
   *  Uses permissionless's createSmartAccountClient with a custom viem SmartAccount
   *  implementation that routes all state-changing calls through ERC-4337 UserOperations.
   *
   *  Lazily created and cached per smart account address.
   */
  private async _getSmartAccountClient(smartAccountAddress: `0x${string}`): Promise<AzethSmartAccountClient> {
    const key = smartAccountAddress.toLowerCase();
    const cached = this._smartAccountClients.get(key);
    if (cached) return cached;

    // Only pass guardian key for auto-signing when explicitly enabled.
    // When guardianAutoSign is false, operations exceeding limits will require
    // interactive approval (XMTP) rather than being auto-signed.
    const guardianKey = this._guardianAutoSign ? this._guardianKey : undefined;

    // Self-guardian fast path: when no explicit auto-sign guardian is configured and
    // the account's on-chain guardian IS the owner EOA, the owner signature doubles
    // as the guardian signature. Auto-appending it unblocks guardian-tier operations
    // (above-standard-limit transfers, whitelist additions, stale-price transfers) with zero security
    // change — the caller already holds the only key the guardian check verifies.
    const selfGuardianCosign = guardianKey ? false : await this._isSelfGuardianAccount(smartAccountAddress);

    const client = await createAzethSmartAccountClient({
      publicClient: this.publicClient,
      walletClient: this.walletClient,
      smartAccountAddress,
      bundlerUrl: this._bundlerUrl,
      paymasterUrl: this._paymasterUrl,
      paymasterPolicy: this._paymasterPolicy,
      circlePaymaster: this._circlePaymaster,
      guardianKey,
      selfGuardianCosign,
      // Pass serverUrl so the bundler URL resolution can fall back to the
      // Azeth server's bundler proxy on testnet (zero-friction onboarding).
      serverUrl: this.serverUrl,
      // Lets the pre-flight check the account's native gas-fee budget before sending.
      guardianModule: this.addresses.guardianModule || undefined,
    });

    this._smartAccountClients.set(key, client);
    return client;
  }

  /** Operation context of one account: chain reads plus one-call UserOperations (pre-flighted). */
  private async _accountOperationContext(account: `0x${string}`): Promise<AccountOperationContext> {
    const guardianModule = requireAddress(this.addresses, 'guardianModule');
    return {
      publicClient: this.publicClient,
      guardianModule,
      sendOperation: async (call) => (await this._getSmartAccountClient(account)).sendTransaction({
        to: call.to, value: call.value ?? 0n, data: call.data ?? '0x',
      }),
    };
  }

  /** Client that prepares operations for a guardian that signs elsewhere (longer window, local estimate). */
  private async _getExternalGuardianClient(smartAccountAddress: `0x${string}`): Promise<AzethSmartAccountClient> {
    const key = smartAccountAddress.toLowerCase();
    const cached = this._externalGuardianClients.get(key);
    if (cached) return cached;
    const client = await createAzethSmartAccountClient({
      publicClient: this.publicClient,
      walletClient: this.walletClient,
      smartAccountAddress,
      bundlerUrl: this._bundlerUrl,
      paymasterUrl: this._paymasterUrl,
      paymasterPolicy: this._paymasterPolicy,
      circlePaymaster: this._circlePaymaster,
      serverUrl: this.serverUrl,
      guardianModule: this.addresses.guardianModule || undefined,
      externalGuardianCosign: true,
      operationValiditySeconds: GUARDIAN_REQUEST_VALIDITY_SECONDS,
    });
    this._externalGuardianClients.set(key, client);
    return client;
  }

  /** The key of this client that is `guardian` (the configured guardian key first, then the own key), or undefined. */
  private _guardianSignerFor(guardian: `0x${string}` | undefined): PrivateKeyAccount | undefined {
    if (!guardian) return undefined;
    const candidates: PrivateKeyAccount[] = [];
    if (this._guardianKey) candidates.push(privateKeyToAccount(this._guardianKey));
    candidates.push(privateKeyToAccount(bytesToHex(this._privateKeyBytes) as `0x${string}`));
    return candidates.find((c) => getAddress(c.address) === getAddress(guardian));
  }

  /** Review a request as this client's guardian key (see listGuardianRequests). */
  private async _reviewAsGuardian(request: GuardianApprovalRequest, from: string): Promise<InboxGuardianRequest['review']> {
    const guardianModule = requireAddress(this.addresses, 'guardianModule');
    let onChainGuardian: `0x${string}` | undefined;
    try {
      onChainGuardian = getAddress((await readGuardrails(this.publicClient, guardianModule, getAddress(request.account))).guardian);
    } catch { onChainGuardian = undefined; }
    const signer = this._guardianSignerFor(onChainGuardian)?.address
      ?? (this._guardianKey ? privateKeyToAccount(this._guardianKey).address : this.address);
    const tokens = [{ address: TOKENS[this.chainName].USDC, symbol: 'USDC', decimals: 6 }];
    const review = await reviewGuardianRequest(this.publicClient, guardianModule, request, signer, tokens);
    if (review.owner && /^0x[0-9a-fA-F]{40}$/.test(from) && getAddress(from) !== review.owner) {
      review.problems.push(`The request was sent by ${from}, not by the account's owner ${review.owner}.`);
      review.verified = false;
    }
    return review;
  }

  private async _findInboxRequest(requestId: string): Promise<InboxGuardianRequest> {
    this._requireNotDestroyed();
    const entry = (await this.listGuardianRequests()).find((r) => r.request.requestId === requestId);
    if (!entry) throw new AzethError(`Guardian request "${requestId}" was not found in this inbox.`, 'INVALID_INPUT', { requestId });
    return entry;
  }

  /** Payment slot manager of a smart account (reserved x402 slots), created lazily. */
  private _getSlotManager(smartAccountAddress: `0x${string}`): PaymentSlotManager | undefined {
    const guardianModule = this.addresses.guardianModule;
    if (!guardianModule) return undefined;
    const key = smartAccountAddress.toLowerCase();
    const cached = this._slotManagers.get(key);
    if (cached) return cached;
    const manager = new PaymentSlotManager({
      publicClient: this.publicClient,
      walletClient: this.walletClient,
      account: smartAccountAddress,
      guardianModule,
      priceOracle: this.addresses.priceOracle || undefined,
      store: this._slotStore,
      sendOperation: async (call) => (await this._getSmartAccountClient(smartAccountAddress)).sendTransaction({
        to: call.to, value: call.value ?? 0n, data: call.data ?? '0x',
      }),
      onEvent: (event) => this.events.emit('paymentSlot', event),
    });
    this._slotManagers.set(key, manager);
    return manager;
  }

  /** True when the account's on-chain guardian equals the owner EOA (self-guardian).
   *  Cached per account; a failed read conservatively returns false (previous behavior). */
  private async _isSelfGuardianAccount(smartAccountAddress: `0x${string}`): Promise<boolean> {
    const key = smartAccountAddress.toLowerCase();
    const cached = this._selfGuardianCache.get(key);
    if (cached !== undefined) return cached;

    let selfGuardian = false;
    try {
      const guardianModule = requireAddress(this.addresses, 'guardianModule');
      const guardrails = await this.publicClient.readContract({
        address: guardianModule,
        abi: GuardianModuleAbi,
        functionName: 'getGuardrails',
        args: [smartAccountAddress],
      }) as { guardian: `0x${string}` };
      selfGuardian = guardrails.guardian.toLowerCase() === this.address.toLowerCase();
    } catch {
      // Account not initialized / read failure — fall back to owner-only signatures.
      selfGuardian = false;
    }

    this._selfGuardianCache.set(key, selfGuardian);
    return selfGuardian;
  }

  /** True when this kit can satisfy a guardian co-signature requirement for the
   *  account — either an explicit auto-sign guardian key or the self-guardian
   *  fast path. Used by pre-flight checks to decide whether guardian-tier
   *  requirements are blocking or satisfiable. */
  private async _guardianCosignAvailable(smartAccountAddress: `0x${string}`): Promise<boolean> {
    if (this._guardianAutoSign && this._guardianKey) return true;
    return this._isSelfGuardianAccount(smartAccountAddress);
  }

  /** Get or create the XMTPClient instance (without initialization) */
  private _getOrCreateMessaging(): XMTPClient {
    if (!this._messaging) {
      this._messaging = new XMTPClient();
    }
    return this._messaging;
  }

  /** Ensure the XMTP client is initialized. Returns the ready client. */
  private async _ensureMessaging(): Promise<XMTPClient> {
    // MEDIUM-7 fix: Prevent using zeroed private key after destroy()
    if (this._destroyed) {
      throw new AzethError('AzethKit has been destroyed — cannot initialize messaging', 'INVALID_INPUT');
    }

    const client = this._getOrCreateMessaging();

    if (client.isReady()) return client;

    // Deduplicate concurrent init calls
    if (!this._messagingInitPromise) {
      this._messagingInitPromise = client.initialize(
        bytesToHex(this._privateKeyBytes) as `0x${string}`,
        this._xmtpConfig,
      );
    }

    await this._messagingInitPromise;
    return client;
  }
}
