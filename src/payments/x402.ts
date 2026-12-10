import {
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
  type Account,
  getAddress,
  toHex,
  concat,
  stringToHex,
  keccak256,
} from 'viem';
import { AzethError, formatTokenAmount, PRE_SETTLED_EXTENSION_KEY, type X402PaymentRequirement, TOKENS, EURC } from '@azeth/common';
import { withRetry } from '../utils/retry.js';
import { secureFetch, type SecureFetchGuard } from './secure-fetch.js';
import type { SlotPayment, SlotPaymentRequest } from './slots.js';
import {
  createSIWxPayload,
  encodeSIWxHeader,
  type EVMSigner,
  type CompleteSIWxInfo,
  type SIWxExtension,
} from '@x402/extensions/sign-in-with-x';

/** USDC Transfer(address,address,uint256) event signature — keccak256('Transfer(address,address,uint256)') */
const TRANSFER_EVENT_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** Verify that a settlement receipt contains a USDC Transfer event matching expectations.
 *
 *  Decodes Transfer event logs from the receipt and checks:
 *  - Transfer emitted from the expected USDC contract address
 *  - Recipient (`to`) matches the expected payTo address
 *  - Amount (`value`) >= the expected payment amount
 *
 *  @returns true if a matching Transfer event was found, false otherwise
 */
export function verifySettlementReceipt(
  receipt: { logs: ReadonlyArray<{ address: string; topics: ReadonlyArray<string>; data: string }> },
  expectedPayTo: string,
  expectedAsset: string,
  expectedAmount: bigint,
): boolean {
  const payToLower = expectedPayTo.toLowerCase();
  const assetLower = expectedAsset.toLowerCase();

  for (const log of receipt.logs) {
    // Must be from the expected USDC contract
    if (log.address.toLowerCase() !== assetLower) continue;
    if (log.topics.length < 3) continue;

    // topics[0] = Transfer event signature
    if (log.topics[0] !== TRANSFER_EVENT_TOPIC) continue;

    // topics[2] = indexed `to` address (left-padded to 32 bytes)
    const toAddress = `0x${log.topics[2]!.slice(26)}`.toLowerCase();
    if (toAddress !== payToLower) continue;

    // data = uint256 value
    const value = BigInt(log.data);
    if (value >= expectedAmount) return true;
  }

  return false;
}

/** Known USDC contract addresses per chain ID, used to validate x402 payment assets.
 *  EIP-712 domain name differs between chains: mainnet uses "USD Coin", Sepolia uses "USDC". */
const KNOWN_USDC: Record<number, { address: string; name: string; version: string }> = Object.fromEntries(
  ([
    [8453, TOKENS.base?.USDC, 'USD Coin'],
    [84532, TOKENS.baseSepolia?.USDC, 'USDC'],
    [1, TOKENS.ethereum?.USDC, 'USD Coin'],
    [11155111, TOKENS.ethereumSepolia?.USDC, 'USDC'],
    // Arc testnet: the ERC-20 view of native USDC (FiatToken v2.2 style, "USDC" / "2")
    [5042002, TOKENS.arcTestnet?.USDC, 'USDC'],
  ] as const)
    .filter(([, address]) => typeof address === 'string')
    .map(([id, address, name]) => [id, { address: (address as string).toLowerCase(), name, version: '2' }]),
);

/** EURC per chain ID. Reserved payment slots accept it next to the chain's USDC: the same EIP-3009 token
 *  code with 6 decimals. The account must allow the token (needs the guardian) and the limits contract must
 *  have a price for it; a slot is counted against the dollar limits at that price. */
const KNOWN_EURC: Record<number, string> = Object.fromEntries(
  ([[5042002, EURC.arcTestnet]] as const)
    .filter(([, address]) => typeof address === 'string')
    .map(([id, address]) => [id, (address as string).toLowerCase()]),
);

/** Default maximum payment amount: 10 USDC (6 decimals) */
const DEFAULT_MAX_AMOUNT = 10_000_000n;

/** Maximum allowed validBefore window in seconds.
 *  HIGH-6 fix: Increased from 60 to 300 seconds. The 60s cap was too aggressive —
 *  during chain congestion, the server may need >60s to settle the ERC-3009 authorization.
 *  If settlement fails due to expiry, the client gets free service. 300s matches the x402
 *  spec default and is safe because each authorization is amount-locked and nonce-unique.
 *
 *  MEDIUM-3 (internal review): Trade-off — a 300s window means a captured (but unsettled) authorization
 *  remains valid for up to 5 minutes. This is acceptable because: (1) each authorization is
 *  nonce-unique so it can only be settled once, (2) the amount is exact (no over-authorization),
 *  and (3) reducing the window increases settlement failures during congestion, which gives
 *  the client free service (worse outcome for the server). */
const MAX_VALID_BEFORE_SECONDS = 300;

/** The slot payer interface fetch402 needs (implemented by PaymentSlotManager). */
export interface SlotPayer {
  /** Prepare (or, for a retry of the same purchase, re-send) a signed slot payment. */
  prepare(req: SlotPaymentRequest): Promise<SlotPayment>;
  /** The seller accepted the payment: complete the purchase. */
  settled(token: `0x${string}`, purchaseKey: `0x${string}`, txHash?: `0x${string}`): Promise<void>;
}

/** Parameters for executing a payment via a smart account (UserOp path):
 *  `PaymentAgreementModule.pay(token, payee, amount)`. No authorisation is signed; the payment's time
 *  bound is the UserOperation's signed validity window. */
export interface SmartAccountTransferParams {
  usdcAddress: `0x${string}`;
  payTo: `0x${string}`;
  amount: bigint;
}

/** Callback that submits a UserOp paying `amount` of the token to `payTo` from the smart account
 *  (via `PaymentAgreementModule.pay`). Returns the transaction hash of the settled UserOp. */
