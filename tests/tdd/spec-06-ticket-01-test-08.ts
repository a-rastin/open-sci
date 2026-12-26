import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const BOT_TOKEN = "test-bot-token-s06-t01-views";
const REFERRER_ACTOR = 557_424_608;
const REFERRER_PHONE = "+989121242608";
const REFERRED_ACTOR = 557_424_609;
const REFERRED_PHONE = "+989121242609";
const ORDER_ID = "order-s06-t01-views";
const DRAFT_ID = "draft-s06-t01-views";
const DELIVERABLE_ID = "deliverable-s06-t01-views";
const DELIVERY_WORK_ID = "work-s06-t01-views-delivery";
const DELIVERY_ATTEMPT_ID = "attempt-s06-t01-views-delivery";
const REVISION_ID = "revision-s06-t01-views";
const REVISION_FILE_ID = "revision-file-s06-t01-views";
const SETTLEMENT_ATTEMPT_ID = "attempt-s06-t01-views-settlement";
const RAW_CHARGE_ID = "charge-s06-t01-views-raw";
const RAW_ARCHIVE_FILE_ID = "telegram-file-s06-t01-views-archive-raw";
const RAW_REVISION_FILE_ID = "telegram-file-s06-t01-views-revision-raw";
const GIFT_CODE = "gift-code-s06-t01-views-secret";
const SENSITIVE_INTAKE = "confidential-s06-t01-views-thesis-title";
const GIFT_GRANT_ID = "grant-s06-t01-views-gift";
const TOPUP_GRANT_ID = "grant-s06-t01-views-topup";
const REFERRAL_GRANT_ID = "grant-s06-t01-views-referral";

type Session = { cookie: string; csrfToken: string };

type AuditRow = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: string | Date;
};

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

