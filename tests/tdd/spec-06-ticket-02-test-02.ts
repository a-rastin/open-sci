import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-8c4b2d";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-06-02T09:00:00.000Z");
const ACTOR = 566_260_302;
const PHONE = "+989121262602";

const PERIOD_1 = {
  from: "2026-04-01T00:00:00.000Z",
  to: "2026-05-01T00:00:00.000Z",
};
const PERIOD_2 = {
  from: "2026-05-01T00:00:00.000Z",
  to: "2026-06-01T00:00:00.000Z",
};

const ORDER_BASE_CREATED_AT = "2026-04-01T00:00:00.000Z";
const TOPUP_ATTEMPT_AT = "2026-04-30T23:55:00.000Z";
const TOPUP_PAID_AT = "2026-05-01T00:05:00.000Z";
const ORDER_P_DEP_ATTEMPT_AT = "2026-04-30T23:45:00.000Z";
const ORDER_P_DEP_PAID_AT = "2026-05-01T00:10:00.000Z";
const ORDER_P_FINAL_ATTEMPT_AT = "2026-04-30T23:50:00.000Z";
const ORDER_P_FINAL_PAID_AT = "2026-05-01T00:20:00.000Z";
const ORDER_P_DELIVERED_AT = "2026-05-01T01:00:00.000Z";
const ORDER_X_ATTEMPT_AT = "2026-04-10T10:00:00.000Z";
const ORDER_X_DELIVERED_AT = "2026-04-12T10:00:00.000Z";
const ORDER_Y_ATTEMPT_AT = "2026-04-14T10:00:00.000Z";
const ORDER_Y_DELIVERED_AT = "2026-04-16T10:00:00.000Z";

const ORDER_P = "order-s06-t02-time-p";
const DRAFT_P = "draft-s06-t02-time-p";
const ORDER_X = "order-s06-t02-no-evidence";
const DRAFT_X = "draft-s06-t02-no-evidence";
const ORDER_Y = "order-s06-t02-unconfirmed-event";
const DRAFT_Y = "draft-s06-t02-unconfirmed-event";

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

