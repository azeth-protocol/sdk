import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hoist mocks so they're available inside vi.mock factories
const {
  mockCreateSmartAccountClient,
  mockToSmartAccount,
  mockCreateBundlerClient,
  mockGetPaymasterData,
  mockGetPaymasterStubData,
  mockEstimateUserOperationGas,
} = vi.hoisted(() => ({
  // Returns a fresh client per call with a minimal viem-style `.extend` that
  // applies the decorator's actions onto the client (so the estimateUserOperationGas
  // override installed by createAzethSmartAccountClient is observable).
  mockCreateSmartAccountClient: vi.fn().mockImplementation(() => {
    const base: Record<string, unknown> = {
      sendTransaction: vi.fn(),
      account: { address: '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' },
      chain: { id: 84532 },
      paymaster: undefined,
    };
    base['extend'] = (fn: (c: Record<string, unknown>) => Record<string, unknown>) => Object.assign(base, fn(base));
    return base;
  }),
  // Capture the toSmartAccount config so tests can invoke the estimateGas hook the
  // SDK installs on account.userOperation (where the verification-gas buffer now lives).
  mockToSmartAccount: vi.fn().mockImplementation((config: { userOperation?: unknown; signUserOperation?: unknown }) => ({
    address: '0xdddddddddddddddddddddddddddddddddddddddd',
    type: 'smart',
    userOperation: config.userOperation,
    signUserOperation: config.signUserOperation,
  })),
  // Bundler client used by the estimateGas hook — a truthy stub is enough.
  mockCreateBundlerClient: vi.fn().mockReturnValue({ __bundlerClient: true }),
  mockGetPaymasterData: vi.fn().mockResolvedValue({ paymaster: '0xPaymaster', paymasterData: '0xdata' }),
  mockGetPaymasterStubData: vi.fn().mockResolvedValue({ paymaster: '0xPaymaster', paymasterData: '0xstubdata' }),
  mockEstimateUserOperationGas: vi.fn(),
}));

vi.mock('permissionless', () => ({
  createSmartAccountClient: mockCreateSmartAccountClient,
}));

vi.mock('viem/account-abstraction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem/account-abstraction')>();
  return {
    ...actual,
    toSmartAccount: mockToSmartAccount,
    entryPoint07Abi: [],
    entryPoint07Address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    getUserOperationHash: vi.fn().mockReturnValue('0x' + '00'.repeat(32)),
    estimateUserOperationGas: mockEstimateUserOperationGas,
    createBundlerClient: mockCreateBundlerClient,
  };
});

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    http: vi.fn((url: string) => ({ url, type: 'http' })),
    createNonceManager: vi.fn().mockReturnValue({ source: { get: () => 0, set: () => {} } }),
  };
});

vi.mock('permissionless/clients/pimlico', () => ({
  createPimlicoClient: vi.fn().mockReturnValue({
    getPaymasterData: mockGetPaymasterData,
    getPaymasterStubData: mockGetPaymasterStubData,
  }),
}));


import { createAzethSmartAccountClient, applyVerificationGasBuffer } from '../../src/utils/userop.js';
import { COSIGNED_USER_OP_TAG, cosignedOwnerDigest, combineCosignedSignature } from '../../src/utils/operation.js';
import { decodeFunctionData, encodeErrorResult, encodePacked, keccak256, recoverMessageAddress, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PublicClient, WalletClient, Transport, Chain, Account } from 'viem';
import { AzethAccountAbi, GuardianModuleAbi } from '@azeth/common/abis';

function mockPublicClient(overrides: Record<string, unknown> = {}): PublicClient<Transport, Chain> {
  return {
    chain: { id: 84532 },
    ...overrides,
  } as unknown as PublicClient<Transport, Chain>;
}

function mockWalletClient(): WalletClient<Transport, Chain, Account> {
  return {
    signMessage: vi.fn().mockResolvedValue('0xmocksig'),
    signTypedData: vi.fn().mockResolvedValue('0xmocktypedsig'),
    account: { address: '0x1111111111111111111111111111111111111111' },
    chain: { id: 84532 },
  } as unknown as WalletClient<Transport, Chain, Account>;
}

