import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230750";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const MINUTE_MS = 60_000;
const ACTOR = 555_123_750;
const NEW_ACTOR = 555_123_751;

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("Final Payment and Paid Revision charge subjects share the non-Deposit 15-minute approval window and 5-minute approved settlement grace while eligible, and eligibility loss prevents settlement or credit", async () => {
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
      return { status: response.status, body: parseRecordBody(text) };
    };

    let nextUpdateId = 114_000;
    const nextUpdate = () => nextUpdateId++;

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 114_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "114001:verify-contact",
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

    const seedFinalPaymentSubject = async (
      suffix: string,
      amount: number,
      createdAtMs: number,
    ) => {
      const orderId = `order-s03-t03-fp-${suffix}`;
      const draftId = `draft-s03-t03-fp-${suffix}`;
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, quote, created_at) values ($1, $2, $3, 'thesis-writing', 'awaiting_final_payment', $4::jsonb, $5)",
        [
          orderId,
          customerId,
          draftId,
          JSON.stringify({ total: 1000, deposit_amount: 500, final_payment_amount: 500 }),
          new Date(createdAtMs).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 500, $3)",
        [`inst-deposit-${suffix}`, orderId, new Date(createdAtMs).toISOString()],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', 500, $3)",
        [`inst-final-${suffix}`, orderId, new Date(createdAtMs).toISOString()],
      );
      const attemptId = `attempt-fp-${suffix}`;
      const payload = `payload-fp-${suffix}`;
      await database.query(
        "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', $6, $7, 'active', $8::jsonb, $9)",
        [
          attemptId,
          customerId,
          draftId,
          `final_payment:${orderId}`,
          ACTOR,
          amount,
          payload,
          JSON.stringify({
            payload,
            provider_token: "",
            currency: "XTR",
            prices: [{ label: "Final Payment", amount }],
          }),
          new Date(createdAtMs).toISOString(),
        ],
      );
      return { orderId, payload };
    };

    const seedPaidRevisionSubject = async (
      suffix: string,
      amount: number,
      createdAtMs: number,
    ) => {
      const attemptId = `attempt-pr-${suffix}`;
      const payload = `payload-pr-${suffix}`;
      await database.query(
        "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, '', $3, $4, 'xtr', $5, $6, 'active', $7::jsonb, $8)",
        [
          attemptId,
          customerId,
          `paid_revision:revision-s03-t03-${suffix}`,
          ACTOR,
          amount,
          payload,
          JSON.stringify({
            payload,
            provider_token: "",
            currency: "XTR",
            prices: [{ label: "Paid Revision", amount }],
          }),
          new Date(createdAtMs).toISOString(),
        ],
      );
      return { attemptId, payload };
    };

    const preCheckout = async (
      queryId: string,
      payload: string,
      amount: number,
      member: boolean,
    ) => {
      const result = await postPrivate(
        "customer-identity/pre-checkout-eligibility",
        {
          action: "pre-checkout-eligibility",
          query_id: queryId,
          actor: { telegram_id: ACTOR },
          attempt_id: payload,
          currency: "XTR",
          total_amount: amount,
          member,
        },
      );
      expect(result.status).toBe(200);
      return result.body.outcome;
    };

    const settle = async (
      chargeId: string,
      payload: string,
      amount: number,
    ) => {
      const updateId = nextUpdate();
      const result = await postPrivate(
        "payments/events",
        {
          update_id: updateId,
          action: "ingest-payment-event",
          kind: "successful_payment",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          payment: {
            currency: "XTR",
            total_amount: amount,
            invoice_payload: payload,
            telegram_payment_charge_id: chargeId,
            provider_payment_charge_id: "",
          },
        },
        `${updateId}:successful_payment`,
      );
      expect(result.status).toBe(200);
      return result.body.outcome;
    };

    const attemptStatus = async (attemptId: string) => {
      const result = await database.query<{ status: string }>(
        "select status from settlement_attempts where id = $1",
        [attemptId],
      );
      return result.rows[0]?.status;
    };

    const installmentStatus = async (installmentId: string) => {
      const result = await database.query<{ status: string }>(
        "select status from installment_payments where id = $1",
        [installmentId],
      );
      return result.rows[0]?.status;
    };

    const walletGrants = async () => {
      const result = await database.query<{ count: number }>(
        "select count(*)::int as count from wallet_grants",
      );
      return Number(result.rows[0]?.count ?? 0);
    };

    // Controlled eligible Final Payment and Paid Revision charge subjects are
    // prepared directly in local PostgreSQL so production readiness and review
    // guards from Spec 04 and Spec 05 are not required.
    const fpInside = await seedFinalPaymentSubject("inside", 500, NOW_MS);
    const fpLate = await seedFinalPaymentSubject("late", 500, NOW_MS);
    const fpPastGrace = await seedFinalPaymentSubject("past-grace", 500, NOW_MS);
    const prInside = await seedPaidRevisionSubject("inside", 100, NOW_MS);
    const prLate = await seedPaidRevisionSubject("late", 100, NOW_MS);
    const prPastGrace = await seedPaidRevisionSubject("past-grace", 100, NOW_MS);
    const ordersBefore = (
      await database.query<{ count: number }>(
        "select count(*)::int as count from orders",
      )
    ).rows[0]?.count;

    // Approve the attempts that will settle inside their grace windows before
    // the 15-minute new-approval cutoff.
    nowMs = NOW_MS + 14 * MINUTE_MS;
    expect(
      await preCheckout("pcq-fp-inside", fpInside.payload, 500, true),
    ).toBe("eligible");
    expect(
      await preCheckout("pcq-fp-past-grace", fpPastGrace.payload, 500, true),
    ).toBe("eligible");
    expect(
      await preCheckout("pcq-pr-inside", prInside.payload, 100, true),
    ).toBe("eligible");
    expect(
      await preCheckout("pcq-pr-past-grace", prPastGrace.payload, 100, true),
    ).toBe("eligible");

    // New pre-checkout approval closes after 15 minutes for both non-Deposit
    // subjects.
    nowMs = NOW_MS + 15 * MINUTE_MS + 1_000;
    expect(await preCheckout("pcq-fp-late", fpLate.payload, 500, true)).toBe(
      "ineligible",
    );
    expect(await preCheckout("pcq-pr-late", prLate.payload, 100, true)).toBe(
      "ineligible",
    );

    // At the exact 20-minute grace edge, an attempt approved before 15 minutes
    // settles for Final Payment and Paid Revision.
    nowMs = NOW_MS + 20 * MINUTE_MS;
    expect(
      await settle("tg-charge-s03-t03-fp-grace-inside-0001", fpInside.payload, 500),
    ).toBe("settled");
    expect(await attemptStatus("attempt-fp-inside")).toBe("settled");
    expect(await installmentStatus("inst-final-inside")).toBe("settled");
    expect(
      await settle("tg-charge-s03-t03-pr-grace-inside-0002", prInside.payload, 100),
    ).toBe("settled");
    expect(await attemptStatus("attempt-pr-inside")).toBe("settled");
    expect(await walletGrants()).toBe(0);
    expect(
      (
        await database.query<{ count: number }>(
          "select count(*)::int as count from orders",
        )
      ).rows[0]?.count,
    ).toBe(ordersBefore);

    // One millisecond past the grace edge grants no settlement or credit for
    // either subject: a stale Final Payment charge is compensated while a
    // stale Paid Revision stays not applicable, and both outstanding subjects
    // are unchanged.
    nowMs = NOW_MS + 20 * MINUTE_MS + 1;
    expect(
      await settle("tg-charge-s03-t03-fp-past-grace-0003", fpPastGrace.payload, 500),
    ).toBe("compensation_recorded");
    expect(
      await settle("tg-charge-s03-t03-pr-past-grace-0004", prPastGrace.payload, 100),
    ).toBe("not_applicable");
    expect(await attemptStatus("attempt-fp-past-grace")).toBe("active");
    expect(await installmentStatus("inst-final-past-grace")).toBe("outstanding");
    expect(await attemptStatus("attempt-pr-past-grace")).toBe("active");
    expect(await walletGrants()).toBe(0);

    // Later eligible attempts lose eligibility when the Customer's active
    // association is revoked before settlement inside their grace window;
    // transfer approval invalidates those attempts and late verified charges
    // are compensated with full XTR refund requests instead of settling.
    nowMs = NOW_MS + 21 * MINUTE_MS;
    const fpRevoked = await seedFinalPaymentSubject("revoked", 500, nowMs);
    const prRevoked = await seedPaidRevisionSubject("revoked", 100, nowMs);
    nowMs = NOW_MS + 35 * MINUTE_MS;
    expect(
      await preCheckout("pcq-fp-revoked", fpRevoked.payload, 500, true),
    ).toBe("eligible");
    expect(
      await preCheckout("pcq-pr-revoked", prRevoked.payload, 100, true),
    ).toBe("eligible");

    const pendingTransferUpdateId = nextUpdate();
    const pendingTransfer = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: pendingTransferUpdateId,
        action: "verify-contact",
        actor: { telegram_id: NEW_ACTOR },
        chat: { id: NEW_ACTOR, type: "private" },
        contact: { user_id: NEW_ACTOR, phone_number: PHONE },
      },
      `${pendingTransferUpdateId}:verify-contact`,
    );
    expect(pendingTransfer.status).toBe(202);
    expect(pendingTransfer.body.outcome).toBe("transfer_pending");

    const transferUpdateId = nextUpdate();
    const transferApproved = await postPrivate(
      "customer-identity/approve-transfer",
      {
        update_id: transferUpdateId,
        action: "approve-transfer",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        approval_token: String(pendingTransfer.body.approval_token ?? ""),
      },
      `${transferUpdateId}:approve-transfer`,
    );
    expect(transferApproved.status).toBe(200);
    expect(transferApproved.body.outcome).toBe("transfer_approved");

    nowMs = NOW_MS + 37 * MINUTE_MS;
    expect(
      await settle("tg-charge-s03-t03-fp-revoked-0005", fpRevoked.payload, 500),
    ).toBe("compensation_recorded");
    expect(
      await settle("tg-charge-s03-t03-pr-revoked-0006", prRevoked.payload, 100),
    ).toBe("compensation_recorded");
    expect(await attemptStatus("attempt-fp-revoked")).toBe("invalidated");
    expect(await installmentStatus("inst-final-revoked")).toBe("outstanding");
    expect(await attemptStatus("attempt-pr-revoked")).toBe("invalidated");
    expect(await walletGrants()).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
