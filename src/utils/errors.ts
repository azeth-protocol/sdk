import { decodeErrorResult, type Abi } from 'viem';
import {
  AzethError,
  type AzethErrorCode,
} from '@azeth/common';
import {
  AzethAccountAbi,
  AzethFactoryAbi,
  GuardianModuleAbi,
  TrustRegistryModuleAbi,
  PaymentAgreementModuleAbi,
  ReputationModuleAbi,
} from '@azeth/common/abis';

/** All Azeth contract ABIs for error decoding */
const ALL_ABIS: Abi[] = [
  AzethAccountAbi as unknown as Abi,
  AzethFactoryAbi as unknown as Abi,
  GuardianModuleAbi as unknown as Abi,
  TrustRegistryModuleAbi as unknown as Abi,
  PaymentAgreementModuleAbi as unknown as Abi,
  ReputationModuleAbi as unknown as Abi,
];

/** Mapping from contract error name → AzethErrorCode + human-readable message */
const ERROR_MAP: Record<string, { code: AzethErrorCode; message: string }> = {
  // AzethFactory
  AccountAlreadyDeployed: { code: 'ACCOUNT_EXISTS', message: 'An account with this salt already exists.' },
  MaxAccountsPerOwnerReached: { code: 'INVALID_INPUT', message: 'Maximum accounts per owner reached (100).' },
  FailedDeployment: { code: 'CONTRACT_ERROR', message: 'Contract deployment failed.' },
  Create2EmptyBytecode: { code: 'CONTRACT_ERROR', message: 'Deployment bytecode is empty.' },

  // GuardianModule — execution-phase checks of a UserOperation (enforceUserOp). Since the
  // validation/execution split these are no longer free refusals: an operation that hits one
  // of them on-chain is included, reverts and pays its gas fee. The SDK pre-flights to catch
  // them before sending.
  UserOpRefused: { code: 'GUARDIAN_REJECTED', message: 'The account refuses this operation (target, function or call shape not allowed; one call per operation, no self-calls, no value with calldata, no module management).' },
  UserOpExceedsLimits: { code: 'BUDGET_EXCEEDED', message: 'Operation exceeds the per-transaction limit or the spending limit for the last 24 hours (a guardian co-signature raises the limits to the guardian tier).' },
  UserOpNeedsGuardian: { code: 'GUARDIAN_REJECTED', message: 'Guardian co-signature required (stale price feed or a whitelist addition).' },
  // GuardianModule — executor spends (pay(), payment agreements)
  ExecutorSpendExceedsLimit: { code: 'BUDGET_EXCEEDED', message: 'Payment exceeds the spending limit for the last 24 hours.' },
  ExecutorSpendExceedsMaxTx: { code: 'BUDGET_EXCEEDED', message: 'Payment exceeds the per-transaction limit.' },
  ExecutorSpendTokenNotAllowed: { code: 'GUARDIAN_REJECTED', message: 'Token is not allowed for this account (neither globally whitelisted nor on the account whitelist).' },
  ExecutorSpendPriceStale: { code: 'GUARDIAN_REJECTED', message: 'The price feed for this token is stale; payments fail until it updates.' },
  SpendBucketOverflow: { code: 'BUDGET_EXCEEDED', message: 'Spend amount too large to record.' },
  // GuardianModule — reserved x402 payment slots
  InvalidPaymentSlots: { code: 'INVALID_INPUT', message: 'Invalid payment-slot parameters (count 1-1024, value > 0, lifetime 1 s - 1 h).' },
  UnknownPaymentBatch: { code: 'INVALID_INPUT', message: 'Unknown payment-slot batch.' },
  PaymentSlotTokenNotAllowed: { code: 'GUARDIAN_REJECTED', message: 'Token is not allowed for payment slots on this account.' },
  PaymentSlotsExceedLimits: { code: 'BUDGET_EXCEEDED', message: 'Payment slots exceed the per-transaction limit or the remaining room in the last 24 hours.' },
  PaymentSlotPriceStale: { code: 'GUARDIAN_REJECTED', message: 'The price feed for this token is stale; payment slots cannot be reserved until it updates.' },
  PaymentSlotDomainMismatch: { code: 'INVALID_INPUT', message: 'The token EIP-712 domain (name/version) does not match the payment requirement.' },
  PaymentSlotsNotExpired: { code: 'INVALID_INPUT', message: 'Payment slots can be released only after the batch expired.' },
  PaymentSlotsAlreadyReleased: { code: 'INVALID_INPUT', message: 'Payment slots of this batch were already released.' },
  PaymentSlotStateUnavailable: { code: 'CONTRACT_ERROR', message: 'The token did not report the state of a payment slot; nothing was released.' },
  PaymentBatchFromEarlierInstall: { code: 'INVALID_INPUT', message: 'This payment-slot batch belongs to an earlier module installation and cannot be released.' },
  // GuardianModule — guardrail management and guardian actions
  NotGuardian: { code: 'UNAUTHORIZED', message: 'Caller is not the authorized guardian.' },
  TimelockNotExpired: { code: 'GUARDIAN_REJECTED', message: 'Timelock period has not expired yet.' },
  ChangeAlreadyPending: { code: 'GUARDIAN_REJECTED', message: 'A guardrail change is already pending.' },
  NoPendingChange: { code: 'GUARDIAN_REJECTED', message: 'No pending guardrail change.' },
  GuardrailChangeExpired: { code: 'GUARDIAN_REJECTED', message: 'The pending guardrail change expired; propose it again.' },
  NoPendingEmergency: { code: 'GUARDIAN_REJECTED', message: 'No pending emergency withdrawal.' },
  EmergencyExpired: { code: 'GUARDIAN_REJECTED', message: 'The emergency withdrawal window expired; initiate it again.' },
  InvalidGuardrails: { code: 'INVALID_INPUT', message: 'Invalid guardrails configuration.' },

  // AzethAccount
  OnlyEntryPoint: { code: 'UNAUTHORIZED', message: 'Only the ERC-4337 EntryPoint can call this function.' },
  OnlyExecutor: { code: 'UNAUTHORIZED', message: 'Only an installed executor module can call this function.' },
  OnlyFactory: { code: 'UNAUTHORIZED', message: 'Only the factory can call this function.' },
  NotAuthorized: { code: 'UNAUTHORIZED', message: 'Caller is not authorized for this operation.' },
  ExecutionFailed: { code: 'CONTRACT_ERROR', message: 'Account execution failed.' },
  ModuleAlreadyInstalled: { code: 'INVALID_INPUT', message: 'Module is already installed on this account.' },
  ModuleNotInstalled: { code: 'INVALID_INPUT', message: 'Module is not installed on this account.' },
  UnsupportedCallType: { code: 'INVALID_INPUT', message: 'Unsupported call type (the account executes one call per operation; batches are not supported).' },
  UnsupportedExecType: { code: 'INVALID_INPUT', message: 'Unsupported execution type.' },
  UnsupportedModuleType: { code: 'INVALID_INPUT', message: 'Unsupported module type.' },
  MismatchModuleTypeId: { code: 'INVALID_INPUT', message: 'Module type ID does not match expected type.' },
  MaxHooksReached: { code: 'INVALID_INPUT', message: 'Maximum number of hooks reached.' },
  BatchLengthMismatch: { code: 'INVALID_INPUT', message: 'Batch execution arrays have mismatched lengths.' },

  // TrustRegistryModule
  AlreadyRegistered: { code: 'ACCOUNT_EXISTS', message: 'This account is already registered on the trust registry.' },
  AlreadyInitialized: { code: 'INVALID_INPUT', message: 'Module is already initialized.' },
  NotInitialized: { code: 'ACCOUNT_NOT_FOUND', message: 'Account is not initialized on this module.' },
  FeeBudgetNotRefreshable: { code: 'GUARDIAN_REJECTED', message: 'The fee budget cannot be refreshed: it is already set (refresh only sets a budget that is 0), or the native price is not fresh yet (try again once the price feed has updated). Nothing was changed.' },
  NotRegistered: { code: 'SERVICE_NOT_FOUND', message: 'Account is not registered on the trust registry.' },
  InvalidAddress: { code: 'INVALID_INPUT', message: 'Invalid address provided.' },
  InvalidURI: { code: 'INVALID_INPUT', message: 'Invalid URI provided.' },
  InvalidOwner: { code: 'UNAUTHORIZED', message: 'Invalid owner for this operation.' },

  // ReputationModule (ratings)
  ValueOutOfRange: { code: 'INVALID_INPUT', message: 'A rating must lie in [-100, 100].' },
  InvalidValueDecimals: { code: 'INVALID_INPUT', message: 'Rating decimals must be at most 18.' },
  NoActiveRating: { code: 'INVALID_INPUT', message: 'This account has no live rating of that agent.' },
  InstallOnlyThroughFactory: { code: 'CONTRACT_ERROR', message: 'The ratings module is installed only by the factory.' },
  UninstallNotSupported: { code: 'CONTRACT_ERROR', message: 'The ratings module cannot be uninstalled.' },
  InvalidConfig: { code: 'CONTRACT_ERROR', message: 'The ratings module is not configured.' },

  // PaymentAgreementModule
  AgreementNotExists: { code: 'AGREEMENT_NOT_FOUND', message: 'Payment agreement does not exist.' },
  InvalidAgreement: { code: 'INVALID_INPUT', message: 'Invalid payment agreement parameters.' },
  SelfAgreement: { code: 'INVALID_INPUT', message: 'Cannot create a payment agreement with yourself.' },
  InsufficientBalance: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient balance for this operation.' },
  TransferFailed: { code: 'PAYMENT_FAILED', message: 'Token transfer failed.' },
};