const TEST_SMART_ACCOUNT = '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' as `0x${string}`;
const TEST_BUNDLER_URL = 'https://api.pimlico.io/v2/84532/rpc?apikey=test-key';
const TEST_PAYMASTER_URL = 'https://api.pimlico.io/v2/84532/rpc?apikey=test-key';

describe('createAzethSmartAccountClient', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    // Clear env vars that affect resolution
    delete process.env['PIMLICO_API_KEY'];
    delete process.env['AZETH_PAYMASTER_URL'];
    delete process.env['AZETH_BUNDLER_URL'];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('creates client WITHOUT paymaster when paymasterUrl is not provided', async () => {
    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      // No paymasterUrl
    });

    expect(mockCreateSmartAccountClient).toHaveBeenCalledTimes(1);
    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    expect(callArgs.paymaster).toBeUndefined();
  });

  it('creates client WITH paymaster when paymasterUrl is provided', async () => {
    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      paymasterUrl: TEST_PAYMASTER_URL,
    });

    expect(mockCreateSmartAccountClient).toHaveBeenCalledTimes(1);
    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    expect(callArgs.paymaster).toBeDefined();
    expect(callArgs.paymaster.getPaymasterData).toBeTypeOf('function');
    expect(callArgs.paymaster.getPaymasterStubData).toBeTypeOf('function');
  });

  it('resolves paymaster URL from AZETH_PAYMASTER_URL env var', async () => {
    process.env['AZETH_PAYMASTER_URL'] = 'https://custom-paymaster.example.com';

    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      // No explicit paymasterUrl — should pick up from env
    });

    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    expect(callArgs.paymaster).toBeDefined();
  });

  it('resolves paymaster URL from PIMLICO_API_KEY as chain default', async () => {
    process.env['PIMLICO_API_KEY'] = 'pm-test-key';

    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      // No explicit paymasterUrl, no AZETH_PAYMASTER_URL — should use chain default
    });

    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    expect(callArgs.paymaster).toBeDefined();
  });

  it('prefers explicit paymasterUrl over env vars', async () => {
    process.env['AZETH_PAYMASTER_URL'] = 'https://env-paymaster.example.com';
    process.env['PIMLICO_API_KEY'] = 'pm-test-key';

    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      paymasterUrl: 'https://explicit-paymaster.example.com',
    });

    // The middleware is created — can't directly inspect the URL,
    // but we verified the paymaster param is set
    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    expect(callArgs.paymaster).toBeDefined();
  });

  it('passes paymasterPolicy through to paymaster middleware', async () => {
    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      paymasterUrl: TEST_PAYMASTER_URL,
      paymasterPolicy: {
        allowedAccounts: [TEST_SMART_ACCOUNT],
        maxSponsoredPerDay: 50,
      },
    });

    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    expect(callArgs.paymaster).toBeDefined();
    // The policy is embedded in the middleware closure — verify via behavior testing
    // in the paymaster.test.ts file
  });

  it('does NOT set paymaster when no URL is available and no env vars set', async () => {
    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
    });

    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    expect(callArgs.paymaster).toBeUndefined();
  });

  it('throws when bundlerUrl is missing and no fallback available', async () => {
    // Use chain ID that has no matching SUPPORTED_CHAINS entry
    await expect(
      createAzethSmartAccountClient({
        publicClient: mockPublicClient({ chain: { id: 99999 } }),
        walletClient: mockWalletClient(),
        smartAccountAddress: TEST_SMART_ACCOUNT,
        // No bundlerUrl, no env vars, no matching chain
      }),
    ).rejects.toThrow('bundlerUrl is required');
  });

  // C1 / F-2: native value-spends deterministically AA26'd because the SDK took the
  // bundler's verificationGasLimit estimate verbatim, leaving no headroom for
  // GuardianModule's state-dependent validation gas (the cold daily-spend SSTORE, which
  // is gated behind the owner-sig check so the stub-signature estimate never measures
  // it). The 1.5x buffer MUST be applied DURING gas estimation — a post-prepare mutation
  // bumps verificationGasLimit after the paymaster has already signed the (un-buffered)
  // op → AA34, and after the owner sig is computed → AA24.
  //
  // The buffer is wired via the smart account's estimateGas hook
  // (account.userOperation.estimateGas), which viem's prepareUserOperation invokes during
  // the gas step. It must NOT be a trailing client.extend(estimateUserOperationGas):
  // permissionless binds sendUserOperation/prepareUserOperation to the inner bundler
  // client, so a trailing extend's override is never consulted (the original bug — dead
  // code that left AA26 live in production despite this test passing against a mock whose
  // .extend mutated in place).
  it('buffers verificationGasLimit via the account estimateGas hook — not client.extend, not a prepareUserOperation hook (C1)', async () => {
    mockEstimateUserOperationGas.mockResolvedValue({
      callGasLimit: 50_000n,
      verificationGasLimit: 100_000n,
      preVerificationGas: 40_000n,
    });

    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
    });

    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];

    // Not a prepareUserOperation hook (that path caused the AA34 regression).
    expect(callArgs.userOperation?.prepareUserOperation).toBeUndefined();

    // The buffer lives on the smart account's estimateGas hook, which viem invokes
    // during the gas step (before the paymaster + owner signatures).
    const account = callArgs.account as {
      userOperation?: {
        estimateGas?: (uo: unknown) => Promise<
          { verificationGasLimit: bigint; callGasLimit: bigint; preVerificationGas: bigint } | undefined
        >;
      };
    };
    expect(account.userOperation?.estimateGas).toBeTypeOf('function');

    const gas = await account.userOperation!.estimateGas!({});

    expect(mockEstimateUserOperationGas).toHaveBeenCalled();
    expect(gas?.verificationGasLimit).toBe(150_000n); // 100k * 3/2
    // Updated 2026-12-05: callGasLimit is no longer passed through untouched — the guardrail checks moved
    // into execution (enforceUserOp, DESIGN.md P4-9/P4-10 item 5), so it gets CALL_GAS_HEADROOM (110k) on top.
    expect(gas?.callGasLimit).toBe(160_000n);
    expect(gas?.preVerificationGas).toBe(40_000n);
  });

  it('estimateGas hook degrades to viem’s own estimate (returns undefined) when the bundler estimate throws (C1 safety)', async () => {
    mockEstimateUserOperationGas.mockRejectedValueOnce(new Error('bundler unavailable'));

    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
    });

    const callArgs = mockCreateSmartAccountClient.mock.calls[0][0];
    const account = callArgs.account as {
      userOperation?: { estimateGas?: (uo: unknown) => Promise<unknown> };
    };
    // On any failure the hook returns undefined so viem falls back to its own
    // (un-buffered) estimate — never worse than before the fix.
    await expect(account.userOperation!.estimateGas!({})).resolves.toBeUndefined();
  });
});

