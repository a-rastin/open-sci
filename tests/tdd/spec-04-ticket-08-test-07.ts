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
const NOW_MS = Date.parse("2026-03-14T09:00:00.000Z");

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

type DeliveryOutcome = "pending" | "failed" | "ambiguous";

type Scenario = {
  label: string;
  mode: DeliveryOutcome;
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
};

const scenarios: Scenario[] = [
  {
    label: "archive upload, payment events, and a pending delivery job",
    mode: "pending",
    orderId: "order-s04-t08-pending-no-reward",
    draftId: "draft-s04-t08-pending-no-reward",
    deliveryWorkId: "work-s04-t08-pending-delivery",
    deliverableId: "deliverable-s04-t08-pending-v1",
    archiveFileId: "archive-s04-t08-pending-paper-v1",
    referrerActor: 558_008_071,
    referrerPhone: "+989121248071",
    referredActor: 558_008_072,
    referredPhone: "+989121248072",
    updateBase: 708_071,
    archiveMessageId: 94771,
  },
  {
    label: "failed Telegram send",
    mode: "failed",
    orderId: "order-s04-t08-failed-no-reward",
    draftId: "draft-s04-t08-failed-no-reward",
    deliveryWorkId: "work-s04-t08-failed-delivery",
    deliverableId: "deliverable-s04-t08-failed-v1",
    archiveFileId: "archive-s04-t08-failed-paper-v1",
    referrerActor: 558_008_073,
    referrerPhone: "+989121248073",
    referredActor: 558_008_074,
    referredPhone: "+989121248074",
    updateBase: 708_073,
    archiveMessageId: 94773,
  },
  {
    label: "unresolved ambiguous Telegram send",
    mode: "ambiguous",
    orderId: "order-s04-t08-ambiguous-no-reward",
    draftId: "draft-s04-t08-ambiguous-no-reward",
    deliveryWorkId: "work-s04-t08-ambiguous-delivery",
    deliverableId: "deliverable-s04-t08-ambiguous-v1",
    archiveFileId: "archive-s04-t08-ambiguous-paper-v1",
    referrerActor: 558_008_075,
    referrerPhone: "+989121248075",
    referredActor: 558_008_076,
    referredPhone: "+989121248076",
    updateBase: 708_075,
    archiveMessageId: 94775,
  },
];

const runScenario = async (scenario: Scenario) => {
  const database = new PGlite();
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const request = input instanceof Request ? input : new Request(input);
        const url = new URL(request.url);
        if (url.pathname.endsWith("/sendDocument")) {
          if (scenario.mode === "ambiguous") {
            throw new Error("network timeout after dispatch");
          }
          return Response.json(
            { ok: false, error_code: 400, description: "Bad Request" },
            { status: 400 },
          );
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

    // Reading a Manager order initializes the Deliverable schema; the probe
    // itself is outside the visible order set.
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
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        `${scenario.orderId}-deposit-charge`,
        scenario.orderId,
        scenario.referredActor,
        JSON.stringify({ amount: 400 }),
        depositAt,
      ],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        `${scenario.orderId}-final-charge`,
        scenario.orderId,
        scenario.referredActor,
        JSON.stringify({ amount: 400 }),
        finalAt,
      ],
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

    const expectNoReward = async (stage: string) => {
      const stats = await postPrivate("referrals", {
        action: "read-referral-stats",
        actor: { telegram_id: scenario.referrerActor },
        chat: { id: scenario.referrerActor, type: "private" },
      });
      expect(stats.status, scenario.label).toBe(200);
      expect(stats.body.outcome, scenario.label).toBe("referral_stats_read");
      expect(stats.body.stats, `${scenario.label}: ${stage}`).toEqual({
        invited_customers: 1,
        qualifying_purchases: 0,
        earned_stars: 0,
      });

      const referrerWallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: scenario.referrerActor },
        chat: { id: scenario.referrerActor, type: "private" },
      });
      expect(referrerWallet.status, scenario.label).toBe(200);
      expect(referrerWallet.body.outcome, scenario.label).toBe("wallet_read");
      expect(
        Number(referrerWallet.body.wallet?.spendable_stars),
        `${scenario.label}: ${stage}`,
      ).toBe(0);

      const referredWallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: scenario.referredActor },
        chat: { id: scenario.referredActor, type: "private" },
      });
      expect(referredWallet.status, scenario.label).toBe(200);
      expect(referredWallet.body.outcome, scenario.label).toBe("wallet_read");
      expect(
        Number(referredWallet.body.wallet?.spendable_stars),
        `${scenario.label}: ${stage}`,
      ).toBe(0);
    };

    await expectNoReward("before any delivery send");

    if (scenario.mode === "pending") {
      return;
    }

    const processed = await postPrivate("work/process", {
      action: "process-work",
      work_id: scenario.deliveryWorkId,
    });
    if (scenario.mode === "failed") {
      expect(processed.status, scenario.label).toBe(502);
      expect(processed.body.outcome, scenario.label).toBe("delivery_failed");
    } else {
      expect(processed.status, scenario.label).toBe(503);
      expect(processed.body.outcome, scenario.label).toBe("delivery_review");
    }
    await expectNoReward("after unsuccessful send");

    if (scenario.mode === "ambiguous") {
      const replay = await postPrivate("work/process", {
        action: "process-work",
        work_id: scenario.deliveryWorkId,
      });
      expect(replay.status, scenario.label).toBe(200);
      expect(replay.body.outcome, scenario.label).toBe("already_processed");
      await expectNoReward("after unresolved ambiguous send replay");
    }
  } finally {
    await database.close();
    vi.unstubAllGlobals();
  }
};

test("archive upload, pending delivery work, and settled payment events, a failed send, and an unresolved ambiguous send grant no Referral Reward and keep referral statistics and Wallet at zero Stars", async () => {
  for (const scenario of scenarios) {
    await runScenario(scenario);
  }
}, 30_000);