export type SmartAccountTransferCallback = (params: SmartAccountTransferParams) => Promise<`0x${string}`>;

export interface Fetch402Options {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxAmount?: bigint;
  /** Smart account address for SIWx identity (address field in SIWE message).
   *  When set, the client will attempt SIWx authentication before paying.
   *  The EOA signs the SIWE message, but the smart account address is used
   *  so the server can look up agreements by smart account. */
  smartAccount?: `0x${string}`;
  /** M-7: Override the USDC EIP-712 domain name/version if needed.
   *  Defaults to known production values ('USD Coin', '2').
   *  Override if the USDC contract on your chain uses different domain parameters. */
  usdcDomain?: { name: string; version: string };
  /** When true, throws PAYMENT_FAILED if the server doesn't return a valid X-Payment-Tx
   *  header or if the on-chain settlement receipt shows a revert. Default: false (advisory). */
  strictSettlement?: boolean;
  /** Callback to execute payment via a smart account UserOp.
   *  When provided, the payment goes through the smart account (with guardian guardrails)
   *  instead of the x402 facilitator settling from the EOA. */
  smartAccountTransfer?: SmartAccountTransferCallback;
  /** SSRF guard for the (untrusted) target URL: validates each connection hop (HTTPS +
   *  non-private IP) and returns a dispatcher pinned to the validated IP (anti DNS-rebinding).
   *  The AzethKit client methods (kit.fetch402 / kit.smartFetch402) inject a default guard
   *  (createDefaultSsrfGuard) when this is omitted, so SDK-direct callers are secure by
   *  default (F11). Pass a custom guard to override. The low-level fetch402()/smartFetch402()
   *  functions do NOT default it — they apply only what is passed here. (F9) */
  secureGuard?: SecureFetchGuard;
  /** Reserved-slot payer of the smart account (AzethKit wires a PaymentSlotManager). Used to pay any standard
   *  x402 "exact" seller whose asset is an EIP-3009 dollar token when the seller has no
   *  `azeth-pre-settled` marker: the payment is a standard TransferWithAuthorization from the smart account,
   *  signed for a slot reserved (and counted) beforehand. */
  slotPayer?: SlotPayer;
  /** Reserve NEW slot batches bound to the seller (default true). `false` reserves unbound batches whose
   *  slots can pay any seller (opt-in; a stolen owner key could then spend reserved slots to itself). */
  bindSlotsToPayee?: boolean;
  /** Opt OUT of the AzethKit client methods' default SSRF guard. Only for intentional
   *  private/local discovery you fully trust — disables HTTPS enforcement, private-IP
   *  blocking, and the DNS-rebinding connection pin. Ignored by the low-level functions. (F11) */
  unsafelyDisableSsrfGuard?: boolean;
}

export interface Fetch402Result {
  response: Response;
  paymentMade: boolean;
  amount?: bigint;
  txHash?: `0x${string}`;
  /** Response time in milliseconds (measured from paid request to response) */
  responseTimeMs?: number;
  /** Whether on-chain settlement was verified after payment.
   *  True if the server returned an X-Payment-Tx header and the tx receipt shows success. */
  settlementVerified: boolean;
  /** Token the payment was made in, when it is not the chain's USDC (reserved-slot payments in EURC). */
  asset?: `0x${string}`;
  /** How access was obtained.
   *  - 'x402': Standard x402 payment flow (ERC-3009 authorization signed and submitted)
   *  - 'smart-account': Payment via smart account UserOp (guardian guardrails enforced)
   *  - 'session': Access granted via SIWx identity (prior payment session)
   *  - 'agreement': Access granted via an active on-chain payment agreement
   *    (server-discriminated via the X-Access-Grant response header; providers that
   *    do not emit the header report 'session' — exact pre-F4 behavior)
   *  - 'smart-account-slot': Payment from the smart account through a reserved payment slot (a standard
   *    EIP-3009 authorisation settled by the seller's facilitator; any x402 "exact" seller)
   *  - 'none': No payment was required (non-402 response) */
  paymentMethod: 'x402' | 'smart-account' | 'smart-account-slot' | 'session' | 'agreement' | 'none';
  /** Slot details when `paymentMethod` is 'smart-account-slot'. */
  slot?: { batchId: bigint; index: bigint; reused: boolean; reservationTxHash?: `0x${string}`; releaseTxHashes?: `0x${string}`[]; note?: string };
  /** True when the payment settled on-chain (see `txHash`) but the seller still answered 402:
   *  paid, nothing delivered. Never set otherwise. */
  sellerRejectedPayment?: boolean;
}

/** Fetch a URL, automatically paying x402 requirements
 *
 *  Flow:
 *  1. Make initial request
 *  2. If 402 returned, parse payment requirements from X-Payment-Required header
 *  3. If SIWx extension present and smartAccount provided, attempt identity proof
 *  4. If SIWx grants access, return (no payment needed)
 *  5. If smartAccountTransfer callback provided, pay via smart account UserOp
 *     (guardian guardrails enforced on-chain). Throws on failure — NO EOA fallback.
 *  6. Otherwise (no smart account), sign ERC-3009 transferWithAuthorization from EOA
 *  7. Retry with payment proof header
 *
 *  SECURITY: When a smart account is configured (smartAccountTransfer + smartAccount),
 *  the EOA payment path is unreachable. This prevents guardian guardrail bypass.
 */
