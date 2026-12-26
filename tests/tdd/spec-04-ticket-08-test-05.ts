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
const NOW_MS = Date.parse("2026-03-10T09:00:00.000Z");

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

type NonQualifyingScenario = {
  label: string;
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
  frozenReferrer: boolean;
  seedFunding: (
    database: PGlite,
    orderId: string,
    customerId: string,
    referredActor: number,
  ) => Promise<void>;
};

const scenarios: NonQualifyingScenario[] = [
  {
    label: "wholly promotional funding",
    orderId: "order-s04-t08-promotional-no-reward",
    draftId: "draft-s04-t08-promotional-no-reward",
    deliveryWorkId: "work-s04-t08-promotional-delivery",
    deliverableId: "deliverable-s04-t08-promotional-v1",
    archiveFileId: "archive-s04-t08-promotional-paper-v1",
    referrerActor: 558_008_051,
    referrerPhone: "+989121248051",
    referredActor: 558_008_052,
    referredPhone: "+989121248052",
    updateBase: 708_051,
    archiveMessageId: 94751,
    sentMessageId: 98_051,
    frozenReferrer: true,
    seedFunding: async (database, orderId, customerId) => {
      const depositAt = new Date(
        NOW_MS - 3 * 24 * 60 * 60_000,
      ).toISOString();
      const finalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
      const giftGrantId = `${orderId}-promotional-grant`;
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 800, $3)",
        [giftGrantId, customerId, depositAt],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 400, $5)",
        [`${orderId}-deposit-spend`, customerId, orderId, giftGrantId, depositAt],
      );
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 400, $5)",
        [`${orderId}-final-spend`, customerId, orderId, giftGrantId, finalAt],
      );
    },
  },
  {
    label: "no frozen referrer",
    orderId: "order-s04-t08-no-referrer-no-reward",
    draftId: "draft-s04-t08-no-referrer-no-reward",
    deliveryWorkId: "work-s04-t08-no-referrer-delivery",
    deliverableId: "deliverable-s04-t08-no-referrer-v1",
    archiveFileId: "archive-s04-t08-no-referrer-paper-v1",
    referrerActor: 558_008_053,
    referrerPhone: "+989121248053",
    referredActor: 558_008_054,
    referredPhone: "+989121248054",
    updateBase: 708_053,
    archiveMessageId: 94753,
    sentMessageId: 98_053,
    frozenReferrer: false,
    seedFunding: async (database, orderId, _customerId, referredActor) => {
      const depositAt = new Date(
        NOW_MS - 3 * 24 * 60 * 60_000,
      ).toISOString();
      const finalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
      await database.query(
        "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
        [
          `${orderId}-deposit-charge`,
          orderId,
          referredActor,
          JSON.stringify({ amount: 400 }),
          depositAt,
        ],
      );
      await database.query(
        "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
        [
          `${orderId}-final-charge`,
          orderId,
          referredActor,
          JSON.stringify({ amount: 400 }),
          finalAt,
        ],
      );
    },
  },
];

const runScenario = async (scenario: NonQualifyingScenario) => {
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
    const depositAt = new Date(
      NOW_MS - 3 * 24 * 60 * 60_000,
    ).toISOString();
    const finalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const acceptedAt = new Date(
      NOW_MS - 2 * 24 * 60 * 60_000,
    ).toISOString();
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
        scenario.frozenReferrer ? referrerCustomerId : null,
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
        `sha256-${"c".repeat(64)}`,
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
    await scenario.seedFunding(
      database,
      scenario.orderId,
      referredCustomerId,
      scenario.referredActor,
    );

    const processed = await postPrivate("work/process", {
      action: "process-work",
      work_id: scenario.deliveryWorkId,
    });
    expect(processed.status).toBe(200);
    expect(processed.body.outcome, scenario.label).toBe(
      "deliverable_delivered",
    );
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
      qualifying_purchases: 0,
      earned_stars: 0,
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
    ).toBe(0);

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

test("successful delivery funded wholly by promotional credit or with no frozen referrer grants no Referral Reward and reports zero qualifying purchases and earned Stars", async () => {
  for (const scenario of scenarios) {
    await runScenario(scenario);
    vi.unstubAllGlobals();
  }
}, 30_000);
