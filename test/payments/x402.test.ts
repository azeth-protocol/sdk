import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetch402 } from '../../src/payments/x402.js';
import {
  createMockPublicClient,
  createMockWalletClient,
  createMockResponse,
  TEST_ACCOUNT,
  TEST_SMART_ACCOUNT,
} from '../fixtures/mocks.js';
import type { X402PaymentRequirement } from '@azeth/common';

// Mock the @x402/extensions SIWx functions — use vi.hoisted() because vi.mock is hoisted
const { mockCreateSIWxPayload, mockEncodeSIWxHeader } = vi.hoisted(() => ({
  mockCreateSIWxPayload: vi.fn().mockResolvedValue({
    domain: 'api.example.com',
    address: '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
    uri: 'https://api.example.com/intelligence',
    version: '1',
    chainId: 'eip155:84532',
    type: 'eip191',
    nonce: 'test-nonce',
    issuedAt: '2026-01-01T00:00:00.000Z',
    signature: '0xsiwxsig',
  }),
  mockEncodeSIWxHeader: vi.fn().mockReturnValue('base64-encoded-siwx-header'),
}));

vi.mock('@x402/extensions/sign-in-with-x', () => ({
  createSIWxPayload: mockCreateSIWxPayload,
  encodeSIWxHeader: mockEncodeSIWxHeader,
}));

