// @azeth/sdk — Trust Infrastructure for the Machine Economy

export { AzethKit, type AzethKitConfig, type SimpleCreateAccountParams, type KitCreateAccountResult, type PayResult } from './client.js';

// Account operations
export { type CreateAccountParams, type CreateAccountResult, type AccountAddressParams, type ResolvedCreateAccountParams, getAccountAddress, resolveCreateAccountParams } from './account/create.js';
export { type BalanceResult } from './account/balance.js';
export { getAllBalances } from './account/balance.js';
export { type TransferParams, type TransferResult } from './account/transfer.js';
export { type DepositParams, type DepositResult } from './account/deposit.js';
export { type HistoryParams, type TransactionRecord } from './account/history.js';
export { setTokenWhitelist, setProtocolWhitelist } from './account/guardian.js';
export { getAccountProtection, type AccountProtection } from './account/protection.js';
export { classifyProtection, type ProtectionClassification } from '@azeth/common';

// Guardian approval protocol (XMTP-based co-signature flow)
export type {
  GuardianApprovalRequest,
  GuardianApprovalResponse,
  PendingApproval,
  GuardianApprovalResult,
} from './account/guardian-approval.js';
export {
  requestGuardianApproval,
  getPendingApproval,
  getAllPendingApprovals,
  clearExpiredApprovals,
  checkForGuardianResponse,
  tryParseGuardianRequest,
  tryParseGuardianResponse,
  serializeUserOperation,
  deserializeUserOperation,
  decodeOperationAction,
  reviewGuardianRequest,
  signGuardianApproval,
  buildGuardianRequest,
  isGuardianSignature,
  MemoryGuardianRequestStore,
  FileGuardianRequestStore,
  GUARDIAN_REQUEST_VALIDITY_SECONDS,
  GUARDIAN_REQUEST_EXPIRY_MARGIN_SECONDS,
  type SerializedUserOperation,
  type DecodedOperationAction,
  type GuardianRequestReview,
  type GuardianRequestRecord,
  type GuardianRequestStore,
  type GuardianCosignRequest,
  type GuardianCosignCompletion,
  type InboxGuardianRequest,
} from './account/guardian-approval.js';

// Limit changes and emergency withdrawal by the owner
export {
  proposeGuardrailChange,
  applyGuardrailChange,
  cancelGuardrailChange,
  buildProposedGuardrails,
  validateProposedGuardrails,
  isStrictlyTightening,
  pendingChangeBlocks,
  readGuardrails,
  readPendingChange,
  GUARDRAIL_TIMELOCK_SECONDS,
  type AccountOperationContext,
  type GuardrailChangeInput,
  type PendingChangeState,
  type ProposeGuardrailChangeResult,
  type ApplyGuardrailChangeResult,
  type CancelGuardrailChangeResult,
} from './account/limits.js';
export {
  startEmergencyWithdrawal,
  executeEmergencyWithdrawal,
  cancelEmergencyWithdrawal,
  readPendingEmergency,
  EMERGENCY_TIMELOCK_SECONDS,
  EMERGENCY_EXPIRY_SECONDS,
  type PendingEmergencyState,
  type StartEmergencyWithdrawalResult,
  type ExecuteEmergencyWithdrawalResult,
} from './account/emergency.js';

// Registry operations
export { buildAgentURI, updateMetadata, updateMetadataBatch, type RegisterParams, type RegisterResult, type MetadataUpdate } from './registry/register.js';
export {
  discoverServices,
  getRegistryEntry,
  discoverServicesWithFallback,
  type DiscoveryWithFallbackResult,
  type DiscoveryFallbackOptions,
} from './registry/discover.js';

// Ratings (ReputationModule) and reading reputation (open rule rep-v2.1 via the Azeth server)
export {
  rate,
  withdrawRating,
  respondToRating,
  getRating,
  getSellerReputation,
  verifySellerReputation,
  normalizeRatingValue,
  type RateParams,
  type RespondParams,
  type RatingRecord,
  type ReputationReadOptions,
  type SellerReportJson,
  type VerifiedReputation,
} from './reputation/ratings.js';

// Payment operations
export { type Fetch402Options, type Fetch402Result, type SlotPayer, verifySettlementReceipt } from './payments/x402.js';
// Reserved x402 payment slots (pay any standard x402 "exact" seller from the smart account)
export {
  PaymentSlotManager,
  paymentSlotNonce,
  slotStateKey,
  SLOT_SIGNATURE_LENGTH,
  SLOT_INITIAL_COUNT,
  SLOT_LIFETIME_SECONDS,
  type PaymentSlotManagerConfig,
  type SlotPaymentRequest,
  type SlotPayment,
  type SlotAuthorization,
  type SlotEvent,
} from './payments/slots.js';
export {
  listPaymentBatches,
  releasePaymentBatches,
  type PaymentBatchInfo,
  type PaymentBatchList,
  type ReleasedBatch,
  type ReleasePaymentBatchesResult,
} from './payments/slot-batches.js';
export {
  MemorySlotStore,
  FileSlotStore,
  type SlotStore,
  type SlotState,
  type SlotBatchRecord,
  type SlotPurchaseRecord,
} from './payments/slot-store.js';
export {
  secureFetch,
  type SecureFetchGuard,
  type SecureFetchOptions,
  type GuardedRedirectPolicy,
} from './payments/secure-fetch.js';
export {
  createDefaultSsrfGuard,
  validateExternalUrl,
  createPinnedLookup,
  isPrivateIPv4,
  isPrivateIPv6,
  type ValidatedUrl,
} from './payments/ssrf-guard.js';
export {
  resolveIntent,
  parseCatalogBody,
  type ResolveIntentInput,
  type ResolveIntentResult,
  type ResolvedCatalogEntry,
  type CatalogOption,
} from './payments/catalog-resolve.js';
export {
  type CreateAgreementParams,
  type AgreementResult,
  findAgreementWithPayee,
  cancelAgreement,
  executeAgreementAsKeeper,
  getAgreementCount,
  canExecutePayment,
  getNextExecutionTime,
  isAgreementExecutable,
  getAgreementData,
} from './payments/agreements.js';
export {
  smartFetch402,
  type SmartFetch402Options,
  type SmartFetch402Result,
} from './payments/smart-fetch.js';

