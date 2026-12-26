import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-02-21T09:00:00.000Z");
const MINUTE_MS = 60_000;
const PHONE = "+989121244405";
const ACTOR = 557_444_405;
const DEPOSIT = 400;
const FINAL_PAYMENT = 401;
const WALLET_AMOUNT = 150;
const XTR_AMOUNT = FINAL_PAYMENT - WALLET_AMOUNT;
const CHARGE_ID = "tg-charge-s04-t04-stale-final-0001";

type AttemptRow = {
  id: string;
  status: string;
  payer_telegram_id: number | string;
  amount: number | string;
};

type CompensationRefundRow = {
  request_id: string;
  request_status: string;
  telegram_charge_id: string;
  payer_telegram_id: number | string;
  amount: number | string;
  attempt_status: string;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

test("a verified stale Final Payment XTR charge after the approved settlement window is compensated with one full refund request to the original payer without settling the Final Payment, transitioning the Order, consuming Wallet holds, or creating pending delivery, and replay adds no second compensation", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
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

    let nextUpdateId = 624_000;
    const nextUpdate = () => nextUpdateId++;

    const verifyUpdateId = nextUpdate();
    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: verifyUpdateId,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      `${verifyUpdateId}:verify-contact`,
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // A ready Order awaiting the locked 401-Star Final Payment, plus 150
    // Stars of Wallet Credit so mixed checkout holds exactly 150 and invoices
    // the 251-Star XTR remainder.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', $3, $4)",
      [
        "grant-s04-t04-stale-final-wallet",
        customerId,
        WALLET_AMOUNT,
        new Date(NOW_MS - 10 * MINUTE_MS).toISOString(),
      ],
    );

    const orderId = "order-s04-t04-stale-final";
    const draftId = "draft-s04-t04-stale-final";
    const quote = {
      draft_id: draftId,
      draft_version: 1,
      service: "article-writing",
      degree: "all",
      option: "standard",
      total: DEPOSIT + FINAL_PAYMENT,
      delivery_days: 7,
      deposit_amount: DEPOSIT,
      final_payment_amount: FINAL_PAYMENT,
      catalog_version: 1,
    };
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)",
      [
        orderId,
        customerId,
        draftId,
        "article-writing",
        "awaiting_final_payment",
        3,
        JSON.stringify(quote),
        JSON.stringify({}),
        new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
        new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
        new Date(NOW_MS + 6 * 24 * 60 * MINUTE_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
      [
        `${orderId}-deposit`,
        orderId,
        DEPOSIT,
        new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
      [
        `${orderId}-final`,
        orderId,
        FINAL_PAYMENT,
        new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
      ],
    );

    const readWallet = async () => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return Number(wallet.body.wallet?.spendable_stars);
    };

    const readOrder = async () => {
      const detail = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(detail.status).toBe(200);
      expect(detail.body.outcome).toBe("order_detail_read");
      return detail.body.order as Record<string, any>;
    };

    const pendingDeliveryWorkForOrder = async () => {
      const swept = await postPrivate("work/sweep", {
        action: "sweep-due-work",
      });
      expect(swept.status).toBe(200);
      expect(swept.body.outcome).toBe("due_work_swept");
      const work = Array.isArray(swept.body.due_work)
        ? (swept.body.due_work as Array<Record<string, any>>)
        : [];
      return work.filter((item) => item.order_id === orderId);
    };

    expect(await readWallet()).toBe(WALLET_AMOUNT);

    const commitUpdateId = nextUpdate();
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: commitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        order_id: orderId,
        version: 3,
        funding: "wallet",
        expected_split: {
          wallet_amount: WALLET_AMOUNT,
          xtr_amount: XTR_AMOUNT,
        },
      },
      `${commitUpdateId}:commit-checkout`,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    expect(committed.body.invoice?.prices?.[0]?.amount).toBe(XTR_AMOUNT);
    const payloadToken = String(committed.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    const attemptsBefore = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where payload_token = $1",
      [payloadToken],
    );
    expect(attemptsBefore.rows).toHaveLength(1);
    const attemptId = attemptsBefore.rows[0]!.id;
    expect(attemptsBefore.rows[0]!.status).toBe("active");
    expect(Number(attemptsBefore.rows[0]!.amount)).toBe(XTR_AMOUNT);
    expect(await readWallet()).toBe(0);

    // Approve the query inside the 15-minute window.
    const preCheckout = await postPrivate(
      "customer-identity/pre-checkout-eligibility",
      {
        action: "pre-checkout-eligibility",
        query_id: "pcq-s04-t04-stale-final-approved",
        actor: { telegram_id: ACTOR },
        attempt_id: payloadToken,
        currency: "XTR",
        total_amount: XTR_AMOUNT,
        member: true,
      },
    );
    expect(preCheckout.status).toBe(200);
    expect(preCheckout.body.outcome).toBe("eligible");

    // One millisecond past the 15-minute approval window plus five-minute
    // grace, the verified Telegram charge can no longer settle.
    currentTime = NOW_MS + 20 * MINUTE_MS + 1;
    const eventUpdateId = nextUpdate();
    const staleCharge = await postPrivate(
      "payments/events",
      {
        update_id: eventUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: XTR_AMOUNT,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      `${eventUpdateId}:successful_payment`,
    );
    expect(staleCharge.status).toBe(200);
    expect(staleCharge.body.outcome).toBe("compensation_recorded");

    const paidEvent = await database.query<{
      kind: string;
      outcome: string;
      payer_telegram_id: number | string;
    }>(
      "select kind, outcome, payer_telegram_id from payment_events where telegram_charge_id = $1",
      [CHARGE_ID],
    );
    expect(paidEvent.rows).toHaveLength(1);
    expect(paidEvent.rows[0]!.kind).toBe("successful_payment");
    expect(paidEvent.rows[0]!.outcome).toBe("compensation_recorded");
    expect(Number(paidEvent.rows[0]!.payer_telegram_id)).toBe(ACTOR);

    const refundRows = await database.query<CompensationRefundRow>(
      `select r.id as request_id, r.status as request_status,
              a.telegram_charge_id, a.payer_telegram_id, a.amount,
              a.status as attempt_status
       from refund_requests r
       join refund_attempts a on a.refund_request_id = r.id
       order by a.created_at, a.id`,
    );
    expect(refundRows.rows).toHaveLength(1);
    expect(refundRows.rows[0]!.request_status).toBe("requested");
    expect(refundRows.rows[0]!.telegram_charge_id).toBe(CHARGE_ID);
    expect(Number(refundRows.rows[0]!.payer_telegram_id)).toBe(ACTOR);
    expect(Number(refundRows.rows[0]!.amount)).toBe(XTR_AMOUNT);
    expect(refundRows.rows[0]!.attempt_status).toBe("pending");

    const orderAfterStale = await readOrder();
    expect(orderAfterStale.status).toBe("awaiting_final_payment");
    expect(orderAfterStale.version).toBe(3);
    expect(orderAfterStale.installments).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "outstanding", amount: FINAL_PAYMENT },
    ]);

    const attemptAfterStale = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where id = $1",
      [attemptId],
    );
    expect(attemptAfterStale.rows).toHaveLength(1);
    expect(attemptAfterStale.rows[0]!.status).not.toBe("settled");

    const spendsAfterStale = await database.query<{ count: number }>(
      "select count(*)::int as count from wallet_spends where order_id = $1",
      [orderId],
    );
    expect(Number(spendsAfterStale.rows[0]?.count)).toBe(0);
    const holdsAfterStale = await database.query<{ status: string }>(
      "select status from wallet_holds where attempt_id = $1",
      [attemptId],
    );
    expect(holdsAfterStale.rows).toHaveLength(1);
    expect(holdsAfterStale.rows[0]!.status).not.toBe("spent");

    expect(await pendingDeliveryWorkForOrder()).toEqual([]);

    // Replaying the same Telegram charge ID is acknowledged without creating
    // another refund request, refund attempt, payment event, or delivery.
    const replayUpdateId = nextUpdate();
    const replayed = await postPrivate(
      "payments/events",
      {
        update_id: replayUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: XTR_AMOUNT,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      `${replayUpdateId}:successful_payment`,
    );
    expect(replayed.status).toBe(200);
    expect(replayed.body.outcome).toBe("duplicate");

    const countsAfterReplay = await database.query<{
      payment_events: number;
      refund_requests: number;
      refund_attempts: number;
    }>(
      `select (select count(*)::int from payment_events) as payment_events,
              (select count(*)::int from refund_requests) as refund_requests,
              (select count(*)::int from refund_attempts) as refund_attempts`,
    );
    expect(countsAfterReplay.rows[0]).toEqual({
      payment_events: 1,
      refund_requests: 1,
      refund_attempts: 1,
    });

    const orderAfterReplay = await readOrder();
    expect(orderAfterReplay.status).toBe("awaiting_final_payment");
    expect(orderAfterReplay.installments).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "outstanding", amount: FINAL_PAYMENT },
    ]);
    expect(await pendingDeliveryWorkForOrder()).toEqual([]);
  } finally {
    await database.close();
  }
}, 30_000);
