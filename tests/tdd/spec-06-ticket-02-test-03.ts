import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-9d2a7c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-08-02T09:00:00.000Z");
const ACTOR = 566_260_403;
const PHONE = "+989121262603";

const PERIOD_1 = {
  from: "2026-06-01T00:00:00.000Z",
  to: "2026-07-01T00:00:00.000Z",
};
const PERIOD_2 = {
  from: "2026-07-01T00:00:00.000Z",
  to: "2026-08-01T00:00:00.000Z",
};

const GRANT_AT = "2026-05-20T09:00:00.000Z";
const ORDER_BASE_AT = "2026-06-01T09:00:00.000Z";
const ORDER_DEPOSIT_AT = "2026-06-05T09:00:00.000Z";
const REVISION_PAID_AT = "2026-06-15T09:00:00.000Z";
const REVISION_CONFIRMED_AT = "2026-06-16T09:00:00.000Z";
const ORDER_FINAL_AT = "2026-06-20T09:00:00.000Z";
const ORDER_DELIVERED_AT = "2026-07-10T09:00:00.000Z";
const REVISION_WORK_AT = "2026-07-19T09:00:00.000Z";
const REVISION_DELIVERED_AT = "2026-07-20T09:00:00.000Z";

const ORDER_PARENT = "order-s06-t02-rev-mixed-parent";
const DRAFT_PARENT = "draft-s06-t02-rev-mixed-parent";
const REVISION_MIXED = "revision-s06-t02-mixed-funding";

type Session = { cookie: string; csrfToken: string };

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

const periodQuery = (period: { from: string; to: string }): string =>
  `?from=${encodeURIComponent(period.from)}&to=${encodeURIComponent(period.to)}`;