export async function fetch402(
  publicClient: PublicClient<Transport, Chain>,
  walletClient: WalletClient<Transport, Chain, Account>,
  account: `0x${string}`,
  url: string,
  options?: Fetch402Options,
): Promise<Fetch402Result> {
  const method = options?.method ?? 'GET';
  const headers = new Headers(options?.headers);

  // MEDIUM-8 fix: Add 30-second timeout to prevent indefinite hangs from slow/malicious servers
  const fetchTimeout = 30_000;

  // Initial request (retryable -- idempotent read)
  let response: Response;
  try {
    response = await withRetry(() => secureFetch(url, {
      method,
      headers,
      body: options?.body,
      signal: AbortSignal.timeout(fetchTimeout),
      // Untrusted target: validate + pin each hop. Initial GET carries no credentials,
      // so re-validated public redirects may be followed. (F9)
      guard: options?.secureGuard,
      guardedRedirect: 'follow',
    }));
  } catch (err: unknown) {
    if (err instanceof AzethError) throw err;
    throw new AzethError(
      err instanceof Error ? err.message : 'Failed to reach service',
      'NETWORK_ERROR',
      { originalError: err instanceof Error ? err.name : undefined, url },
    );
  }

  if (response.status !== 402) {
    return { response, paymentMade: false, settlementVerified: false, paymentMethod: 'none' };
  }

  // Parse 402 payment requirement — v2 header first, fall back to v1
  const requirementHeader = response.headers.get('PAYMENT-REQUIRED') ?? response.headers.get('X-Payment-Required');
  if (!requirementHeader) {
    return { response, paymentMade: false, settlementVerified: false, paymentMethod: 'none' };
  }

  let requirement: X402PaymentRequirement;
  // v2: preserve the original accept object and resource for echo-back in payment proof
  let v2Accept: Record<string, unknown> | undefined;
  try {
    // x402v2 base64-encodes the PAYMENT-REQUIRED header; v1 sends raw JSON.
    // Try base64 decode first, fall back to raw JSON for v1 compatibility.
    let jsonStr: string;
    try {
      jsonStr = atob(requirementHeader);
      if (!jsonStr.startsWith('{') && !jsonStr.startsWith('[')) throw new Error('not base64 JSON');
    } catch {
      jsonStr = requirementHeader;
    }
    const parsed = JSON.parse(jsonStr);

    // Normalize x402 v2 envelope to flat v1 requirement shape.
    // v2 wraps payment options in an `accepts` array; v1 uses flat fields.
    if (parsed.accepts && Array.isArray(parsed.accepts) && parsed.accepts.length > 0) {
      const accept = parsed.accepts[0];
      const resource = parsed.resource ?? {};
      // Preserve the EXACT original accept object for v2 echo-back.
      // The server uses deepEqual to match accepted against its requirements.
      v2Accept = accept;
      requirement = {
        scheme: accept.scheme ?? 'exact',
        network: accept.network ?? '',
        maxAmountRequired: accept.amount ?? '0',
        resource: resource.url ?? '',
        description: resource.description ?? '',
        mimeType: resource.mimeType ?? 'application/json',
        payTo: accept.payTo,
        maxTimeoutSeconds: accept.maxTimeoutSeconds ?? 300,
        asset: accept.asset,
        extra: accept.extra,
      } as X402PaymentRequirement;
      // Preserve extensions and resource on the requirement for downstream use
      (requirement as unknown as Record<string, unknown>).extensions = parsed.extensions;
      (requirement as unknown as Record<string, unknown>).__resource = resource;
    } else {
      requirement = parsed;
    }
  } catch {
    throw new AzethError(
      'Failed to parse X-Payment-Required header',
      'PAYMENT_FAILED',
      { header: requirementHeader },
    );
  }

  // ── SIWx identity attempt ──────────────────────────────────────────
  // Before paying, check if the server supports SIWx and we have a smart account.
  // If the server recognizes our wallet (via agreement or prior payment session),
  // access is granted without payment.
  //
  // N5 (repeat-call double-settle prevention) lives SERVER-side, not here: providers
  // record the verified on-chain payer of every settlement — including pre-settled
  // smart-account payments (preSettledPaymentMiddleware → recordPayment) — into their
  // SIWx storage keyed by resource path, and this fresh SIWx attempt runs on EVERY
  // call. A repeat call therefore re-presents the same smart-account identity and is
  // granted access with no new settlement, with zero client-side state — per-call
  // client lifecycles (MCP) are covered because the record lives in the long-lived
  // provider process. Against a provider deployed before payer-recording, the SIWx
  // retry is denied and the client pays again (exact legacy behavior until that
  // provider is redeployed). A client-side grant cache was tried and removed: it can
  // never gate this flow (the server is authoritative and the attempt is already
  // unconditional), so it was behaviorally inert.
  const extensions = (requirement as unknown as Record<string, unknown>).extensions as
    Record<string, SIWxExtension> | undefined;
  const siwxExt = extensions?.['sign-in-with-x'];

  if (siwxExt?.info && siwxExt?.supportedChains?.length && options?.smartAccount) {
    const siwxResult = await attemptSIWx(
      walletClient, options.smartAccount, publicClient.chain?.id, url, method, options, siwxExt, fetchTimeout,
    );
    if (siwxResult) {
      return siwxResult;
    }
    // SIWx didn't grant access — fall through to payment.
  }

  // ── Smart account payment paths ───────────────────────────────────
  // When a smart account is configured, the payment comes from it, never from the owner's key:
  //  1. Azeth-toolkit seller (402 carries the `azeth-pre-settled` marker) → UserOp
  //     PaymentAgreementModule.pay(token, payee, amount), then the pre-settled proof headers.
  //  2. Any other x402 "exact" seller with an EIP-3009 dollar token → a reserved payment slot: a standard
  //     TransferWithAuthorization from the smart account that the seller's facilitator settles.
  //  3. Anything else → a clear error.
  // SECURITY: there is NO fallback to the EOA ERC-3009 path when a smart account is configured — that
  // would bypass the guardian guardrails entirely.
  if (options?.smartAccount) {
    const marker = !!((requirement as unknown as Record<string, unknown>).extensions as Record<string, unknown> | undefined)?.[PRE_SETTLED_EXTENSION_KEY];
    if (marker && options.smartAccountTransfer) {
      const saResult = await attemptSmartAccountPayment(
        publicClient, walletClient, account, url, method, options, requirement, v2Accept, fetchTimeout,
      );
      if (saResult) {
        // N5: the payer recorded on-chain is the smartAccount — exactly the identity SIWx presents.
        return saResult;
      }
      throw new AzethError(
        'Smart account payment failed: the x402 server response is missing required fields for smart account settlement. '
        + 'Refusing to fall back to EOA payment (would bypass guardian guardrails).',
        'PAYMENT_FAILED',
        { smartAccount: options.smartAccount, url },
      );
    }
    if (options.slotPayer) {
      return attemptSlotPayment(publicClient, url, method, options, requirement, v2Accept, fetchTimeout);
    }
    throw new AzethError(
      (marker
        ? 'This seller accepts smart-account payments, but no bundler is configured for this smart account'
        : 'This seller does not accept payments from a smart account through the Azeth provider toolkit (its 402 '
          + `response has no "${PRE_SETTLED_EXTENSION_KEY}" extension), and reserved-slot payments are not available`)
      + ' (set AZETH_BUNDLER_URL or PIMLICO_API_KEY). No payment was made; the owner key is never used to pay when a '
      + 'smart account is configured.',
      'PAYMENT_FAILED',
      { url, smartAccount: options.smartAccount, operation: 'smart_account_x402', path: 'none' },
    );
  }

  // ── ERC-3009 payment flow ──────────────────────────────────────────
  // Follows the official @x402/evm exact scheme approach for v2 payments.

  // Resolve amount from the v2 `amount` field (v1 used `maxAmountRequired`)
  const amountStr = (requirement as unknown as Record<string, string>).amount ?? requirement.maxAmountRequired;
  let amount: bigint;
  try {
    amount = BigInt(amountStr);
  } catch {
    throw new AzethError(
      'Invalid payment amount in X-Payment-Required header',
      'PAYMENT_FAILED',
      { field: 'amount' },
    );
  }

  // H-1 fix: Reject negative or zero payment amounts
  if (amount <= 0n) {
    throw new AzethError(
      'Payment amount must be positive',
      'PAYMENT_FAILED',
      { field: 'amount' },
    );
  }

  // Check budget (default cap: 10 USDC if not specified)
  const effectiveMaxAmount = options?.maxAmount ?? DEFAULT_MAX_AMOUNT;
  if (amount > effectiveMaxAmount) {
    const requiredFmt = formatTokenAmount(amount, 6);
    const maxFmt = formatTokenAmount(effectiveMaxAmount, 6);
    throw new AzethError(
      `Payment of ${requiredFmt} USDC exceeds maximum of ${maxFmt} USDC`,
      'BUDGET_EXCEEDED',
      { required: `${requiredFmt} USDC`, max: `${maxFmt} USDC` },
    );
  }

  // Validate payTo is a valid Ethereum address
  const payTo = requirement.payTo;
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) {
    throw new AzethError('Invalid payment recipient address', 'INVALID_INPUT', { field: 'payTo' });
  }

  // Validate asset is a known USDC address for this chain (H-3: prevent arbitrary asset injection)
  const chainId = publicClient.chain?.id ?? 8453;
  const knownToken = KNOWN_USDC[chainId];
  if (!knownToken) {
    throw new AzethError(
      `Unsupported chain ID ${chainId} for x402 payments`,
      'PAYMENT_FAILED',
      { chainId },
    );
  }
  const assetAddress = (requirement.asset as string).toLowerCase();
  if (assetAddress !== knownToken.address) {
    throw new AzethError(
      'Payment asset is not a recognized USDC address for this chain',
      'PAYMENT_FAILED',
      { asset: requirement.asset, expectedAsset: knownToken.address, chainId },
    );
  }

  // Validate server provides EIP-712 domain params in requirements.extra
  const extra = requirement.extra as Record<string, string> | undefined;
  if (!extra?.name || !extra?.version) {
    throw new AzethError(
      'Server did not provide EIP-712 domain parameters (name, version) in payment requirements',
      'PAYMENT_FAILED',
      { field: 'extra' },
    );
  }

  // Build ERC-3009 authorization following the official @x402/evm exact scheme.
  // Uses viem's toHex for nonce (matches official createNonce()),
  // getAddress for EIP-55 checksumming, and (now-600) for validAfter.
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  const maxValidBefore = now + MAX_VALID_BEFORE_SECONDS;
  const requestedValidBefore = now + (requirement.maxTimeoutSeconds || 300);

  const authorization = {
    from: getAddress(account),
    to: getAddress(payTo as `0x${string}`),
    value: amountStr,
    validAfter: (now - 600).toString(),
    validBefore: Math.min(requestedValidBefore, maxValidBefore).toString(),
    nonce,
  };

  // EIP-712 domain — use server-provided name/version from requirements.extra,
  // with caller override as escape hatch (M-7).
  const domainOverride = options?.usdcDomain;
  const domain = {
    name: domainOverride?.name ?? extra.name,
    version: domainOverride?.version ?? extra.version,
    chainId,
    verifyingContract: getAddress(requirement.asset as `0x${string}`),
  };

  const types = {
    TransferWithAuthorization: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
    ],
  } as const;

  // Sign the typed data using the SAME values as the authorization payload.
  // The facilitator verifies by reconstructing the hash from the payload,
  // so the message must be derived from the authorization fields.
  let signature: `0x${string}`;
  try {
    signature = await walletClient.signTypedData({
      domain,
      types,
      primaryType: 'TransferWithAuthorization',
      message: {
        from: getAddress(authorization.from as `0x${string}`),
        to: getAddress(authorization.to as `0x${string}`),
        value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter),
        validBefore: BigInt(authorization.validBefore),
        nonce: authorization.nonce as `0x${string}`,
      },
    });
  } catch (err: unknown) {
    if (err instanceof AzethError) throw err;
    throw new AzethError(
      err instanceof Error ? err.message : 'Failed to sign payment authorization',
      'PAYMENT_FAILED',
      { originalError: err instanceof Error ? err.name : undefined },
    );
  }

  return submitPaymentProof(publicClient, url, method, options, requirement, v2Accept, authorization, signature, amount, payTo, fetchTimeout, 'x402');
}

