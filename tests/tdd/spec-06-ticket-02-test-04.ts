import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-5e8c1f";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-11-02T09:00:00.000Z");
const ACTOR = 566_260_504;
const PHONE = "+989121262604";

const PERIOD_1 = {
  from: "2026-09-01T00:00:00.000Z",
  to: "2026-10-01T00:00:00.000Z",
};
const PERIOD_2 = {
  from: "2026-10-01T00:00:00.000Z",
  to: "2026-11-01T00:00:00.000Z",
};

const PREV_AT = "2026-08-15T09:00:00.000Z";
const GRANT_AT = "2026-08-20T09:00:00.000Z";
const ORDER_BASE_AT = "2026-09-05T09:00:00.000Z";
const ORDER_J_DEP_AT = "2026-09-10T09:00:00.000Z";
const ORDER_J_FINAL_AT = "2026-09-20T09:00:00.000Z";
const ORDER_J_WORK_AT = "2026-09-28T09:00:00.000Z";
const ORDER_J_ATTEMPT_AT = "2026-09-28T09:00:00.000Z";
const ORDER_J_DELIVERED_AT = "2026-10-02T09:00:00.000Z";
const REVISION_PAID_AT = "2026-09-15T09:00:00.000Z";
const REVISION_WORK_AT = "2026-09-29T09:00:00.000Z";
const REVISION_ATTEMPT_AT = "2026-09-29T09:00:00.000Z";
const REVISION_DELIVERED_AT = "2026-10-03T09:00:00.000Z";
const ORDER_K_WORK_AT = "2026-09-26T09:00:00.000Z";
const ORDER_K_ATTEMPT_AT = "2026-09-26T09:00:00.000Z";
const ORDER_L_WORK_AT = "2026-09-27T09:00:00.000Z";
const REVISION_Q_WORK_AT = "2026-09-27T09:00:00.000Z";
const REVISION_Q_ATTEMPT_AT = "2026-09-27T09:00:00.000Z";

const ORDER_J = "order-s06-t02-recovered-delivery";
const DRAFT_J = "draft-s06-t02-recovered-delivery";
const ORDER_K = "order-s06-t02-review-only";
const DRAFT_K = "draft-s06-t02-review-only";
const ORDER_L = "order-s06-t02-queued-only";
const DRAFT_L = "draft-s06-t02-queued-only";
const ORDER_PARENT = "order-s06-t02-revision-parent";
const DRAFT_PARENT = "draft-s06-t02-revision-parent";
const REVISION_LATE = "revision-s06-t02-late-delivered";
const REVISION_Q = "revision-s06-t02-review-only";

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