test("Manager sales report splits a delivered Paid Revision by direct XTR, Top-Up credit, and promotional Wallet Credit in its own delivery period without counting its Wallet spends as parent Order funding", async () => {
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
      ],
      database,
      now,
    });

    const verify = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "602603:verify-contact",
          },
          body: JSON.stringify({
            update_id: 602_603,
            action: "verify-contact",
            actor: { telegram_id: ACTOR },
            chat: { id: ACTOR, type: "private" },
            contact: { user_id: ACTOR, phone_number: PHONE },
          }),
        },
      ),
    );
    expect(verify.status).toBe(200);
    const verified = (await verify.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(verified.outcome).toBe("customer_active");
    const customerId = String(verified.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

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

    const commerce = await signIn("manager-commerce");
    const fulfilment = await signIn("manager-fulfilment");

    // Initialize the Manager Order schema before seeding ledger evidence.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilment.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const insertGrant = async (
      id: string,
      source: string,
      amount: number,
    ) => {
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, $3, $4, $5)",
        [id, customerId, source, amount, GRANT_AT],
      );
    };

    const insertSpend = async (input: {
      id: string;
      grantId: string;
      amount: number;
      at: string;
      revisionRequestId?: string;
    }) => {
      if (input.revisionRequestId) {
        await database.query(
          "insert into wallet_spends (id, customer_id, order_id, revision_request_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
          [
            input.id,
            customerId,
            ORDER_PARENT,
            input.revisionRequestId,
            input.grantId,
            input.amount,
            input.at,
          ],
        );
        return;
      }
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
        [
          input.id,
          customerId,
          ORDER_PARENT,
          input.grantId,
          input.amount,
          input.at,
        ],
      );
    };

    const insertSettlement = async (input: {
      id: string;
      draftId: string;
      subject: string;
      amount: number;
      at: string;
      chargeId: string;
      orderId: string;
    }) => {
      await database.query(
        "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', $6, $7, 'settled', $8::jsonb, $9)",
        [
          input.id,
          customerId,
          input.draftId,
          input.subject,
          ACTOR,
          input.amount,
          `payload-${input.id}`,
          JSON.stringify({
            prices: [{ label: input.subject, amount: input.amount }],
          }),
          input.at,
        ],
      );
      await database.query(
        "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
        [
          input.chargeId,
          input.orderId,
          ACTOR,
          JSON.stringify({ attempt_id: input.id }),
          input.at,
        ],
      );
    };

    const insertDelivery = async (input: {
      workId: string;
      kind: "delivery" | "revision_delivery";
      revisionRequestId?: string;
      status: string;
      workAt: string;
      attemptId: string;
      attemptAt: string;
      messageId: number;
    }) => {
      await database.query(
        "insert into work_items (id, kind, customer_id, order_id, revision_request_id, status, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
        [
          input.workId,
          input.kind,
          customerId,
          ORDER_PARENT,
          input.revisionRequestId ?? null,
          input.status,
          input.workAt,
        ],
      );
      await database.query(
        "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'succeeded', $6, $7::jsonb, $8)",
        [
          input.attemptId,
          input.workId,
          customerId,
          ACTOR,
          `archive-${input.workId}`,
          input.messageId,
          JSON.stringify({
            ok: true,
            message_id: input.messageId,
            chat: { id: ACTOR, type: "private" },
            document: { file_id: `archive-${input.workId}` },
          }),
          input.attemptAt,
        ],
      );
    };

    // Funding grants cover both the parent Order's own spends and the Paid
    // Revision's mixed funding.
    await insertGrant("grant-s06-t02-rev-topup", "top_up", 220);
    await insertGrant("grant-s06-t02-rev-gift", "gift_code", 90);
    await insertGrant("grant-s06-t02-rev-referral", "referral_reward", 90);

    // Parent Order: delivered in period 2, funded by direct XTR plus its own
    // Top-Up and promotional Wallet spends.
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, first_delivered_at) values ($1, $2, $3, 'article-writing', 'delivered', 2, $4::jsonb, '{}'::jsonb, $5, $5, $6, $7)",
      [
        ORDER_PARENT,
        customerId,
        DRAFT_PARENT,
        JSON.stringify({
          draft_id: DRAFT_PARENT,
          draft_version: 1,
          service: "article-writing",
          degree: "all",
          option: "standard",
          total: 900,
          delivery_days: 7,
          deposit_amount: 400,
          final_payment_amount: 500,
          catalog_version: 1,
        }),
        ORDER_BASE_AT,
        "2026-07-15T09:00:00.000Z",
        ORDER_DELIVERED_AT,
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3), ($4, $2, 'final_payment', 'settled', 500, $5)",
      [
        "installment-s06-t02-parent-deposit",
        ORDER_PARENT,
        ORDER_DEPOSIT_AT,
        "installment-s06-t02-parent-final",
        ORDER_FINAL_AT,
      ],
    );
    await insertSettlement({
      id: "settlement-s06-t02-parent-deposit",
      draftId: DRAFT_PARENT,
      subject: `deposit:${DRAFT_PARENT}`,
      amount: 300,
      at: ORDER_DEPOSIT_AT,
      chargeId: "charge-s06-t02-parent-deposit",
      orderId: ORDER_PARENT,
    });
    await insertSettlement({
      id: "settlement-s06-t02-parent-final",
      draftId: DRAFT_PARENT,
      subject: `final_payment:${ORDER_PARENT}`,
      amount: 350,
      at: ORDER_FINAL_AT,
      chargeId: "charge-s06-t02-parent-final",
      orderId: ORDER_PARENT,
    });
    await insertSpend({
      id: "spend-s06-t02-parent-topup-deposit",
      grantId: "grant-s06-t02-rev-topup",
      amount: 100,
      at: ORDER_DEPOSIT_AT,
    });
    await insertSpend({
      id: "spend-s06-t02-parent-topup-final",
      grantId: "grant-s06-t02-rev-topup",
      amount: 50,
      at: ORDER_FINAL_AT,
    });
    await insertSpend({
      id: "spend-s06-t02-parent-gift",
      grantId: "grant-s06-t02-rev-gift",
      amount: 60,
      at: ORDER_FINAL_AT,
    });
    await insertSpend({
      id: "spend-s06-t02-parent-referral",
      grantId: "grant-s06-t02-rev-referral",
      amount: 40,
      at: ORDER_FINAL_AT,
    });
    await insertDelivery({
      workId: "work-s06-t02-parent-delivery",
      kind: "delivery",
      status: "completed",
      workAt: ORDER_FINAL_AT,
      attemptId: "attempt-s06-t02-parent-delivery",
      attemptAt: ORDER_DELIVERED_AT,
      messageId: 62_301,
    });

    // Paid Revision: paid in period 1 with mixed direct XTR, Top-Up credit,
    // and promotional Wallet Credit, but delivered in period 2. Its Wallet
    // spends still reference the parent Order and must not inflate it.
    await database.query(
      "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars, reviewed_content_version, payment_status, confirmed_at, due_at) values ($1, $2, 'delivered', 'Please revise chapter three.', 1, $3, 'paid', 250, 1, 'settled', $4, $5)",
      [
        REVISION_MIXED,
        ORDER_PARENT,
        "2026-06-14T09:00:00.000Z",
        REVISION_CONFIRMED_AT,
        "2026-07-15T09:00:00.000Z",
      ],
    );
    await insertSettlement({
      id: "settlement-s06-t02-revision-paid",
      draftId: DRAFT_PARENT,
      subject: `paid_revision:${REVISION_MIXED}`,
      amount: 100,
      at: REVISION_PAID_AT,
      chargeId: "charge-s06-t02-revision-paid",
      orderId: ORDER_PARENT,
    });
    await insertSpend({
      id: "spend-s06-t02-revision-topup",
      grantId: "grant-s06-t02-rev-topup",
      amount: 70,
      at: REVISION_PAID_AT,
      revisionRequestId: REVISION_MIXED,
    });
    await insertSpend({
      id: "spend-s06-t02-revision-gift",
      grantId: "grant-s06-t02-rev-gift",
      amount: 30,
      at: REVISION_PAID_AT,
      revisionRequestId: REVISION_MIXED,
    });
    await insertSpend({
      id: "spend-s06-t02-revision-referral",
      grantId: "grant-s06-t02-rev-referral",
      amount: 50,
      at: REVISION_PAID_AT,
      revisionRequestId: REVISION_MIXED,
    });
    await insertDelivery({
      workId: "work-s06-t02-revision-delivery",
      kind: "revision_delivery",
      revisionRequestId: REVISION_MIXED,
      status: "completed",
      workAt: REVISION_WORK_AT,
      attemptId: "attempt-s06-t02-revision-delivery",
      attemptAt: REVISION_DELIVERED_AT,
      messageId: 62_302,
    });

    const readReport = async (path: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example${path}`, {
          method: "GET",
          headers: { Cookie: commerce.cookie },
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        body: (text ? JSON.parse(text) : {}) as Record<string, any>,
      };
    };

    const period1Sales = await readReport(
      `/managers/reports/sales${periodQuery(PERIOD_1)}`,
    );
    expect(period1Sales.status).toBe(200);
    expect(period1Sales.body).toEqual({
      outcome: "sales_report_read",
      from: PERIOD_1.from,
      to: PERIOD_1.to,
      totals: {
        direct_xtr: 0,
        top_up_credit: 0,
        promotional_credit: 0,
        total: 0,
      },
      sales: [],
      refund_adjustments: [],
    });

    const period2Sales = await readReport(
      `/managers/reports/sales${periodQuery(PERIOD_2)}`,
    );
    expect(period2Sales.status).toBe(200);
    expect(period2Sales.body).toEqual({
      outcome: "sales_report_read",
      from: PERIOD_2.from,
      to: PERIOD_2.to,
      totals: {
        direct_xtr: 750,
        top_up_credit: 220,
        promotional_credit: 180,
        total: 1150,
      },
      sales: [
        {
          id: ORDER_PARENT,
          kind: "order",
          delivered_at: ORDER_DELIVERED_AT,
          direct_xtr: 650,
          top_up_credit: 150,
          promotional_credit: 100,
          total: 900,
        },
        {
          id: REVISION_MIXED,
          kind: "revision_request",
          delivered_at: REVISION_DELIVERED_AT,
          direct_xtr: 100,
          top_up_credit: 70,
          promotional_credit: 80,
          total: 250,
        },
      ],
      refund_adjustments: [],
    });
  } finally {
    await database.close();
  }
}, 30_000);
