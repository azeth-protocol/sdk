# @azeth/sdk

TypeScript SDK for Azeth. Azeth gives an AI agent an account whose spending limits are enforced by the contract, and tells it which sellers to trust using only evidence anyone can check, never a score that can be bought.

`AzethKit` is a single class for creating an account with limits, reading the limits, paying x402 sellers, reserving and releasing payment slots, registering and discovering services, rating sellers and reading their standing, recurring payment agreements, and XMTP messaging. Guardian actions (veto, evacuation, a watcher for pending changes) are exported as functions.

Version 0.3 is a breaking release for the v2.0 contracts and runs on testnets only. Read [Status of version 0.3.1](#status-of-version-031) and [The guarantee and its riders](#the-guarantee-and-its-riders) before you fund an account.

## Installation

```bash
npm install @azeth/sdk@0.3.1 viem
# or
pnpm add @azeth/sdk@0.3.1 viem
```

## Quick Start

```typescript
import { AzethKit } from '@azeth/sdk';
import { TOKENS } from '@azeth/common';

const kit = await AzethKit.create({
  privateKey: process.env.AZETH_PRIVATE_KEY as `0x${string}`,
  chain: 'baseSepolia', // or 'ethereumSepolia', 'arcTestnet'
});

try {
  // Create an account with limits. The guardian and the emergency address must be
  // separate keys: if either is the owner key, the account is unprotected.
  const created = await kit.createAccount({
    name: 'MyAgent',
    entityType: 'agent',
    description: 'A demo agent',
    capabilities: ['general'],
    maxTxAmountUSD: 1,        // per-payment cap in USD
    dailySpendLimitUSD: 3,    // limit in any 24 hours in USD
    guardian: '0xGuardian...' as `0x${string}`,
    emergencyWithdrawTo: '0xEmergency...' as `0x${string}`, // not the guardian
  });
  console.log(created.account, created.protection.level); // 'protected' or 'unprotected'

  // Read the gas-fee budget and the protection status from the chain
  console.log(await kit.getFeeBudget());
  console.log(await kit.getAccountProtection());

  // Transfer USDC (simulated first; an operation that would fail is not sent)
  await kit.transfer({
    to: '0xRecipient...' as `0x${string}`,
    amount: 500_000n, // 0.50 USDC
    token: TOKENS.baseSepolia.USDC,
  });

  // Pay an x402 seller from the account
  const { response, paymentMethod } = await kit.fetch402('https://api.example.com/data', {
    maxAmount: 100_000n, // at most 0.10 USDC
  });
  console.log(paymentMethod, await response.json());

  // Rate the seller you paid (below 0 is a public complaint) and read its standing
  await kit.rate({ agentId: 1n, value: 80, tag1: 'quality' });
  const standing = await kit.getReputation(1n);
} finally {
  await kit.destroy();
}
```

Only `privateKey` and `chain` are required by the type; in practice also set a bundler (see below). If you leave out `guardian` and `emergencyWithdrawTo`, both default to the owner and the result reports the account as `unprotected`: the owner key alone can then move all funds.

The default limits are 100 USD per payment and 1,000 USD in any 24 hours on testnets; the guardian tier is five times the standard tier.

### Bundler and hosted server

State-changing account operations are ERC-4337 UserOperations and need a bundler. The SDK resolves it in this order: `bundlerUrl` in the config, a Pimlico URL built from the `PIMLICO_API_KEY` environment variable, then the bundler proxy of the Azeth server (`serverUrl`, default `https://api.azeth.ai`). The Azeth server also relays gasless account creation; when the relay is unreachable, account creation falls back to a direct transaction paid by the owner key.

Transfers through a hosted bundler (Pimlico) have been run live on Base Sepolia, Ethereum Sepolia and Arc testnet. The hosted Azeth server and gasless account creation are not verified for this generation; set `PIMLICO_API_KEY` or `bundlerUrl` to use a bundler directly. The hosted server does not serve Arc testnet.

## How payments are made

- **A seller running the Azeth seller toolkit** (`@azeth/provider`, announced by the `azeth-pre-settled` marker in its 402 response) is paid by a UserOperation through the payment module. The limits are checked on-chain when the operation executes.
- **Any other seller using x402's standard "exact" scheme** is paid with a reserved payment slot: the account reserves a batch of slots (counted against the 24-hour limit when reserved), and the payment is a signed transfer authorisation with a 257-byte contract-wallet signature. Batches are bound to the seller by default. After a batch expires, `kit.releasePaymentSlots()` returns the room of its unused slots.
- There is no fallback to the owner key: if neither path applies, `fetch402` fails with `PAYMENT_FAILED` and no money moves.
- Every operation is simulated before it is sent. An operation that would exceed a limit is not sent. If one is sent anyway and exceeds a limit, it is included on-chain, fails, and pays its fee from the fee budget (`OPERATION_REVERTED`).

Short-lived processes that pay with slots must pass a persistent `slotStore` (for example `slotStoreDir`), so that a retry re-sends the same signed payment.

## API Overview

### Account and limits

| Method | Description |
|---|---|
| `AzethKit.create(config)` | Create an SDK instance |
| `kit.createAccount(params)` | Create an account with limits; optional registry entry. Result includes `protection` |
| `kit.getSmartAccounts()` / `kit.resolveSmartAccount()` / `kit.setActiveAccount(address)` | Accounts of this owner |
| `kit.getAccountAddress(params)` | The address an account would have on this chain |
| `kit.getAccountProtection(account?)` | Owner, guardian, emergency address and `protected` / `unprotected` |
| `kit.getFeeBudget(account?)` / `kit.refreshFeeBudget(account?)` | Read the gas-fee budget; set it once when it reads 0 |
| `kit.getBalance(account?)` / `kit.getAllBalances()` | Balances, with USD values |
| `kit.transfer(params)` | Send native currency or an ERC-20 token |
| `kit.deposit(params)` / `kit.depositToSelf(params)` | Fund an account from the owner key |
| `kit.getHistory(params?)` | Transaction history (from the Azeth server) |
| `kit.setTokenWhitelist(token, allowed)` / `kit.setProtocolWhitelist(protocol, allowed)` | Allowed tokens and spenders |
| `kit.proposeLimits(changes, account?)` | Change limits, guardian or emergency address. Only lower limits (same addresses): at once. Anything else: pending 24 hours, the guardian can veto it. No proposal while another is pending |
| `kit.applyLimitsChange()` / `kit.cancelLimitsChange()` / `kit.getPendingLimitsChange()` | Apply the pending change after 24 hours (within 72 hours after that); cancel it; read it with the proposed values |
| `kit.startEmergencyWithdrawal(token?)` / `kit.executeEmergencyWithdrawal(opts?)` / `kit.cancelEmergencyWithdrawal()` | Emergency withdrawal to the registered emergency address: executable after one hour, within 24 hours |

### Payments

| Method | Description |
|---|---|
| `kit.fetch402(url, options?)` | Fetch a URL and pay its x402 requirement |
| `kit.pay(url, options?)` | `fetch402` with the response body parsed |
| `kit.smartFetch402(capability, options?)` | Discover a service for a capability and pay it. No rating is written automatically |
| `kit.releasePaymentSlots(token?, account?)` | Release the unused slots of expired batches known to this slot store |
| `kit.listPaymentBatches(opts?)` / `kit.releasePaymentBatches(opts?)` | Reserved batches as recorded on-chain (`live`, `void`, `releasable`, `released`); release expired ones (a batch that has not expired is refused) |
| `kit.createPaymentAgreement(params)` | Recurring payment agreement |
| `kit.executeAgreement(id)` / `kit.cancelAgreement(id)` | Execute a due agreement; cancel one |
| `kit.getAgreement(id)` / `kit.getAgreementData(id)` / `kit.findAgreementWithPayee(payee, token?)` | Read agreements |
| `kit.getAgreementCount()` / `kit.canExecutePayment(id)` / `kit.getNextExecutionTime(id)` | Agreement status |

### Registry and reputation

| Method | Description |
|---|---|
| `kit.publishService(params)` | Register in the ERC-8004 identity registry |
| `kit.discoverServices(params)` | Search by capability and type; ranked by your own view when your account has payment history |
| `kit.updateServiceMetadata(key, value)` / `kit.updateServiceMetadataBatch(updates)` | Update registry metadata |
| `kit.rate(params)` | Rate a seller from -100 to 100; below 0 is a public complaint |
| `kit.withdrawRating(agentId)` / `kit.respondToRating(params)` | Withdraw your rating; answer a rating about your own service |
| `kit.getRating(agentId, rater?)` | The ratings contract's record of a rating |
| `kit.getReputation(agentId, options?)` | A seller's standing: your own view, public complaints, labelled unverified facts |
| `kit.verifyReputation(agentId, options?)` | Recompute the served result locally from the published inputs |

### Guardian actions (functions, signed by the guardian key)

| Export | Description |
|---|---|
| `createGuardianContext(...)` | Clients for direct calls from the guardian key |
| `vetoGuardrailChange(...)` | Veto a pending change of the limits, the guardian or the emergency address |
| `guardianEvacuate(...)` | Move the whole balance of one token to the registered emergency address, immediately |
| `getPendingGuardrailChanges(...)` / `watchPendingGuardrailChanges(...)` | Read or watch pending changes |

The veto and the evacuation refuse a key that is not the account's guardian or that is the account's owner; a key that owns other accounts may guard this one.

### Guardian co-signature without sharing keys

| Method | Description |
|---|---|
| `kit.requestTransferCosignature(params)` / `kit.requestGuardianCosignature(call, opts)` | Owner: prepare the exact operation, sign the owner's part, send it to the guardian over XMTP. Nothing is sent on-chain yet |
| `kit.listGuardianRequests()` | Guardian: requests in its inbox, each checked (hash recomputed from the operation, call decoded, key is the guardian and not the owner, still valid) |
| `kit.approveGuardianRequest(id)` / `kit.rejectGuardianRequest(id, reason?)` | Guardian: sign a verified request with its own key, or reject it |
| `kit.completeGuardianCosignature(id)` | Owner: check the guardian's signature on-chain, simulate the co-signed operation, send it |

Payments to x402 sellers (payment module or reserved slots) are checked against the standard limits only; a guardian co-signature cannot raise them.

### Messaging and auth

| Method | Description |
|---|---|
| `kit.sendMessage(params)` / `kit.onMessage(handler)` | XMTP encrypted messages |
| `kit.canReach(address)` / `kit.getConversations()` / `kit.getMessages(peerAddress, limit?)` | Reachability and conversations |
| `kit.getSignedFetch()` | ERC-8128 signed HTTP requests |

### Lifecycle

| Method | Description |
|---|---|
| `kit.on(event, listener)` / `kit.once(event, listener)` | Subscribe to payment, transfer and deposit events |
| `kit.destroy()` | Clean up and zero the key bytes held by the kit |

## Reputation

"Azeth does not sell reputation. Each agent ranks sellers from its own payment history, following the approach of Anduin (Circle Research, 2026, preprint). There is no global positive score, because any such score can be bought."

"Complaints from paying customers are public. A complaint counts for what the customer paid the seller in the 90 days before complaining, and stops counting only if the seller refunds that money or the customer withdraws it; it then stays visible as resolved. Like a money-back guarantee, a complaint can win a refund even when the service was fine, so an account whose complaints have ended three times in six months is not counted again until that clears."

The scoring rule `rep-v2.1` is in `@azeth/common` and is computed from public on-chain data. It is built and tested against the design's simulations; it has not yet run on live data. The numbers behind the complaint rule are modelled, not measured. An established customer can get a purchase refunded by complaining even after good service, a limited number of times per six months; a complaint from a fresh account reaches nobody's ranking; a refund ends a complaint's weight even when the harm exceeded the price; a scam with a fresh identity has no complaints yet.

## Error Handling

All errors are `AzethError` with typed codes:

```typescript
import { AzethError } from '@azeth/common';

try {
  await kit.transfer({ to: '0x...', amount: 1_000_000n });
} catch (err) {
  if (err instanceof AzethError) {
    // err.code: 'INSUFFICIENT_BALANCE' | 'GUARDIAN_REJECTED' | 'BUDGET_EXCEEDED' | 'OPERATION_REVERTED' | ...
    console.error(err.code, err.message);
  }
}
```

`OPERATION_REVERTED` means the operation was included on-chain but its execution reverted: the gas fee was paid and nothing else happened.

## Configuration

```typescript
const kit = await AzethKit.create({
  privateKey: '0x...',               // Required: the owner key
  chain: 'baseSepolia',              // Required: 'baseSepolia' | 'ethereumSepolia' | 'arcTestnet'
  // Optional:
  rpcUrl: undefined,                 // Default: the public RPC of the chain
  serverUrl: 'https://api.azeth.ai', // Default: discovery, reputation reads, history, relay, bundler proxy
  bundlerUrl: undefined,             // Your own ERC-4337 bundler
  paymasterUrl: undefined,           // Optional gas sponsorship
  guardianKey: undefined,            // Guardian key, used to derive the guardian address
  guardianAutoSign: false,           // true: co-sign every operation with guardianKey
  slotStoreDir: undefined,           // Persist reserved payment-slot allocation on disk
});
```

Keeping the guardian key in the same process as the owner key removes the protection the guardian gives: someone who steals both keys can co-sign above the caps, and an account whose guardian key sits beside its owner key is unprotected. Use `guardianAutoSign` only for tests or for a guardian service you run separately; otherwise ask the guardian with `requestTransferCosignature` / `requestGuardianCosignature`. Pass `guardianRequestDir` (or `guardianRequestStore`) so a request can be completed from a later process.

## Status of version 0.3.1

- **Breaking release since 0.3.0.** The 0.3 line is built for the v2.0 contract generation, deployed on 2026-12-05, and uses only that deployment. The previous generation (v1.3) stays on Base Sepolia and Ethereum Sepolia and is no longer used by the tools. Its spending caps can be bypassed; nobody should fund a v1.3 account.
- **Testnets only.** v2.0 is deployed on Base Sepolia (chain id 84532), Ethereum Sepolia (11155111) and Arc testnet (5042002), at identical addresses. No mainnet deployment exists. The chain names `base` and `ethereum` are accepted by the code but have no contract addresses.
- **Internally reviewed; no external audit.**
- **The contract source is not public yet. It is published after an external audit.** What anyone can check today: the addresses, the bytecode, every transaction and event, and the behaviour (the deployed contract refuses a payment above the cap).
- **Run on public testnets.** Account creation (also without gas through the hosted relay), payments to ordinary x402 sellers and to toolkit sellers, transfers through a hosted bundler, limits refused and co-signed, limit changes with the guardian's veto, payment agreements, ratings with seller responses, guardian evacuation, messaging. Test runs with test funds, December 2026.
- **Administration.** Protocol administration (registering price feeds, the optional protocol fee and its recipient) is held by a single key, without a multisig or a delay. It cannot transfer funds out of accounts. It can switch on a protocol fee of up to 5 %, which is then added on top of payments made through the payment module (including ones already signed) and goes to a recipient it chooses; register, replace or remove price feeds and set price bands and the allowed price age (a wrong setting would make limits too loose or too tight for the affected token, or stop payments in it); and allow a token for all accounts at once, past each account's own token list (the dollar limits still apply). The protocol fee is 0 today.
- Azeth never holds an account's keys or funds. There is no Azeth token.

### Contract addresses (v2.0, the same on all three testnets)

| Contract | Address |
|---|---|
| Factory | `0x8e53Cd20652De970f399447fd36DF4fA39C8B7D2` |
| Guardian (limits) | `0x2500eeDCb62768448B6A3a6421b83DD265B388B0` |
| Payment module | `0xd8D05F86495F39214A227934a3bB11D81e952889` |
| Identity module | `0xB8a394D49FC9688fe3B235EBa107c485721D0Ba2` |
| Ratings | `0xcACbe8cDea7bc1D98379afBB69f219804865e82E` |
| Price oracle | `0x8E906148AD21aC926B2DdeD6e9451a5F5b64a182` |
| Account implementation | `0x8574E85a5aBE56f87fC11EE0C07e59d494d2a8ef` |
| Fixed 1-dollar price feed (Arc testnet only) | `0x127f7C989143bE997B1695768d4aBA620A4e2B07` |

| Chain | Chain id | First block of the deployment |
|---|---|---|
| Base Sepolia | 84532 | 67901868 |
| Ethereum Sepolia | 11155111 | 12278020 |
| Arc testnet | 5042002 | 75794505 |

On Arc testnet the price oracle uses a fixed 1-dollar feed for USDC, not a market feed.

## The guarantee and its riders

"An Azeth account pays ordinary x402 sellers, and even someone who has stolen the agent's key cannot move more than the per-payment cap in one payment or more than the daily limit in any 24 hours, on each chain, counting every payment, prepaid slot and transfer. Gas fees have their own budget per 24 hours, set at one tenth of the daily limit when the limits are set."

The sentence is valid only together with all of these riders:

1. It holds only for an account that has been created on that chain, with a separate guardian key and a separate emergency address. An account whose guardian or emergency address is the owner key is unprotected; the tools label it so. If the guardian key is also the emergency address, the guardian key alone can take all funds.
2. The owner key can propose to loosen the limits; that takes 24 hours and the guardian must veto it within that time. If nobody vetoes, the loosening takes effect.
3. Reserved payment slots count against the daily limit from the moment they are reserved. After a batch expires, the room of its unused slots can be released; a used slot keeps counting at its full maximum, even if less was paid. Without a release, the whole batch counts until 24 hours after its expiry.
4. A thief can spend slots that are already reserved. With batches bound to a seller (the tools' default) only to that seller; those amounts were counted when reserved.
5. The account pays sellers that use x402's standard "exact" scheme with signed transfer authorisations, and the seller's payment service must accept contract-wallet signatures longer than 65 bytes (the x402 reference code does, and so does the hosted payment service behind the public x402 demo seller, in live payments on Base Sepolia). It cannot pay through x402's metered ("upto"), refundable ("auth-capture") or channel ("batch-settlement") schemes.
6. An operation that exceeds a limit is still included on-chain, fails, and pays its fee from the fee budget. The fee budget is fixed in native currency when the limits are set, so its dollar value moves with the native price until the limits are next changed. It is zero until a fresh native price exists (anyone can then set it once), and a tightening never raises it, so after a tightening it can stay at a tenth of the earlier, higher limit or lower.
7. An approval given to a spender the guardian has whitelisted counts when it is granted, not when it is used, so an older approval can be drawn on top of a full daily limit.
8. These accounts cannot use protocols that rely on a wallet signature (Permit2, order-book signatures, permit-based paymasters). Module set and signer are fixed for the life of an account (no key rotation).

## Documentation

Documentation: [azeth.ai/docs](https://azeth.ai/docs)

## License

MIT. This package contains no contract source.
