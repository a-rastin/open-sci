import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-16T09:00:00.000Z");
const REFERRER_ACTOR = 558_008_081;
const REFERRER_PHONE = "+989121248081";
const REFERRED_ACTOR = 558_008_082;
const REFERRED_PHONE = "+989121248082";
const ARCHIVE_CHAT_ID = -1001987654326;
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t08-free-revision-no-extra-reward";
const DRAFT_ID = "draft-s04-t08-free-revision-no-extra-reward";
const DELIVERY_WORK_ID = "work-s04-t08-free-revision-delivery";
const ARCHIVE_FILE_ID = "archive-s04-t08-free-revision-paper-v1";
const SENT_MESSAGE_ID = 98_081;
const REVISION_TEXT = "Please revise chapter two and correct the citations.";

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

test("concurrent and replayed delivery evidence plus a Free Revision submitted on the delivered Order cannot earn another Referral Reward, leaving the frozen referrer with exactly 100 Stars and one qualifying purchase", async () => {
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
              message_id: SENT_MESSAGE_ID,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(NOW_MS / 1000),
              document: {
                file_id: document,
                file_unique_id: "s04-t08-free-revision-unique",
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
      REFERRER_ACTOR,
      REFERRER_PHONE,
      708_081,
    );
    const referredCustomerId = await verifyContact(
      REFERRED_ACTOR,
      REFERRED_PHONE,
      708_082,
    );

    const captured = await postPrivate("referrals", {
      action: "capture-referral",
      actor: { telegram_id: REFERRED_ACTOR },
      chat: { id: REFERRED_ACTOR, type: "private" },
      referrer_telegram_id: REFERRER_ACTOR,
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
      draft_id: DRAFT_ID,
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
        ORDER_ID,
        referredCustomerId,
        DRAFT_ID,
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
      [`${ORDER_ID}-deposit`, ORDER_ID, depositAt],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
      [`${ORDER_ID}-final`, ORDER_ID, finalAt],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        "charge-s04-t08-free-revision-deposit",
        ORDER_ID,
        REFERRED_ACTOR,
        JSON.stringify({ amount: 400 }),
        depositAt,
      ],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        "charge-s04-t08-free-revision-final",
        ORDER_ID,
        REFERRED_ACTOR,
        JSON.stringify({ amount: 400 }),
        finalAt,
      ],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, $4, 94781, $5, $6)",
      [
        "deliverable-s04-t08-free-revision-v1",
        ORDER_ID,
        `sha256-${"e".repeat(64)}`,
        ARCHIVE_CHAT_ID,
        ARCHIVE_FILE_ID,
        new Date(NOW_MS - 45 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'pending', $4)",
      [
        DELIVERY_WORK_ID,
        referredCustomerId,
        ORDER_ID,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );

    const readReferralStats = async () => {
      const response = await postPrivate("referrals", {
        action: "read-referral-stats",
        actor: { telegram_id: REFERRER_ACTOR },
        chat: { id: REFERRER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("referral_stats_read");
      return response;
    };

    const readWallet = async (actorId: number) => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars);
    };

    const processWork = () =>
      postPrivate("work/process", {
        action: "process-work",
        work_id: DELIVERY_WORK_ID,
      });

    // Concurrent delivery evidence for the same pending work is processed
    // once and earns exactly one Referral Reward.
    const concurrentDelivery = await Promise.all([processWork(), processWork()]);
    expect(concurrentDelivery.map((response) => response.status)).toEqual([
      200, 200,
    ]);
    expect(
      concurrentDelivery.map((response) => response.body.outcome).sort(),
    ).toEqual(["already_processed", "deliverable_delivered"]);
    expect(sentDocuments).toEqual([
      {
        chatId: String(REFERRED_ACTOR),
        document: ARCHIVE_FILE_ID,
      },
    ]);

    expect((await readReferralStats()).body.stats).toEqual({
      invited_customers: 1,
      qualifying_purchases: 1,
      earned_stars: 100,
    });
    expect(await readWallet(REFERRER_ACTOR)).toBe(100);
    expect(await readWallet(REFERRED_ACTOR)).toBe(0);

    // The delivered Order now accepts its single Free Revision.
    const revision = await postPrivate(
      "revision-requests",
      {
        update_id: 708_083,
        action: "submit-revision-request",
        actor: { telegram_id: REFERRED_ACTOR },
        chat: { id: REFERRED_ACTOR, type: "private" },
        order_id: ORDER_ID,
        content: REVISION_TEXT,
      },
      "708083:submit-revision-request",
    );
    expect(revision.status).toBe(200);
    expect(revision.body.outcome).toBe("revision_request_submitted");
    expect(revision.body.revision_request).toMatchObject({
      order_id: ORDER_ID,
      status: "open",
      content: REVISION_TEXT,
      content_version: 1,
      kind: "free",
      fee_stars: 0,
    });

    // Replaying the delivery evidence, sequentially and concurrently, after
    // the Free Revision cannot grant another Referral Reward.
    const replay = await processWork();
    expect(replay.status).toBe(200);
    expect(replay.body.outcome).toBe("already_processed");
    const concurrentReplays = await Promise.all([processWork(), processWork()]);
    expect(concurrentReplays.map((response) => response.status)).toEqual([
      200, 200,
    ]);
    expect(
      concurrentReplays.map((response) => response.body.outcome),
    ).toEqual(["already_processed", "already_processed"]);
    expect(sentDocuments).toHaveLength(1);

    expect((await readReferralStats()).body.stats).toEqual({
      invited_customers: 1,
      qualifying_purchases: 1,
      earned_stars: 100,
    });
    expect(await readWallet(REFERRER_ACTOR)).toBe(100);
    expect(await readWallet(REFERRED_ACTOR)).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