/** Extract revert data hex from a viem error object using multiple strategies.
 *
 *  Viem wraps contract reverts in nested error objects with inconsistent
 *  structures across versions and RPC providers. This function cascades
 *  through every known location where revert data can appear.
 */
function extractRevertData(err: unknown): `0x${string}` | undefined {
  if (!(err instanceof Error)) return undefined;

  const viemErr = err as Error & {
    data?: `0x${string}` | { data?: `0x${string}` };
    cause?: Error & {
      data?: `0x${string}` | { data?: `0x${string}` };
      cause?: Error & { data?: `0x${string}` | { data?: `0x${string}` } };
    };
    walk?: (fn: (e: unknown) => boolean) => (Error & { data?: `0x${string}` }) | null;
  };

  // Strategy 1: Direct .data property
  if (typeof viemErr.data === 'string' && viemErr.data.startsWith('0x') && viemErr.data.length >= 10) {
    return viemErr.data as `0x${string}`;
  }
  if (viemErr.data && typeof viemErr.data === 'object' && typeof viemErr.data.data === 'string') {
    if (viemErr.data.data.startsWith('0x') && viemErr.data.data.length >= 10) {
      return viemErr.data.data as `0x${string}`;
    }
  }

  // Strategy 2: .cause chain (viem wraps errors 1-2 levels deep)
  if (viemErr.cause) {
    if (typeof viemErr.cause.data === 'string' && viemErr.cause.data.startsWith('0x') && viemErr.cause.data.length >= 10) {
      return viemErr.cause.data as `0x${string}`;
    }
    if (viemErr.cause.data && typeof viemErr.cause.data === 'object' && typeof viemErr.cause.data.data === 'string') {
      if (viemErr.cause.data.data.startsWith('0x') && viemErr.cause.data.data.length >= 10) {
        return viemErr.cause.data.data as `0x${string}`;
      }
    }
    // Third level
    if (viemErr.cause.cause) {
      if (typeof viemErr.cause.cause.data === 'string' && viemErr.cause.cause.data.startsWith('0x') && viemErr.cause.cause.data.length >= 10) {
        return viemErr.cause.cause.data as `0x${string}`;
      }
      if (viemErr.cause.cause.data && typeof viemErr.cause.cause.data === 'object' && typeof viemErr.cause.cause.data.data === 'string') {
        if (viemErr.cause.cause.data.data.startsWith('0x') && viemErr.cause.cause.data.data.length >= 10) {
          return viemErr.cause.cause.data.data as `0x${string}`;
        }
      }
    }
  }

  // Strategy 3: viem's .walk() method (available on BaseError)
  if (typeof viemErr.walk === 'function') {
    const found = viemErr.walk((e) => {
      const inner = e as Error & { data?: string };
      return typeof inner.data === 'string' && inner.data.startsWith('0x') && inner.data.length >= 10;
    });
    if (found && typeof found.data === 'string' && found.data.startsWith('0x')) {
      return found.data as `0x${string}`;
    }
  }

  // Strategy 4: Parse hex from error message (bundler errors embed revert data in text)
  const msg = viemErr.message;
  const hexMatch = msg.match(/(?:revert(?:ed)?|data|reason|error).*?(0x[0-9a-fA-F]{8,})/i);
  if (hexMatch?.[1] && hexMatch[1].length >= 10) {
    return hexMatch[1] as `0x${string}`;
  }

  return undefined;
}