// Budget management
export {
  BudgetManager,
  standingFromReport,
  DEFAULT_BUDGET_TIERS,
  type BudgetConfig,
  type BudgetTier,
  type BudgetCheckResult,
  type BudgetStanding,
  type BudgetTierInput,
  type ResolvedBudgetTier,
} from './payments/budget.js';

// Event system
export {
  AzethEventEmitter,
  type AzethEventName,
  type AzethEventListener,
  type AzethEventMap,
  type PaymentEventData,
  type PaymentResultData,
  type TransferEventData,
  type TransferResultData,
  type DepositEventData,
  type DepositResultData,
  type ErrorEventData,
} from './events/emitter.js';

// Guardian actions: veto, evacuation (direct calls from the guardian key) and a pending-change watcher
export {
  createGuardianContext,
  vetoGuardrailChange,
  guardianEvacuate,
  getPendingGuardrailChanges,
  watchPendingGuardrailChanges,
  guardrailsChangeHash,
  looseningFields,
  GUARDRAIL_CHANGE_EXPIRY_SECONDS,
  type GuardianActionContext,
  type VetoResult,
  type EvacuationResult,
  type PendingGuardrailChange,
  type PendingChangeScanOptions,
  type GuardrailWatcher,
} from './account/guardian-actions.js';

// ERC-4337 UserOp execution (smart account client)
export {
  createAzethSmartAccountClient,
  createAzethSmartAccount,
  sendAzethOperation,
  submitSignedOperation,
  applyCallGasHeadroom,
  type AzethSmartAccountClient,
  type AzethOperationClient,
  type SendOperationArgs,
} from './utils/userop.js';

// Operation format (callData window), fee budget, pre-flight, included-but-reverted
export {
  EXECUTE_USER_OP_SELECTOR,
  USER_OP_VALIDITY_SECONDS,
  MAX_USER_OP_VALIDITY_SECONDS,
  CALL_GAS_HEADROOM,
  operationWindow,
  encodeOperationCallData,
  decodeOperationWindow,
  decodeOperationCall,
  maxSelfPaidFeeWei,
  readFeeBudget,
  refreshFeeBudget,
  preflightOperation,
  operationRevertedError,
  COSIGNED_USER_OP_TAG,
  cosignedOwnerDigest,
  combineCosignedSignature,
  type OperationWindow,
  type OperationCall,
  type FeeBudget,
  type RefreshFeeBudgetResult,
  type PreflightInput,
  type PreflightResult,
  type OperationReceiptLike,
} from './utils/operation.js';

// Paymaster (gas sponsorship)
export { type PaymasterPolicy, type PaymasterMiddleware, createCirclePaymasterMiddleware } from './utils/paymaster.js';

// ERC-7579 execution encoding (single call only: the account executes no batches)
export { encodeSimpleSingle, encodeSingleExecution } from './utils/execution.js';

// Contract error decoding
export { decodeContractError, decodeRevertData, wrapContractError, type DecodedRevert } from './utils/errors.js';

// Address resolution
export { resolveAddresses, requireAddress } from './utils/addresses.js';

// Auth
export { signRequest, buildAuthHeader, createSignedFetch } from './auth/erc8128.js';

// Messaging
export { XMTPClient, type SendMessageParams, type MessagingClient } from './messaging/xmtp.js';
export { RateLimiter } from './messaging/rate-limiter.js';
export { MessageRouter } from './messaging/message-router.js';

// Re-export common types for convenience
export type {
  AzethContractAddresses,
  TokenBalanceUSD,
  AccountBalanceUSD,
  AggregatedBalanceResult,
  ParticipantIdentity,
  EntityType,
  Guardrails,
  RegistryEntry,
  DiscoveryParams,
  X402PaymentRequirement,
  PaymentAgreement,
  XMTPMessage,
  MessageHandler,
  XMTPConfig,
  XMTPConversation,
  StructuredMessage,
  ServiceRequest,
  ServiceInquiry,
  ServiceResponse,
  CapabilitiesResponse,
  ServiceDetail,
  ServiceDetailsResponse,
  MessageContext,
  FriendRequest,
  FriendAccept,
  ErrorResponse,
  AckResponse,
  ServiceHandler,
  SkillDefinition,
  MessageRouterOptions,
} from '@azeth/common';