/** Send the x402 v2 payment proof (`PAYMENT-SIGNATURE`) and verify the settlement the seller reports.
 *  Shared by the EOA path and the reserved-slot path (both send a standard EIP-3009 authorisation). */
async function submitPaymentProof(
  publicClient: PublicClient<Transport, Chain>,
  url: string,
  method: string,
  options: Fetch402Options | undefined,
  requirement: X402PaymentRequirement,
  v2Accept: Record<string, unknown> | undefined,
  authorization: Record<string, string>,
  signature: `0x${string}`,
  amount: bigint,
  payTo: string,
  fetchTimeout: number,
  paymentMethod: 'x402' | 'smart-account-slot',
): Promise<Fetch402Result> {
  let response: Response;
  // Build v2 payment proof following the official @x402/core client pattern.
  // - accepted: echoes back the EXACT server requirement object (deepEqual match required)
  // - resource: echoed from the 402 response (optional but included for completeness)
  // - payload: { authorization, signature } per the EVM exact scheme
  const parsedResource = (requirement as unknown as Record<string, unknown>).__resource;
  const paymentProof: Record<string, unknown> = {
    x402Version: 2,
    accepted: v2Accept ?? requirement,
    payload: {
      authorization,
      signature,
    },
  };
  if (parsedResource) {
    paymentProof.resource = parsedResource;
  }

  // Submit with payment proof — M-3: Do NOT use withRetry here.
  // The paid request carries a signed ERC-3009 authorization that the server will settle on-chain.
  // Retrying could cause duplicate settlement attempts, wasting gas or confusing error reporting.
  const retryHeaders = new Headers(options?.headers);
  // CRITICAL-2 fix: Use cross-platform btoa() instead of Node.js Buffer
  const encodedProof = btoa(JSON.stringify(paymentProof));
  retryHeaders.set('PAYMENT-SIGNATURE', encodedProof);

  const startTime = Date.now();
  try {
    response = await secureFetch(url, {
      method,
      headers: retryHeaders,
      body: options?.body,
      signal: AbortSignal.timeout(fetchTimeout),
      // Carries a signed ERC-3009 payment authorization — refuse any redirect so the
      // proof is never re-sent to a redirected host. (F9)
      guard: options?.secureGuard,
      guardedRedirect: 'error',
    });
  } catch (err: unknown) {
    if (err instanceof AzethError) throw err;
    throw new AzethError(
      err instanceof Error ? err.message : 'Failed to submit payment to service',
      'NETWORK_ERROR',
      { originalError: err instanceof Error ? err.name : undefined, url },
    );
  }
  const responseTimeMs = Date.now() - startTime;

  // If response is still 402 after payment, the payment was not accepted.
  // Decode the rejection reason from PAYMENT-REQUIRED header for diagnostics.
  if (response.status === 402) {
    let rejectionReason: string | undefined;
    const rejectionHeader = response.headers.get('PAYMENT-REQUIRED') ?? response.headers.get('payment-required');
    if (rejectionHeader) {
      try {
        let rejJson: string;
        try { rejJson = atob(rejectionHeader); } catch { rejJson = rejectionHeader; }
        const rejParsed = JSON.parse(rejJson);
        rejectionReason = rejParsed.error;
      } catch { /* ignore parse failures */ }
    }
    throw new AzethError(
      rejectionReason
        ? `Payment rejected: ${rejectionReason}`
        : 'Payment was not accepted by service',
      'PAYMENT_FAILED',
      { url, amount: amount.toString(), responseTimeMs, rejectionReason },
    );
  }

  // H-4: Verify on-chain settlement if server provides tx hash
  // V2: Parse PAYMENT-RESPONSE header first, fall back to X-Payment-Tx
  let settlementVerified = false;
  let txHash: `0x${string}` | undefined;

  const paymentResponseHeader = response.headers.get('PAYMENT-RESPONSE');
  let txHashHeader: string | null = null;
  if (paymentResponseHeader) {
    try {
      // x402v2 base64-encodes the PAYMENT-RESPONSE header; v1 sends raw JSON.
      let responseJsonStr: string;
      try {
        responseJsonStr = atob(paymentResponseHeader);
        if (!responseJsonStr.startsWith('{')) throw new Error('not base64 JSON');
      } catch {
        responseJsonStr = paymentResponseHeader;
      }
      const paymentResponse = JSON.parse(responseJsonStr);
      if (paymentResponse.transaction && /^0x[0-9a-fA-F]{64}$/.test(paymentResponse.transaction)) {
        txHashHeader = paymentResponse.transaction;
      }
    } catch {
      // Fall through to X-Payment-Tx
    }
  }
  if (!txHashHeader) {
    txHashHeader = response.headers.get('X-Payment-Tx');
  }
  const strict = options?.strictSettlement === true;

  if (txHashHeader && /^0x[0-9a-fA-F]{64}$/.test(txHashHeader)) {
    txHash = txHashHeader as `0x${string}`;
    try {
      const receipt = await publicClient.getTransactionReceipt({ hash: txHash });
      if (receipt.status === 'success') {
        // Verify Transfer event matches expected payment parameters
        if (verifySettlementReceipt(receipt, payTo, requirement.asset as string, amount)) {
          settlementVerified = true;
        } else if (strict) {
          throw new AzethError(
            'Settlement receipt missing matching USDC Transfer event',
            'PAYMENT_FAILED',
            { txHash, expectedPayTo: payTo, expectedAsset: requirement.asset, expectedAmount: amount.toString() },
          );
        }
        // Non-strict: receipt succeeded but no matching Transfer — advisory only
      } else if (strict) {
        throw new AzethError(
          'Settlement transaction reverted',
          'PAYMENT_FAILED',
          { txHash, receiptStatus: receipt.status },
        );
      }
    } catch (err: unknown) {
      if (err instanceof AzethError) throw err;
      // Receipt fetch failed (RPC timeout, tx not mined, etc.)
      if (strict) {
        throw new AzethError(
          'Failed to verify settlement transaction',
          'PAYMENT_FAILED',
          { txHash, detail: err instanceof Error ? err.message : 'Receipt fetch failed' },
        );
      }
      // Non-strict: advisory only — don't fail the request
    }
  } else if (strict) {
    throw new AzethError(
      'Server did not return X-Payment-Tx settlement header',
      'PAYMENT_FAILED',
      { detail: 'strictSettlement requires the server to return a valid X-Payment-Tx header' },
    );
  }

  return {
    response,
    paymentMade: true,
    settlementVerified,
    amount,
    txHash,
    responseTimeMs,
    paymentMethod,
  };
}

