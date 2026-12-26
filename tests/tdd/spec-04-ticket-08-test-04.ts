import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const ARCHIVE_CHAT_ID = -1001987654326;
const BOT_TOKEN = "test-bot-token";
const NOW_MS = Date.parse("2026-03-08T09:00:00.000Z");

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

const decodeBase32 = (input: string): Buffer => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/=+$/, "")) {
    const index = alphabet.indexOf(char);
    if (index === -1) {
      continue;
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
};

const totpAt = (secret: string, timeMs: number): string => {
  const counter = Math.floor(timeMs / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret))
    .update(message)
    .digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type FundingScenario = {
  label: string;
  expectedReward: number;
  expectedQualifying: number;
  orderId: string;
  draftId: string;
  deliveryWorkId: string;
  deliverableId: string;
  archiveFileId: string;
  referrerActor: number;
  referrerPhone: string;
  referredActor: number;
  referredPhone: string;
  updateBase: number;
  archiveMessageId: number;
  sentMessageId: number;
  seedFunding: (
    database: PGlite,
    orderId: string,
    customerId: string,
  ) => Promise<void>;
};

const scenarios: FundingScenario[] = [
  {
    label: "wallet top-up credit",
    expectedReward: 100,
    expectedQualifying: 1,
    orderId: "order-s04-t08-topup-funded-reward",
    draftId: "draft-s04-t08-topup-funded-reward",
    deliveryWorkId: "work-s04-t08-topup-funded-delivery",
    deliverableId: "deliverable-s04-t08-topup-v1",
    archiveFileId: "archive-s04-t08-topup-paper-v1",
    referrerActor: 558_008_041,
    referrerPhone: "+989121248041",
    referredActor: 558_008_042,
    referredPhone: "+989121248042",
    updateBase: 708_041,
    archiveMessageId: 94741,
    sentMessageId: 98_041,
    seedFunding: async (database, orderId, customerId) => {
      const grantId = `${orderId}-topup-grant`;
      const createdAt = new Date(NOW_MS - 3 * 24 * 60 * 60_000).toISOString();
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 800, $3)",
        [grantId, customerId, createdAt],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 400, $5)",
        [`${orderId}-deposit-spend`, customerId, orderId, grantId, createdAt],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 400, $5)",
        [
          `${orderId}-final-spend`,
          customerId,
          orderId,
          grantId,
          new Date(NOW_MS - 60 * 60_000).toISOString(),
        ],
      );
    },
  },
  {
    label: "mixed funding with customer funding positive",
    expectedReward: 100,
    expectedQualifying: 1,
    orderId: "order-s04-t08-mixed-funded-reward",
    draftId: "draft-s04-t08-mixed-funded-reward",
    deliveryWorkId: "work-s04-t08-mixed-funded-delivery",
    deliverableId: "deliverable-s04-t08-mixed-v1",
    archiveFileId: "archive-s04-t08-mixed-paper-v1",
    referrerActor: 558_008_043,
    referrerPhone: "+989121248043",
    referredActor: 558_008_044,
    referredPhone: "+989121248044",
    updateBase: 708_043,
    archiveMessageId: 94743,
    sentMessageId: 98_043,
    seedFunding: async (database, orderId, customerId) => {
      const grantedAt = new Date(
        NOW_MS - 3 * 24 * 60 * 60_000,
      ).toISOString();
      const topUpGrantId = `${orderId}-topup-grant`;
      const giftGrantId = `${orderId}-gift-grant`;
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 550, $3)",
        [topUpGrantId, customerId, grantedAt],
      );
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 100, $3)",
        [giftGrantId, customerId, grantedAt],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 150, $5)",
        [
          `${orderId}-deposit-topup-spend`,
          customerId,
          orderId,
          topUpGrantId,
          grantedAt,
        ],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 100, $5)",
        [
          `${orderId}-deposit-gift-spend`,
          customerId,
          orderId,
          giftGrantId,
          grantedAt,
        ],
      );
      await database.query(
        "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
        [
          `${orderId}-deposit-charge`,
          orderId,
          scenarios[1].referredActor,
          JSON.stringify({ amount: 150 }),
          grantedAt,
        ],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 400, $5)",
        [
          `${orderId}-final-topup-spend`,
          customerId,
          orderId,
          topUpGrantId,
          new Date(NOW_MS - 60 * 60_000).toISOString(),
        ],
      );
    },
  },
  {
    label: "mixed funding reduced to zero by recorded refunds",
    expectedReward: 0,
    expectedQualifying: 0,
    orderId: "order-s04-t08-refunded-mixed-reward",
    draftId: "draft-s04-t08-refunded-mixed-reward",
    deliveryWorkId: "work-s04-t08-refunded-mixed-delivery",
    deliverableId: "deliverable-s04-t08-refunded-mixed-v1",
    archiveFileId: "archive-s04-t08-refunded-mixed-paper-v1",
    referrerActor: 558_008_045,
    referrerPhone: "+989121248045",
    referredActor: 558_008_046,
    referredPhone: "+989121248046",
    updateBase: 708_045,
    archiveMessageId: 94745,
    sentMessageId: 98_045,
    seedFunding: async (database, orderId, customerId) => {
      const depositAt = new Date(
        NOW_MS - 3 * 24 * 60 * 60_000,
      ).toISOString();
      const finalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
      const topUpGrantId = `${orderId}-topup-grant`;
      const spendId = `${orderId}-final-topup-spend`;
      const chargeId = `${orderId}-deposit-charge`;
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 400, $3)",
        [topUpGrantId, customerId, depositAt],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 400, $5)",
        [spendId, customerId, orderId, topUpGrantId, finalAt],
      );
      await database.query(
        "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'settled', $7::jsonb, $8)",
        [
          `${orderId}-deposit-attempt`,
          customerId,
          "draft-s04-t08-refunded-mixed-reward",
          "deposit:draft-s04-t08-refunded-mixed-reward",
          558_008_046,
          `${orderId}-token`,
          JSON.stringify({ currency: "XTR", prices: [{ amount: 400 }] }),
          depositAt,
        ],
      );
      await database.query(
        "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'refund_recorded', $2, $3, $4::jsonb, $5)",
        [
          chargeId,
          orderId,
          558_008_046,
          JSON.stringify({ amount: 400 }),
          depositAt,
        ],
      );
      const xtrRefundId = `${orderId}-xtr-refund`;
      await database.query(
        "insert into refund_requests (id, order_id, status) values ($1, $2, 'confirmed')",
        [xtrRefundId, orderId],
      );
      await database.query(
        "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status) values ($1, $2, $3, $4, 400, 'confirmed')",
        [`${orderId}-xtr-refund-attempt`, xtrRefundId, chargeId, 558_008_046],
      );
      const walletRefundId = `${orderId}-wallet-refund`;
      await database.query(
        "insert into refund_requests (id, order_id, status) values ($1, $2, 'confirmed')",
        [walletRefundId, orderId],
      );
      await database.query(
        "insert into wallet_refund_allocations (id, refund_request_id, order_id, spend_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, 400, $6)",
        [
          `${orderId}-wallet-refund-allocation`,
          walletRefundId,
          orderId,
          spendId,
          topUpGrantId,
          finalAt,
        ],
      );
    },
  },
];

