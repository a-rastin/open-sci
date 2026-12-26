import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-02T09:00:00.000Z");
const ACTOR = 566_260_201;
const PHONE = "+989121262601";

const PERIOD_1 = {
  from: "2026-01-01T00:00:00.000Z",
  to: "2026-02-01T00:00:00.000Z",
};
const PERIOD_2 = {
  from: "2026-02-01T00:00:00.000Z",
  to: "2026-03-01T00:00:00.000Z",
};

const DEC_15 = "2025-12-15T10:00:00.000Z";
const DEC_20 = "2025-12-20T10:00:00.000Z";
const JAN_01 = "2026-01-01T08:00:00.000Z";
const JAN_05 = "2026-01-05T09:00:00.000Z";
const JAN_06 = "2026-01-06T09:00:00.000Z";
const A_DEP_AT = "2026-01-09T09:00:00.000Z";
const A_FINAL_AT = "2026-01-09T12:00:00.000Z";
const A_DELIVERED_AT = "2026-01-10T09:00:00.000Z";
const B_SPEND_AT = "2026-01-11T09:00:00.000Z";
const B_DELIVERED_AT = "2026-01-12T09:00:00.000Z";
const E_DEP_AT = "2026-01-13T09:00:00.000Z";
const E_FINAL_AT = "2026-01-14T09:00:00.000Z";
const E_DELIVERED_AT = "2026-01-15T09:00:00.000Z";
const R_SUBMITTED_AT = "2026-01-16T09:00:00.000Z";
const R_PAID_AT = "2026-01-17T09:00:00.000Z";
const R_CONFIRMED_AT = "2026-01-17T12:00:00.000Z";
const R_WORK_AT = "2026-01-18T09:00:00.000Z";
const A_FAILED_REFUND_AT = "2026-01-18T15:00:00.000Z";
const R_DELIVERED_AT = "2026-01-20T09:00:00.000Z";
const H_DEP_AT = "2026-01-21T09:00:00.000Z";
const H_FINAL_AT = "2026-01-21T12:00:00.000Z";
const H_ATTEMPT_AT = "2026-01-22T09:00:00.000Z";
const I_DEP_AT = "2026-01-24T09:00:00.000Z";
const I_FINAL_AT = "2026-01-24T12:00:00.000Z";
const I_WORK_AT = "2026-01-24T13:00:00.000Z";
const G_ATTEMPT_AT = "2026-01-25T09:00:00.000Z";
const G_DELIVERED_AT = "2026-01-26T09:00:00.000Z";
const E_REFUND_AT = "2026-02-05T10:00:00.000Z";
const TOPUP_REFUND_AT = "2026-02-08T10:00:00.000Z";
const WALLET_REFUND_AT = "2026-02-10T10:00:00.000Z";

const ORDER_A = "order-s06-t02-mixed";
const DRAFT_A = "draft-s06-t02-mixed";
const ORDER_B = "order-s06-t02-wallet";
const DRAFT_B = "draft-s06-t02-wallet";
const ORDER_C = "order-s06-t02-revision-parent";
const DRAFT_C = "draft-s06-t02-revision-parent";
const ORDER_E = "order-s06-t02-later-refund";
const DRAFT_E = "draft-s06-t02-later-refund";
const ORDER_G = "order-s06-t02-invoice-only";
const DRAFT_G = "draft-s06-t02-invoice-only";
const ORDER_H = "order-s06-t02-ambiguous-delivery";
const DRAFT_H = "draft-s06-t02-ambiguous-delivery";
const ORDER_I = "order-s06-t02-queued-delivery";
const DRAFT_I = "draft-s06-t02-queued-delivery";
const REVISION_R = "revision-s06-t02-delivered";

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