/** Map a facilitator's refusal reason for a slot payment to a plain explanation (DECISION.md §3.10). */
function explainSlotRejection(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  if (/invalid_exact_evm_.*signature/i.test(reason)) {
    return "the seller's payment service does not accept contract wallets (or the slot was voided); nothing was paid";
  }
  if (/nonce_already_used/i.test(reason)) return 'this payment slot was already used; nothing more was paid';
  if (/valid_before|expired/i.test(reason)) return 'the authorisation expired before settlement; nothing was paid';
  if (/simulation_failed/i.test(reason)) return 'the settlement simulation failed (amount above the slot maximum, insufficient balance or a voided batch); nothing was paid';
  return undefined;
}

/** Pay a standard x402 "exact" seller from the smart account with a reserved payment slot.
 *
 *  The slot payer reserves a batch when needed (a UserOperation, counted against the 24-hour limit at
 *  reservation), allocates a slot, and signs a standard EIP-3009 TransferWithAuthorization from the smart
 *  account with the slot's nonce and the 257-byte slot signature. The seller's (unmodified) facilitator verifies
 *  it through the account's ERC-1271 and settles it. A retry of the same purchase re-sends the same payload.
 *
 *  @throws AzethError PAYMENT_FAILED / BUDGET_EXCEEDED / NETWORK_ERROR with `details.path = 'slot'`
 */