const runScenario = async (scenario: FundingScenario) => {
  const database = new PGlite();
  try {
    const sentDocuments: Array<{ chatId: string; document: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.endsWith("/sendDocument")) {
          const payload = parseBody(await request.clone().text());
          const chatId = String(payload.chat_id ?? "");
          const document =
            typeof payload.document === "string" ? payload.document : "";
          sentDocuments.push({ chatId, document });
          return Response.json({
            ok: true,
            result: {
              message_id: scenario.sentMessageId,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(NOW_MS / 1000),
              document: {
                file_id: document,
                file_unique_id: `${scenario.orderId}-delivered-unique`,
                file_name: "paper.zip",
                mime_type: "application/zip",
                file_size: 4_096,
              },
            },
          });
        }
        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      botToken: BOT_TOKEN,
      archiveChatId: ARCHIVE_CHAT_ID,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
      ],
      database,
      now: () => new Date(NOW_MS),
    });

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return { status: response.status, text, body: parseBody(text) };
    };

    const verifyContact = async (
      actorId: number,
      phoneNumber: string,
      updateId: number,
    ) => {
      const verified = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phoneNumber },
        },
        `${updateId}:verify-contact`,
      );
      expect(verified.status).toBe(200);
      expect(verified.body.outcome).toBe("customer_active");
      const customerId = String(verified.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const referrerCustomerId = await verifyContact(
      scenario.referrerActor,
      scenario.referrerPhone,
      scenario.updateBase,
    );
    const referredCustomerId = await verifyContact(
      scenario.referredActor,
      scenario.referredPhone,
      scenario.updateBase + 1,
    );

    const captured = await postPrivate("referrals", {
      action: "capture-referral",
      actor: { telegram_id: scenario.referredActor },
      chat: { id: scenario.referredActor, type: "private" },
      referrer_telegram_id: scenario.referrerActor,
    });
    expect(captured.status).toBe(200);
    expect(captured.body.outcome).toBe("referral_recorded");

    const signInResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-fulfilment",
          password: PASSWORD,
          totp: totpAt(TOTP_SECRET, NOW_MS),
        }),
      }),
    );
    expect(signInResponse.status).toBe(204);
    const sessionCookie =
      signInResponse.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    expect(sessionCookie).not.toBe("");
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: sessionCookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quote = {
      draft_id: scenario.draftId,
      draft_version: 1,
      service: "article-writing",
      degree: "all",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
      catalog_version: 1,
    };
    const depositAt = new Date(NOW_MS - 3 * 24 * 60 * 60_000).toISOString();
    const finalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 2 * 24 * 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 5 * 24 * 60 * 60_000).toISOString();

    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, referrer_customer_id, created_at, accepted_at, due_at, selected_deliverable_version) values ($1, $2, $3, $4, 'awaiting_delivery', 1, $5::jsonb, $6::jsonb, $7, $8, $9, $10, 1)",
      [
        scenario.orderId,
        referredCustomerId,
        scenario.draftId,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({}),
        referrerCustomerId,
        depositAt,
        acceptedAt,
        dueAt,
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
      [`${scenario.orderId}-deposit`, scenario.orderId, depositAt],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
      [`${scenario.orderId}-final`, scenario.orderId, finalAt],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, $4, $5, $6, $7)",
      [
        scenario.deliverableId,
        scenario.orderId,
        `sha256-${"b".repeat(64)}`,
        ARCHIVE_CHAT_ID,
        scenario.archiveMessageId,
        scenario.archiveFileId,
        new Date(NOW_MS - 45 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'pending', $4)",
      [
        scenario.deliveryWorkId,
        referredCustomerId,
        scenario.orderId,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );
    await scenario.seedFunding(database, scenario.orderId, referredCustomerId);

    const processed = await postPrivate("work/process", {
      action: "process-work",
      work_id: scenario.deliveryWorkId,
    });
    expect(processed.status).toBe(200);
    expect(processed.body.outcome, scenario.label).toBe("deliverable_delivered");
    expect(sentDocuments).toEqual([
      {
        chatId: String(scenario.referredActor),
        document: scenario.archiveFileId,
      },
    ]);

    const stats = await postPrivate("referrals", {
      action: "read-referral-stats",
      actor: { telegram_id: scenario.referrerActor },
      chat: { id: scenario.referrerActor, type: "private" },
    });
    expect(stats.status).toBe(200);
    expect(stats.body.outcome).toBe("referral_stats_read");
    expect(stats.body.stats, scenario.label).toEqual({
      invited_customers: 1,
      qualifying_purchases: scenario.expectedQualifying,
      earned_stars: scenario.expectedReward,
    });

    const referrerWallet = await postPrivate("wallet", {
      action: "read-wallet",
      actor: { telegram_id: scenario.referrerActor },
      chat: { id: scenario.referrerActor, type: "private" },
    });
    expect(referrerWallet.status).toBe(200);
    expect(referrerWallet.body.outcome).toBe("wallet_read");
    expect(
      Number(referrerWallet.body.wallet?.spendable_stars),
      scenario.label,
    ).toBe(scenario.expectedReward);

    const referredWallet = await postPrivate("wallet", {
      action: "read-wallet",
      actor: { telegram_id: scenario.referredActor },
      chat: { id: scenario.referredActor, type: "private" },
    });
    expect(referredWallet.status).toBe(200);
    expect(
      Number(referredWallet.body.wallet?.spendable_stars),
      scenario.label,
    ).toBe(0);
  } finally {
    await database.close();
  }
};

test("successful delivery funded by Wallet Top-Up credit and by mixed customer funding grants the frozen referrer exactly 100 Stars once, while recorded refunds reducing customer funding to zero grant none", async () => {
  for (const scenario of scenarios) {
    await runScenario(scenario);
    vi.unstubAllGlobals();
  }
}, 30_000);
