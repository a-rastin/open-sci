import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = 59_000;
const PHONE = "+989121230556";
const ACTOR = 555_123_556;
const DEPOSIT = 400;
const WALLET_AMOUNT = 250;
const XTR_AMOUNT = DEPOSIT - WALLET_AMOUNT;
const CHARGE_ID = "tg-charge-s03-t05-stale-cutoff-0001";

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

type CompensationRefundRow = {
  request_id: string;
  request_status: string;
  telegram_charge_id: string;
  payer_telegram_id: number | string;
  amount: number | string;
  attempt_status: string;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

test("a late successful payment for a pre-approved Deposit after the exact draft cutoff is durably compensated with a full XTR refund request to the original payer without an Order, hold consumption, or recreated intake", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);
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

    const readWallet = async (actorId: number) => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return Number(
        (wallet.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    let nextUpdateId = 190_000;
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

    const grantId = "grant-s03-t05-stale-cutoff-credit";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', $3, $4)",
      [grantId, customerId, WALLET_AMOUNT, new Date(NOW_MS).toISOString()],
    );
    expect(await readWallet(ACTOR)).toBe(WALLET_AMOUNT);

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

    const commitUpdateId = nextUpdate();
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: commitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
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

    const preCheckout = await postPrivate(
      "customer-identity/pre-checkout-eligibility",
      {
        action: "pre-checkout-eligibility",
        query_id: `pcq-s03-t05-stale-cutoff-${payloadToken}`,
        actor: { telegram_id: ACTOR },
        attempt_id: payloadToken,
        currency: "XTR",
        total_amount: XTR_AMOUNT,
        member: true,
      },
    );
    expect(preCheckout.status).toBe(200);
    expect(preCheckout.body.outcome).toBe("eligible");

    const attemptsBefore = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where payload_token = $1",
      [payloadToken],
    );
    expect(attemptsBefore.rows).toHaveLength(1);
    const attemptId = attemptsBefore.rows[0]!.id;
    expect(attemptsBefore.rows[0]!.status).toBe("active");
    expect(await readWallet(ACTOR)).toBe(0);

    // One second past the draft cutoff, a successful charge for the
    // pre-approved Deposit is stale even though the expiry sweep has not yet
    // invalidated the open attempt.
    const expiresAt = Date.parse(draft.expires_at);
    currentTime = expiresAt + 1_000;
    const lateUpdateId = nextUpdate();
    const lateSuccess = await postPrivate(
      "payments/events",
      {
        update_id: lateUpdateId,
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
      `${lateUpdateId}:successful_payment`,
    );
    expect(lateSuccess.status).toBe(200);
    expect(lateSuccess.body.outcome).toBe("compensation_recorded");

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

    const countsAfterStamp = await database.query<{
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
    expect(countsAfterStamp.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
      refund_requests: 1,
      refund_attempts: 1,
    });
    const holdsAfterStamp = await database.query<{
      status: string;
      amount: number | string;
    }>("select status, amount from wallet_holds where attempt_id = $1", [
      attemptId,
    ]);
    expect(holdsAfterStamp.rows).toHaveLength(1);
    expect(holdsAfterStamp.rows[0]!.status).toBe("active");
    expect(Number(holdsAfterStamp.rows[0]!.amount)).toBe(WALLET_AMOUNT);
    expect(await readWallet(ACTOR)).toBe(0);

    // A replayed success for the same Telegram charge ID is acknowledged
    // without creating another refund request or altering the stale evidence.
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
      refund_requests: number;
      refund_attempts: number;
      payment_events: number;
    }>(
      `select (select count(*)::int from refund_requests) as refund_requests,
              (select count(*)::int from refund_attempts) as refund_attempts,
              (select count(*)::int from payment_events) as payment_events`,
    );
    expect(countsAfterReplay.rows[0]).toEqual({
      refund_requests: 1,
      refund_attempts: 1,
      payment_events: 1,
    });

    // The expiry transition then invalidates the stale attempt, releases its
    // Wallet hold back to spendable credit, and leaves no recreated intake or
    // Order behind.
    const sweepResponse = await handlePrivateRequest(
      new Request("https://django.internal/private/v1/work/sweep", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
        },
        body: JSON.stringify({ action: "sweep-due-work" }),
      }),
    );
    expect(sweepResponse.status).toBe(200);
    expect(parseRecordBody(await sweepResponse.text()).outcome).toBe(
      "due_work_swept",
    );

    const attemptAfterExpiry = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where id = $1",
      [attemptId],
    );
    expect(attemptAfterExpiry.rows).toHaveLength(1);
    expect(attemptAfterExpiry.rows[0]!.status).toBe("invalidated");

    const holdsAfterExpiry = await database.query<{ status: string }>(
      "select status from wallet_holds where attempt_id = $1",
      [attemptId],
    );
    expect(holdsAfterExpiry.rows.length).toBeGreaterThan(0);
    expect(holdsAfterExpiry.rows.map((row) => row.status)).not.toContain(
      "active",
    );
    expect(await readWallet(ACTOR)).toBe(WALLET_AMOUNT);

    const draftsAfterExpiry = await database.query("select id from order_drafts");
    expect(draftsAfterExpiry.rows).toHaveLength(0);
    const finalCounts = await database.query<{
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
    expect(finalCounts.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
      refund_requests: 1,
      refund_attempts: 1,
    });
  } finally {
    await database.close();
  }
}, 30_000);