describe('payments/x402', () => {
  let publicClient: ReturnType<typeof createMockPublicClient>;
  let walletClient: ReturnType<typeof createMockWalletClient>;
  const originalFetch = globalThis.fetch;
  const testUrl = 'https://api.example.com/intelligence';

  beforeEach(() => {
    publicClient = createMockPublicClient();
    walletClient = createMockWalletClient();
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('non-402 responses', () => {
    it('should return immediately on 200 response without payment', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(createMockResponse(200, { data: 'free content' }));

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      expect(result.paymentMade).toBe(false);
      expect(result.response.status).toBe(200);
      expect(walletClient.signTypedData).not.toHaveBeenCalled();
    });

    it('should return immediately on 404 response', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(createMockResponse(404, { error: 'Not found' }));

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      expect(result.paymentMade).toBe(false);
      expect(result.response.status).toBe(404);
    });

    it('should return on 500 response without payment', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(createMockResponse(500, { error: 'Server error' }));

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      expect(result.paymentMade).toBe(false);
    });
  });

  describe('402 payment flow', () => {
    const paymentRequirement: X402PaymentRequirement = {
      scheme: 'exact',
      network: 'base-sepolia',
      maxAmountRequired: '1000000', // 1 USDC
      resource: testUrl,
      description: 'Intelligence API access',
      mimeType: 'application/json',
      payTo: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' as `0x${string}`,
      maxTimeoutSeconds: 300,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`,
      extra: { name: 'USD Coin', version: '2' },
    };

    function setup402ThenSuccess() {
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          // First call: 402
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(paymentRequirement),
            }),
          );
        }
        // Second call: 200 with content
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });
    }

    it('should sign ERC-3009 payment and retry on 402', async () => {
      setup402ThenSuccess();
      walletClient.signTypedData.mockResolvedValue('0xpaymentsig' as `0x${string}`);

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      expect(result.paymentMade).toBe(true);
      expect(result.amount).toBe(1000000n);
      expect(result.response.status).toBe(200);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(walletClient.signTypedData).toHaveBeenCalledOnce();
    });

    it('should include payment proof in retry headers', async () => {
      setup402ThenSuccess();
      walletClient.signTypedData.mockResolvedValue('0xpaymentsig' as `0x${string}`);

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      const secondCall = (globalThis.fetch as any).mock.calls[1];
      const headers = secondCall[1].headers;
      // v2 protocol uses PAYMENT-SIGNATURE header with base64-encoded proof
      const paymentHeader = headers.get('PAYMENT-SIGNATURE');
      expect(paymentHeader).toBeTruthy();

      // Decode the base64 payment proof (v2 format)
      const decoded = JSON.parse(atob(paymentHeader));
      expect(decoded.x402Version).toBe(2);
      expect(decoded.payload.authorization.from).toBe(TEST_ACCOUNT);
      expect(decoded.payload.authorization.to.toLowerCase()).toBe(paymentRequirement.payTo.toLowerCase());
      expect(decoded.payload.signature).toBe('0xpaymentsig');
    });

    it('should sign correct ERC-3009 typed data', async () => {
      setup402ThenSuccess();

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      const signCall = walletClient.signTypedData.mock.calls[0][0] as any;
      expect(signCall.domain.name).toBe('USD Coin');
      expect(signCall.domain.version).toBe('2');
      // getAddress returns EIP-55 checksummed addresses
      expect(signCall.domain.verifyingContract.toLowerCase()).toBe(paymentRequirement.asset.toLowerCase());
      expect(signCall.primaryType).toBe('TransferWithAuthorization');
      expect(signCall.message.from).toBe(TEST_ACCOUNT);
      expect(signCall.message.to.toLowerCase()).toBe(paymentRequirement.payTo.toLowerCase());
      expect(signCall.message.value).toBe(1000000n);
    });

    it('should pass method and body options to initial request', async () => {
      setup402ThenSuccess();

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        method: 'POST',
        body: '{"query":"test"}',
        headers: { 'Content-Type': 'application/json' },
      });

      const firstCall = (globalThis.fetch as any).mock.calls[0];
      expect(firstCall[1].method).toBe('POST');
      expect(firstCall[1].body).toBe('{"query":"test"}');
    });

    it('should throw when payment exceeds maxAmount budget', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        createMockResponse(402, null, {
          'X-Payment-Required': JSON.stringify(paymentRequirement),
        }),
      );

      await expect(
        fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          maxAmount: 500000n, // 0.5 USDC, less than the 1 USDC required
        }),
      ).rejects.toThrow('Payment of 1 USDC exceeds maximum of 0.5 USDC');
    });

    it('shows sub-cent maxAmount at full precision in the error (F-8)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        createMockResponse(402, null, {
          'X-Payment-Required': JSON.stringify(paymentRequirement),
        }),
      );

      // 0.009 USDC used to round to "0.01" (self-contradictory: "0.01 exceeds 0.01"),
      // and 0.001 USDC rounded to "0". Full precision shows the real cap.
      await expect(
        fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          maxAmount: 9000n, // 0.009 USDC
        }),
      ).rejects.toThrow('Payment of 1 USDC exceeds maximum of 0.009 USDC');
    });

    it('should not throw when payment is within maxAmount budget', async () => {
      setup402ThenSuccess();

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        maxAmount: 2000000n, // 2 USDC, more than the 1 USDC required
      });

      expect(result.paymentMade).toBe(true);
    });

    it('should return without payment when 402 has no X-Payment-Required header', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        createMockResponse(402, null),
      );

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      expect(result.paymentMade).toBe(false);
      expect(result.response.status).toBe(402);
      expect(walletClient.signTypedData).not.toHaveBeenCalled();
    });

    it('should use chain id from publicClient', async () => {
      // Override to mainnet chain with matching mainnet USDC asset
      const mainnetRequirement = {
        ...paymentRequirement,
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as `0x${string}`,
      };
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(mainnetRequirement),
            }),
          );
        }
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });
      publicClient.chain = { id: 8453 };

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      const signCall = walletClient.signTypedData.mock.calls[0][0] as any;
      expect(signCall.domain.chainId).toBe(8453);
    });

    it('should handle base64-encoded v2 PAYMENT-REQUIRED header', async () => {
      const calls: number[] = [];
      const base64Requirement = btoa(JSON.stringify(paymentRequirement));
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          return Promise.resolve(
            createMockResponse(402, null, {
              'PAYMENT-REQUIRED': base64Requirement,
            }),
          );
        }
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });
      walletClient.signTypedData.mockResolvedValue('0xpaymentsig' as `0x${string}`);

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      expect(result.paymentMade).toBe(true);
      expect(result.amount).toBe(1000000n);
      expect(result.response.status).toBe(200);
    });

    it('should reject unrecognized asset address (H-3 regression)', async () => {
      const fakeRequirement = {
        ...paymentRequirement,
        asset: '0xDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF' as `0x${string}`,
      };
      globalThis.fetch = vi.fn().mockResolvedValue(
        createMockResponse(402, null, {
          'X-Payment-Required': JSON.stringify(fakeRequirement),
        }),
      );

      await expect(
        fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl),
      ).rejects.toThrow('Payment asset is not a recognized USDC address for this chain');
      expect(walletClient.signTypedData).not.toHaveBeenCalled();
    });
  });

  describe('SIWx identity flow', () => {
    const siwxPaymentRequirement = {
      scheme: 'exact',
      network: 'base-sepolia',
      maxAmountRequired: '1000000',
      resource: testUrl,
      description: 'Intelligence API access',
      mimeType: 'application/json',
      payTo: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' as `0x${string}`,
      maxTimeoutSeconds: 300,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`,
      extra: { name: 'USDC', version: '2' },
      extensions: {
        'azeth-pre-settled': { version: 1 }, // C2: an Azeth provider accepts pre-settled smart-account proof
        'sign-in-with-x': {
          info: {
            domain: 'api.example.com',
            uri: testUrl,
            version: '1',
            nonce: 'server-nonce',
            issuedAt: '2026-01-01T00:00:00.000Z',
          },
          supportedChains: [
            { chainId: 'eip155:84532', type: 'eip191' },
          ],
          schema: { $schema: '', type: 'object' as const, properties: {}, required: [] },
        },
      },
    };

    it('should attempt SIWx when smartAccount provided and extension present', async () => {
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          // First: 402 with SIWx extension
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(siwxPaymentRequirement),
            }),
          );
        }
        // Second (SIWx retry): 200 — access granted via session
        return Promise.resolve(createMockResponse(200, { data: 'session content' }));
      });

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
      });

      expect(result.paymentMade).toBe(false);
      expect(result.paymentMethod).toBe('session');
      expect(result.response.status).toBe(200);
      // Should have made 2 calls: initial 402, SIWx retry
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      // Should NOT have signed ERC-3009 typed data (no payment)
      expect(walletClient.signTypedData).not.toHaveBeenCalled();
      // Should have created SIWx payload with the smart account address
      expect(mockCreateSIWxPayload).toHaveBeenCalledOnce();
      const siwxArgs = mockCreateSIWxPayload.mock.calls[0];
      expect(siwxArgs[0].chainId).toBe('eip155:84532');
      expect(siwxArgs[1].account.address).toBe(TEST_SMART_ACCOUNT);
    });

    it('should fall through to payment when SIWx returns 402', async () => {
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          // First: 402 with SIWx extension
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(siwxPaymentRequirement),
            }),
          );
        }
        if (calls.length === 2) {
          // Second (SIWx retry): still 402 — not recognized
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(siwxPaymentRequirement),
            }),
          );
        }
        // Third (ERC-3009 payment): 200
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });

      // Updated 2026-12-05: with a smart account configured the payment never falls back to the owner's
      // ERC-3009 key; this seller carries the pre-settled marker, so it is paid through the module path.
      const smartAccountTransfer = vi.fn().mockResolvedValue(('0x' + 'ab'.repeat(32)) as `0x${string}`);
      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
        smartAccountTransfer,
      });

      expect(result.paymentMade).toBe(true);
      expect(result.paymentMethod).toBe('smart-account');
      // 3 calls: initial 402, SIWx retry (402), paid retry (200)
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      expect(smartAccountTransfer).toHaveBeenCalledOnce();
      expect(walletClient.signTypedData).not.toHaveBeenCalled();
    });

    it('should skip SIWx when no smartAccount provided', async () => {
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(siwxPaymentRequirement),
            }),
          );
        }
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl);

      // Without smartAccount, should skip SIWx and go straight to payment
      expect(result.paymentMade).toBe(true);
      expect(result.paymentMethod).toBe('x402');
      // 2 calls: initial 402, ERC-3009 payment (200)
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('should skip SIWx when 402 has no sign-in-with-x extension', async () => {
      const noSiwxRequirement = {
        ...siwxPaymentRequirement,
        extensions: undefined,
      };
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(noSiwxRequirement),
            }),
          );
        }
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });

      // Updated 2026-12-05: SIWx is still skipped, but with a smart account configured and no smart-account
      // payment path for this seller (no marker, no slot payer) the SDK refuses instead of paying from the EOA.
      await expect(fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
      })).rejects.toMatchObject({ code: 'PAYMENT_FAILED' });

      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      // signMessage should NOT have been called (no SIWx attempt), and nothing was signed for payment
      expect(walletClient.signMessage).not.toHaveBeenCalled();
      expect(walletClient.signTypedData).not.toHaveBeenCalled();
    });

    it('should include SIGN-IN-WITH-X header in SIWx retry', async () => {
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(siwxPaymentRequirement),
            }),
          );
        }
        return Promise.resolve(createMockResponse(200, { data: 'session content' }));
      });

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
      });

      // Second call should have the SIGN-IN-WITH-X header
      const secondCall = (globalThis.fetch as any).mock.calls[1];
      const headers = secondCall[1].headers;
      const siwxHeader = headers.get('SIGN-IN-WITH-X');
      expect(siwxHeader).toBe('base64-encoded-siwx-header');
    });

    // Sign-in format of the new account generation (DESIGN.md §4 / §9 item 1): the account's ERC-1271 accepts
    // only `ownerSig (65 bytes) ‖ UTF-8 bytes of an EIP-4361 message` naming the account and THIS chain.
    it('signs in with ownerSig ‖ message bytes (the account checks the message itself)', async () => {
      const ownerSig = ('0x' + '11'.repeat(65)) as `0x${string}`;
      walletClient.signMessage.mockResolvedValue(ownerSig);
      const siweText = 'api.example.com wants you to sign in with your Ethereum account:\n'
        + TEST_SMART_ACCOUNT + '\n\nURI: x\nChain ID: 84532\n';
      let producedSignature: string | undefined;
      mockCreateSIWxPayload.mockImplementationOnce(async (_info: unknown, signer: { signMessage: (a: { message: string }) => Promise<string> }) => {
        producedSignature = await signer.signMessage({ message: siweText });
        return { signature: producedSignature };
      });
      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse(402, null, { 'X-Payment-Required': JSON.stringify(siwxPaymentRequirement) }))
        .mockResolvedValueOnce(createMockResponse(200, { data: 'session content' }));

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, { smartAccount: TEST_SMART_ACCOUNT });

      expect(walletClient.signMessage).toHaveBeenCalledWith({ message: siweText });
      const messageHex = Buffer.from(siweText, 'utf8').toString('hex');
      expect(producedSignature).toBe(ownerSig + messageHex);
    });

    it('signs in with the supportedChains entry of the CURRENT chain, not the first EVM entry', async () => {
      const multiChain = {
        ...siwxPaymentRequirement,
        extensions: {
          ...siwxPaymentRequirement.extensions,
          'sign-in-with-x': {
            ...siwxPaymentRequirement.extensions['sign-in-with-x'],
            supportedChains: [
              { chainId: 'eip155:8453', type: 'eip191' },
              { chainId: 'eip155:84532', type: 'eip191' },
            ],
          },
        },
      };
      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse(402, null, { 'X-Payment-Required': JSON.stringify(multiChain) }))
        .mockResolvedValueOnce(createMockResponse(200, { data: 'session content' }));

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, { smartAccount: TEST_SMART_ACCOUNT });

      expect(mockCreateSIWxPayload).toHaveBeenCalledOnce();
      expect(mockCreateSIWxPayload.mock.calls[0][0].chainId).toBe('eip155:84532');
    });

    it('skips sign-in when the seller does not list the current chain (the account would refuse it)', async () => {
      const otherChainOnly = {
        ...siwxPaymentRequirement,
        extensions: {
          ...siwxPaymentRequirement.extensions,
          'sign-in-with-x': {
            ...siwxPaymentRequirement.extensions['sign-in-with-x'],
            supportedChains: [{ chainId: 'eip155:8453', type: 'eip191' }],
          },
        },
      };
      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce(createMockResponse(402, null, { 'X-Payment-Required': JSON.stringify(otherChainOnly) }))
        .mockResolvedValueOnce(createMockResponse(200, { data: 'paid content' }));

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
        smartAccountTransfer: vi.fn().mockResolvedValue(('0x' + 'ab'.repeat(32)) as `0x${string}`),
      });

      expect(mockCreateSIWxPayload).not.toHaveBeenCalled();
    });

    describe('X-Access-Grant discrimination (F4) + repeat-call flow (N5)', () => {
      /** First call → 402 with the SIWx requirement; second call (SIWx retry) → 200 grant. */
      function setupSiwxGrant(grantHeaders?: Record<string, string>) {
        const calls: number[] = [];
        globalThis.fetch = vi.fn().mockImplementation(() => {
          calls.push(1);
          if (calls.length === 1) {
            return Promise.resolve(
              createMockResponse(402, null, { 'X-Payment-Required': JSON.stringify(siwxPaymentRequirement) }),
            );
          }
          return Promise.resolve(createMockResponse(200, { data: 'granted' }, grantHeaders));
        });
      }

      /** 402 → SIWx retry rejected (402) → payment retry 200. */
      function setupSiwxRejectedThenPaid() {
        const calls: number[] = [];
        globalThis.fetch = vi.fn().mockImplementation(() => {
          calls.push(1);
          if (calls.length <= 2) {
            return Promise.resolve(
              createMockResponse(402, null, { 'X-Payment-Required': JSON.stringify(siwxPaymentRequirement) }),
            );
          }
          return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
        });
      }

      it("[REGRESSION F4] reports paymentMethod 'agreement' when grant response carries X-Access-Grant: agreement", async () => {
        setupSiwxGrant({ 'X-Access-Grant': 'agreement' });

        const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
        });

        expect(result.paymentMade).toBe(false);
        expect(result.paymentMethod).toBe('agreement');
        expect(result.response.status).toBe(200);
        expect(result.settlementVerified).toBe(false);
        expect(walletClient.signTypedData).not.toHaveBeenCalled();
      });

      it("[BACKWARD-COMPAT 1] header absent → paymentMethod 'session' and flow identical to today (old provider)", async () => {
        // Old deployed provider (api.azeth.ai until redeploy): grants access but emits no header
        setupSiwxGrant();

        const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
        });

        expect(result.paymentMethod).toBe('session');
        expect(result.paymentMade).toBe(false);
        expect(result.settlementVerified).toBe(false);
        expect(result.response.status).toBe(200);
        // Exactly the pre-F4 flow: initial 402 + SIWx retry, no payment request, no ERC-3009 signature
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
        expect(walletClient.signTypedData).not.toHaveBeenCalled();
      });

      it("maps an explicit 'session' value and unknown header values to 'session'", async () => {
        setupSiwxGrant({ 'X-Access-Grant': 'session' });
        const explicit = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
        });
        expect(explicit.paymentMethod).toBe('session');

        setupSiwxGrant({ 'X-Access-Grant': 'mystery-future-kind' });
        const unknown = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
        });
        expect(unknown.paymentMethod).toBe('session');
      });

      it('[REGRESSION N5] repeat call needs NO client-side state: fresh SIWx is re-presented and granted without re-settling', async () => {
        // The double-settle prevention is SERVER-side: providers record the verified
        // on-chain payer (pre-settled.ts recordPayment / the x402 settle hook) keyed by
        // resource path, and fetch402 attempts a fresh SIWx sign-in on EVERY call.
        //
        // Call 1: server doesn't recognize the smart account yet — SIWx rejected → pays
        // via the smart account (the on-chain payer IS the SIWx identity).
        setupSiwxRejectedThenPaid();
        const mockSmartAccountTransfer = vi.fn().mockResolvedValue(
          '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890' as `0x${string}`,
        );
        const first = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
          smartAccountTransfer: mockSmartAccountTransfer,
        });
        expect(first.paymentMade).toBe(true);
        expect(first.paymentMethod).toBe('smart-account');
        expect(mockSmartAccountTransfer).toHaveBeenCalledOnce();

        // Call 2 — a brand-new invocation with zero shared client state (exactly the MCP
        // per-call client lifecycle): the provider recorded the payer, so the unconditional
        // SIWx retry is granted — no settlement, no second charge.
        setupSiwxGrant({ 'X-Access-Grant': 'session' });
        const second = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
          smartAccountTransfer: mockSmartAccountTransfer,
        });
        expect(second.paymentMade).toBe(false);
        expect(second.paymentMethod).toBe('session');
        expect(mockSmartAccountTransfer).toHaveBeenCalledOnce(); // still once — no re-settle
      });

      it('[BACKWARD-COMPAT N5] old provider (no payer recording): SIWx denied → client pays again, exactly legacy behavior', async () => {
        // Until api.azeth.ai redeploys with recordPayment wiring, the SIWx retry after a
        // prior payment is denied and the client settles again. That is the pre-fix
        // behavior by design — N5 closes operationally on provider redeploy.
        setupSiwxRejectedThenPaid();
        // Updated 2026-12-05: the repeat payment comes from the smart account (never the owner's key).
        const smartAccountTransfer = vi.fn().mockResolvedValue(('0x' + 'ab'.repeat(32)) as `0x${string}`);
        const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
          smartAccountTransfer,
        });
        expect(result.paymentMade).toBe(true);
        expect(result.paymentMethod).toBe('smart-account');
        expect(smartAccountTransfer).toHaveBeenCalledOnce();
      });
    });
  });

  describe('smart account payment flow', () => {
    const paymentRequirement: X402PaymentRequirement = {
      scheme: 'exact',
      network: 'base-sepolia',
      maxAmountRequired: '1000000', // 1 USDC
      resource: testUrl,
      description: 'Intelligence API access',
      mimeType: 'application/json',
      payTo: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' as `0x${string}`,
      maxTimeoutSeconds: 300,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`,
      extra: { name: 'USD Coin', version: '2' },
      // C2: the seller is an Azeth provider that accepts the pre-settled X-Payment-Tx proof
      extensions: { 'azeth-pre-settled': { version: 1 } },
    };

    function setup402ForSmartAccount() {
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length === 1) {
          // First call: 402
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(paymentRequirement),
            }),
          );
        }
        // Second call: 200 with content (paid via smart account)
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });
    }

    it('should use smartAccountTransfer callback when provided', async () => {
      setup402ForSmartAccount();
      const mockSmartAccountTransfer = vi.fn().mockResolvedValue(
        '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890' as `0x${string}`,
      );
      walletClient.signTypedData.mockResolvedValue('0xpaymentsig' as `0x${string}`);

      const result = await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
        smartAccountTransfer: mockSmartAccountTransfer,
      });

      expect(result.paymentMade).toBe(true);
      expect(result.paymentMethod).toBe('smart-account');
      expect(result.settlementVerified).toBe(true);
      expect(result.amount).toBe(1000000n);
      expect(mockSmartAccountTransfer).toHaveBeenCalledOnce();

      // Verify the callback received correct params
      const params = mockSmartAccountTransfer.mock.calls[0][0];
      expect(params.usdcAddress.toLowerCase()).toBe('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
      expect(params.payTo.toLowerCase()).toBe('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(params.amount).toBe(1000000n);
      // Updated 2026-12-05: pay() is now pay(token, payee, amount) (contracts P5-1/P5-7) — the callback
      // receives no transferWithAuthorization calldata any more.
      expect(params).not.toHaveProperty('calldata');

      // The retry request should have X-Payment-Tx header
      const secondCall = (globalThis.fetch as any).mock.calls[1];
      const headers = secondCall[1].headers;
      expect(headers.get('X-Payment-Tx')).toBe(
        '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
      );
      expect(headers.get('X-Payment-From')).toBe(TEST_SMART_ACCOUNT);
    });

    // Replaced 2026-12-05: the old test asserted that the owner signs a TransferWithAuthorization with
    // from=smartAccount on this path. The new contracts never execute it (pay() transfers directly) and the
    // account's ERC-1271 refuses such digests; DESIGN.md §9 item 3 asks the SDK to stop producing this
    // owner-signed value-bearing artefact. The replacement pins that nothing besides the UserOp is signed.
    it('signs no transfer authorisation on the module-payment path (pay(token, payee, amount))', async () => {
      setup402ForSmartAccount();
      const mockSmartAccountTransfer = vi.fn().mockResolvedValue(
        '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890' as `0x${string}`,
      );

      await fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
        smartAccountTransfer: mockSmartAccountTransfer,
      });

      expect(walletClient.signTypedData).not.toHaveBeenCalled();
      const params = mockSmartAccountTransfer.mock.calls[0][0];
      expect(Object.keys(params).sort()).toEqual(['amount', 'payTo', 'usdcAddress']);
      expect(params.usdcAddress.toLowerCase()).toBe('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
      expect(params.payTo.toLowerCase()).toBe('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(params.amount).toBe(1000000n);
    });

    // Replaced 2026-12-05: the old test asserted a fallback to the owner's ERC-3009 key when a smart account
    // was configured but no smart-account callback was given. The founder's rule for this generation: never a
    // fallback to the owner's plain key when an account is configured.
    it('refuses (no EOA fallback) when a smart account is configured but no smart-account path is available', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(createMockResponse(402, null, {
        'X-Payment-Required': JSON.stringify(paymentRequirement),
      }));

      await expect(fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
        smartAccount: TEST_SMART_ACCOUNT,
        // No smartAccountTransfer callback, no slot payer
      })).rejects.toMatchObject({ code: 'PAYMENT_FAILED', details: { path: 'none' } });
      expect(walletClient.signTypedData).not.toHaveBeenCalled();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('should throw (not fall back to EOA) when smartAccountTransfer fails', async () => {
      const calls: number[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => {
        calls.push(1);
        if (calls.length <= 1) {
          return Promise.resolve(
            createMockResponse(402, null, {
              'X-Payment-Required': JSON.stringify(paymentRequirement),
            }),
          );
        }
        return Promise.resolve(createMockResponse(200, { data: 'paid content' }));
      });
      walletClient.signTypedData.mockResolvedValue('0xpaymentsig' as `0x${string}`);

      const mockSmartAccountTransfer = vi.fn().mockRejectedValue(new Error('UserOp failed'));

      // SECURITY: Smart account failure must NOT fall back to EOA (would bypass guardrails)
      await expect(
        fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
          smartAccountTransfer: mockSmartAccountTransfer,
        }),
      ).rejects.toThrow('Smart account x402 payment failed: UserOp failed');
    });

    it('should propagate BUDGET_EXCEEDED from smart account path', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        createMockResponse(402, null, {
          'X-Payment-Required': JSON.stringify(paymentRequirement),
        }),
      );
      const mockSmartAccountTransfer = vi.fn();

      await expect(
        fetch402(publicClient, walletClient, TEST_ACCOUNT, testUrl, {
          smartAccount: TEST_SMART_ACCOUNT,
          smartAccountTransfer: mockSmartAccountTransfer,
          maxAmount: 500000n, // 0.5 USDC, less than the 1 USDC required
        }),
      ).rejects.toThrow('Payment of 1 USDC exceeds maximum of 0.5 USDC');
    });

  });
});