test("Manager sales report attributes delivered Orders and paid Revision Requests to their recorded delivery period rather than the period their delivery attempt was created in", async () => {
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
            "Idempotency-Key": "602604:verify-contact",
          },
          body: JSON.stringify({
            update_id: 602_604,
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
      createdAt?: string;
    }) => {
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, first_delivered_at) values ($1, $2, $3, 'article-writing', $4, 2, $5::jsonb, '{}'::jsonb, $6, $7, $8, $9)",
        [
          input.id,
          customerId,
          input.draftId,
          input.status,
          JSON.stringify(
            quoteFor(input.draftId, input.total, input.deposit, input.final),
          ),
          input.createdAt ?? ORDER_BASE_AT,
          input.createdAt ?? ORDER_BASE_AT,
          "2026-10-20T08:00:00.000Z",
          input.deliveredAt,
        ],
      );
    };

    const insertInstalments = async (
      orderId: string,
      deposit: number,
      final: number,
      at: string,
    ) => {
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4), ($5, $2, 'final_payment', 'settled', $6, $4)",
        [
          `${orderId}-deposit`,
          orderId,
          deposit,
          at,
          `${orderId}-final`,
          final,
        ],
      );
    };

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
      orderId: string;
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
            input.orderId,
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
          input.orderId,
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
      orderId: string;
      revisionRequestId?: string;
      workStatus: string;
      workAt: string;
      attemptId?: string;
      attemptStatus?: string;
      attemptAt?: string;
      messageId?: number;
    }) => {
      await database.query(
        "insert into work_items (id, kind, customer_id, order_id, revision_request_id, status, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
        [
          input.workId,
          input.kind,
          customerId,
          input.orderId,
          input.revisionRequestId ?? null,
          input.workStatus,
          input.workAt,
        ],
      );
      if (input.attemptId) {
        await database.query(
          "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)",
          [
            input.attemptId,
            input.workId,
            customerId,
            ACTOR,
            `archive-${input.workId}`,
            input.attemptStatus ?? "succeeded",
            input.messageId ?? null,
            JSON.stringify(
              input.attemptStatus === "succeeded"
                ? {
                    ok: true,
                    message_id: input.messageId,
                    chat: { id: ACTOR, type: "private" },
                    document: { file_id: `archive-${input.workId}` },
                  }
                : { reason: "awaiting_evidence" },
            ),
            input.attemptAt ?? input.workAt,
          ],
        );
      }
    };

    await insertGrant("grant-s06-t02-late-topup", "top_up", 500);
    await insertGrant("grant-s06-t02-late-gift", "gift_code", 400);

    // Order J: delivery attempt created in period 1, recovered and recorded
    // as successfully delivered in period 2 through first_delivered_at.
    await insertOrder({
      id: ORDER_J,
      draftId: DRAFT_J,
      status: "delivered",
      total: 600,
      deposit: 350,
      final: 250,
      deliveredAt: ORDER_J_DELIVERED_AT,
    });
    await insertInstalments(ORDER_J, 350, 250, ORDER_J_DEP_AT);
    await insertSettlement({
      id: "settlement-s06-t02-j-deposit",
      draftId: DRAFT_J,
      subject: `deposit:${DRAFT_J}`,
      amount: 250,
      at: ORDER_J_DEP_AT,
      chargeId: "charge-s06-t02-j-deposit",
      orderId: ORDER_J,
    });
    await insertSettlement({
      id: "settlement-s06-t02-j-final",
      draftId: DRAFT_J,
      subject: `final_payment:${ORDER_J}`,
      amount: 200,
      at: ORDER_J_FINAL_AT,
      chargeId: "charge-s06-t02-j-final",
      orderId: ORDER_J,
    });
    await insertSpend({
      id: "spend-s06-t02-j-topup",
      orderId: ORDER_J,
      grantId: "grant-s06-t02-late-topup",
      amount: 100,
      at: ORDER_J_DEP_AT,
    });
    await insertSpend({
      id: "spend-s06-t02-j-gift",
      orderId: ORDER_J,
      grantId: "grant-s06-t02-late-gift",
      amount: 50,
      at: ORDER_J_FINAL_AT,
    });
    await insertDelivery({
      workId: "work-s06-t02-j-delivery",
      kind: "delivery",
      orderId: ORDER_J,
      workStatus: "completed",
      workAt: ORDER_J_WORK_AT,
      attemptId: "attempt-s06-t02-j-delivery",
      attemptStatus: "succeeded",
      attemptAt: ORDER_J_ATTEMPT_AT,
      messageId: 62_401,
    });

    // Parent Order delivered before the report periods; its paid Revision
    // Request has an attempt created in period 1 and recorded delivered in
    // period 2.
    await insertOrder({
      id: ORDER_PARENT,
      draftId: DRAFT_PARENT,
      status: "delivered",
      total: 500,
      deposit: 250,
      final: 250,
      deliveredAt: PREV_AT,
      createdAt: PREV_AT,
    });
    await database.query(
      "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars, reviewed_content_version, payment_status, confirmed_at, due_at, delivered_at) values ($1, $2, 'delivered', 'Please revise chapter four.', 1, $3, 'paid', 275, 1, 'settled', $4, $5, $6)",
      [
        REVISION_LATE,
        ORDER_PARENT,
        "2026-09-08T09:00:00.000Z",
        "2026-09-09T09:00:00.000Z",
        "2026-10-20T09:00:00.000Z",
        REVISION_DELIVERED_AT,
      ],
    );
    await insertSettlement({
      id: "settlement-s06-t02-revision-late-paid",
      draftId: DRAFT_PARENT,
      subject: `paid_revision:${REVISION_LATE}`,
      amount: 175,
      at: REVISION_PAID_AT,
      chargeId: "charge-s06-t02-revision-late-paid",
      orderId: ORDER_PARENT,
    });
    await insertSpend({
      id: "spend-s06-t02-revision-late-topup",
      orderId: ORDER_PARENT,
      grantId: "grant-s06-t02-late-topup",
      amount: 60,
      at: REVISION_PAID_AT,
      revisionRequestId: REVISION_LATE,
    });
    await insertSpend({
      id: "spend-s06-t02-revision-late-gift",
      orderId: ORDER_PARENT,
      grantId: "grant-s06-t02-late-gift",
      amount: 40,
      at: REVISION_PAID_AT,
      revisionRequestId: REVISION_LATE,
    });
    await insertDelivery({
      workId: "work-s06-t02-revision-late-delivery",
      kind: "revision_delivery",
      orderId: ORDER_PARENT,
      revisionRequestId: REVISION_LATE,
      workStatus: "completed",
      workAt: REVISION_WORK_AT,
      attemptId: "attempt-s06-t02-revision-late-delivery",
      attemptStatus: "succeeded",
      attemptAt: REVISION_ATTEMPT_AT,
      messageId: 62_402,
    });

    // Order K: paid and attempted in period 1, but delivery remains in
    // review and no recorded delivery time exists.
    await insertOrder({
      id: ORDER_K,
      draftId: DRAFT_K,
      status: "awaiting_delivery",
      total: 300,
      deposit: 150,
      final: 150,
      deliveredAt: null,
    });
    await insertInstalments(ORDER_K, 150, 150, ORDER_K_WORK_AT);
    await insertSettlement({
      id: "settlement-s06-t02-k-deposit",
      draftId: DRAFT_K,
      subject: `deposit:${DRAFT_K}`,
      amount: 150,
      at: ORDER_K_WORK_AT,
      chargeId: "charge-s06-t02-k-deposit",
      orderId: ORDER_K,
    });
    await insertSettlement({
      id: "settlement-s06-t02-k-final",
      draftId: DRAFT_K,
      subject: `final_payment:${ORDER_K}`,
      amount: 150,
      at: ORDER_K_WORK_AT,
      chargeId: "charge-s06-t02-k-final",
      orderId: ORDER_K,
    });
    await insertDelivery({
      workId: "work-s06-t02-k-delivery",
      kind: "delivery",
      orderId: ORDER_K,
      workStatus: "review",
      workAt: ORDER_K_WORK_AT,
      attemptId: "attempt-s06-t02-k-delivery",
      attemptStatus: "review",
      attemptAt: ORDER_K_ATTEMPT_AT,
    });

    // Order L: paid but delivery work is still queued with no attempt.
    await insertOrder({
      id: ORDER_L,
      draftId: DRAFT_L,
      status: "awaiting_delivery",
      total: 200,
      deposit: 100,
      final: 100,
      deliveredAt: null,
    });
    await insertInstalments(ORDER_L, 100, 100, ORDER_L_WORK_AT);
    await insertSettlement({
      id: "settlement-s06-t02-l-deposit",
      draftId: DRAFT_L,
      subject: `deposit:${DRAFT_L}`,
      amount: 100,
      at: ORDER_L_WORK_AT,
      chargeId: "charge-s06-t02-l-deposit",
      orderId: ORDER_L,
    });
    await insertSettlement({
      id: "settlement-s06-t02-l-final",
      draftId: DRAFT_L,
      subject: `final_payment:${ORDER_L}`,
      amount: 100,
      at: ORDER_L_WORK_AT,
      chargeId: "charge-s06-t02-l-final",
      orderId: ORDER_L,
    });
    await insertDelivery({
      workId: "work-s06-t02-l-delivery",
      kind: "delivery",
      orderId: ORDER_L,
      workStatus: "pending",
      workAt: ORDER_L_WORK_AT,
    });

    // Revision Q: paid in period 1, but its delivery attempt remains in
    // review and no recorded delivery time exists.
    await database.query(
      "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars, reviewed_content_version, payment_status, confirmed_at, due_at, delivered_at) values ($1, $2, 'confirmed', 'Please revise the abstract.', 1, $3, 'paid', 120, 1, 'settled', $4, $5, null)",
      [
        REVISION_Q,
        ORDER_PARENT,
        "2026-09-10T09:00:00.000Z",
        "2026-09-11T09:00:00.000Z",
        "2026-10-20T09:00:00.000Z",
      ],
    );
    await insertSettlement({
      id: "settlement-s06-t02-revision-q-paid",
      draftId: DRAFT_PARENT,
      subject: `paid_revision:${REVISION_Q}`,
      amount: 120,
      at: REVISION_Q_WORK_AT,
      chargeId: "charge-s06-t02-revision-q-paid",
      orderId: ORDER_PARENT,
    });
    await insertDelivery({
      workId: "work-s06-t02-revision-q-delivery",
      kind: "revision_delivery",
      orderId: ORDER_PARENT,
      revisionRequestId: REVISION_Q,
      workStatus: "review",
      workAt: REVISION_Q_WORK_AT,
      attemptId: "attempt-s06-t02-revision-q-delivery",
      attemptStatus: "review",
      attemptAt: REVISION_Q_ATTEMPT_AT,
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
        direct_xtr: 625,
        top_up_credit: 160,
        promotional_credit: 90,
        total: 875,
      },
      sales: [
        {
          id: ORDER_J,
          kind: "order",
          delivered_at: ORDER_J_DELIVERED_AT,
          direct_xtr: 450,
          top_up_credit: 100,
          promotional_credit: 50,
          total: 600,
        },
        {
          id: REVISION_LATE,
          kind: "revision_request",
          delivered_at: REVISION_DELIVERED_AT,
          direct_xtr: 175,
          top_up_credit: 60,
          promotional_credit: 40,
          total: 275,
        },
      ],
      refund_adjustments: [],
    });
  } finally {
    await database.close();
  }
}, 30_000);