async function attemptSlotPayment(
  publicClient: PublicClient<Transport, Chain>,
  url: string,
  method: string,
  options: Fetch402Options,
  requirement: X402PaymentRequirement,
  v2Accept: Record<string, unknown> | undefined,
  fetchTimeout: number,
): Promise<Fetch402Result> {
  const slotPayer = options.slotPayer!;
  const fail = (message: string, details: Record<string, unknown> = {}): AzethError =>
    new AzethError(message, 'PAYMENT_FAILED', { url, smartAccount: options.smartAccount, operation: 'smart_account_x402', path: 'slot', ...details });

  if ((requirement.scheme ?? 'exact') !== 'exact') {
    throw fail(`Unsupported x402 scheme "${requirement.scheme}": smart accounts pay only "exact" sellers. No payment was made.`);
  }
  const amountStr = (requirement as unknown as Record<string, string>).amount ?? requirement.maxAmountRequired;
  let amount: bigint;
  try { amount = BigInt(amountStr); } catch { throw fail('Invalid payment amount in the payment requirement'); }
  if (amount <= 0n) throw fail('Payment amount must be positive');

  const chainId = publicClient.chain?.id;
  const known = chainId !== undefined ? KNOWN_USDC[chainId] : undefined;
  const askedAsset = typeof requirement.asset === 'string' ? requirement.asset.toLowerCase() : undefined;
  const isEurc = chainId !== undefined && askedAsset !== undefined && askedAsset === KNOWN_EURC[chainId];
  if (!known || askedAsset === undefined || (askedAsset !== known.address && !isEurc)) {
    throw fail(
      'The seller asks for an asset that reserved payment slots do not support on this chain (only the chain\'s USDC '
      + 'and, where the tools know it, EURC: EIP-3009 tokens). No payment was made.',
      { asset: requirement.asset, chainId },
    );
  }
  const network = requirement.network ?? '';
  if (network.startsWith('eip155:') && network !== `eip155:${chainId}`) {
    throw fail(`The seller asks for payment on ${network}, but this client is on eip155:${chainId}. No payment was made.`);
  }
  const extra = requirement.extra as Record<string, string> | undefined;
  if (!extra?.name || !extra?.version) {
    throw fail('Server did not provide EIP-712 domain parameters (name, version) in payment requirements', { field: 'extra' });
  }
  const payTo = requirement.payTo;
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) {
    throw new AzethError('Invalid payment recipient address', 'INVALID_INPUT', { field: 'payTo' });
  }

  const token = getAddress(requirement.asset as `0x${string}`);
  const accept = v2Accept ?? {
    scheme: requirement.scheme, network, amount: amountStr, payTo, asset: requirement.asset, extra: requirement.extra,
  };
  const purchaseKey = keccak256(stringToHex(JSON.stringify({ method, url, body: options.body ?? '', accept })));

  const payment = await slotPayer.prepare({
    purchaseKey,
    token,
    payTo: getAddress(payTo as `0x${string}`),
    amount,
    maxAmount: options.maxAmount ?? DEFAULT_MAX_AMOUNT,
    maxTimeoutSeconds: requirement.maxTimeoutSeconds || 300,
    domain: { name: options.usdcDomain?.name ?? extra.name, version: options.usdcDomain?.version ?? extra.version },
    bindToPayee: options.bindSlotsToPayee !== false,
  });
  const slot = {
    batchId: payment.batchId, index: payment.index, reused: payment.reused,
    ...(payment.reservationTxHash ? { reservationTxHash: payment.reservationTxHash } : {}),
    ...(payment.releaseTxHashes ? { releaseTxHashes: payment.releaseTxHashes } : {}),
  };

  let result: Fetch402Result;
  try {
    result = await submitPaymentProof(
      publicClient, url, method, options, requirement, v2Accept,
      payment.authorization as unknown as Record<string, string>, payment.signature, amount, payTo, fetchTimeout,
      'smart-account-slot',
    );
  } catch (err: unknown) {
    if (err instanceof AzethError) {
      const reason = typeof err.details?.['rejectionReason'] === 'string' ? err.details['rejectionReason'] as string : undefined;
      let explained = explainSlotRejection(reason);
      if (slot.reused && reason && /nonce_already_used/i.test(reason)) {
        // A retry of the same purchase re-sent the same authorisation and the token refused it as used:
        // the EARLIER attempt settled (the seller was paid once). Nothing more was paid.
        explained = 'an earlier attempt for this same purchase already settled it (the seller was paid once); the retry paid nothing more';
      }
      throw new AzethError(
        explained ? `Payment rejected: ${explained}.` : err.message,
        err.code,
        {
          ...err.details, path: 'slot', batchId: slot.batchId.toString(), index: slot.index.toString(), reused: slot.reused,
          retry: 'Retrying the same request re-sends the same signed payment (it can settle at most once).',
          ...(slot.reused ? { priorAttemptMayHaveSettled: true } : {}),
        },
      );
    }
    throw err;
  }
  await slotPayer.settled(token, purchaseKey, result.txHash);
  return {
    ...result,
    ...(isEurc ? { asset: token } : {}),
    slot: slot.reused
      ? { ...slot, note: 'This was a retry: the same signed payment as an earlier attempt was re-sent. It can settle at most once.' }
      : slot,
  };
}

