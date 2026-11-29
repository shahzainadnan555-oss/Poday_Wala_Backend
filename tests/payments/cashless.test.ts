/**
 * Cashless enforcement (ARCHITECTURE.md §2 rule 2):
 * - PaymentMethod has exactly the four digital values (schema + generated client + API validation);
 * - no backend user-facing string / template offers cash (cash on delivery, COD, pay cash, pay at delivery,
 *   over the counter, …) - comments are ignored and explicit prohibitions ("Never pay in cash") are allowed;
 * - adapters never request cash/OTC/voucher methods (JazzCash pp_TxnType, Easypaisa transactionType);
 * - the simulator can never run in production.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseEnv } from '../../src/config/env';
import { PaymentMethod } from '../../src/lib/db';
import { createJazzcashCardAdapter, createJazzcashWalletAdapter } from '../../src/modules/payments/providers/jazzcash/adapter';
import type { JazzcashConfig } from '../../src/modules/payments/providers/jazzcash/config';
import type { HttpRequest, HttpResponse } from '../../src/modules/payments/providers/http';
import { createEasypaisaAdapter } from '../../src/modules/payments/providers/easypaisa/adapter';
import { simEasypaisaConfig } from '../../src/modules/payments/simulator/keys';

const ROOT = join(__dirname, '..', '..');

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === 'generated' || name === 'node_modules') continue;
      out.push(...filesUnder(path));
    } else if (/\.(ts|tsx|html|hbs|txt)$/.test(name)) out.push(path);
  }
  return out;
}

/** Source text with comments removed (string/template literals and regex-free code kept). */
export function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i] as string;
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    out += ch;
    i += 1;
  }
  return out;
}