/** A decoded revert: the Solidity error name, its mapped AzethErrorCode and a human-readable message. */
export interface DecodedRevert {
  /** Solidity error name (e.g. `UserOpExceedsLimits`), `Error` for a require/revert string, `Panic` for a panic. */
  errorName: string;
  code: AzethErrorCode;
  message: string;
}

/** Decode raw revert data against every Azeth contract ABI (plus `Error(string)` and `Panic(uint256)`).
 *
 *  @param data - Revert data (selector + arguments)
 *  @returns The decoded revert, or undefined when no ABI knows the selector
 */
export function decodeRevertData(data: `0x${string}`): DecodedRevert | undefined {
  for (const abi of ALL_ABIS) {
    try {
      const decoded = decodeErrorResult({ abi, data });
      if (decoded.errorName === 'Error') {
        const reason = typeof decoded.args?.[0] === 'string' ? decoded.args[0] : 'execution reverted';
        const lower = reason.toLowerCase();
        const insufficient = lower.includes('exceeds balance') || lower.includes('insufficient');
        return {
          errorName: 'Error',
          code: insufficient ? 'INSUFFICIENT_BALANCE' : 'CONTRACT_ERROR',
          message: `Reverted: ${reason}`,
        };
      }
      if (decoded.errorName === 'Panic') {
        return { errorName: 'Panic', code: 'CONTRACT_ERROR', message: `Panic: ${String(decoded.args?.[0])}` };
      }
      const mapping = ERROR_MAP[decoded.errorName];
      if (mapping) {
        return { errorName: decoded.errorName, ...mapping };
      }
      // Known error name but not in our map — return a generic decoded message
      return { errorName: decoded.errorName, code: 'CONTRACT_ERROR', message: `Contract error: ${decoded.errorName}` };
    } catch {
      // This ABI doesn't match this selector — try next
    }
  }
  return undefined;
}

