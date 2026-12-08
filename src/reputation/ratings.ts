import {
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
  encodeFunctionData,
} from 'viem';
import {
  AzethError,
  computeSellerReport,
  repInputsFromJson,
  type AzethContractAddresses,
  type RepConfig,
  type RepSellerReport,
} from '@azeth/common';
import { ReputationModuleAbi } from '@azeth/common/abis';
import { requireAddress } from '../utils/addresses.js';
import { wrapContractError } from '../utils/errors.js';
import type { AzethSmartAccountClient } from '../utils/userop.js';

// ──────────────────────────────────────────────
// Ratings (ReputationModule: rate / withdraw / respond) — written to the ERC-8004 Reputation Registry
// as the account. Reading reputation goes through the server's open rule rep-v2.1 (docs/reputation.md).
// ──────────────────────────────────────────────

const ZERO_HASH = `0x${'00'.repeat(32)}` as Hex;
const WAD = 10n ** 18n;
const INT128_MAX = (1n << 127n) - 1n;

/** A rating to give a seller (an ERC-8004 agent). */
export interface RateParams {
  /** The seller's ERC-8004 agent id. */
  agentId: bigint;
  /** Rating in [−100, 100]: a number with up to 18 decimals (e.g. 85.5 or -40), or an integer `value` together
   *  with `valueDecimals`. A rating below 0 is a public complaint. */
  value: number | bigint;
  /** Decimals of an integer `value` (0–18). Ignored for a number value. */
  valueDecimals?: number;
  tag1?: string;
  tag2?: string;
  /** The endpoint the rating is about. */
  endpoint?: string;
  /** Where the rating's text lives (shown publicly with complaints). */
  feedbackURI?: string;
  /** Hash of that text (optional). */
  feedbackHash?: Hex;
}

/** Convert a rating to the contract's (int128 value, uint8 decimals) and check the range [−100, 100]. */
export function normalizeRatingValue(value: number | bigint, valueDecimals?: number): { value: bigint; valueDecimals: number } {
  let v: bigint;
  let d: number;
  if (typeof value === 'bigint') {
    d = valueDecimals ?? 0;
    v = value;
  } else {
    if (!Number.isFinite(value)) throw new AzethError('Rating must be a finite number', 'INVALID_INPUT', { field: 'value' });
    // Exact decimal representation of the number (no binary rounding beyond what the literal carries)
    const text = value.toFixed(18).replace(/0+$/, '').replace(/\.$/, '');
    const [int, frac = ''] = text.split('.');
    d = frac.length;
    v = BigInt(`${int}${frac}`);
  }
  if (!Number.isInteger(d) || d < 0 || d > 18) {
    throw new AzethError('valueDecimals must be an integer from 0 to 18', 'INVALID_INPUT', { field: 'valueDecimals' });
  }
  if (v > INT128_MAX || v < -INT128_MAX) throw new AzethError('Rating value out of range', 'INVALID_INPUT', { field: 'value' });
  const wad = v * 10n ** BigInt(18 - d);
  if (wad > 100n * WAD || wad < -100n * WAD) {
    throw new AzethError('A rating must lie in [-100, 100]', 'INVALID_INPUT', { field: 'value' });
  }
  return { value: v, valueDecimals: d };
}

/** Rate a seller from the smart account (`ReputationModule.rate`). A live earlier rating of the same agent is
 *  revoked and replaced in the same transaction. The rating's weight in any reader's view is what this account
 *  paid the seller in the 90 days before rating (docs/reputation.md, rule 1).
 *  @returns transaction hash */
export async function rate(
  smartAccountClient: AzethSmartAccountClient,
  addresses: AzethContractAddresses,
  params: RateParams,
): Promise<Hash> {
  if (params.agentId < 0n) throw new AzethError('agentId must be non-negative', 'INVALID_INPUT', { field: 'agentId' });
  const { value, valueDecimals } = normalizeRatingValue(params.value, params.valueDecimals);
  const data = encodeFunctionData({
    abi: ReputationModuleAbi,
    functionName: 'rate',
    args: [
      params.agentId, value, valueDecimals, params.tag1 ?? '', params.tag2 ?? '', params.endpoint ?? '',
      params.feedbackURI ?? '', params.feedbackHash ?? ZERO_HASH,
    ],
  });
  try {
    return await smartAccountClient.sendTransaction({ to: requireAddress(addresses, 'reputationModule'), value: 0n, data });
  } catch (err: unknown) {
    throw wrapContractError(err, 'CONTRACT_ERROR');
  }
}