test("Manager period reports attribute confirmed XTR receipts to successful payment transaction time and exclude settled attempts without confirmed payment evidence from receipts and delivered sales", async () => {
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
            "Idempotency-Key": "602602:verify-contact",
          },
          body: JSON.stringify({
            update_id: 602_602,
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

    const quoteFor = (
      draftId: string,
      total: number,
      deposit: number,
      final: number,
    ) => ({
      draft_id: draftId,
      draft_version: 1,
      service: "article-writing",
      degree: "all",
      option: "standard",
      total,
      delivery_days: 7,
      deposit_amount: deposit,
      final_payment_amount: final,
      catalog_version: 1,
    });

    const insertOrder = async (input: {
      id: string;
      draftId: string;
      status: string;
      total: number;
      deposit: number;
      final: number;
      deliveredAt: string | null;
    }) => {
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, first_delivered_at) values ($1, $2, $3, 'article-writing', $4, 2, $5::jsonb, '{}'::jsonb, $6, $7, $8, $9)",
        [
          input.id,
          customerId,
          input.draftId,
          input.status,
          JSON.stringify(
            quoteFor(
              input.draftId,
              input.total,
              input.deposit,
              input.final,
            ),
          ),
          ORDER_BASE_CREATED_AT,
          ORDER_BASE_CREATED_AT,
          "2026-05-20T08:00:00.000Z",
          input.deliveredAt,
        ],
      );
    };

    const insertInstalments = async (
      orderId: string,
      deposit: number,
      final: number,
      at: string,
      settled = true,
    ) => {
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', $3, $4, $5), ($6, $7, 'final_payment', $3, $8, $5)",
        [
          `${orderId}-deposit`,
          orderId,
          settled ? "settled" : "outstanding",
          deposit,
          at,
          `${orderId}-final`,
          orderId,
          final,
        ],
      );
    };

    const insertSettlement = async (input: {
      id: string;
      draftId: string;
      subject: string;
      amount: number;
      status: string;
      at: string;
      orderId?: string | null;
      chargeId?: string;
      paymentAt?: string;
      paymentOutcome?: string;
      paymentKind?: string;
    }) => {
      await database.query(
        "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', $6, $7, $8, $9::jsonb, $10)",
        [
          input.id,
          customerId,
          input.draftId,
          input.subject,
          ACTOR,
          input.amount,
          `payload-${input.id}`,
          input.status,
          JSON.stringify({
            prices: [{ label: input.subject, amount: input.amount }],
          }),
          input.at,
        ],
      );
      if (input.chargeId) {
        await database.query(
          "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7)",
          [
            input.chargeId,
            input.paymentKind ?? "successful_payment",
            input.paymentOutcome ?? "settled",
            input.orderId ?? null,
            ACTOR,
            JSON.stringify({ attempt_id: input.id }),
            input.paymentAt ?? input.at,
          ],
        );
      }
    };

    const insertDelivery = async (input: {
      workId: string;
      orderId: string;
      workAt: string;
      deliveredAt: string;
      messageId: number;
    }) => {
      await database.query(
        "insert into work_items (id, kind, customer_id, order_id, revision_request_id, status, created_at) values ($1, 'delivery', $2, $3, null, 'completed', $4)",
        [input.workId, customerId, input.orderId, input.workAt],
      );
      await database.query(
        "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'succeeded', $6, $7::jsonb, $8)",
        [
          `attempt-${input.workId}`,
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
          input.deliveredAt,
        ],
      );
    };

    // Top-Up: attempt created in period 1, confirmed successful payment in
    // period 2. The receipt belongs to period 2.
    await insertSettlement({
      id: "settlement-s06-t02-time-topup",
      draftId: "draft-s06-t02-time-topup",
      subject: "topup:settlement-s06-t02-time-topup",
      amount: 420,
      status: "settled",
      at: TOPUP_ATTEMPT_AT,
      chargeId: "charge-s06-t02-time-topup",
      paymentAt: TOPUP_PAID_AT,
    });

    // Order P: direct XTR Deposit and Final Payment attempts created in
    // period 1, confirmed successful payments in period 2, delivered in
    // period 2. Quote amounts differ from recorded ledger amounts.
    await insertOrder({
      id: ORDER_P,
      draftId: DRAFT_P,
      status: "delivered",
      total: 800,
      deposit: 450,
      final: 350,
      deliveredAt: ORDER_P_DELIVERED_AT,
    });
    await insertInstalments(ORDER_P, 170, 130, ORDER_P_DEP_ATTEMPT_AT);
    await insertSettlement({
      id: "settlement-s06-t02-time-p-deposit",
      draftId: DRAFT_P,
      subject: `deposit:${DRAFT_P}`,
      amount: 170,
      status: "settled",
      at: ORDER_P_DEP_ATTEMPT_AT,
      orderId: ORDER_P,
      chargeId: "charge-s06-t02-time-p-deposit",
      paymentAt: ORDER_P_DEP_PAID_AT,
    });
    await insertSettlement({
      id: "settlement-s06-t02-time-p-final",
      draftId: DRAFT_P,
      subject: `final_payment:${ORDER_P}`,
      amount: 130,
      status: "settled",
      at: ORDER_P_FINAL_ATTEMPT_AT,
      orderId: ORDER_P,
      chargeId: "charge-s06-t02-time-p-final",
      paymentAt: ORDER_P_FINAL_PAID_AT,
    });
    await insertDelivery({
      workId: "work-s06-t02-time-p-delivery",
      orderId: ORDER_P,
      workAt: ORDER_P_FINAL_ATTEMPT_AT,
      deliveredAt: ORDER_P_DELIVERED_AT,
      messageId: 62_101,
    });

    // Order X: attempts are marked settled, but no successful-payment event
    // confirms either charge.
    await insertOrder({
      id: ORDER_X,
      draftId: DRAFT_X,
      status: "delivered",
      total: 600,
      deposit: 300,
      final: 300,
      deliveredAt: ORDER_X_DELIVERED_AT,
    });
    await insertInstalments(ORDER_X, 180, 120, ORDER_X_ATTEMPT_AT);
    await insertSettlement({
      id: "settlement-s06-t02-time-x-deposit",
      draftId: DRAFT_X,
      subject: `deposit:${DRAFT_X}`,
      amount: 180,
      status: "settled",
      at: ORDER_X_ATTEMPT_AT,
      orderId: ORDER_X,
    });
    await insertSettlement({
      id: "settlement-s06-t02-time-x-final",
      draftId: DRAFT_X,
      subject: `final_payment:${ORDER_X}`,
      amount: 120,
      status: "settled",
      at: ORDER_X_ATTEMPT_AT,
      orderId: ORDER_X,
    });
    await insertDelivery({
      workId: "work-s06-t02-time-x-delivery",
      orderId: ORDER_X,
      workAt: ORDER_X_ATTEMPT_AT,
      deliveredAt: ORDER_X_DELIVERED_AT,
      messageId: 62_102,
    });

    // Order Y: attempts are marked settled, but payment events are only in
    // review and not confirmed settled.
    await insertOrder({
      id: ORDER_Y,
      draftId: DRAFT_Y,
      status: "delivered",
      total: 300,
      deposit: 150,
      final: 150,
      deliveredAt: ORDER_Y_DELIVERED_AT,
    });
    await insertInstalments(ORDER_Y, 90, 60, ORDER_Y_ATTEMPT_AT);
    await insertSettlement({
      id: "settlement-s06-t02-time-y-deposit",
      draftId: DRAFT_Y,
      subject: `deposit:${DRAFT_Y}`,
      amount: 90,
      status: "settled",
      at: ORDER_Y_ATTEMPT_AT,
      orderId: ORDER_Y,
      chargeId: "charge-s06-t02-time-y-deposit",
      paymentAt: ORDER_Y_ATTEMPT_AT,
      paymentOutcome: "review_recorded",
    });
    await insertSettlement({
      id: "settlement-s06-t02-time-y-final",
      draftId: DRAFT_Y,
      subject: `final_payment:${ORDER_Y}`,
      amount: 60,
      status: "settled",
      at: ORDER_Y_ATTEMPT_AT,
      orderId: ORDER_Y,
      chargeId: "charge-s06-t02-time-y-final",
      paymentAt: ORDER_Y_ATTEMPT_AT,
      paymentOutcome: "review_recorded",
    });
    await insertDelivery({
      workId: "work-s06-t02-time-y-delivery",
      orderId: ORDER_Y,
      workAt: ORDER_Y_ATTEMPT_AT,
      deliveredAt: ORDER_Y_DELIVERED_AT,
      messageId: 62_103,
    });

    const readReport = async (path: string, session: Session | null) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example${path}`, {
          method: "GET",
          headers: session ? { Cookie: session.cookie } : {},
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        body: (text ? JSON.parse(text) : {}) as Record<string, any>,
      };
    };

    const period1Receipts = await readReport(
      `/managers/reports/xtr-receipts${periodQuery(PERIOD_1)}`,
      commerce,
    );
    expect(period1Receipts.status).toBe(200);
    expect(period1Receipts.body).toEqual({
      outcome: "xtr_receipts_report_read",
      from: PERIOD_1.from,
      to: PERIOD_1.to,
      direct_xtr: { receipts: 0, confirmed_refunds: 0, net: 0 },
      top_ups: { receipts: 0, confirmed_refunds: 0, net: 0 },
      refund_adjustments: [],
    });

    const period2Receipts = await readReport(
      `/managers/reports/xtr-receipts${periodQuery(PERIOD_2)}`,
      commerce,
    );
    expect(period2Receipts.status).toBe(200);
    expect(period2Receipts.body).toEqual({
      outcome: "xtr_receipts_report_read",
      from: PERIOD_2.from,
      to: PERIOD_2.to,
      direct_xtr: { receipts: 300, confirmed_refunds: 0, net: 300 },
      top_ups: { receipts: 420, confirmed_refunds: 0, net: 420 },
      refund_adjustments: [],
    });

    const period1Sales = await readReport(
      `/managers/reports/sales${periodQuery(PERIOD_1)}`,
      commerce,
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
      commerce,
    );
    expect(period2Sales.status).toBe(200);
    expect(period2Sales.body).toEqual({
      outcome: "sales_report_read",
      from: PERIOD_2.from,
      to: PERIOD_2.to,
      totals: {
        direct_xtr: 300,
        top_up_credit: 0,
        promotional_credit: 0,
        total: 300,
      },
      sales: [
        {
          id: ORDER_P,
          kind: "order",
          delivered_at: ORDER_P_DELIVERED_AT,
          direct_xtr: 300,
          top_up_credit: 0,
          promotional_credit: 0,
          total: 300,
        },
      ],
      refund_adjustments: [],
    });
  } finally {
    await database.close();
  }
}, 30_000);