const FORBIDDEN: RegExp[] = [
  /cash[\s_-]+on[\s_-]+delivery/i,
  /\bCOD\b/,
  /\bpay(?:s|ing)?\s+(?:in\s+|by\s+|with\s+)?cash\b/i,
  /\bpaid\s+(?:in\s+|by\s+|with\s+)?cash\b/i,
  /\bcash\s+payments?\s+(?:accepted|available|allowed|option|welcome)/i,
  /\bpay(?:ment)?\s+(?:at|on|upon)\s+delivery\b/i,
  /\bover[\s-]the[\s-]counter\b/i,
  /\bcash\s+to\s+(?:the\s+)?(?:contractor|delivery|driver|rider|professional|supplier)\b/i,
  /\bpay\s+after\s+(?:the\s+)?service\s+in\s+cash\b/i,
];
const NEGATION = /\b(never|not|no|don't|dont|do not|without|isn't|cannot|can't|nor)\b/i;

/** True when the match sits in a prohibition ("Never pay in cash") within the same string/sentence. */
function negated(code: string, index: number): boolean {
  const before = code.slice(Math.max(0, index - 60), index);
  const fragment = before.split(/["'`\n;.!?]/).pop() ?? '';
  return NEGATION.test(fragment);
}

describe('cashless enforcement', () => {
  it('PaymentMethod has exactly the four digital methods (client + schema)', () => {
    expect(Object.values(PaymentMethod).sort()).toEqual(['CARD', 'EASYPAISA', 'JAZZCASH', 'RAAST']);
    const schema = readFileSync(join(ROOT, 'prisma', 'schema.prisma'), 'utf8');
    const block = /enum PaymentMethod \{([^}]*)\}/.exec(schema)?.[1] ?? '';
    expect(block.split(/\s+/).filter((w) => /^[A-Z_]+$/.test(w)).sort()).toEqual(['CARD', 'EASYPAISA', 'JAZZCASH', 'RAAST']);
  });

  it('no backend user-facing string or template offers cash payment', () => {
    const files = [...filesUnder(join(ROOT, 'src')), ...filesUnder(join(ROOT, 'prisma', 'seed-data')), join(ROOT, 'prisma', 'seed.ts'), join(ROOT, 'prisma', 'seed-demo.ts')];
    const violations: string[] = [];
    for (const file of files) {
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const pattern of FORBIDDEN) {
        const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
        for (const match of code.matchAll(global)) {
          if (negated(code, match.index ?? 0)) continue;
          violations.push(`${relative(ROOT, file)}: "${match[0]}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('the scanner itself catches offers and ignores comments / prohibitions', () => {
    const sample = stripComments(`// cash on delivery in a comment\nconst a = 'Cash on delivery available';\nconst b = "Never pay in cash";\nconst c = 'Pay at delivery';`);
    const hits = FORBIDDEN.flatMap((p) => [...sample.matchAll(new RegExp(p.source, `${p.flags}g`))].filter((m) => !negated(sample, m.index ?? 0)).map((m) => m[0]));
    expect(hits.sort()).toEqual(['Cash on delivery', 'Pay at delivery']);
  });

  it('JazzCash requests are always MWALLET / MPAY - never OTC or an empty type', async () => {
    const config: JazzcashConfig = {
      env: 'sandbox',
      merchantId: 'MC000000',
      password: 'pw',
      integritySalt: 'salt',
      subMerchantId: '',
      returnUrl: 'https://api.example.pk/api/v1/payments/callbacks/jazzcash/return',
      redirectUrl: 'https://onlinepayments-sandbox.jazzcash.com.pk/payment-orchestrator/CustomerPortal/transactionmanagement/merchantform',
      mwalletUrl: 'https://x.example/m-wallet',
      inquiryUrl: 'https://x.example/inquiry',
      walletRefundUrl: 'https://x.example/refund',
      cardRefundUrl: 'https://x.example/card-refund',
      walletApiVersion: '1.1',
      walletFlow: 'page',
      merchantMpin: null,
      txnExpiryMinutes: null,
      apiTimeoutMs: 10_000,
    };
    const sent: HttpRequest[] = [];
    const transport = async (request: HttpRequest): Promise<HttpResponse> => {
      sent.push(request);
      return { status: 200, headers: {}, text: '{"pp_ResponseCode":"157"}' };
    };
    const payment = { id: '0193a1b2-0000-7000-8000-000000000001', ref: 'PW-PAY-7K3D9Q', providerRef: 'PWPAY7K3D9Q', amount: 1500, expiresAt: new Date(Date.now() + 1_800_000), metadata: {}, createdAt: new Date() } as never;
    const wallet = createJazzcashWalletAdapter({ config, transport, simulated: false });
    const card = createJazzcashCardAdapter({ config, transport, simulated: false });
    const walletForm = await wallet.launch!(payment);
    const cardForm = await card.launch!(payment);
    expect(walletForm.kind === 'form' && walletForm.fields.pp_TxnType).toBe('MWALLET');
    expect(cardForm.kind === 'form' && cardForm.fields.pp_TxnType).toBe('MPAY');
    await createJazzcashWalletAdapter({ config: { ...config, walletFlow: 'api' }, transport, simulated: false }).runDeferredWallet!(payment, { mobileNumber: '+923001234567' }, { id: 'u', email: null, emailVerified: false });
    const body = JSON.parse(sent[0]?.body ?? '{}') as Record<string, string>;
    expect(body.pp_TxnType).toBe('MWALLET');
    expect(JSON.stringify(sent)).not.toMatch(/OTC/);
  });

  it('Easypaisa requests are Mobile Account (MA) only - never OTC', async () => {
    const sent: HttpRequest[] = [];
    const adapter = createEasypaisaAdapter({
      config: { ...simEasypaisaConfig(), apiVersion: 'v4' },
      transport: async (request) => {
        sent.push(request);
        return { status: 200, headers: {}, text: '{"responseCode":"0001"}' };
      },
      simulated: false,
    });
    const payment = { id: '0193a1b2-0000-7000-8000-000000000002', ref: 'PW-PAY-ABCDEF', providerRef: null, amount: 1500, purpose: 'ORDER', expiresAt: new Date(Date.now() + 1_800_000), metadata: {}, createdAt: new Date() } as never;
    await adapter.runDeferredWallet!(payment, { mobileNumber: '+923451234567' }, { id: 'u', email: null, emailVerified: false });
    const first = JSON.parse(sent[0]?.body ?? '{}') as Record<string, string>;
    expect(first).toMatchObject({ transactionType: 'MA', mobileAccountNo: '03451234567', transactionAmount: '1500.0' });
    expect(sent[0]?.url).toMatch(/initiate-ma-transaction$/);
    expect(JSON.stringify(sent)).not.toMatch(/OTC/);
  });

  it('the payment simulator can never be enabled in production', () => {
    expect(() => parseEnv({ NODE_ENV: 'production', PAYMENT_SIMULATOR_ENABLED: 'true' })).toThrow(/PAYMENT_SIMULATOR_ENABLED must be false in production/);
    expect(parseEnv({ NODE_ENV: 'development', PAYMENT_SIMULATOR_ENABLED: 'true' }).paymentSimulator).toBe(true);
  });
});