/** Withdraw this account's live rating of a seller (`ReputationModule.withdraw`). Withdrawing a complaint ends it
 *  (it stays visible as withdrawn and counts toward the serial limit, docs/reputation.md rule 3).
 *  @returns transaction hash */
export async function withdrawRating(
  smartAccountClient: AzethSmartAccountClient,
  addresses: AzethContractAddresses,
  agentId: bigint,
): Promise<Hash> {
  const data = encodeFunctionData({ abi: ReputationModuleAbi, functionName: 'withdraw', args: [agentId] });
  try {
    return await smartAccountClient.sendTransaction({ to: requireAddress(addresses, 'reputationModule'), value: 0n, data });
  } catch (err: unknown) {
    throw wrapContractError(err, 'CONTRACT_ERROR');
  }
}

/** A seller's answer to a rating about its own service. */
export interface RespondParams {
  /** The seller's agent id (this account must be the seller). */
  agentId: bigint;
  /** The customer who wrote the rating. */
  client: `0x${string}`;
  /** The rating's feedback index in the registry. */
  feedbackIndex: bigint;
  /** Where the response text lives. */
  responseURI: string;
  responseHash?: Hex;
}

/** Answer a rating about this account's own service (`ReputationModule.respond`, forwarded to ERC-8004
 *  `appendResponse` as the account). Responses are shown with complaints; they do not change any weight.
 *  @returns transaction hash */
export async function respondToRating(
  smartAccountClient: AzethSmartAccountClient,
  addresses: AzethContractAddresses,
  params: RespondParams,
): Promise<Hash> {
  if (params.feedbackIndex < 0n || params.feedbackIndex > (1n << 64n) - 1n) {
    throw new AzethError('feedbackIndex out of range', 'INVALID_INPUT', { field: 'feedbackIndex' });
  }
  const data = encodeFunctionData({
    abi: ReputationModuleAbi,
    functionName: 'respond',
    args: [params.agentId, params.client, params.feedbackIndex, params.responseURI, params.responseHash ?? ZERO_HASH],
  });
  try {
    return await smartAccountClient.sendTransaction({ to: requireAddress(addresses, 'reputationModule'), value: 0n, data });
  } catch (err: unknown) {
    throw wrapContractError(err, 'CONTRACT_ERROR');
  }
}

/** The ratings contract's record of one rater's rating of one agent. */
export interface RatingRecord {
  /** Index of the rating in the ERC-8004 registry (meaningful while active). */
  feedbackIndex: bigint;
  active: boolean;
}

/** Read `ReputationModule.ratings(rater, agentId)`. The rating's value, tags and text are in the registry. */
export async function getRating(
  publicClient: PublicClient<Transport, Chain>,
  addresses: AzethContractAddresses,
  rater: `0x${string}`,
  agentId: bigint,
): Promise<RatingRecord> {
  const [feedbackIndex, active] = await publicClient.readContract({
    address: requireAddress(addresses, 'reputationModule'),
    abi: ReputationModuleAbi,
    functionName: 'ratings',
    args: [rater, agentId],
  }) as readonly [bigint, boolean];
  return { feedbackIndex, active };
}

// ──────────────────────────────────────────────
// Reading reputation (server endpoints of rule rep-v2.1)
// ──────────────────────────────────────────────

/** JSON form of a {@link RepSellerReport} as the server serves it (bigints as decimal strings). */
export type SellerReportJson = Omit<RepSellerReport, 'agentId'> & { agentId: string } & Record<string, unknown>;

