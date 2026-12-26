import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = 59_000;
const PHONE = "+989121230553";
const ACTOR = 555_123_553;
const DEPOSIT = 400;
const WALLET_AMOUNT = 250;
const XTR_AMOUNT = DEPOSIT - WALLET_AMOUNT;
const EXTRA_CREDIT = 400;
const EXTRA_GRANT_ID = "grant-s03-t05-cutoff-extra-credit";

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

test("an approved Deposit attempt cannot be replaced during its settlement window, and a success at the exact draft cutoff cannot confirm an Order, consume a hold, or revive intake while the expiry transition restores spendable Wallet Credit", async () => {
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

    let nextUpdateId = 160_000;
    const nextUpdate = () => nextUpdateId++;

    const verified = await (async () => {
      const updateId = nextUpdate();
      return postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          contact: { user_id: ACTOR, phone_number: PHONE },
        },
        `${updateId}:verify-contact`,
      );
    })();
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const firstGrantId = "grant-s03-t05-cutoff-initial-credit";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', $3, $4)",
      [firstGrantId, customerId, WALLET_AMOUNT, new Date(NOW_MS).toISOString()],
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
        query_id: `pcq-s03-t05-cutoff-${payloadToken}`,
        actor: { telegram_id: ACTOR },
        attempt_id: payloadToken,
        currency: "XTR",
        total_amount: XTR_AMOUNT,
        member: true,
      },
    );
    expect(preCheckout.status).toBe(200);
    expect(preCheckout.body.outcome).toBe("eligible");

    const attempts = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where payload_token = $1",
      [payloadToken],
    );
    expect(attempts.rows).toHaveLength(1);
    const attemptId = attempts.rows[0]!.id;
    expect(attempts.rows[0]!.status).toBe("active");
    expect(await readWallet(ACTOR)).toBe(0);

    // Additional unheld Wallet Credit arrives while the approved mixed Deposit
    // attempt is still inside its settlement window.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', $3, $4)",
      [
        EXTRA_GRANT_ID,
        customerId,
        EXTRA_CREDIT,
        new Date(NOW_MS + 1_000).toISOString(),
      ],
    );
    currentTime = NOW_MS + 5 * 60_000;
    expect(await readWallet(ACTOR)).toBe(EXTRA_CREDIT);

    // Repeated settlement instructions keep the same single approved attempt
    // and payload rather than replacing it.
    const repeatUpdateId = nextUpdate();
    const repeated = await postPrivate(
      "payments/start-settlement",
      {
        update_id: repeatUpdateId,
        action: "start-settlement",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "xtr",
      },
      `${repeatUpdateId}:start-settlement`,
    );
    expect(repeated.status).toBe(200);
    expect(repeated.body.outcome).toBe("invoice_issued");
    expect(repeated.body.invoice?.payload).toBe(payloadToken);
    expect(repeated.body.invoice?.prices?.[0]?.amount).toBe(XTR_AMOUNT);

    // An approved Deposit cannot be replaced by a new full-Wallet Order while
    // its original attempt may still settle.
    const replacementUpdateId = nextUpdate();
    const replacement = await postPrivate(
      "payments/checkout",
      {
        update_id: replacementUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "wallet",
        expected_split: {
          wallet_amount: EXTRA_CREDIT,
          xtr_amount: 0,
        },
      },
      `${replacementUpdateId}:commit-checkout`,
    );
    expect(replacement.status).toBe(409);
    expect(replacement.body.outcome).toBe("conflict");

    const countsAfterReplacement = await database.query<{
      orders: number;
      installments: number;
      spends: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from wallet_spends) as spends",
    );
    expect(countsAfterReplacement.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
    });
    const holdsAfterReplacement = await database.query<{
      status: string;
      amount: number | string;
    }>("select status, amount from wallet_holds where attempt_id = $1", [
      attemptId,
    ]);
    expect(holdsAfterReplacement.rows).toHaveLength(1);
    expect(holdsAfterReplacement.rows[0]!.status).toBe("active");
    expect(Number(holdsAfterReplacement.rows[0]!.amount)).toBe(WALLET_AMOUNT);
    expect(await readWallet(ACTOR)).toBe(EXTRA_CREDIT);

    // At the exact draft cutoff, a successful payment for the earlier
    // pre-approved Deposit is stale: the database transition time after
    // locks is past the cutoff, so it creates no Order and consumes no hold.
    const expiresAt = Date.parse(draft.expires_at);
    currentTime = expiresAt;
    const staleUpdateId = nextUpdate();
    const staleSuccess = await postPrivate(
      "payments/events",
      {
        update_id: staleUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: XTR_AMOUNT,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: "tg-charge-s03-t05-cutoff-stale-0001",
          provider_payment_charge_id: "",
        },
      },
      `${staleUpdateId}:successful_payment`,
    );
    expect(staleSuccess.status).toBe(200);
    expect(staleSuccess.body.outcome).not.toBe("settled");

    const countsAfterStale = await database.query<{
      orders: number;
      installments: number;
      spends: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from wallet_spends) as spends",
    );
    expect(countsAfterStale.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
    });

    // Replacing the expired draft through the Customer intake interface is the
    // expiry transition: it must invalidate the old attempt, release its hold,
    // restore spendable credit, and leave only the detached attempt evidence
    // without recreating the discarded intake or an Order.
    const freshStartUpdateId = nextUpdate();
    const freshStart = await postPrivate(
      "intake",
      {
        update_id: freshStartUpdateId,
        action: "start-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        service: "thesis-proposal-writing",
      },
      `${freshStartUpdateId}:start-intake`,
    );
    expect(freshStart.status).toBe(200);
    expect(freshStart.body.outcome).toBe("draft_started");
    const freshDraft = freshStart.body.draft as DraftView;
    expect(freshDraft.id).not.toBe(draft.id);
    expect(Date.parse(freshDraft.expires_at)).toBe(expiresAt + 60 * 60 * 1000);

    const drafts = await database.query<{ id: string }>(
      "select id from order_drafts",
    );
    expect(drafts.rows).toEqual([{ id: freshDraft.id }]);

    const oldAttempts = await database.query<AttemptRow>(
      "select id, status, payer_telegram_id, amount from settlement_attempts where id = $1",
      [attemptId],
    );
    expect(oldAttempts.rows).toHaveLength(1);
    expect(Number(oldAttempts.rows[0]!.payer_telegram_id)).toBe(ACTOR);
    expect(Number(oldAttempts.rows[0]!.amount)).toBe(XTR_AMOUNT);
    expect(oldAttempts.rows[0]!.status).not.toBe("active");
    expect(oldAttempts.rows[0]!.status).not.toBe("settled");

    const holdsAfterExpiry = await database.query<{ status: string }>(
      "select status from wallet_holds where attempt_id = $1",
      [attemptId],
    );
    expect(holdsAfterExpiry.rows.length).toBeGreaterThan(0);
    expect(holdsAfterExpiry.rows.map((row) => row.status)).not.toContain(
      "active",
    );

    const finalCounts = await database.query<{
      orders: number;
      installments: number;
      spends: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from wallet_spends) as spends",
    );
    expect(finalCounts.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
    });
    expect(await readWallet(ACTOR)).toBe(WALLET_AMOUNT + EXTRA_CREDIT);
  } finally {
    await database.close();
  }
}, 30_000);