/** Attempt to decode a Solidity custom error from a thrown error object.
 *
 *  Tries each Azeth contract ABI in sequence until one successfully decodes
 *  the revert data. Returns the mapped AzethErrorCode and a human-readable
 *  message, or undefined if the error is not a recognized contract revert.
 */
export function decodeContractError(err: unknown): { code: AzethErrorCode; message: string } | undefined {
  const data = extractRevertData(err);
  if (!data) return undefined;
  const decoded = decodeRevertData(data);
  return decoded ? { code: decoded.code, message: decoded.message } : undefined;
}

/** Extract raw revert data from a thrown (viem) error, if any. */
export function getRevertData(err: unknown): `0x${string}` | undefined {
  return extractRevertData(err);
}

/** Wrap an unknown error, attempting contract error decoding first.
 *
 *  Drop-in replacement for the existing catch-block pattern:
 *    catch (err) { throw wrapContractError(err, 'NETWORK_ERROR'); }
 *
 *  If the error is already an AzethError, re-throws it unchanged.
 *  If the error contains revert data matching a known contract error,
 *  throws an AzethError with the specific code and message.
 *  Otherwise, throws an AzethError with the provided fallback code.
 */
export function wrapContractError(err: unknown, fallbackCode: AzethErrorCode): AzethError {
  if (err instanceof AzethError) return err;

  const decoded = decodeContractError(err);
  if (decoded) {
    return new AzethError(decoded.message, decoded.code, {
      originalError: err instanceof Error ? err.name : undefined,
    });
  }

  // Detect ERC-4337 AA error codes (AA21, AA23, AA24, AA25, etc.)
  const message = err instanceof Error ? err.message : String(err);
  const aaMatch = message.match(/AA(\d{2})/);
  if (aaMatch) {
    return new AzethError(
      message,
      'CONTRACT_ERROR',
      {
        aaErrorCode: `AA${aaMatch[1]}`,
        originalError: err instanceof Error ? err.name : undefined,
      },
    );
  }

  return new AzethError(
    err instanceof Error ? err.message : 'Unknown error',
    fallbackCode,
    { originalError: err instanceof Error ? err.name : undefined },
  );
}
