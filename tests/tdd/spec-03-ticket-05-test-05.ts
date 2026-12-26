import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = 59_000;
const PHONE = "+989121230557";
const ACTOR = 555_123_557;
const DEPOSIT = 400;
const MISMATCHED_AMOUNT = DEPOSIT - 1;
const CHARGE_ID = "tg-charge-s03-t05-mismatch-review-0001";

type DraftView = {
  id: string;
  version: number;
  step: string;
  expires_at: string;
  quote?: {
    total?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

type AttemptRow = {
  id: string;
  status: string;
  payer_telegram_id: number | string;
  amount: number | string;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

test("a verified successful charge that cannot unambiguously match its Deposit attempt is durably recorded for review instead of being compensated or refunded, and a replay does not duplicate the review", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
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
      return {
        status: response.status,
        text,
        body: parseRecordBody(text),
      };
    };

    let nextUpdateId = 200_000;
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

    const startUpdateId = nextUpdate();
    const started = await postPrivate(
      "intake",
      {
        update_id: startUpdateId,
        action: "start-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        service: "research-project-proposal-writing",
      },
      `${startUpdateId}:start-intake`,
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    let draft = started.body.draft as DraftView;

    const answer = async (input: { value?: string; skip?: boolean }) => {
      const updateId = nextUpdate();
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          field: draft.step,
          ...input,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      draft = result.body.draft as DraftView;
    };

    await answer({ value: "دانشگاه علوم پزشکی تهران" });
    await answer({ value: "بررسی اثر داروی جدید بر فشار خون" });
    await answer({ value: "مقطعی (Cross-sectional)" });
    await answer({ value: "دکتر مریم کریمی" });
    await answer({ skip: true });
    await answer({ skip: true });
    await answer({ skip: true });
    expect(draft.step).toBe("price_offer");

    const selectUpdateId = nextUpdate();
    const locked = await postPrivate(
      "intake",
      {
        update_id: selectUpdateId,
        action: "select-offer",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      },
      `${selectUpdateId}:select-offer`,
    );
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("quote_locked");
    expect(locked.body.quote).toMatchObject({
      total: 800,
      deposit_amount: DEPOSIT,
      final_payment_amount: DEPOSIT,
    });

    const settlementUpdateId = nextUpdate();
    const settledInvoice = await postPrivate(
      "payments/start-settlement",
      {
        update_id: settlementUpdateId,
        action: "start-settlement",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "xtr",
      },
      `${settlementUpdateId}:start-settlement`,
    );
    expect(settledInvoice.status).toBe(200);
    expect(settledInvoice.body.outcome).toBe("invoice_issued");
    expect(settledInvoice.body.invoice?.prices?.[0]?.amount).toBe(DEPOSIT);
    const payloadToken = String(settledInvoice.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    const attemptsBefore = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where payload_token = $1",
      [payloadToken],
    );
    expect(attemptsBefore.rows).toHaveLength(1);
    const attemptId = attemptsBefore.rows[0]!.id;
    expect(attemptsBefore.rows[0]!.status).toBe("active");
    expect(Number(attemptsBefore.rows[0]!.amount)).toBe(DEPOSIT);

    const discardUpdateId = nextUpdate();
    const discarded = await postPrivate(
      "intake",
      {
        update_id: discardUpdateId,
        action: "discard-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      },
      `${discardUpdateId}:discard-intake`,
    );
    expect(discarded.status).toBe(200);
    expect(discarded.body.outcome).toBe("draft_discarded");

    // Telegram reports a verified charge for the discarded Deposit attempt,
    // but the charged amount does not match the attempt. It cannot be
    // unambiguously matched to a compensation refund, so it goes to review
    // without creating an Order, consuming credit, or issuing a refund.
    const mismatchUpdateId = nextUpdate();
    const mismatch = await postPrivate(
      "payments/events",
      {
        update_id: mismatchUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: MISMATCHED_AMOUNT,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      `${mismatchUpdateId}:successful_payment`,
    );
    expect(mismatch.status).toBe(200);
    expect(mismatch.body.outcome).toBe("review_recorded");

    const reviewedEvent = await database.query<{
      kind: string;
      outcome: string;
      order_id: string | null;
      payer_telegram_id: number | string;
    }>(
      "select kind, outcome, order_id, payer_telegram_id from payment_events where telegram_charge_id = $1",
      [CHARGE_ID],
    );
    expect(reviewedEvent.rows).toHaveLength(1);
    expect(reviewedEvent.rows[0]!.kind).toBe("successful_payment");
    expect(reviewedEvent.rows[0]!.outcome).toBe("review_recorded");
    expect(reviewedEvent.rows[0]!.order_id).toBeNull();
    expect(Number(reviewedEvent.rows[0]!.payer_telegram_id)).toBe(ACTOR);

    const attemptAfterMismatch = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where id = $1",
      [attemptId],
    );
    expect(attemptAfterMismatch.rows).toHaveLength(1);
    expect(attemptAfterMismatch.rows[0]!.status).toBe("invalidated");

    const countsAfterMismatch = await database.query<{
      orders: number;
      installments: number;
      spends: number;
      refund_requests: number;
      refund_attempts: number;
    }>(
      `select (select count(*)::int from orders) as orders,
              (select count(*)::int from installment_payments) as installments,
              (select count(*)::int from wallet_spends) as spends,
              (select count(*)::int from refund_requests) as refund_requests,
              (select count(*)::int from refund_attempts) as refund_attempts`,
    );
    expect(countsAfterMismatch.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
      refund_requests: 0,
      refund_attempts: 0,
    });

    const draftsAfterMismatch = await database.query("select id from order_drafts");
    expect(draftsAfterMismatch.rows).toHaveLength(0);

    // Replaying the same Telegram charge does not create another review event
    // or a refund request.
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
          total_amount: MISMATCHED_AMOUNT,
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
      refund_requests: 0,
      refund_attempts: 0,
    });
  } finally {
    await database.close();
  }
}, 30_000);
