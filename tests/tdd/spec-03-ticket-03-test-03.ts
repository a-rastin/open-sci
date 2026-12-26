import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230650";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const MINUTE_MS = 60_000;
const ACTOR = 555_123_650;
const NEW_ACTOR = 555_123_651;

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Wallet Top-Up closes new pre-checkout approval after 15 minutes from issuance, allows an already approved attempt to settle only through the additional 5-minute window while eligible, and blocks a replacement invoice during that window", async () => {
  const database = new PGlite();

  try {
    let nowMs = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(nowMs),
      topUpLimits: { min: 10, max: 20_000 },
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

    let nextUpdateId = 104_000;
    const nextUpdate = () => nextUpdateId++;

    const startTopUp = async (actorId: number, amount: number) => {
      const updateId = nextUpdate();
      const started = await postPrivate(
        "wallet",
        {
          update_id: updateId,
          action: "start-topup",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          amount,
        },
        `${updateId}:start-topup`,
      );
      expect(started.status).toBe(200);
      expect(started.body.outcome).toBe("invoice_issued");
      const invoice = started.body.invoice as { payload?: unknown };
      const payload = String(invoice.payload ?? "");
      expect(payload.length).toBeGreaterThan(0);
      return payload;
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

    const settleTopUp = async (
      actorId: number,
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
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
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

    const readWallet = async (actorId = ACTOR) => {
      const result = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("wallet_read");
      return Number(
        (result.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 104_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "104001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    expect(await readWallet()).toBe(0);

    // Issue three Top-Up invoices at the same controlled issuance time.
    const latePayload = await startTopUp(ACTOR, 100);
    const insidePayload = await startTopUp(ACTOR, 200);
    const pastGracePayload = await startTopUp(ACTOR, 300);

    // An already approved attempt may settle through the additional five-minute
    // window only while eligible, so approve two attempts before 15 minutes.
    nowMs = NOW_MS + 14 * MINUTE_MS;
    expect(
      await preCheckout("pcq-topup-inside-window", insidePayload, 200, true),
    ).toBe("eligible");
    expect(
      await preCheckout("pcq-topup-past-grace", pastGracePayload, 300, true),
    ).toBe("eligible");

    // A new pre-checkout approval closes after 15 minutes from issuance.
    nowMs = NOW_MS + 15 * MINUTE_MS + 1_000;
    expect(
      await preCheckout("pcq-topup-fresh-late", latePayload, 100, true),
    ).toBe("ineligible");

    // A new Top-Up invoice cannot replace an approved attempt during its
    // settlement window (here 16 minutes after issuance, before the 20-minute
    // grace edge).
    nowMs = NOW_MS + 16 * MINUTE_MS;
    const replacementUpdateId = nextUpdate();
    const replacement = await postPrivate(
      "wallet",
      {
        update_id: replacementUpdateId,
        action: "start-topup",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        amount: 250,
      },
      `${replacementUpdateId}:start-topup`,
    );
    expect(replacement.status).toBe(409);
    expect(replacement.body.outcome).toBe("conflict");
    expect(await readWallet()).toBe(0);

    // A success at the exact 20-minute grace edge settles an attempt approved
    // before 15 minutes and grants equal Top-Up credit.
    nowMs = NOW_MS + 20 * MINUTE_MS;
    expect(
      await settleTopUp(
        ACTOR,
        "tg-charge-s03-t03-topup-grace-inside-0001",
        insidePayload,
        200,
      ),
    ).toBe("settled");
    expect(await readWallet()).toBe(200);

    // One millisecond past the grace edge grants no credit.
    nowMs = NOW_MS + 20 * MINUTE_MS + 1;
    expect(
      await settleTopUp(
        ACTOR,
        "tg-charge-s03-t03-topup-past-grace-0002",
        pastGracePayload,
        300,
      ),
    ).toBe("not_applicable");
    expect(await readWallet()).toBe(200);

    // After the previous approved attempts' settlement windows have expired, a
    // new Top-Up invoice is allowed again. It can be approved before 15 minutes,
    // but loses eligibility if the Customer's active association is revoked
    // before it settles inside its grace window; the late verified charge is
    // compensated with a full XTR refund request instead of settling.
    nowMs = NOW_MS + 21 * MINUTE_MS;
    const revokedPayload = await startTopUp(ACTOR, 400);
    nowMs = NOW_MS + 35 * MINUTE_MS;
    expect(
      await preCheckout(
        "pcq-topup-revoked-association",
        revokedPayload,
        400,
        true,
      ),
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
      await settleTopUp(
        ACTOR,
        "tg-charge-s03-t03-topup-revoked-association-0003",
        revokedPayload,
        400,
      ),
    ).toBe("compensation_recorded");
    // The replacement active association for the same Customer can read the
    // Wallet, and the revoked-association charge granted no credit.
    expect(await readWallet(NEW_ACTOR)).toBe(200);
  } finally {
    await database.close();
  }
}, 30_000);