describe('applyVerificationGasBuffer', () => {
  it('scales the estimate by 1.5x (the AA26 fix for F-2)', () => {
    // The exact verificationGasLimit (101136) the bundler returned for the
    // transfer that deterministically reverted with AA26 in the MCP test.
    expect(applyVerificationGasBuffer(101_136n)).toBe(151_704n);
    expect(applyVerificationGasBuffer(100_000n)).toBe(150_000n);
    expect(applyVerificationGasBuffer(0n)).toBe(0n);
  });

  it('always returns at least the input (headroom is never negative)', () => {
    for (const estimate of [1n, 12_345n, 80_000n, 101_136n, 500_000n]) {
      expect(applyVerificationGasBuffer(estimate)).toBeGreaterThanOrEqual(estimate);
    }
  });
});

describe('self-guardian auto co-sign (signUserOperation / getStubSignature)', () => {
  const OWNER_SIG = ('0x' + 'ab'.repeat(65)) as `0x${string}`;

  function walletClientWithSig(): WalletClient<Transport, Chain, Account> {
    return {
      signMessage: vi.fn().mockResolvedValue(OWNER_SIG),
      signTypedData: vi.fn().mockResolvedValue('0xmocktypedsig'),
      account: { address: '0x1111111111111111111111111111111111111111' },
      chain: { id: 84532 },
    } as unknown as WalletClient<Transport, Chain, Account>;
  }

  // Real keys: the mocked getUserOperationHash returns 32 zero bytes, so signatures are checked against that.
  const USER_OP_HASH = ('0x' + '00'.repeat(32)) as Hex;
  const OWNER_KEY = ('0x' + '11'.repeat(32)) as Hex;
  const GUARDIAN_KEY = ('0x' + '22'.repeat(32)) as Hex;
  const OWNER = privateKeyToAccount(OWNER_KEY);
  const GUARDIAN = privateKeyToAccount(GUARDIAN_KEY);

  function realKeyWallet(key: Hex): WalletClient<Transport, Chain, Account> {
    const acct = privateKeyToAccount(key);
    return {
      signMessage: vi.fn((args: { message: { raw: Hex } }) => acct.signMessage(args)),
      signTypedData: vi.fn().mockResolvedValue('0xmocktypedsig'),
      account: { address: acct.address },
      chain: { id: 84532 },
    } as unknown as WalletClient<Transport, Chain, Account>;
  }

  function splitCosigned(sig: Hex): { owner: Hex; guardian: Hex } {
    return { owner: sig.slice(0, 132) as Hex, guardian: ('0x' + sig.slice(132, 262)) as Hex };
  }

  /** Mirror of GuardianModule.validateUserOp's signature rule (A3-4): 130+ bytes = co-signed form
   *  (owner over the co-signed digest AND guardian over the userOpHash), 65+ bytes = owner-only form. */
  async function moduleAccepts(sig: Hex, owner: `0x${string}`, guardian: `0x${string}`): Promise<boolean> {
    const recover = async (raw: Hex, signature: Hex) => {
      try { return await recoverMessageAddress({ message: { raw }, signature }); } catch { return null; }
    };
    const bytes = (sig.length - 2) / 2;
    if (bytes >= 130) {
      const { owner: o, guardian: g } = splitCosigned(sig);
      return (await recover(cosignedOwnerDigest(USER_OP_HASH), o)) === owner && (await recover(USER_OP_HASH, g)) === guardian;
    }
    if (bytes >= 65) return (await recover(USER_OP_HASH, sig.slice(0, 132) as Hex)) === owner;
    return false;
  }

  /** Create the client and return the captured toSmartAccount implementation config. */
  async function accountImplFor(
    opts: { guardianKey?: `0x${string}`; selfGuardianCosign?: boolean },
    walletClient: WalletClient<Transport, Chain, Account> = walletClientWithSig(),
  ) {
    await createAzethSmartAccountClient({
      publicClient: mockPublicClient(),
      walletClient,
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      ...opts,
    });
    const call = mockToSmartAccount.mock.calls.at(-1)!;
    return call[0] as {
      signUserOperation: (op: Record<string, unknown>) => Promise<string>;
      getStubSignature: () => Promise<string>;
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Deliberately replaced: the old test expected the owner signature duplicated (owner part and guardian
  // part both over the userOpHash). GuardianModule A3-4 now requires the owner part of a co-signed
  // operation to be over cosignedOwnerDigest(userOpHash), so a duplicate no longer validates.
  it('self-guardian: owner part over the co-signed digest, guardian part over the userOpHash (two different signatures)', async () => {
    const impl = await accountImplFor({ selfGuardianCosign: true }, realKeyWallet(OWNER_KEY));
    const sig = await impl.signUserOperation({}) as Hex;
    expect(sig.length).toBe(2 + 130 * 2);
    const { owner, guardian } = splitCosigned(sig);
    expect(owner).not.toBe(guardian);
    expect(await recoverMessageAddress({ message: { raw: cosignedOwnerDigest(USER_OP_HASH) }, signature: owner })).toBe(OWNER.address);
    expect(await recoverMessageAddress({ message: { raw: USER_OP_HASH }, signature: guardian })).toBe(OWNER.address);
    expect(await moduleAccepts(sig, OWNER.address, OWNER.address)).toBe(true);
  });

  it('returns a 130-byte stub when selfGuardianCosign is set (estimation exercises the dual path)', async () => {
    const impl = await accountImplFor({ selfGuardianCosign: true });
    const stub = await impl.getStubSignature();
    expect(stub.length).toBe(2 + 130 * 2);
  });

  it('keeps the owner-only 65-byte signature and stub by default (regression)', async () => {
    const impl = await accountImplFor({});
    expect(await impl.signUserOperation({})).toBe(OWNER_SIG);
    expect((await impl.getStubSignature()).length).toBe(2 + 65 * 2);
  });

  it('an explicit guardianKey takes precedence over selfGuardianCosign (distinct guardian sig)', async () => {
    const impl = await accountImplFor({ guardianKey: GUARDIAN_KEY, selfGuardianCosign: true }, realKeyWallet(OWNER_KEY));
    const sig = await impl.signUserOperation({}) as Hex;
    expect(sig.length).toBe(2 + 130 * 2);
    const { owner, guardian } = splitCosigned(sig);
    expect(await recoverMessageAddress({ message: { raw: cosignedOwnerDigest(USER_OP_HASH) }, signature: owner })).toBe(OWNER.address);
    // The guardian part comes from the distinct guardian key, over the plain userOpHash
    expect(await recoverMessageAddress({ message: { raw: USER_OP_HASH }, signature: guardian })).toBe(GUARDIAN.address);
    expect(await moduleAccepts(sig, OWNER.address, GUARDIAN.address)).toBe(true);
  });

  it('an owner signature made for a co-signed operation does not validate on its own (stripping the guardian part fails)', async () => {
    const impl = await accountImplFor({ guardianKey: GUARDIAN_KEY }, realKeyWallet(OWNER_KEY));
    const sig = await impl.signUserOperation({}) as Hex;
    const stripped = splitCosigned(sig).owner;
    expect(await recoverMessageAddress({ message: { raw: USER_OP_HASH }, signature: stripped })).not.toBe(OWNER.address);
    expect(await moduleAccepts(stripped, OWNER.address, GUARDIAN.address)).toBe(false);
  });

  it('an owner-only signature with a guardian signature appended is not accepted as co-signed', async () => {
    const ownerOnly = await (await accountImplFor({}, realKeyWallet(OWNER_KEY))).signUserOperation({}) as Hex;
    expect(ownerOnly.length).toBe(2 + 65 * 2);
    expect(await moduleAccepts(ownerOnly, OWNER.address, GUARDIAN.address)).toBe(true); // valid owner-only
    const guardianPart = await GUARDIAN.signMessage({ message: { raw: USER_OP_HASH } });
    const appended = combineCosignedSignature(ownerOnly, guardianPart);
    expect(await moduleAccepts(appended, OWNER.address, GUARDIAN.address)).toBe(false);
  });

  it('combineCosignedSignature refuses parts that are not 65 bytes', () => {
    const part = ('0x' + 'ab'.repeat(65)) as Hex;
    expect(() => combineCosignedSignature(part, '0xabcd')).toThrow(/65-byte/);
    expect(() => combineCosignedSignature((part + 'ab') as Hex, part)).toThrow(/65-byte/);
    expect(combineCosignedSignature(part, part).length).toBe(2 + 130 * 2);
  });

  it('COSIGNED_USER_OP_TAG and the co-signed digest match the GuardianModule definition', () => {
    expect(COSIGNED_USER_OP_TAG).toBe(keccak256(toBytes('azeth.GuardianCoSignedUserOp')));
    expect(cosignedOwnerDigest(USER_OP_HASH)).toBe(keccak256(encodePacked(['bytes32', 'bytes32'], [COSIGNED_USER_OP_TAG, USER_OP_HASH])));
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Operation format of the reworked contracts (DESIGN.md P4-1 / P4-10, P5-7 item 4)
// ──────────────────────────────────────────────────────────────────────────────

describe('encodeCalls — executeUserOp format with a signed window, one call per operation', () => {
  async function implFor(publicClient: PublicClient<Transport, Chain>) {
    await createAzethSmartAccountClient({
      publicClient,
      walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
    });
    return mockToSmartAccount.mock.calls.at(-1)![0] as {
      encodeCalls: (calls: { to: `0x${string}`; value?: bigint; data?: `0x${string}` }[]) => Promise<`0x${string}`>;
    };
  }

  beforeEach(() => vi.clearAllMocks());

  it('prefixes executeUserOp.selector ‖ uint48 validAfter ‖ uint48 validUntil, taken from the chain clock', async () => {
    const impl = await implFor(mockPublicClient({ getBlock: vi.fn().mockResolvedValue({ timestamp: 1_000_000n }) }));
    const target = '0x2222222222222222222222222222222222222222' as const;
    const callData = await impl.encodeCalls([{ to: target, value: 5n, data: '0xabcd' }]);

    expect(callData.slice(0, 10)).toBe('0x8dd7712f');
    expect(BigInt('0x' + callData.slice(10, 22))).toBe(1_000_000n - 60n);  // validAfter = now − 60 s
    expect(BigInt('0x' + callData.slice(22, 34))).toBe(1_000_000n - 60n + 600n); // validUntil = validAfter + 10 min
    const inner = ('0x' + callData.slice(34)) as `0x${string}`;
    const decoded = decodeFunctionData({ abi: AzethAccountAbi, data: inner });
    expect(decoded.functionName).toBe('execute');
    expect(decoded.args[0]).toBe('0x' + '00'.repeat(32)); // single call, default exec
    expect((decoded.args[1] as string).toLowerCase()).toBe(
      encodePacked(['address', 'uint256', 'bytes'], [target, 5n, '0xabcd']).toLowerCase(),
    );
  });

  it('refuses more than one call (the account executes no batches)', async () => {
    const impl = await implFor(mockPublicClient({ getBlock: vi.fn().mockResolvedValue({ timestamp: 1_000_000n }) }));
    const to = '0x2222222222222222222222222222222222222222' as const;
    await expect(impl.encodeCalls([{ to }, { to }])).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('sendTransaction — pre-flight on the signed op, included-but-reverted reported', () => {
  const SENDER = TEST_SMART_ACCOUNT.toLowerCase() as `0x${string}`;
  const OWNER_SIG = ('0x' + 'ab'.repeat(65)) as `0x${string}`;
  const GUARDIAN_MODULE = '0x3333333333333333333333333333333333333333' as const;
  const TX = ('0x' + 'cd'.repeat(32)) as `0x${string}`;
  const OP_HASH = ('0x' + 'ef'.repeat(32)) as `0x${string}`;

  function preparedOp() {
    return {
      sender: SENDER,
      nonce: 1n,
      callData: '0x8dd7712f' as `0x${string}`,
      callGasLimit: 300_000n,
      verificationGasLimit: 150_000n,
      preVerificationGas: 50_000n,
      maxFeePerGas: 1_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
      signature: '0x' as `0x${string}`,
    };
  }

  async function setup(opts: {
    call?: ReturnType<typeof vi.fn>;
    feeBudget?: readonly [bigint, bigint];
    receipt?: Record<string, unknown>;
  }) {
    const request = vi.fn().mockResolvedValue(OP_HASH);
    const waitForUserOperationReceipt = vi.fn().mockResolvedValue(opts.receipt ?? {
      success: true, userOpHash: OP_HASH, actualGasCost: 1n, receipt: { transactionHash: TX },
    });
    const prepareUserOperation = vi.fn().mockResolvedValue(preparedOp());
    const signUserOperation = vi.fn().mockResolvedValue(OWNER_SIG);
    mockCreateSmartAccountClient.mockImplementationOnce(() => ({
      account: { address: SENDER, signUserOperation, entryPoint: { address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032' } },
      chain: { id: 84532 },
      prepareUserOperation,
      request,
      waitForUserOperationReceipt,
      sendTransaction: vi.fn().mockResolvedValue('0xpermissionless'),
    }));
    const publicClient = mockPublicClient({
      call: opts.call ?? vi.fn().mockResolvedValue({ data: '0x' }),
      readContract: vi.fn().mockResolvedValue(opts.feeBudget ?? [10n ** 18n, 0n]),
      getBalance: vi.fn().mockResolvedValue(10n ** 18n),
    });
    const client = await createAzethSmartAccountClient({
      publicClient,
      walletClient: mockWalletClient(),
      smartAccountAddress: SENDER,
      bundlerUrl: TEST_BUNDLER_URL,
      guardianModule: GUARDIAN_MODULE,
    });
    return { client, request, prepareUserOperation, signUserOperation, publicClient };
  }

  beforeEach(() => vi.clearAllMocks());

  it('simulates executeUserOp from the EntryPoint with the SIGNED op, then sends it and returns the tx hash', async () => {
    const { client, request, publicClient } = await setup({});
    const hash = await client.sendTransaction({ to: '0x2222222222222222222222222222222222222222', value: 0n, data: '0x' });

    expect(hash).toBe(TX);
    const call = (publicClient as unknown as { call: ReturnType<typeof vi.fn> }).call;
    expect(call).toHaveBeenCalledOnce();
    const callArgs = call.mock.calls[0][0];
    expect(callArgs.account.toLowerCase()).toBe('0x0000000071727de22e5e9d8baf0edac6f37da032');
    expect(callArgs.to).toBe(SENDER);
    const decoded = decodeFunctionData({ abi: AzethAccountAbi, data: callArgs.data });
    expect(decoded.functionName).toBe('executeUserOp');
    expect((decoded.args[0] as { signature: string }).signature).toBe(OWNER_SIG);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0].method).toBe('eth_sendUserOperation');
    expect(request.mock.calls[0][0].params[0].signature).toBe(OWNER_SIG);
  });

  it('does NOT send an operation whose execution would revert (refused, no fee)', async () => {
    const revert = encodeErrorResult({ abi: GuardianModuleAbi, errorName: 'UserOpExceedsLimits' });
    const call = vi.fn().mockRejectedValue(Object.assign(new Error('execution reverted'), { data: revert }));
    const { client, request } = await setup({ call });

    await expect(client.sendTransaction({ to: '0x2222222222222222222222222222222222222222', value: 1n }))
      .rejects.toMatchObject({ code: 'BUDGET_EXCEEDED', details: { stage: 'preflight', feePaid: false, reason: 'UserOpExceedsLimits' } });
    expect(request).not.toHaveBeenCalled();
  });

  it('does NOT send when the worst-case fee exceeds the remaining fee budget', async () => {
    // fee = (150k + 300k + 50k) × 1e6 = 5e11 wei; remaining = 1e11
    const { client, request } = await setup({ feeBudget: [2n * 10n ** 11n, 10n ** 11n] });

    await expect(client.sendTransaction({ to: '0x2222222222222222222222222222222222222222' }))
      .rejects.toMatchObject({ code: 'BUDGET_EXCEEDED', details: { reason: 'FEE_BUDGET_EXCEEDED', feePaid: false, maxFeeWei: '500000000000' } });
    expect(request).not.toHaveBeenCalled();
  });

  it('reports an included-but-reverted operation as OPERATION_REVERTED with the fee paid (not a tx hash)', async () => {
    const reason = encodeErrorResult({ abi: GuardianModuleAbi, errorName: 'UserOpNeedsGuardian' });
    const { client } = await setup({
      receipt: { success: false, userOpHash: OP_HASH, actualGasCost: 12345n, reason, receipt: { transactionHash: TX } },
    });

    await expect(client.sendTransaction({ to: '0x2222222222222222222222222222222222222222' }))
      .rejects.toMatchObject({
        code: 'OPERATION_REVERTED',
        details: { feePaid: true, feePaidWei: '12345', txHash: TX, userOpHash: OP_HASH, reason: 'UserOpNeedsGuardian' },
      });
  });

  it('refuses a multi-call request before preparing anything', async () => {
    const { client, prepareUserOperation } = await setup({});
    const to = '0x2222222222222222222222222222222222222222' as const;
    await expect((client.sendTransaction as unknown as (a: unknown) => Promise<unknown>)({ calls: [{ to }, { to }] }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(prepareUserOperation).not.toHaveBeenCalled();
  });
});

describe('estimate-stage refusals and co-signed local estimation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a bundler estimate that reverts with a guardrail error is reported as a refusal (nothing sent)', async () => {
    const revert = encodeErrorResult({ abi: GuardianModuleAbi, errorName: 'UserOpRefused' });
    const request = vi.fn();
    mockCreateSmartAccountClient.mockImplementationOnce(() => ({
      account: { address: TEST_SMART_ACCOUNT, signUserOperation: vi.fn(), entryPoint: { address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032' } },
      chain: { id: 84532 },
      prepareUserOperation: vi.fn().mockRejectedValue(Object.assign(new Error('UserOperation reverted during simulation'), { data: revert })),
      request,
      waitForUserOperationReceipt: vi.fn(),
    }));
    const client = await createAzethSmartAccountClient({
      publicClient: mockPublicClient(), walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT, bundlerUrl: TEST_BUNDLER_URL,
    });

    await expect(client.sendTransaction({ to: '0x2222222222222222222222222222222222222222' }))
      .rejects.toMatchObject({ code: 'GUARDIAN_REJECTED', details: { stage: 'preflight', feePaid: false, reason: 'UserOpRefused' } });
    expect(request).not.toHaveBeenCalled();
  });

  it('when the client co-signs and the bundler cannot estimate, execution gas is simulated locally with a co-signed, zero-fee provisional op', async () => {
    mockEstimateUserOperationGas.mockRejectedValueOnce(new Error('UserOperation reverted during simulation: UserOpExceedsLimits'));
    const estimateGas = vi.fn().mockResolvedValue(200_000n);
    const ownerSign = vi.fn().mockResolvedValue('0x' + 'ab'.repeat(65));
    await createAzethSmartAccountClient({
      publicClient: mockPublicClient({ estimateGas }),
      walletClient: { ...mockWalletClient(), signMessage: ownerSign } as unknown as WalletClient<Transport, Chain, Account>,
      smartAccountAddress: TEST_SMART_ACCOUNT,
      bundlerUrl: TEST_BUNDLER_URL,
      guardianKey: ('0x' + '22'.repeat(32)) as `0x${string}`,
    });
    const account = mockCreateSmartAccountClient.mock.calls.at(-1)![0].account as {
      userOperation: { estimateGas: (uo: unknown) => Promise<Record<string, bigint> | undefined> };
    };

    const gas = await account.userOperation.estimateGas({
      sender: '0xdddddddddddddddddddddddddddddddddddddddd', nonce: 0n, callData: '0x8dd7712f',
      maxFeePerGas: 5n, maxPriorityFeePerGas: 5n,
    });

    expect(gas).toEqual({ callGasLimit: 310_000n, verificationGasLimit: 300_000n, preVerificationGas: 120_000n });
    const args = estimateGas.mock.calls[0][0];
    expect(args.account.toLowerCase()).toBe('0x0000000071727de22e5e9d8baf0edac6f37da032');
    const decoded = decodeFunctionData({ abi: AzethAccountAbi, data: args.data });
    const packed = decoded.args[0] as { signature: string; gasFees: string };
    expect((packed.signature.length - 2) / 2).toBe(130);           // owner ‖ guardian
    // The provisional op is signed in the co-signed form: the owner signs the co-signed digest
    expect(ownerSign).toHaveBeenCalledWith({ message: { raw: cosignedOwnerDigest(('0x' + '00'.repeat(32)) as Hex) } });
    expect(BigInt(packed.gasFees)).toBe(0n);                        // zero fees: harmless if replayed
  });

  it('without a co-signer the hook still defers to viem when the bundler cannot estimate (no local guess)', async () => {
    mockEstimateUserOperationGas.mockRejectedValueOnce(new Error('reverted'));
    const estimateGas = vi.fn();
    await createAzethSmartAccountClient({
      publicClient: mockPublicClient({ estimateGas }), walletClient: mockWalletClient(),
      smartAccountAddress: TEST_SMART_ACCOUNT, bundlerUrl: TEST_BUNDLER_URL,
    });
    const account = mockCreateSmartAccountClient.mock.calls.at(-1)![0].account as {
      userOperation: { estimateGas: (uo: unknown) => Promise<unknown> };
    };
    await expect(account.userOperation.estimateGas({})).resolves.toBeUndefined();
    expect(estimateGas).not.toHaveBeenCalled();
  });
});
