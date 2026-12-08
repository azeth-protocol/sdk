import { type Chain, type PublicClient, type Transport, createClient, http } from 'viem';
import { entryPoint07Address } from 'viem/account-abstraction';
import { createPimlicoClient } from 'permissionless/clients/pimlico';
import {
  AzethError,
  BUNDLER_ENV_KEYS,
  SUPPORTED_CHAINS,
  chainIdToName,
  getMinMaxFeePerGas,
} from '@azeth/common';

// ──────────────────────────────────────────────
// Which chain does a bundler serve?
// ──────────────────────────────────────────────

/** How long the one-time `eth_chainId` question may take before it is given up (the operation continues). */
const BUNDLER_CHAIN_ID_TIMEOUT_MS = 5_000;

/** Answers of `eth_chainId` per bundler URL. Only real answers are kept; a bundler that did not answer is
 *  asked again the next time. The map is keyed by the full URL and never logged. */
const bundlerChainIds = new Map<string, number>();
const pendingChainIdQueries = new Map<string, Promise<number | undefined>>();

/** Bundler URLs that answered "method not found" to `pimlico_getUserOperationGasPrice`. */
const noGasPriceMethod = new Set<string>();

/** A URL reduced to what may appear in an error message or log: scheme and host only. The path and the
 *  query string are dropped, because bundler vendors put the API key in one or the other. */
export function redactEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '(unparseable URL)';
  }
}

/** Reduce every URL inside a free text (an error message from a bundler or paymaster client, which usually
 *  quotes the request URL) to scheme and host, so that an API key in a path or query string never reaches a
 *  log line.
 *
 *  @param text - Any text that may contain URLs
 *  @returns The text with each URL replaced by its redacted form
 */
export function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/g, (url) => redactEndpoint(url));
}

/** Ask a bundler which chain it serves (`eth_chainId`), once per URL.
 *
 *  @param bundlerUrl - Bundler RPC URL
 *  @returns The chain id, or undefined when the bundler did not answer (never throws)
 */
export async function getBundlerChainId(bundlerUrl: string): Promise<number | undefined> {
  const known = bundlerChainIds.get(bundlerUrl);
  if (known !== undefined) return known;
  const pending = pendingChainIdQueries.get(bundlerUrl);
  if (pending) return pending;

  const query = (async (): Promise<number | undefined> => {
    try {
      const client = createClient({
        transport: http(bundlerUrl, { timeout: BUNDLER_CHAIN_ID_TIMEOUT_MS, retryCount: 0 }),
      });
      const hex = await client.request({ method: 'eth_chainId' });
      const id = Number(BigInt(hex));
      if (!Number.isSafeInteger(id) || id <= 0) return undefined;
      bundlerChainIds.set(bundlerUrl, id);
      return id;
    } catch {
      // No answer (network error, timeout, method refused): the caller does not block on this.
      // The error is dropped on purpose: its text contains the URL, and with it the API key.
      return undefined;
    } finally {
      pendingChainIdQueries.delete(bundlerUrl);
    }
  })();
  pendingChainIdQueries.set(bundlerUrl, query);
  return query;
}

function describeChain(chainId: number): string {
  const name = chainIdToName(chainId);
  return name ? `${SUPPORTED_CHAINS[name].name} (chain ${chainId})` : `chain ${chainId}`;
}

/** Input of {@link assertBundlerServesChain}. */
export interface BundlerChainCheck {
  /** The explicitly configured bundler URL (config value or environment variable). */
  bundlerUrl: string;
  /** Chain of the public client, i.e. the chain the operation is for. */
  chainId: number;
  /** Where the URL came from: the name of the environment variable, or undefined for a config value. */
  envKey?: string;
}

/** Refuse a bundler that serves another chain than the operation is for.
 *
 *  A bundler URL belongs to one chain. Sent to a bundler of another chain, an operation fails with an
 *  opaque "AA20 account not deployed" (the account does not exist there). This asks the bundler for
 *  `eth_chainId` once per URL and compares. A bundler that does not answer is not blocked.
 *
 *  @throws AzethError INVALID_INPUT when the bundler answered with a different chain id. The message
 *    names both chains and the variable to set; it never contains the URL's path or query string.
 */
export async function assertBundlerServesChain(check: BundlerChainCheck): Promise<void> {
  const served = await getBundlerChainId(check.bundlerUrl);
  if (served === undefined || served === check.chainId) return;

  const chainName = chainIdToName(check.chainId);
  const perChainKey = chainName ? BUNDLER_ENV_KEYS[chainName] : undefined;
  const origin = check.envKey ? `from ${check.envKey}` : 'passed as bundlerUrl';
  const remedy = perChainKey
    ? `Set ${perChainKey} to a bundler for ${describeChain(check.chainId)}, or configure no bundler URL for this `
      + 'chain so the bundler is chosen from the chain table (PIMLICO_API_KEY). AZETH_BUNDLER_URL applies only to '
      + 'the default chain (AZETH_CHAIN, or baseSepolia when unset).'
    : `Pass a bundlerUrl that serves chain ${check.chainId}.`;
  throw new AzethError(
    `The configured bundler (${redactEndpoint(check.bundlerUrl)}, ${origin}) serves ${describeChain(served)}, `
    + `but this operation is for ${describeChain(check.chainId)}. Nothing was sent. ${remedy}`,
    'INVALID_INPUT',
    {
      stage: 'preflight',
      feePaid: false,
      reason: 'BUNDLER_CHAIN_MISMATCH',
      bundlerChainId: served,
      operationChainId: check.chainId,
      bundlerHost: redactEndpoint(check.bundlerUrl),
      ...(check.envKey ? { envKey: check.envKey } : {}),
      ...(perChainKey ? { setEnvKey: perChainKey } : {}),
    },
  );
}