/** Response header the provider emits when access was granted WITHOUT fresh settlement (F4).
 *  Values: 'session' (prior payment record) | 'agreement' (active on-chain agreement).
 *  Old providers don't emit it — absent or unknown values map to 'session' for exact
 *  backward-compatible behavior. */
const ACCESS_GRANT_HEADER = 'X-Access-Grant';

/** Attempt SIWx identity proof to get access without payment.
 *
 *  Creates a SIWE (EIP-4361) message naming the smart account and the current chain, signed by the
 *  owner EOA. The account's ERC-1271 accepts exactly this: the signature is
 *  `ownerSig (65 bytes) ‖ UTF-8 bytes of the message`, and the message must name this account and
 *  this chain's ID. It vouches for nothing else (no raw digest, no EIP-712 authorisation).
 *
 *  @returns Fetch402Result if access was granted, null if SIWx failed (fall through to payment)
 */
async function attemptSIWx(
  walletClient: WalletClient<Transport, Chain, Account>,
  smartAccount: `0x${string}`,
  chainId: number | undefined,
  url: string,
  method: string,
  options: Fetch402Options | undefined,
  siwxExt: SIWxExtension,
  fetchTimeout: number,
): Promise<Fetch402Result | null> {
  try {
    // Pick the entry for THIS chain: the account refuses a sign-in naming another chain ID.
    if (chainId === undefined) return null;
    const evmChain = siwxExt.supportedChains.find(c => c.chainId === `eip155:${chainId}`);
    if (!evmChain) return null;

    // Build CompleteSIWxInfo: merge server info with selected chain
    const completeSIWxInfo: CompleteSIWxInfo = {
      ...siwxExt.info,
      chainId: evmChain.chainId,
      type: evmChain.type,
      signatureScheme: evmChain.signatureScheme,
    };

    // EVMSigner adapter: the EOA signs the SIWE text (EIP-191), the smart account is the address
    // in the message, and the signature carries the message itself (ownerSig ‖ message) so the
    // account can check that it names the account and the chain.
    const siwxSigner: EVMSigner = {
      signMessage: async (args: { message: string }) => {
        const ownerSig = await walletClient.signMessage({ message: args.message });
        return concat([ownerSig, stringToHex(args.message)]);
      },
      account: { address: smartAccount },
    };

    // Create signed payload and encode header
    const payload = await createSIWxPayload(completeSIWxInfo, siwxSigner);
    const headerValue = encodeSIWxHeader(payload);

    // Retry request with SIWx identity header
    const siwxHeaders = new Headers(options?.headers);
    siwxHeaders.set('SIGN-IN-WITH-X', headerValue);

    const siwxResponse = await secureFetch(url, {
      method,
      headers: siwxHeaders,
      body: options?.body,
      signal: AbortSignal.timeout(fetchTimeout),
      // Carries a SIWx identity signature — refuse any redirect so the session header
      // is never re-sent to a redirected host. (F9)
      guard: options?.secureGuard,
      guardedRedirect: 'error',
    });

    // If NOT 402, SIWx succeeded — access granted without payment.
    // The provider discriminates HOW via the X-Access-Grant response header (F4):
    // 'agreement' = active on-chain payment agreement; 'session' = prior payment
    // session. Header absent (old providers) or unknown value → 'session', which is
    // the exact pre-F4 behavior. Headers.get() is case-insensitive per the fetch spec.
    if (siwxResponse.status !== 402) {
      const grantKind = siwxResponse.headers.get(ACCESS_GRANT_HEADER);
      return {
        response: siwxResponse,
        paymentMade: false,
        settlementVerified: false,
        paymentMethod: grantKind === 'agreement' ? 'agreement' : 'session',
      };
    }

    // Still 402 — server didn't recognize us, fall through to payment
    return null;
  } catch {
    // SIWx attempt failed (signing error, network error, etc.) — non-fatal
    return null;
  }
}