test("Manager period reports reconcile net direct Telegram Stars receipts with Top-Ups separate and report delivered Order and Revision Request sales by funding source with refund adjustments at their actual time", async () => {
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
            "Idempotency-Key": "602601:verify-contact",
          },
          body: JSON.stringify({
            update_id: 602_601,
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
      version?: number;
    }) => {
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, first_delivered_at) values ($1, $2, $3, 'article-writing', $4, $5, $6::jsonb, '{}'::jsonb, $7, $8, $9, $10)",
        [
          input.id,
          customerId,
          input.draftId,
          input.status,
          input.version ?? 2,
          JSON.stringify(
            quoteFor(
              input.draftId,
              input.total,
              input.deposit,
              input.final,
            ),
          ),
          input.deliveredAt ? JAN_01 : JAN_01,
          JAN_01,
          "2026-01-20T08:00:00.000Z",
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

    const insertGrant = async (
      id: string,
      source: string,
      amount: number,
      at: string,
    ) => {
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, $3, $4, $5)",
        [id, customerId, source, amount, at],
      );
    };

    const insertSpend = async (
      id: string,
      orderId: string,
      grantId: string,
      amount: number,
      at: string,
    ) => {
      await database.query(
        "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
        [id, customerId, orderId, grantId, amount, at],
      );
    };

    const insertSettlement = async (input: {
      id: string;
      draftId: string;
      subject: string;
      amount: number;
      status: string;
      at: string;
      chargeId?: string;
      orderId?: string | null;
      invoiceAmount?: number;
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
            prices: [
              { label: input.subject, amount: input.invoiceAmount ?? input.amount },
            ],
          }),
          input.at,
        ],
      );
      if (input.chargeId) {
        await database.query(
          "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
          [
            input.chargeId,
            input.orderId ?? null,
            ACTOR,
            JSON.stringify({ attempt_id: input.id }),
            input.at,
          ],
        );
      }
    };

    const insertRefund = async (input: {
      requestId: string;
      orderId: string | null;
      requestStatus: string;
      at: string;
      attemptId?: string;
      chargeId?: string;
      amount?: number;
      attemptStatus?: string;
    }) => {
      await database.query(
        "insert into refund_requests (id, order_id, status, created_at) values ($1, $2, $3, $4)",
        [input.requestId, input.orderId, input.requestStatus, input.at],
      );
      if (input.attemptId && input.chargeId && input.amount) {
        await database.query(
          "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence, created_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)",
          [
            input.attemptId,
            input.requestId,
            input.chargeId,
            ACTOR,
            input.amount,
            input.attemptStatus ?? input.requestStatus,
            JSON.stringify(
              input.attemptStatus === "confirmed"
                ? { ok: true }
                : { ok: false, reason: "not_confirmed" },
            ),
            input.at,
          ],
        );
      }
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

    // Wallet funding provenance: two Top-Up purchases (one later refunded),
    // Gift Code and Referral Reward promotional grants, and a later
    // compensating Wallet refund of part of Order A.
    await insertGrant("grant-s06-t02-topup1", "top_up", 400, JAN_05);
    await insertGrant("grant-s06-t02-topup2", "top_up", 300, JAN_06);
    await insertGrant("grant-s06-t02-gift-a", "gift_code", 150, DEC_20);
    await insertGrant("grant-s06-t02-gift-b", "gift_code", 200, DEC_20);
    await insertGrant("grant-s06-t02-referral-b", "referral_reward", 200, DEC_20);
    await insertGrant(
      "grant-s06-t02-refund-a-topup",
      "top_up",
      100,
      WALLET_REFUND_AT,
    );
    await insertGrant(
      "grant-s06-t02-refund-a-gift",
      "gift_code",
      75,
      WALLET_REFUND_AT,
    );

    // Top-Up XTR receipts are actual Stars movements but are reported
    // separately from direct sales receipts.
    await insertSettlement({
      id: "settlement-s06-t02-topup1",
      draftId: "draft-s06-t02-topup1",
      subject: "topup:settlement-s06-t02-topup1",
      amount: 400,
      status: "settled",
      at: JAN_05,
      chargeId: "charge-s06-t02-topup1",
    });
    await insertSettlement({
      id: "settlement-s06-t02-topup2",
      draftId: "draft-s06-t02-topup2",
      subject: "topup:settlement-s06-t02-topup2",
      amount: 300,
      status: "settled",
      at: JAN_06,
      chargeId: "charge-s06-t02-topup2",
    });

    // Order A: mixed funding delivered in period 1.
    await insertOrder({
      id: ORDER_A,
      draftId: DRAFT_A,
      status: "delivered",
      total: 1000,
      deposit: 500,
      final: 500,
      deliveredAt: A_DELIVERED_AT,
    });
    await insertInstalments(ORDER_A, 500, 500, A_DEP_AT);
    await insertSettlement({
      id: "settlement-s06-t02-a-deposit",
      draftId: DRAFT_A,
      subject: `deposit:${DRAFT_A}`,
      amount: 350,
      status: "settled",
      at: A_DEP_AT,
      chargeId: "charge-s06-t02-a-deposit",
      orderId: ORDER_A,
      invoiceAmount: 999,
    });
    await insertSettlement({
      id: "settlement-s06-t02-a-final",
      draftId: DRAFT_A,
      subject: `final_payment:${ORDER_A}`,
      amount: 250,
      status: "settled",
      at: A_FINAL_AT,
      chargeId: "charge-s06-t02-a-final",
      orderId: ORDER_A,
      invoiceAmount: 999,
    });
    await insertSpend(
      "spend-s06-t02-a-topup-dep",
      ORDER_A,
      "grant-s06-t02-topup1",
      150,
      A_DEP_AT,
    );
    await insertSpend(
      "spend-s06-t02-a-topup-final",
      ORDER_A,
      "grant-s06-t02-topup1",
      100,
      A_FINAL_AT,
    );
    await insertSpend(
      "spend-s06-t02-a-gift",
      ORDER_A,
      "grant-s06-t02-gift-a",
      150,
      A_FINAL_AT,
    );
    await insertDelivery({
      workId: "work-s06-t02-a-delivery",
      kind: "delivery",
      orderId: ORDER_A,
      workStatus: "completed",
      workAt: A_DEP_AT,
      attemptId: "attempt-s06-t02-a-delivery",
      attemptStatus: "succeeded",
      attemptAt: A_DELIVERED_AT,
      messageId: 62_001,
    });

    // Order B: Wallet-funded (promotional) delivered sale with no XTR charge.
    await insertOrder({
      id: ORDER_B,
      draftId: DRAFT_B,
      status: "delivered",
      total: 400,
      deposit: 200,
      final: 200,
      deliveredAt: B_DELIVERED_AT,
    });
    await insertInstalments(ORDER_B, 200, 200, B_SPEND_AT);
    await insertSpend(
      "spend-s06-t02-b-gift",
      ORDER_B,
      "grant-s06-t02-gift-b",
      200,
      B_SPEND_AT,
    );
    await insertSpend(
      "spend-s06-t02-b-referral",
      ORDER_B,
      "grant-s06-t02-referral-b",
      200,
      B_SPEND_AT,
    );
    await insertDelivery({
      workId: "work-s06-t02-b-delivery",
      kind: "delivery",
      orderId: ORDER_B,
      workStatus: "completed",
      workAt: B_SPEND_AT,
      attemptId: "attempt-s06-t02-b-delivery",
      attemptStatus: "succeeded",
      attemptAt: B_DELIVERED_AT,
      messageId: 62_002,
    });

    // Order E: direct XTR delivered sale whose quote differs from the ledger;
    // a confirmed refund arrives in period 2.
    await insertOrder({
      id: ORDER_E,
      draftId: DRAFT_E,
      status: "delivered",
      total: 777,
      deposit: 388,
      final: 389,
      deliveredAt: E_DELIVERED_AT,
    });
    await insertInstalments(ORDER_E, 250, 250, E_DEP_AT);
    await insertSettlement({
      id: "settlement-s06-t02-e-deposit",
      draftId: DRAFT_E,
      subject: `deposit:${DRAFT_E}`,
      amount: 250,
      status: "settled",
      at: E_DEP_AT,
      chargeId: "charge-s06-t02-e-deposit",
      orderId: ORDER_E,
    });
    await insertSettlement({
      id: "settlement-s06-t02-e-final",
      draftId: DRAFT_E,
      subject: `final_payment:${ORDER_E}`,
      amount: 250,
      status: "settled",
      at: E_FINAL_AT,
      chargeId: "charge-s06-t02-e-final",
      orderId: ORDER_E,
    });
    await insertDelivery({
      workId: "work-s06-t02-e-delivery",
      kind: "delivery",
      orderId: ORDER_E,
      workStatus: "completed",
      workAt: E_FINAL_AT,
      attemptId: "attempt-s06-t02-e-delivery",
      attemptStatus: "succeeded",
      attemptAt: E_DELIVERED_AT,
      messageId: 62_003,
    });

    // Order C was delivered before the report period; its paid Revision
    // Request is delivered in period 1 and is reported by its own delivery
    // evidence.
    await insertOrder({
      id: ORDER_C,
      draftId: DRAFT_C,
      status: "delivered",
      total: 800,
      deposit: 400,
      final: 400,
      deliveredAt: DEC_15,
    });
    await database.query(
      "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars, reviewed_content_version, payment_status, confirmed_at, due_at) values ($1, $2, 'delivered', $3, 1, $4, 'paid', 350, 1, 'settled', $5, $6)",
      [
        REVISION_R,
        ORDER_C,
        "Please revise chapter two.",
        R_SUBMITTED_AT,
        R_CONFIRMED_AT,
        "2026-01-21T12:00:00.000Z",
      ],
    );
    await insertSettlement({
      id: "settlement-s06-t02-r-paid",
      draftId: DRAFT_C,
      subject: `paid_revision:${REVISION_R}`,
      amount: 350,
      status: "settled",
      at: R_PAID_AT,
      chargeId: "charge-s06-t02-r-paid",
      orderId: ORDER_C,
    });
    await insertDelivery({
      workId: "work-s06-t02-r-delivery",
      kind: "revision_delivery",
      orderId: ORDER_C,
      revisionRequestId: REVISION_R,
      workStatus: "completed",
      workAt: R_WORK_AT,
      attemptId: "attempt-s06-t02-r-delivery",
      attemptStatus: "succeeded",
      attemptAt: R_DELIVERED_AT,
      messageId: 62_004,
    });

    // A failed refund attempt in period 1 must not reduce period 1 receipts.
    await insertRefund({
      requestId: "refund-s06-t02-a-failed",
      orderId: ORDER_A,
      requestStatus: "failed",
      at: A_FAILED_REFUND_AT,
      attemptId: "refund-attempt-s06-t02-a-failed",
      chargeId: "charge-s06-t02-a-final",
      amount: 250,
      attemptStatus: "failed",
    });

    // Order H: confirmed XTR receipts exist, but delivery is still ambiguous.
    await insertOrder({
      id: ORDER_H,
      draftId: DRAFT_H,
      status: "delivered",
      total: 400,
      deposit: 200,
      final: 200,
      deliveredAt: H_ATTEMPT_AT,
    });
    await insertInstalments(ORDER_H, 200, 200, H_DEP_AT);
    await insertSettlement({
      id: "settlement-s06-t02-h-deposit",
      draftId: DRAFT_H,
      subject: `deposit:${DRAFT_H}`,
      amount: 200,
      status: "settled",
      at: H_DEP_AT,
      chargeId: "charge-s06-t02-h-deposit",
      orderId: ORDER_H,
    });
    await insertSettlement({
      id: "settlement-s06-t02-h-final",
      draftId: DRAFT_H,
      subject: `final_payment:${ORDER_H}`,
      amount: 200,
      status: "settled",
      at: H_FINAL_AT,
      chargeId: "charge-s06-t02-h-final",
      orderId: ORDER_H,
    });
    await insertDelivery({
      workId: "work-s06-t02-h-delivery",
      kind: "delivery",
      orderId: ORDER_H,
      workStatus: "review",
      workAt: H_DEP_AT,
      attemptId: "attempt-s06-t02-h-delivery",
      attemptStatus: "review",
      attemptAt: H_ATTEMPT_AT,
    });

    // Order I: confirmed XTR receipts exist, but delivery is only queued.
    await insertOrder({
      id: ORDER_I,
      draftId: DRAFT_I,
      status: "awaiting_delivery",
      total: 300,
      deposit: 150,
      final: 150,
      deliveredAt: null,
    });
    await insertInstalments(ORDER_I, 150, 150, I_DEP_AT);
    await insertSettlement({
      id: "settlement-s06-t02-i-deposit",
      draftId: DRAFT_I,
      subject: `deposit:${DRAFT_I}`,
      amount: 150,
      status: "settled",
      at: I_DEP_AT,
      chargeId: "charge-s06-t02-i-deposit",
      orderId: ORDER_I,
    });
    await insertSettlement({
      id: "settlement-s06-t02-i-final",
      draftId: DRAFT_I,
      subject: `final_payment:${ORDER_I}`,
      amount: 150,
      status: "settled",
      at: I_FINAL_AT,
      chargeId: "charge-s06-t02-i-final",
      orderId: ORDER_I,
    });
    await insertDelivery({
      workId: "work-s06-t02-i-delivery",
      kind: "delivery",
      orderId: ORDER_I,
      workStatus: "pending",
      workAt: I_WORK_AT,
    });

    // Order G: delivery succeeded, but only an issued invoice exists with no
    // confirmed receipt or settlement allocation.
    await insertOrder({
      id: ORDER_G,
      draftId: DRAFT_G,
      status: "delivered",
      total: 300,
      deposit: 150,
      final: 150,
      deliveredAt: G_DELIVERED_AT,
    });
    await insertInstalments(ORDER_G, 150, 150, G_ATTEMPT_AT, false);
    await insertSettlement({
      id: "settlement-s06-t02-g-invoice",
      draftId: DRAFT_G,
      subject: `deposit:${DRAFT_G}`,
      amount: 150,
      status: "active",
      at: G_ATTEMPT_AT,
      invoiceAmount: 150,
    });
    await insertDelivery({
      workId: "work-s06-t02-g-delivery",
      kind: "delivery",
      orderId: ORDER_G,
      workStatus: "completed",
      workAt: G_ATTEMPT_AT,
      attemptId: "attempt-s06-t02-g-delivery",
      attemptStatus: "succeeded",
      attemptAt: G_DELIVERED_AT,
      messageId: 62_005,
    });

    // Later-period confirmed refunds: Order E direct XTR deposit, an unspent
    // Top-Up XTR purchase, and a Wallet refund of Order A's Top-Up and Gift
    // Code portions.
    await insertRefund({
      requestId: "refund-s06-t02-e",
      orderId: ORDER_E,
      requestStatus: "confirmed",
      at: E_REFUND_AT,
      attemptId: "refund-attempt-s06-t02-e",
      chargeId: "charge-s06-t02-e-deposit",
      amount: 250,
      attemptStatus: "confirmed",
    });
    await insertRefund({
      requestId: "refund-s06-t02-topup",
      orderId: null,
      requestStatus: "confirmed",
      at: TOPUP_REFUND_AT,
      attemptId: "refund-attempt-s06-t02-topup",
      chargeId: "charge-s06-t02-topup2",
      amount: 300,
      attemptStatus: "confirmed",
    });
    await insertRefund({
      requestId: "refund-s06-t02-a-wallet",
      orderId: ORDER_A,
      requestStatus: "confirmed",
      at: WALLET_REFUND_AT,
    });
    await database.query(
      "insert into wallet_refund_allocations (id, refund_request_id, order_id, spend_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, 100, $6), ($7, $2, $3, $8, $9, 75, $6)",
      [
        "wallet-refund-s06-t02-topup",
        "refund-s06-t02-a-wallet",
        ORDER_A,
        "spend-s06-t02-a-topup-final",
        "grant-s06-t02-refund-a-topup",
        WALLET_REFUND_AT,
        "wallet-refund-s06-t02-gift",
        "spend-s06-t02-a-gift",
        "grant-s06-t02-refund-a-gift",
      ],
    );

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

    const sortAdjustments = (
      entries: Array<{ source: string; amount: number; adjusted_at: string }>,
    ) =>
      [...entries].sort((left, right) =>
        left.adjusted_at === right.adjusted_at
          ? left.source.localeCompare(right.source)
          : left.adjusted_at.localeCompare(right.adjusted_at),
      );

    const period1Receipts = await readReport(
      `/managers/reports/xtr-receipts${periodQuery(PERIOD_1)}`,
      commerce,
    );
    expect(period1Receipts.status).toBe(200);
    expect(period1Receipts.body).toEqual({
      outcome: "xtr_receipts_report_read",
      from: PERIOD_1.from,
      to: PERIOD_1.to,
      direct_xtr: { receipts: 2150, confirmed_refunds: 0, net: 2150 },
      top_ups: { receipts: 700, confirmed_refunds: 0, net: 700 },
      refund_adjustments: [],
    });

    const period2Receipts = await readReport(
      `/managers/reports/xtr-receipts${periodQuery(PERIOD_2)}`,
      commerce,
    );
    expect(period2Receipts.status).toBe(200);
    expect(period2Receipts.body).toMatchObject({
      outcome: "xtr_receipts_report_read",
      from: PERIOD_2.from,
      to: PERIOD_2.to,
      direct_xtr: { receipts: 0, confirmed_refunds: 250, net: -250 },
      top_ups: { receipts: 0, confirmed_refunds: 300, net: -300 },
    });
    expect(
      sortAdjustments(period2Receipts.body.refund_adjustments),
    ).toEqual([
      { source: "direct_xtr", amount: 250, adjusted_at: E_REFUND_AT },
      { source: "top_up", amount: 300, adjusted_at: TOPUP_REFUND_AT },
    ]);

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
        direct_xtr: 1450,
        top_up_credit: 250,
        promotional_credit: 550,
        total: 2250,
      },
      sales: [
        {
          id: ORDER_A,
          kind: "order",
          delivered_at: A_DELIVERED_AT,
          direct_xtr: 600,
          top_up_credit: 250,
          promotional_credit: 150,
          total: 1000,
        },
        {
          id: ORDER_B,
          kind: "order",
          delivered_at: B_DELIVERED_AT,
          direct_xtr: 0,
          top_up_credit: 0,
          promotional_credit: 400,
          total: 400,
        },
        {
          id: ORDER_E,
          kind: "order",
          delivered_at: E_DELIVERED_AT,
          direct_xtr: 500,
          top_up_credit: 0,
          promotional_credit: 0,
          total: 500,
        },
        {
          id: REVISION_R,
          kind: "revision_request",
          delivered_at: R_DELIVERED_AT,
          direct_xtr: 350,
          top_up_credit: 0,
          promotional_credit: 0,
          total: 350,
        },
      ],
      refund_adjustments: [],
    });

    const period2Sales = await readReport(
      `/managers/reports/sales${periodQuery(PERIOD_2)}`,
      commerce,
    );
    expect(period2Sales.status).toBe(200);
    expect(period2Sales.body).toMatchObject({
      outcome: "sales_report_read",
      from: PERIOD_2.from,
      to: PERIOD_2.to,
      totals: {
        direct_xtr: 0,
        top_up_credit: 0,
        promotional_credit: 0,
        total: 0,
      },
      sales: [],
    });
    expect(sortAdjustments(period2Sales.body.refund_adjustments)).toEqual([
      { source: "direct_xtr", amount: 250, adjusted_at: E_REFUND_AT },
      { source: "promotional_credit", amount: 75, adjusted_at: WALLET_REFUND_AT },
      { source: "top_up_credit", amount: 100, adjusted_at: WALLET_REFUND_AT },
    ]);

    const anonymous = await readReport(
      `/managers/reports/sales${periodQuery(PERIOD_1)}`,
      null,
    );
    expect(anonymous.status).toBe(401);

    const denied = await readReport(
      `/managers/reports/xtr-receipts${periodQuery(PERIOD_1)}`,
      fulfilment,
    );
    expect(denied.status).toBe(403);

    const invalidPeriod = await readReport(
      "/managers/reports/sales?from=not-a-date&to=also-not-a-date",
      commerce,
    );
    expect(invalidPeriod.status).toBe(422);
  } finally {
    await database.close();
  }
}, 30_000);