test("delegated Managers read Wallet, referral, payment, refund, package delivery, Revision Request, and Gift Code views with permission enforcement, independent statuses, redaction, and audited reads", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
        {
          name: "manager-refunds",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["refund-decisions"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const verifyContact = async (
      actorId: number,
      phoneNumber: string,
      updateId: number,
    ) => {
      const response = await handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/verify-contact",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": `${updateId}:verify-contact`,
            },
            body: JSON.stringify({
              update_id: updateId,
              action: "verify-contact",
              actor: { telegram_id: actorId },
              chat: { id: actorId, type: "private" },
              contact: {
                user_id: actorId,
                phone_number: phoneNumber,
              },
            }),
          },
        ),
      );
      expect(response.status).toBe(200);
      const verified = (await response.json()) as {
        outcome?: string;
        customer?: { id?: string };
      };
      expect(verified.outcome).toBe("customer_active");
      const customerId = String(verified.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const referrerCustomerId = await verifyContact(
      REFERRER_ACTOR,
      REFERRER_PHONE,
      600_008,
    );
    const referredCustomerId = await verifyContact(
      REFERRED_ACTOR,
      REFERRED_PHONE,
      600_009,
    );

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, NOW_MS),
          }),
        }),
      );
      expect(response.status).toBe(204);
      const cookies = response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0]);
      const sessionCookie =
        cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
      const csrfCookie =
        cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
      expect(sessionCookie).not.toBe("");
      expect(csrfCookie).not.toBe("");
      return {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        csrfToken: csrfCookie.slice("manager_csrf=".length),
      };
    };

    const sessions = {
      commerce: await signIn("manager-commerce"),
      fulfilment: await signIn("manager-fulfilment"),
      refunds: await signIn("manager-refunds"),
      prices: await signIn("manager-prices"),
    };

    // Initialize the owning Order view schema before seeding the scenario.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: sessions.fulfilment.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const createdAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 90 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 5 * 24 * 60 * 60_000).toISOString();
    const deliveredAt = new Date(NOW_MS - 30 * 60_000).toISOString();
    const revisionDueAt = new Date(NOW_MS + 4 * 24 * 60 * 60_000).toISOString();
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

    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, referrer_customer_id, created_at, accepted_at, due_at, first_delivered_at) values ($1, $2, $3, $4, 'delivered', 1, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)",
      [
        ORDER_ID,
        referredCustomerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({ title: SENSITIVE_INTAKE }),
        referrerCustomerId,
        createdAt,
        acceptedAt,
        dueAt,
        deliveredAt,
      ],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, $3, $4, $5, $6, $7, $8)",
      [
        DELIVERABLE_ID,
        ORDER_ID,
        "paper.zip",
        "b".repeat(64),
        -100_123,
        94801,
        RAW_ARCHIVE_FILE_ID,
        deliveredAt,
      ],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'completed', $4)",
      [DELIVERY_WORK_ID, referredCustomerId, ORDER_ID, deliveredAt],
    );
    await database.query(
      "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'succeeded', 94802, $6::jsonb, $7)",
      [
        DELIVERY_ATTEMPT_ID,
        DELIVERY_WORK_ID,
        referredCustomerId,
        REFERRED_ACTOR,
        RAW_ARCHIVE_FILE_ID,
        JSON.stringify({ source: "telegram" }),
        deliveredAt,
      ],
    );
    await database.query(
      "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars, payment_status, confirmed_at, due_at) values ($1, $2, 'confirmed', $3, 1, $4, 'free', 0, 'unpaid', $5, $6)",
      [
        REVISION_ID,
        ORDER_ID,
        "confidential-s06-t01-views-revision-text",
        deliveredAt,
        deliveredAt,
        revisionDueAt,
      ],
    );
    await database.query(
      "insert into revision_files (id, revision_request_id, content_type, byte_length, telegram_file_id) values ($1, $2, 'application/pdf', 44, $3)",
      [REVISION_FILE_ID, REVISION_ID, RAW_REVISION_FILE_ID],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3), ($4, $2, 'final_payment', 'settled', 400, $3)",
      [
        `${ORDER_ID}-deposit`,
        ORDER_ID,
        createdAt,
        `${ORDER_ID}-final`,
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'settled', $7::jsonb, $8)",
      [
        SETTLEMENT_ATTEMPT_ID,
        referredCustomerId,
        DRAFT_ID,
        `deposit:${DRAFT_ID}`,
        REFERRED_ACTOR,
        "payload-s06-t01-views-deposit",
        JSON.stringify({ prices: [{ label: "deposit", amount: 400 }] }),
        createdAt,
      ],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        RAW_CHARGE_ID,
        ORDER_ID,
        REFERRED_ACTOR,
        JSON.stringify({ amount: 400 }),
        createdAt,
      ],
    );
    await database.query(
      "insert into refund_requests (id, order_id, status, created_at) values ($1, $2, 'in_review', $3)",
      ["refund-request-s06-t01-views", ORDER_ID, createdAt],
    );
    await database.query(
      "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence, created_at) values ($1, $2, $3, $4, 400, 'in_review', $5::jsonb, $6)",
      [
        "refund-attempt-s06-t01-views",
        "refund-request-s06-t01-views",
        RAW_CHARGE_ID,
        REFERRED_ACTOR,
        JSON.stringify({ reason: "ambiguous_refund" }),
        createdAt,
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $5), ($3, $2, 'top_up', 200, $5), ($4, $6, 'referral_reward', 100, $5)",
      [
        GIFT_GRANT_ID,
        referredCustomerId,
        TOPUP_GRANT_ID,
        REFERRAL_GRANT_ID,
        createdAt,
        referrerCustomerId,
      ],
    );
    await database.query(
      "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 80, $5)",
      [
        "spend-s06-t01-views",
        referredCustomerId,
        ORDER_ID,
        TOPUP_GRANT_ID,
        createdAt,
      ],
    );
    await database.query(
      "insert into wallet_holds (id, customer_id, attempt_id, grant_id, amount, status, created_at) values ($1, $2, $3, $4, 50, 'active', $5)",
      [
        "hold-s06-t01-views",
        referredCustomerId,
        SETTLEMENT_ATTEMPT_ID,
        TOPUP_GRANT_ID,
        createdAt,
      ],
    );
    await database.query(
      "insert into referrals (referred_telegram_id, referrer_customer_id, referred_customer_id, created_at) values ($1, $2, $3, $4)",
      [REFERRED_ACTOR, referrerCustomerId, referredCustomerId, createdAt],
    );
    await database.query(
      "insert into referral_rewards (order_id, referrer_customer_id, referred_customer_id, amount, grant_id, delivered_at, created_at) values ($1, $2, $3, 100, $4, $5, $5)",
      [
        ORDER_ID,
        referrerCustomerId,
        referredCustomerId,
        REFERRAL_GRANT_ID,
        deliveredAt,
      ],
    );
    await database.query(
      "insert into gift_codes (code, amount, expires_at, redeemed_by, redeemed_at, created_at) values ($1, 150, $2, null, null, $3)",
      [GIFT_CODE, "2027-01-01T00:00:00.000Z", createdAt],
    );

    const readAuditRows = async (): Promise<AuditRow[]> =>
      (
        await database.query<AuditRow>(
          "select manager, role, target, reason, created_at from audit_entries order by id",
        )
      ).rows;

    const forbiddenInResponsesAndAudit = [
      WORKLOAD_CREDENTIAL,
      PASSWORD,
      TOTP_SECRET,
      BOT_TOKEN,
      REFERRER_PHONE,
      REFERRED_PHONE,
      String(REFERRER_ACTOR),
      String(REFERRED_ACTOR),
      RAW_CHARGE_ID,
      RAW_ARCHIVE_FILE_ID,
      RAW_REVISION_FILE_ID,
      SENSITIVE_INTAKE,
      GIFT_CODE,
    ];

    const expectRedacted = (text: string) => {
      for (const secret of forbiddenInResponsesAndAudit) {
        expect(text).not.toContain(secret);
      }
    };

    const assertDeniedReads = async (path: string, allowed: keyof typeof sessions) => {
      const auditBefore = (await readAuditRows()).length;
      const anonymous = await handleDashboardRequest(
        new Request(`https://shop.example${path}`, { method: "GET" }),
      );
      const anonymousText = await anonymous.text();
      expect(anonymous.status).toBe(401);
      expectRedacted(anonymousText);

      for (const [name, session] of Object.entries(sessions)) {
        if (name === allowed) {
          continue;
        }
        const response = await handleDashboardRequest(
          new Request(`https://shop.example${path}`, {
            method: "GET",
            headers: { Cookie: session.cookie },
          }),
        );
        const text = await response.text();
        expect(response.status).toBe(403);
        expectRedacted(text);
      }
      expect((await readAuditRows()).length).toBe(auditBefore);
    };

    const readAllowedView = async (
      path: string,
      session: Session,
      allowedManager: string,
      link: string,
      expectAudit: boolean,
    ) => {
      const auditBefore = (await readAuditRows()).length;
      const response = await handleDashboardRequest(
        new Request(`https://shop.example${path}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      const text = await response.text();
      expect(response.status).toBe(200);
      expectRedacted(text);
      const body = parseBody(text);
      if (expectAudit) {
        const auditsAfter = await readAuditRows();
        expect(auditsAfter.length).toBeGreaterThan(auditBefore);
        const newEntries = auditsAfter.slice(auditBefore);
        const entry = newEntries.find(
          (candidate) =>
            candidate.manager === allowedManager &&
            (candidate.target.includes(link) ||
              candidate.reason.includes(link) ||
              JSON.stringify(candidate).includes(link)),
        );
        expect(entry).toBeTruthy();
        expect(String(entry?.role ?? "").length).toBeGreaterThan(0);
        expect(String(entry?.reason ?? "").length).toBeGreaterThan(0);
        expect(Number.isNaN(Date.parse(String(entry?.created_at)))).toBe(false);
        expectRedacted(JSON.stringify(entry));
      }
      return { body, text };
    };

    const walletPath = `/managers/customers/${referredCustomerId}/wallet`;
    await assertDeniedReads(walletPath, "commerce");
    const wallet = await readAllowedView(
      walletPath,
      sessions.commerce,
      "manager-commerce",
      referredCustomerId,
      true,
    );
    expect(wallet.body.outcome).toBe("wallet_view_read");
    const walletView =
      wallet.body.wallet && typeof wallet.body.wallet === "object"
        ? (wallet.body.wallet as Record<string, any>)
        : wallet.body;
    expect(Number(walletView.spendable_stars)).toBe(190);
    expect(walletView.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "gift_code", amount: 120 }),
        expect.objectContaining({ source: "top_up", amount: 200 }),
      ]),
    );
    expect(walletView.spends).toEqual([
      expect.objectContaining({ amount: 80 }),
    ]);
    expect(walletView.holds).toEqual([
      expect.objectContaining({ amount: 50, status: "active" }),
    ]);

    const referralPath = `/managers/customers/${referrerCustomerId}/referrals`;
    await assertDeniedReads(referralPath, "commerce");
    const referrals = await readAllowedView(
      referralPath,
      sessions.commerce,
      "manager-commerce",
      referrerCustomerId,
      true,
    );
    expect(referrals.body.outcome).toBe("referral_view_read");
    const referralView =
      referrals.body.referrals && typeof referrals.body.referrals === "object"
        ? (referrals.body.referrals as Record<string, any>)
        : referrals.body;
    expect(Number(referralView.invited_customers)).toBe(1);
    expect(Number(referralView.qualifying_purchases)).toBe(1);
    expect(Number(referralView.earned_stars)).toBe(100);

    const paymentsPath = `/managers/payments?orderId=${ORDER_ID}`;
    await assertDeniedReads(paymentsPath, "commerce");
    const payments = await readAllowedView(
      paymentsPath,
      sessions.commerce,
      "manager-commerce",
      ORDER_ID,
      true,
    );
    expect(payments.body.outcome).toBe("payments_view_read");
    expect(payments.body.order).toMatchObject({
      id: ORDER_ID,
      status: "delivered",
    });
    expect(payments.body.payments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "deposit",
          status: "settled",
          amount: 400,
        }),
        expect.objectContaining({
          kind: "final_payment",
          status: "settled",
          amount: 400,
        }),
      ]),
    );
    expect(payments.body.settlement_attempts).toEqual([
      expect.objectContaining({
        id: SETTLEMENT_ATTEMPT_ID,
        status: "settled",
        funding: "xtr",
        amount: 400,
      }),
    ]);

    const refundsPath = `/managers/refunds?orderId=${ORDER_ID}`;
    await assertDeniedReads(refundsPath, "refunds");
    const refunds = await readAllowedView(
      refundsPath,
      sessions.refunds,
      "manager-refunds",
      ORDER_ID,
      false,
    );
    expect(refunds.body.outcome).toBe("refunds_read");
    expect(refunds.body.order).toMatchObject({
      id: ORDER_ID,
      status: "delivered",
    });
    expect(refunds.body.refund_requests).toEqual([
      expect.objectContaining({ status: "in_review" }),
    ]);
    expect(refunds.body.refund_requests[0].attempts).toEqual([
      expect.objectContaining({ status: "in_review" }),
    ]);

    const deliveryPath = `/managers/orders/${ORDER_ID}/delivery`;
    await assertDeniedReads(deliveryPath, "fulfilment");
    const delivery = await readAllowedView(
      deliveryPath,
      sessions.fulfilment,
      "manager-fulfilment",
      ORDER_ID,
      true,
    );
    expect(delivery.body.outcome).toBe("package_delivery_view_read");
    expect(delivery.body.order).toMatchObject({
      id: ORDER_ID,
      status: "delivered",
    });
    expect(delivery.body.deliverables).toEqual([
      expect.objectContaining({ version: 1, package_name: "paper.zip" }),
    ]);
    expect(delivery.body.delivery_attempts).toEqual([
      expect.objectContaining({
        id: DELIVERY_ATTEMPT_ID,
        status: "succeeded",
      }),
    ]);
    for (const deliverable of delivery.body.deliverables) {
      expect(deliverable).not.toHaveProperty("archive_file_id");
    }
    for (const attempt of delivery.body.delivery_attempts) {
      expect(attempt).not.toHaveProperty("archive_file_id");
    }

    const revisionPath = `/managers/revision-requests/${REVISION_ID}`;
    await assertDeniedReads(revisionPath, "fulfilment");
    const revision = await readAllowedView(
      revisionPath,
      sessions.fulfilment,
      "manager-fulfilment",
      REVISION_ID,
      true,
    );
    expect(revision.body.outcome).toBe("revision_request_view_read");
    const revisionView =
      revision.body.revision_request &&
      typeof revision.body.revision_request === "object"
        ? (revision.body.revision_request as Record<string, any>)
        : revision.body;
    expect(revisionView).toMatchObject({
      id: REVISION_ID,
      order_id: ORDER_ID,
      status: "confirmed",
      content_version: 1,
      kind: "free",
      payment_status: "unpaid",
    });
    expect(revision.body.files ?? revisionView.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: REVISION_FILE_ID,
          content_type: "application/pdf",
        }),
      ]),
    );

    const giftCodesPath = "/managers/gift-codes";
    await assertDeniedReads(giftCodesPath, "commerce");
    const giftCodes = await readAllowedView(
      giftCodesPath,
      sessions.commerce,
      "manager-commerce",
      "gift_code",
      true,
    );
    expect(giftCodes.body.outcome).toBe("gift_codes_view_read");
    expect(giftCodes.body.gift_codes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          amount: 150,
          expires_at: expect.any(String),
          redeemed_at: null,
        }),
      ]),
    );
  } finally {
    await database.close();
  }
}, 30_000);