/** Attempt payment via a smart account UserOp: `PaymentAgreementModule.pay(token, payTo, amount)`.
 *
 *  Only for sellers using the Azeth provider toolkit (their 402 carries the pre-settled marker): the
 *  payment settles on-chain first, then the request is retried with the transaction hash. Nothing is
 *  signed besides the UserOperation itself; the module checks the guardian limits and transfers from
 *  the account (the account's ERC-1271 vouches for no payment authorisation on this path).
 *
 *  SECURITY: Errors are propagated, NOT swallowed. The caller must not fall back to
 *  EOA payment when this function throws — doing so would bypass guardian guardrails.
 *
 *  @returns Fetch402Result if payment succeeded, null only for non-critical validation
 *  issues (e.g., unknown asset for this chain)
 *  @throws AzethError for all operational failures (bundler rejection, UserOp failure, etc.)
 */
async function attemptSmartAccountPayment(
  publicClient: PublicClient<Transport, Chain>,
  _walletClient: WalletClient<Transport, Chain, Account>,
  _eoaAccount: `0x${string}`,
  url: string,
  method: string,
  options: Fetch402Options,
  requirement: X402PaymentRequirement,
  _v2Accept: Record<string, unknown> | undefined,
  fetchTimeout: number,
): Promise<Fetch402Result | null> {
  try {
    const smartAccount = options.smartAccount!;
    const smartAccountTransfer = options.smartAccountTransfer!;

    // Resolve amount
    const amountStr = (requirement as unknown as Record<string, string>).amount ?? requirement.maxAmountRequired;
    let amount: bigint;
    try {
      amount = BigInt(amountStr);
    } catch {
      return null; // Let standard flow handle the error
    }

    if (amount <= 0n) return null;

    // Budget check
    const effectiveMaxAmount = options.maxAmount ?? DEFAULT_MAX_AMOUNT;
    if (amount > effectiveMaxAmount) {
      const requiredFmt = formatTokenAmount(amount, 6);
      const maxFmt = formatTokenAmount(effectiveMaxAmount, 6);
      throw new AzethError(
        `Payment of ${requiredFmt} USDC exceeds maximum of ${maxFmt} USDC`,
        'BUDGET_EXCEEDED',
        { required: `${requiredFmt} USDC`, max: `${maxFmt} USDC` },
      );
    }

    // C2: this payment settles on-chain BEFORE the seller sees the proof headers, which only
    // sellers using the Azeth provider toolkit accept. Without their marker, no money moves.
    const extensions = (requirement as unknown as Record<string, unknown>).extensions as Record<string, unknown> | undefined;
    if (!extensions?.[PRE_SETTLED_EXTENSION_KEY]) {
      throw new AzethError(
        'This seller does not accept payments from a smart account; only sellers using the Azeth provider toolkit do '
        + `(its 402 response has no "${PRE_SETTLED_EXTENSION_KEY}" extension). No payment was made.`,
        'PAYMENT_FAILED',
        { url, smartAccount, operation: 'smart_account_x402' },
      );
    }

    // Validate payTo
    const payTo = requirement.payTo;
    if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) return null;

    // Validate asset
    const chainId = publicClient.chain?.id ?? 8453;
    const knownToken = KNOWN_USDC[chainId];
    if (!knownToken) return null;
    const assetAddress = (requirement.asset as string).toLowerCase();
    if (assetAddress !== knownToken.address) return null;

    // Submit via UserOp: pay(token, payTo, amount). The SDK pre-flights the signed operation
    // (limits, fee budget) before sending; the GuardianModule enforces the limits on-chain.
    const txHash = await smartAccountTransfer({
      usdcAddress: getAddress(requirement.asset as `0x${string}`),
      payTo: getAddress(payTo as `0x${string}`),
      amount,
    });

    // Retry request with pre-settled proof headers
    const retryHeaders = new Headers(options.headers);
    retryHeaders.set('X-Payment-Tx', txHash);
    retryHeaders.set('X-Payment-From', smartAccount);

    const startTime = Date.now();
    const response = await secureFetch(url, {
      method,
      headers: retryHeaders,
      body: options.body,
      signal: AbortSignal.timeout(fetchTimeout),
      // Carries pre-settled payment proof headers (X-Payment-Tx) — refuse any redirect. (F9)
      guard: options?.secureGuard,
      guardedRedirect: 'error',
    });
    const responseTimeMs = Date.now() - startTime;

    return {
      response,
      paymentMade: true,
      settlementVerified: true, // We settled it ourselves via UserOp
      amount,
      txHash,
      responseTimeMs,
      paymentMethod: 'smart-account',
      // Paid on-chain, but the seller did not accept the proof: say so instead of looking like success.
      ...(response.status === 402 ? { sellerRejectedPayment: true } : {}),
    };
  } catch (err: unknown) {
    // SECURITY: All errors must propagate — falling back to EOA would bypass
    // guardian guardrails. The caller (fetch402) should never silently degrade
    // from smart account to EOA payment.
    if (err instanceof AzethError) throw err;

    // Include full error for debugging (truncate at 2000 chars to avoid overflow)
    const rawMsg = err instanceof Error ? err.message : String(err);
    const fullMsg = rawMsg.slice(0, 2000);

    throw new AzethError(
      `Smart account x402 payment failed: ${fullMsg}`,
      'PAYMENT_FAILED',
      { smartAccount: options.smartAccount, operation: 'smart_account_x402' },
    );
  }
}