/** Options of the reputation reads. */
export interface ReputationReadOptions {
  /** The reader: its own view (score, raters, bridges) is computed from its payment history. Without a buyer
   *  there is no score — only complaints and labelled public facts. */
  buyer?: `0x${string}`;
  /** Server chain name (defaults to the server's default chain). */
  chain?: string;
  /** Unix seconds: recompute a past result. */
  asOf?: number;
  /** Request timeout (default 15 s). */
  timeoutMs?: number;
}

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  } catch (err: unknown) {
    throw new AzethError(err instanceof Error ? err.message : 'Reputation server unreachable', 'SERVER_UNAVAILABLE', { url });
  }
  if (!res.ok) {
    let message = `Reputation server answered HTTP ${res.status}`;
    try {
      const body = await res.json() as { error?: { message?: string } | string };
      const m = typeof body.error === 'string' ? body.error : body.error?.message;
      if (m) message = `${message}: ${m}`;
    } catch { /* not JSON */ }
    throw new AzethError(message, res.status === 404 ? 'SERVICE_NOT_FOUND' : res.status >= 500 ? 'SERVER_UNAVAILABLE' : 'INVALID_INPUT', { url, status: res.status });
  }
  return res.json();
}

function reputationUrl(serverUrl: string, agentId: bigint, suffix: string, o: ReputationReadOptions): string {
  const q = new URLSearchParams();
  if (o.buyer) q.set('buyer', o.buyer);
  if (o.chain) q.set('chain', o.chain);
  if (o.asOf !== undefined) q.set('asOf', String(o.asOf));
  const qs = q.toString();
  return `${serverUrl.replace(/\/+$/, '')}/api/v1/reputation/${agentId.toString()}${suffix}${qs ? `?${qs}` : ''}`;
}

/** A seller's standing for one reader (`GET /api/v1/reputation/:agentId?buyer=…`): the reader's own view
 *  (score in [−100, 100] from its payment history, raters and bridges — null without a buyer or at cold start),
 *  the public complaints, and the labelled public facts (unverified activity, never a score). */
export async function getSellerReputation(serverUrl: string, agentId: bigint, options: ReputationReadOptions = {}): Promise<SellerReportJson> {
  const body = await getJson(reputationUrl(serverUrl, agentId, '', options), options.timeoutMs ?? 15_000) as { data?: SellerReportJson };
  if (!body?.data) throw new AzethError('Malformed reputation response', 'SERVER_UNAVAILABLE');
  return body.data;
}

/** Result of {@link verifySellerReputation}. */
export interface VerifiedReputation {
  /** The result recomputed locally with the open rule from the server's published inputs. */
  local: RepSellerReport;
  /** The result the server served for the same inputs (same `asOf`). */
  served: SellerReportJson;
  /** True when both agree exactly. */
  matches: boolean;
  ruleVersion: string;
}

function jsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, jsonSafe(x)]));
  }
  return v;
}

/** Recompute a seller's standing locally from the inputs the server publishes
 *  (`GET /api/v1/reputation/:agentId/inputs`) with the rule library in `@azeth/common`, and compare it with the
 *  served result at the same `asOf`. This checks the server's arithmetic; it does not check that the server's
 *  inputs are complete (only your own copy of the chain data can). */
export async function verifySellerReputation(serverUrl: string, agentId: bigint, options: ReputationReadOptions = {}): Promise<VerifiedReputation> {
  const timeout = options.timeoutMs ?? 15_000;
  const bundle = await getJson(reputationUrl(serverUrl, agentId, '/inputs', options), timeout) as {
    data?: { config: RepConfig; ruleVersion: string; inputs: { asOf: number } & Record<string, unknown> };
  };
  if (!bundle?.data?.inputs || !bundle.data.config) throw new AzethError('Malformed reputation inputs response', 'SERVER_UNAVAILABLE');
  const inputs = repInputsFromJson(bundle.data.inputs);
  const local = computeSellerReport(inputs, { buyer: options.buyer ? (options.buyer.toLowerCase() as `0x${string}`) : null, agentId }, bundle.data.config);
  const served = await getSellerReputation(serverUrl, agentId, { ...options, asOf: bundle.data.inputs.asOf });
  const matches = JSON.stringify(jsonSafe(local)) === JSON.stringify(served);
  return { local, served, matches, ruleVersion: bundle.data.ruleVersion };
}
