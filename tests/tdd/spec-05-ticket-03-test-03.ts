import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const SUBMIT_MS = CUTOFF_MS;
const REVIEW_MS = Date.parse("2026-02-28T10:10:00.000Z");
const COMMIT_WITHDRAW_MS = Date.parse("2026-02-28T10:20:00.000Z");
const WITHDRAW_MS = Date.parse("2026-02-28T10:30:00.000Z");
const WITHDRAW_LATE_CHARGE_MS = Date.parse("2026-02-28T10:40:00.000Z");
const COMMIT_DECLINE_MS = Date.parse("2026-02-28T10:50:00.000Z");
const DECLINE_MS = Date.parse("2026-02-28T11:00:00.000Z");
const DECLINE_LATE_CHARGE_MS = Date.parse("2026-02-28T11:10:00.000Z");
const OWNER_ACTOR = 561_570_303;
const OWNER_PHONE = "+989121257303";
const WITHDRAW_ORDER_ID = "order-s05-t03-withdraw-unpaid-hold";
const DECLINE_ORDER_ID = "order-s05-t03-decline-unpaid-hold";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const DECLINE_REASON = "The requested changes are outside the revision scope.";
const HOUR_MS = 60 * 60_000;

type Session = { cookie: string; csrfToken: string };

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("closing an unpaid Paid Revision Request before confirmation by Customer withdrawal or authorized Manager decline invalidates its active settlement attempt and releases its Wallet Credit hold, restoring the spendable Wallet balance so a late verified Telegram Stars charge is compensated without reopening the closed request", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = SUBMIT_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
      ],
      database,
      now: () => new Date(currentTimeMs),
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
      return { status: response.status, body: parseBody(text) };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 820_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "820001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const seedDeliveredOrder = async (orderId: string) => {
      const quote = {
        draft_id: `draft-${orderId}`,
        draft_version: 1,
        service: "article-writing",
        degree: "all",
        option: "standard",
        total: 800,
        delivery_days: 7,
        deposit_amount: 400,
        final_payment_amount: 400,
        catalog_version: 1,
      };
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, first_delivered_at, free_revision_closes_at) values ($1, $2, $3, $4, 'delivered', 4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)",
        [
          orderId,
          customerId,
          quote.draft_id,
          quote.service,
          JSON.stringify(quote),
          JSON.stringify({}),
          new Date(DELIVERED_AT_MS - 3 * 24 * HOUR_MS).toISOString(),
          new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
          new Date(DELIVERED_AT_MS + 5 * 24 * HOUR_MS).toISOString(),
          new Date(DELIVERED_AT_MS).toISOString(),
          new Date(CUTOFF_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
        [
          `${orderId}-deposit`,
          orderId,
          new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
        [
          `${orderId}-final`,
          orderId,
          new Date(DELIVERED_AT_MS - HOUR_MS).toISOString(),
        ],
      );
    };

    await seedDeliveredOrder(WITHDRAW_ORDER_ID);
    await seedDeliveredOrder(DECLINE_ORDER_ID);
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      ["grant-s05-t03-unpaid-holds", customerId, new Date(SUBMIT_MS).toISOString()],
    );

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars ?? NaN);
    };

    const readCustomerOrder = async (orderId: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readOrderStatus = async (orderId: string) => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body as Record<string, any>;
    };

    const submitRevision = (orderId: string, updateId: number) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          order_id: orderId,
          content: REVISION_TEXT,
        },
        `${updateId}:submit-revision-request`,
      );

    const signInManager = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, currentTimeMs),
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

    const postRevisionAction = (
      session: Session,
      revisionId: string,
      action: "review" | "decline",
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/revision-requests/${revisionId}/${action}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrfToken,
            },
            body: new URLSearchParams(fields),
          },
        ),
      );

    const withdrawRevision = (revisionId: string, updateId: number) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "withdraw-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          revision_request_id: revisionId,
        },
        `${updateId}:withdraw-revision-request`,
      );

    const commitWalletCheckout = async (
      revisionId: string,
      updateId: number,
    ) => {
      const response = await postPrivate(
        "payments/checkout",
        {
          update_id: updateId,
          action: "commit-checkout",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          revision_request_id: revisionId,
          version: 1,
          funding: "wallet",
          expected_split: { wallet_amount: 120, xtr_amount: 230 },
        },
        `${updateId}:commit-checkout`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("invoice_issued");
      return response.body.invoice as Record<string, any>;
    };

    const ingestLateCharge = async (
      chargeId: string,
      payload: string,
      updateId: number,
    ) => {
      const response = await postPrivate(
        "payments/events",
        {
          update_id: updateId,
          action: "ingest-payment-event",
          kind: "successful_payment",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          payment: {
            currency: "XTR",
            total_amount: 230,
            invoice_payload: payload,
            telegram_payment_charge_id: chargeId,
            provider_payment_charge_id: "",
          },
        },
        `${updateId}:successful_payment`,
      );
      expect(response.status).toBe(200);
      return response.body.outcome as string;
    };

    expect(await readWallet()).toBe(120);
    const withdrawalSubmitted = await submitRevision(WITHDRAW_ORDER_ID, 820_010);
    expect(withdrawalSubmitted.status).toBe(200);
    expect(withdrawalSubmitted.body.outcome).toBe("revision_request_submitted");
    const withdrawalRevision =
      withdrawalSubmitted.body.revision_request as Record<string, any>;
    expect(withdrawalRevision).toMatchObject({
      order_id: WITHDRAW_ORDER_ID,
      status: "open",
      kind: "paid",
      fee_stars: 350,
    });

    const declineSubmitted = await submitRevision(DECLINE_ORDER_ID, 820_011);
    expect(declineSubmitted.status).toBe(200);
    expect(declineSubmitted.body.outcome).toBe("revision_request_submitted");
    const declineRevision =
      declineSubmitted.body.revision_request as Record<string, any>;
    expect(declineRevision).toMatchObject({
      order_id: DECLINE_ORDER_ID,
      status: "open",
      kind: "paid",
      fee_stars: 350,
    });

    const fulfilment = await signInManager("manager-fulfilment");

    currentTimeMs = REVIEW_MS;
    for (const revisionId of [withdrawalRevision.id, declineRevision.id]) {
      const reviewed = await postRevisionAction(
        fulfilment,
        revisionId,
        "review",
        { content_version: "1" },
      );
      expect(reviewed.status).toBe(200);
      expect(parseBody(await reviewed.text()).outcome).toBe(
        "revision_request_reviewed",
      );
    }

    // A mixed Wallet Credit and Telegram Stars checkout holds 120 Stars of
    // Wallet Credit while waiting for the verified Telegram Stars charge.
    currentTimeMs = COMMIT_WITHDRAW_MS;
    const withdrawalInvoice = await commitWalletCheckout(
      withdrawalRevision.id,
      820_020,
    );
    expect(withdrawalInvoice.prices).toEqual([
      expect.objectContaining({ amount: 230 }),
    ]);
    expect(await readWallet()).toBe(0);

    currentTimeMs = WITHDRAW_MS;
    const withdrawn = await withdrawRevision(withdrawalRevision.id, 820_021);
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.outcome).toBe("revision_request_withdrawn");
    expect(withdrawn.body.revision_request).toMatchObject({
      id: withdrawalRevision.id,
      order_id: WITHDRAW_ORDER_ID,
      status: "withdrawn",
      kind: "paid",
      fee_stars: 350,
      payment_status: "unpaid",
      confirmed_at: null,
      due_at: null,
    });
    expect(await readWallet()).toBe(120);

    // A late verified charge for the invalidated attempt is compensated
    // without reopening the withdrawn request or applying the payment.
    currentTimeMs = WITHDRAW_LATE_CHARGE_MS;
    expect(
      await ingestLateCharge(
        "charge-s05-t03-withdrawn-unpaid-attempt",
        withdrawalInvoice.payload,
        820_022,
      ),
    ).toBe("compensation_recorded");
    expect(await readWallet()).toBe(120);
    expect(
      await ingestLateCharge(
        "charge-s05-t03-withdrawn-unpaid-attempt",
        withdrawalInvoice.payload,
        820_023,
      ),
    ).toBe("duplicate");
    const withdrawalStatus = await readOrderStatus(WITHDRAW_ORDER_ID);
    expect(withdrawalStatus.refunds).toHaveLength(1);
    expect(withdrawalStatus.refunds[0]).toMatchObject({
      status: "requested",
    });
    const withdrawalDetail = await readCustomerOrder(WITHDRAW_ORDER_ID);
    expect(withdrawalDetail.revision_requests).toHaveLength(1);
    expect(withdrawalDetail.revision_requests[0]).toMatchObject({
      id: withdrawalRevision.id,
      status: "withdrawn",
      payment_status: "unpaid",
      confirmed_at: null,
      due_at: null,
    });

    // Manager decline likewise invalidates the active attempt and releases
    // the Wallet hold before any verified charge arrives.
    currentTimeMs = COMMIT_DECLINE_MS;
    const declineInvoice = await commitWalletCheckout(
      declineRevision.id,
      820_030,
    );
    expect(declineInvoice.prices).toEqual([
      expect.objectContaining({ amount: 230 }),
    ]);
    expect(await readWallet()).toBe(0);

    currentTimeMs = DECLINE_MS;
    const declineManager = await signInManager("manager-fulfilment");
    const declined = await postRevisionAction(
      declineManager,
      declineRevision.id,
      "decline",
      { content_version: "1", reason: DECLINE_REASON },
    );
    expect(declined.status).toBe(200);
    expect(parseBody(await declined.text()).outcome).toBe(
      "revision_request_declined",
    );
    expect(await readWallet()).toBe(120);

    currentTimeMs = DECLINE_LATE_CHARGE_MS;
    expect(
      await ingestLateCharge(
        "charge-s05-t03-declined-unpaid-attempt",
        declineInvoice.payload,
        820_031,
      ),
    ).toBe("compensation_recorded");
    expect(await readWallet()).toBe(120);
    const declineStatus = await readOrderStatus(DECLINE_ORDER_ID);
    expect(declineStatus.refunds).toHaveLength(1);
    expect(declineStatus.refunds[0]).toMatchObject({ status: "requested" });
    const declineDetail = await readCustomerOrder(DECLINE_ORDER_ID);
    expect(declineDetail.revision_requests).toHaveLength(1);
    expect(declineDetail.revision_requests[0]).toMatchObject({
      id: declineRevision.id,
      status: "declined",
      reason: DECLINE_REASON,
      payment_status: "unpaid",
      confirmed_at: null,
      due_at: null,
    });
  } finally {
    await database.close();
  }
}, 30_000);