// ──────────────────────────────────────────────
// Fees — the bundler's own price
// ──────────────────────────────────────────────

/** The two fee fields of a UserOperation. */
export interface OperationFees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** Fee values for an operation plus where they came from. */
export interface ResolvedOperationFees extends OperationFees {
  /** 'bundler' = the bundler's own quote (`pimlico_getUserOperationGasPrice`); 'chain' = twice the chain's
   *  fee estimate (viem's default for bundlers that quote no price). */
  source: 'bundler' | 'chain';
}

/** True for JSON-RPC "method not found / not supported" errors anywhere in the cause chain. */
function isMethodUnsupported(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (code === -32601 || code === -32004) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Ask the bundler for the gas price it accepts (`pimlico_getUserOperationGasPrice`, tier "fast").
 *
 *  A hosted bundler refuses an operation whose fee is below its own minimum, which can be far above the
 *  chain's fee estimate (Ethereum Sepolia: about 0.11 gwei against a chain estimate below 0.001 gwei).
 *
 *  @param bundlerUrl - Bundler RPC URL
 *  @returns The quoted fees, or undefined when the bundler does not offer the method or did not answer
 *    (never throws; other vendors do not implement it)
 */
export async function getBundlerGasPrice(bundlerUrl: string): Promise<OperationFees | undefined> {
  if (noGasPriceMethod.has(bundlerUrl)) return undefined;
  try {
    const pimlico = createPimlicoClient({
      transport: http(bundlerUrl),
      entryPoint: { address: entryPoint07Address, version: '0.7' },
    });
    const { fast } = await pimlico.getUserOperationGasPrice();
    if (typeof fast.maxFeePerGas !== 'bigint' || typeof fast.maxPriorityFeePerGas !== 'bigint') return undefined;
    if (fast.maxFeePerGas <= 0n || fast.maxPriorityFeePerGas < 0n) return undefined;
    return { maxFeePerGas: fast.maxFeePerGas, maxPriorityFeePerGas: fast.maxPriorityFeePerGas };
  } catch (err: unknown) {
    if (isMethodUnsupported(err)) noGasPriceMethod.add(bundlerUrl);
    return undefined;
  }
}

/** Fee values for a UserOperation.
 *
 *  1. The bundler's own price when it quotes one — used as quoted, with no multiplier on top. The account's
 *     gas-fee budget is charged with the MAXIMUM fee an operation authorises (gas limits × maxFeePerGas), so
 *     a padded maxFeePerGas spends budget for nothing. The quote is raised to the chain's minimum
 *     maxFeePerGas where the chain has one (Arc: 20 gwei).
 *  2. Otherwise twice the chain's own estimate, which is what viem does for a bundler without a price method.
 *
 *  These are the values the operation is signed with; the pre-flight reads them from the signed operation.
 *
 *  @param publicClient - Chain client (its chain's fee rules, e.g. Arc's floor, apply to the fallback)
 *  @param bundlerUrl - Bundler RPC URL the operation is sent to
 */
export async function resolveOperationFees(
  publicClient: PublicClient<Transport, Chain>,
  bundlerUrl: string,
): Promise<ResolvedOperationFees> {
  const quoted = await getBundlerGasPrice(bundlerUrl);
  if (quoted) {
    const chainName = publicClient.chain ? chainIdToName(publicClient.chain.id) : undefined;
    const floor = chainName ? getMinMaxFeePerGas(chainName) ?? 0n : 0n;
    const maxFeePerGas = quoted.maxFeePerGas < floor ? floor : quoted.maxFeePerGas;
    const maxPriorityFeePerGas = quoted.maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : quoted.maxPriorityFeePerGas;
    return { maxFeePerGas, maxPriorityFeePerGas, source: 'bundler' };
  }
  const estimate = await publicClient.estimateFeesPerGas({ type: 'eip1559' });
  return {
    maxFeePerGas: 2n * estimate.maxFeePerGas,
    maxPriorityFeePerGas: 2n * estimate.maxPriorityFeePerGas,
    source: 'chain',
  };
}

/** Forget every cached bundler answer. For tests. */
export function resetBundlerCaches(): void {
  bundlerChainIds.clear();
  pendingChainIdQueries.clear();
  noGasPriceMethod.clear();
}
