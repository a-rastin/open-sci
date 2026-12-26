import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121240403";
const PHONE_DIGITS = "989121240403";
const ACTOR = 557_404_003;
const NOW_MS = Date.parse("2026-02-20T10:00:00.000Z");
const MINUTE_MS = 60_000;
const DEPOSIT = 400;
const FINAL_PAYMENT = 401;

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Customer cannot checkout the locked Final Payment before Manager readiness, and after readiness reuses payments/checkout for the exact 401-Star Final Payment split with XTR, mixed Wallet Credit, and Spec 03 approval timing", async () => {
  const database = new PGlite();

  try {
    let nowMs = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(nowMs),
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

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 404_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "404001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    const customerRows = await database.query<{ id: string }>(
      "select id from customers where phone = $1",
      [PHONE],
    );
    const customerId = customerRows.rows[0]?.id;
    expect(customerId).toBeTruthy();
    if (!customerId) {
      throw new Error("verified Customer fixture is missing");
    }

    // Controlled Wallet Credit below the locked Final Payment so mixed
    // checkout must hold 150 and invoice the 251-Star remainder.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 150, $3)",
      ["grant-s04-t04-03-wallet", customerId, new Date(NOW_MS).toISOString()],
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
    expect(await readWallet()).toBe(150);

    const seedOrder = async (input: {
      id: string;
      status: "in_progress" | "awaiting_final_payment";
      version: number;
    }) => {
      const draftId = `draft-${input.id}`;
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
          input.id,
          customerId,
          draftId,
          "article-writing",
          input.status,
          input.version,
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
          `${input.id}-deposit`,
          input.id,
          DEPOSIT,
          new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
        [
          `${input.id}-final`,
          input.id,
          FINAL_PAYMENT,
          new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
        ],
      );
    };

    const notReadyOrderId = "order-s04-t04-03-not-ready";
    const readyXtrOrderId = "order-s04-t04-03-ready-xtr";
    const readyMixedOrderId = "order-s04-t04-03-ready-mixed";
    await seedOrder({ id: notReadyOrderId, status: "in_progress", version: 2 });
    await seedOrder({
      id: readyXtrOrderId,
      status: "awaiting_final_payment",
      version: 3,
    });
    await seedOrder({
      id: readyMixedOrderId,
      status: "awaiting_final_payment",
      version: 3,
    });

    let nextUpdateId = 404_100;
    const nextUpdate = () => nextUpdateId++;

    const proposeFinalPayment = async (input: {
      orderId: string;
      version: number;
      funding: "xtr" | "wallet";
    }) => {
      const updateId = nextUpdate();
      return postPrivate("payments/checkout", {
        update_id: updateId,
        action: "propose-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        order_id: input.orderId,
        version: input.version,
        funding: input.funding,
      });
    };

    const commitFinalPayment = async (input: {
      orderId: string;
      version: number;
      funding: "xtr" | "wallet";
      walletAmount: number;
      xtrAmount: number;
      updateId?: number;
    }) => {
      const updateId = input.updateId ?? nextUpdate();
      return postPrivate(
        "payments/checkout",
        {
          update_id: updateId,
          action: "commit-checkout",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          order_id: input.orderId,
          version: input.version,
          funding: input.funding,
          expected_split: {
            wallet_amount: input.walletAmount,
            xtr_amount: input.xtrAmount,
          },
        },
        `${updateId}:commit-checkout`,
      );
    };

    const attemptsForOrder = async (orderId: string) => {
      const rows = await database.query<{
        id: string;
        subject: string;
        amount: number | string;
        funding: string;
        payer_telegram_id: number | string;
        status: string;
        payload_token: string;
      }>(
        "select id, subject, amount, funding, payer_telegram_id, status, payload_token from settlement_attempts where subject = $1 order by created_at, id",
        [`final_payment:${orderId}`],
      );
      return rows.rows;
    };

    const activeHoldsForAttempt = async (attemptId: string) => {
      const rows = await database.query<{ amount: number | string }>(
        "select amount from wallet_holds where attempt_id = $1 and status = 'active' order by created_at, id",
        [attemptId],
      );
      return rows.rows;
    };

    const counts = async () => {
      const result = await database.query<{
        attempts: number;
        holds: number;
        spends: number;
      }>(
        "select (select count(*)::int from settlement_attempts) as attempts, (select count(*)::int from wallet_holds) as holds, (select count(*)::int from wallet_spends) as spends",
      );
      return result.rows[0];
    };

    const preCheckout = async (
      queryId: string,
      attemptPayload: string,
      amount: number,
    ) => {
      const result = await postPrivate(
        "customer-identity/pre-checkout-eligibility",
        {
          action: "pre-checkout-eligibility",
          query_id: queryId,
          actor: { telegram_id: ACTOR },
          attempt_id: attemptPayload,
          currency: "XTR",
          total_amount: amount,
          member: true,
        },
      );
      expect(result.status).toBe(200);
      return result.body.outcome;
    };

    const installmentsForOrder = async (orderId: string) => {
      const rows = await database.query<{
        kind: string;
        status: string;
        amount: number | string;
      }>(
        "select kind, status, amount from installment_payments where order_id = $1 order by case kind when 'deposit' then 0 else 1 end, created_at, id",
        [orderId],
      );
      return rows.rows.map((row) => ({
        kind: row.kind,
        status: row.status,
        amount: Number(row.amount),
      }));
    };

    const orderStatus = async (orderId: string) => {
      const rows = await database.query<{ status: string }>(
        "select status from orders where id = $1",
        [orderId],
      );
      return rows.rows[0]?.status;
    };

    // Before Manager readiness, neither Wallet-only nor XTR Final Payment
    // checkout can propose or commit, and no attempt, invoice, hold, spend, or
    // Order transition is produced.
    const notReadyXtr = await proposeFinalPayment({
      orderId: notReadyOrderId,
      version: 2,
      funding: "xtr",
    });
    expect(notReadyXtr.status).toBe(409);
    const notReadyWallet = await proposeFinalPayment({
      orderId: notReadyOrderId,
      version: 2,
      funding: "wallet",
    });
    expect(notReadyWallet.status).toBe(409);
    const notReadyCommit = await commitFinalPayment({
      orderId: notReadyOrderId,
      version: 2,
      funding: "xtr",
      walletAmount: 0,
      xtrAmount: FINAL_PAYMENT,
    });
    expect(notReadyCommit.status).toBe(409);
    expect(notReadyCommit.body.invoice).toBeUndefined();
    expect(await attemptsForOrder(notReadyOrderId)).toHaveLength(0);
    expect(await counts()).toEqual({ attempts: 0, holds: 0, spends: 0 });
    expect(await orderStatus(notReadyOrderId)).toBe("in_progress");
    expect(await installmentsForOrder(notReadyOrderId)).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "outstanding", amount: FINAL_PAYMENT },
    ]);
    expect(await readWallet()).toBe(150);

    // After readiness, proposals reuse payments/checkout with the locked Quote
    // Final Payment amount (801 total -> 400 Deposit + 401 Final Payment).
    // Proposals alone create no attempt, hold, spend, or invoice.
    const xtrProposal = await proposeFinalPayment({
      orderId: readyXtrOrderId,
      version: 3,
      funding: "xtr",
    });
    expect(xtrProposal.status).toBe(200);
    expect(xtrProposal.body.outcome).toBe("checkout_proposed");
    expect(xtrProposal.body.split).toMatchObject({
      funding: "xtr",
      amount_due: FINAL_PAYMENT,
      spendable_stars: 150,
      wallet_amount: 0,
      xtr_amount: FINAL_PAYMENT,
    });
    expect(xtrProposal.body.invoice).toBeUndefined();

    const mixedProposal = await proposeFinalPayment({
      orderId: readyMixedOrderId,
      version: 3,
      funding: "wallet",
    });
    expect(mixedProposal.status).toBe(200);
    expect(mixedProposal.body.outcome).toBe("checkout_proposed");
    expect(mixedProposal.body.split).toMatchObject({
      funding: "wallet",
      amount_due: FINAL_PAYMENT,
      spendable_stars: 150,
      wallet_amount: 150,
      xtr_amount: 251,
    });
    expect(await counts()).toEqual({ attempts: 0, holds: 0, spends: 0 });
    expect(await readWallet()).toBe(150);

    // Mixed Final Payment checkout holds exactly the Wallet portion and
    // invoices only the XTR remainder against the final_payment subject,
    // without settling the Final Payment or marking the Order ready again.
    const mixedCommit = await commitFinalPayment({
      orderId: readyMixedOrderId,
      version: 3,
      funding: "wallet",
      walletAmount: 150,
      xtrAmount: 251,
    });
    expect(mixedCommit.status).toBe(200);
    expect(mixedCommit.body.outcome).toBe("invoice_issued");
    const mixedInvoice = mixedCommit.body.invoice as {
      currency?: string;
      provider_token?: string;
      payload?: string;
      prices?: Array<{ amount?: number }>;
    };
    expect(mixedInvoice).toMatchObject({
      currency: "XTR",
      provider_token: "",
      prices: [{ amount: 251 }],
    });
    expect(mixedInvoice.prices).toHaveLength(1);
    const mixedPayload = String(mixedInvoice.payload ?? "");
    expect(mixedPayload.length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(mixedPayload).byteLength).toBeLessThanOrEqual(
      128,
    );
    expect(mixedPayload).not.toContain(PHONE_DIGITS);
    expect(mixedPayload).not.toContain(String(ACTOR));
    expect(mixedCommit.text).not.toContain("api.telegram.org");

    const mixedAttempts = await attemptsForOrder(readyMixedOrderId);
    expect(mixedAttempts).toHaveLength(1);
    expect(mixedAttempts[0]).toMatchObject({
      subject: `final_payment:${readyMixedOrderId}`,
      funding: "xtr",
      status: "active",
      payload_token: mixedPayload,
    });
    expect(Number(mixedAttempts[0]?.amount)).toBe(251);
    expect(Number(mixedAttempts[0]?.payer_telegram_id)).toBe(ACTOR);
    const mixedHolds = await activeHoldsForAttempt(
      String(mixedAttempts[0]?.id),
    );
    expect(mixedHolds.map((hold) => Number(hold.amount))).toEqual([150]);
    expect(await readWallet()).toBe(0);
    expect(await orderStatus(readyMixedOrderId)).toBe(
      "awaiting_final_payment",
    );
    expect(await installmentsForOrder(readyMixedOrderId)).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "outstanding", amount: FINAL_PAYMENT },
    ]);
    const spendsAfterMixed = await database.query<{ count: number }>(
      "select count(*)::int as count from wallet_spends",
    );
    expect(Number(spendsAfterMixed.rows[0]?.count)).toBe(0);

    // XTR-only Final Payment checkout invoices the exact locked 401 Stars
    // with no Wallet hold, and replaying the same commit applies once.
    const xtrUpdateId = nextUpdate();
    const xtrCommit = await commitFinalPayment({
      orderId: readyXtrOrderId,
      version: 3,
      funding: "xtr",
      walletAmount: 0,
      xtrAmount: FINAL_PAYMENT,
      updateId: xtrUpdateId,
    });
    expect(xtrCommit.status).toBe(200);
    expect(xtrCommit.body.outcome).toBe("invoice_issued");
    const xtrInvoice = xtrCommit.body.invoice as {
      currency?: string;
      provider_token?: string;
      payload?: string;
      prices?: Array<{ amount?: number }>;
    };
    expect(xtrInvoice).toMatchObject({
      currency: "XTR",
      provider_token: "",
      prices: [{ amount: FINAL_PAYMENT }],
    });
    expect(xtrInvoice.prices).toHaveLength(1);
    const xtrPayload = String(xtrInvoice.payload ?? "");
    expect(xtrPayload.length).toBeGreaterThan(0);
    expect(xtrPayload).not.toContain(PHONE_DIGITS);

    const xtrAttempts = await attemptsForOrder(readyXtrOrderId);
    expect(xtrAttempts).toHaveLength(1);
    expect(xtrAttempts[0]).toMatchObject({
      subject: `final_payment:${readyXtrOrderId}`,
      funding: "xtr",
      status: "active",
      payload_token: xtrPayload,
    });
    expect(Number(xtrAttempts[0]?.amount)).toBe(FINAL_PAYMENT);
    expect(
      await activeHoldsForAttempt(String(xtrAttempts[0]?.id)),
    ).toHaveLength(0);
    expect(await orderStatus(readyXtrOrderId)).toBe(
      "awaiting_final_payment",
    );

    const replayedCommit = await commitFinalPayment({
      orderId: readyXtrOrderId,
      version: 3,
      funding: "xtr",
      walletAmount: 0,
      xtrAmount: FINAL_PAYMENT,
      updateId: xtrUpdateId,
    });
    expect(replayedCommit.status).toBe(200);
    expect(replayedCommit.body.outcome).toBe("invoice_issued");
    expect(await attemptsForOrder(readyXtrOrderId)).toHaveLength(1);

    // Spec 03 non-Deposit timing applies: approval inside the 15-minute
    // window is eligible, wrong amounts and new approvals after 15 minutes are
    // ineligible, the approved query replays as eligible, another query cannot
    // reuse that approved attempt, and a replacement checkout cannot issue a
    // new invoice during the approved settlement window.
    nowMs = NOW_MS + 14 * MINUTE_MS;
    expect(
      await preCheckout("pcq-s04-t04-03-xtr-approved", xtrPayload, FINAL_PAYMENT),
    ).toBe("eligible");
    expect(
      await preCheckout(
        "pcq-s04-t04-03-mixed-wrong-amount",
        mixedPayload,
        250,
      ),
    ).toBe("ineligible");

    nowMs = NOW_MS + 15 * MINUTE_MS + 1_000;
    expect(
      await preCheckout("pcq-s04-t04-03-mixed-late", mixedPayload, 251),
    ).toBe("ineligible");

    nowMs = NOW_MS + 16 * MINUTE_MS;
    expect(
      await preCheckout("pcq-s04-t04-03-xtr-approved", xtrPayload, FINAL_PAYMENT),
    ).toBe("eligible");
    expect(
      await preCheckout(
        "pcq-s04-t04-03-xtr-second-query",
        xtrPayload,
        FINAL_PAYMENT,
      ),
    ).toBe("ineligible");

    const replacementCommit = await commitFinalPayment({
      orderId: readyXtrOrderId,
      version: 3,
      funding: "xtr",
      walletAmount: 0,
      xtrAmount: FINAL_PAYMENT,
    });
    expect(replacementCommit.status).toBe(409);
    expect(replacementCommit.body.invoice).toBeUndefined();
    expect(await attemptsForOrder(readyXtrOrderId)).toHaveLength(1);
    expect(await orderStatus(readyXtrOrderId)).toBe(
      "awaiting_final_payment",
    );
  } finally {
    await database.close();
  }
}, 30_000);
