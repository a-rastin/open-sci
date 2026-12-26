import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const BOT_TOKEN = "test-bot-token";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const FREE_SUBMIT_MS = Date.parse("2026-02-28T08:00:00.000Z");
const FREE_REVIEW_MS = Date.parse("2026-02-28T08:10:00.000Z");
const CONFIRM_RACE_MS = Date.parse("2026-02-28T08:20:00.000Z");
const REPLACEMENT_MS = Date.parse("2026-02-28T08:30:00.000Z");
const PAID_SUBMIT_MS = CUTOFF_MS;
const PAID_REVIEW_MS = Date.parse("2026-02-28T10:10:00.000Z");
const PAID_COMMIT_MS = Date.parse("2026-02-28T10:15:00.000Z");
const SETTLEMENT_RACE_MS = Date.parse("2026-02-28T10:20:00.000Z");
const OWNER_ACTOR = 561_570_501;
const OWNER_PHONE = "+989121257501";
const CONFIRM_RACE_ORDER_ID = "order-s05-t03-race-confirm";
const SETTLEMENT_RACE_ORDER_ID = "order-s05-t03-race-settlement";
const CHARGE_ID = "tg-charge-s05-t03-race-settlement-xtr";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const DECLINE_REASON = "The requested changes are outside the revision scope.";
const WALLET_PORTION = 120;
const XTR_PORTION = 230;
const HOUR_MS = 60 * 60_000;

type Session = { cookie: string; csrfToken: string };
type ParsedResponse = { status: number; body: Record<string, any> };
type TelegramCall = { method: string; body: Record<string, unknown> };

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

test("closure racing Manager confirmation or Paid Revision settlement under PostgreSQL locking produces one consistent outcome that never reopens the request, duplicates refunds, or leaves funds unresolved", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = FREE_SUBMIT_MS;
    const telegramCalls: TelegramCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const method = new URL(request.url).pathname.split("/").pop() ?? "";
        const rawBody = await request.clone().text();
        const body = rawBody
          ? (JSON.parse(rawBody) as Record<string, unknown>)
          : {};
        telegramCalls.push({ method, body });
        if (method === "refundStarPayment") {
          return Response.json({ ok: true, result: true });
        }
        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
      botToken: BOT_TOKEN,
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
      botToken: BOT_TOKEN,
    });

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ): Promise<ParsedResponse> => {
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
        update_id: 822_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "822001:verify-contact",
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

    await seedDeliveredOrder(CONFIRM_RACE_ORDER_ID);
    await seedDeliveredOrder(SETTLEMENT_RACE_ORDER_ID);
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', $3, $4)",
      [
        "grant-s05-t03-race-wallet",
        customerId,
        WALLET_PORTION,
        new Date(FREE_SUBMIT_MS - 1_000).toISOString(),
      ],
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

    const readCustomerOrderDetail = async (orderId: string) => {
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

    const signInManager = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-fulfilment",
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

    const postRevisionAction = async (
      session: Session,
      revisionId: string,
      action: "review" | "confirm" | "decline",
      fields: Record<string, string>,
    ): Promise<ParsedResponse> => {
      const response = await handleDashboardRequest(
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
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    const readManagerOrderDetail = async (session: Session, orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      return body.order as Record<string, any>;
    };

    const submitRevision = async (orderId: string, updateId: number) =>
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

    const withdrawRevision = async (revisionId: string, updateId: number) =>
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

    const commitMixedCheckout = async (revisionId: string, updateId: number) => {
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
          expected_split: {
            wallet_amount: WALLET_PORTION,
            xtr_amount: XTR_PORTION,
          },
        },
        `${updateId}:commit-checkout`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("invoice_issued");
      return response.body.invoice as Record<string, any>;
    };

    const ingestSuccessfulCharge = async (
      payload: string,
      updateId: number,
    ): Promise<ParsedResponse> =>
      postPrivate(
        "payments/events",
        {
          update_id: updateId,
          action: "ingest-payment-event",
          kind: "successful_payment",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          payment: {
            currency: "XTR",
            total_amount: XTR_PORTION,
            invoice_payload: payload,
            telegram_payment_charge_id: CHARGE_ID,
            provider_payment_charge_id: "",
          },
        },
        `${updateId}:successful_payment`,
      );

    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");

    // Race 1: Customer withdrawal closes a reviewed Free Revision Request at
    // the same time a Manager confirms it. Exactly one transition commits.
    currentTimeMs = FREE_SUBMIT_MS;
    const freeSubmitted = await submitRevision(CONFIRM_RACE_ORDER_ID, 822_010);
    expect(freeSubmitted.status).toBe(200);
    expect(freeSubmitted.body.outcome).toBe("revision_request_submitted");
    const freeRevision = freeSubmitted.body.revision_request as Record<string, any>;
    expect(freeRevision).toMatchObject({
      order_id: CONFIRM_RACE_ORDER_ID,
      status: "open",
      kind: "free",
      fee_stars: 0,
    });

    currentTimeMs = FREE_REVIEW_MS;
    const fulfilReview = await signInManager();
    const freeReviewed = await postRevisionAction(
      fulfilReview,
      freeRevision.id,
      "review",
      { content_version: "1" },
    );
    expect(freeReviewed.status).toBe(200);
    expect(freeReviewed.body.outcome).toBe("revision_request_reviewed");

    currentTimeMs = CONFIRM_RACE_MS;
    const [withdrawResult, confirmResult] = await Promise.all([
      withdrawRevision(freeRevision.id, 822_011),
      postRevisionAction(fulfilReview, freeRevision.id, "confirm", {
        content_version: "1",
      }),
    ]);
    expect([withdrawResult.status, confirmResult.status].sort()).toEqual([
      200, 409,
    ]);
    const withdrawalWon = withdrawResult.status === 200;

    const confirmRaceDetail = await readCustomerOrderDetail(
      CONFIRM_RACE_ORDER_ID,
    );
    expect(confirmRaceDetail.revision_requests).toHaveLength(1);
    const confirmRaceManagerDetail = await readManagerOrderDetail(
      fulfilReview,
      CONFIRM_RACE_ORDER_ID,
    );
    expect(confirmRaceManagerDetail.revision_requests).toHaveLength(1);

    if (withdrawalWon) {
      expect(withdrawResult.body.outcome).toBe("revision_request_withdrawn");
      expect(confirmResult.status).toBe(409);
      for (const detail of [confirmRaceDetail, confirmRaceManagerDetail]) {
        expect(detail.revision_requests[0]).toMatchObject({
          id: freeRevision.id,
          status: "withdrawn",
          confirmed_at: null,
          due_at: null,
        });
      }
    } else {
      expect(confirmResult.body.outcome).toBe("revision_request_confirmed");
      expect(withdrawResult.status).toBe(409);
      expect(withdrawResult.body.outcome).toBe("conflict");
      for (const detail of [confirmRaceDetail, confirmRaceManagerDetail]) {
        expect(detail.revision_requests[0]).toMatchObject({
          id: freeRevision.id,
          status: "confirmed",
          confirmed_at: new Date(CONFIRM_RACE_MS).toISOString(),
          due_at: new Date(CONFIRM_RACE_MS + 96 * HOUR_MS).toISOString(),
        });
      }
    }

    // The racing outcome also settles Free Revision eligibility consistently:
    // a withdrawn request releases the reservation while a confirmed request
    // consumes it, even though the replacement arrives before the cutoff.
    currentTimeMs = REPLACEMENT_MS;
    const replacement = await submitRevision(CONFIRM_RACE_ORDER_ID, 822_012);
    expect(replacement.status).toBe(200);
    expect(replacement.body.outcome).toBe("revision_request_submitted");
    expect(replacement.body.revision_request).toMatchObject({
      order_id: CONFIRM_RACE_ORDER_ID,
      status: "open",
      kind: withdrawalWon ? "free" : "paid",
      fee_stars: withdrawalWon ? 0 : 350,
    });

    // Race 2: Manager decline closes a reviewed Paid Revision Request at the
    // same time its mixed-funding Telegram settlement arrives. Both handlers
    // finish with one closed request, restored Wallet Credit, and one refund
    // path for the verified charge.
    currentTimeMs = PAID_SUBMIT_MS;
    const paidSubmitted = await submitRevision(
      SETTLEMENT_RACE_ORDER_ID,
      822_020,
    );
    expect(paidSubmitted.status).toBe(200);
    expect(paidSubmitted.body.outcome).toBe("revision_request_submitted");
    const paidRevision = paidSubmitted.body.revision_request as Record<string, any>;
    expect(paidRevision).toMatchObject({
      order_id: SETTLEMENT_RACE_ORDER_ID,
      status: "open",
      kind: "paid",
      fee_stars: 350,
    });

    currentTimeMs = PAID_REVIEW_MS;
    const paidManager = await signInManager();
    const paidReviewed = await postRevisionAction(
      paidManager,
      paidRevision.id,
      "review",
      { content_version: "1" },
    );
    expect(paidReviewed.status).toBe(200);
    expect(paidReviewed.body.outcome).toBe("revision_request_reviewed");

    currentTimeMs = PAID_COMMIT_MS;
    const invoice = await commitMixedCheckout(paidRevision.id, 822_021);
    expect(await readWallet()).toBe(0);

    currentTimeMs = SETTLEMENT_RACE_MS;
    const [ingestResult, declineResult] = await Promise.all([
      ingestSuccessfulCharge(invoice.payload, 822_022),
      postRevisionAction(paidManager, paidRevision.id, "decline", {
        content_version: "1",
        reason: DECLINE_REASON,
      }),
    ]);
    expect(declineResult.status).toBe(200);
    expect(declineResult.body.outcome).toBe("revision_request_declined");
    expect(ingestResult.status).toBe(200);
    expect(["settled", "compensation_recorded"]).toContain(
      ingestResult.body.outcome,
    );
    const settledBeforeClosure = ingestResult.body.outcome === "settled";

    expect(await readWallet()).toBe(WALLET_PORTION);
    const settlementStatus = await readOrderStatus(SETTLEMENT_RACE_ORDER_ID);
    expect(settlementStatus.order).toMatchObject({
      id: SETTLEMENT_RACE_ORDER_ID,
      status: "delivered",
    });
    expect(settlementStatus.refunds).toHaveLength(1);
    expect(settlementStatus.refunds[0]).toMatchObject({
      status: settledBeforeClosure ? "confirmed" : "requested",
    });

    const settlementDetail = await readCustomerOrderDetail(
      SETTLEMENT_RACE_ORDER_ID,
    );
    expect(settlementDetail.status).toBe("delivered");
    expect(settlementDetail.revision_requests).toHaveLength(1);
    expect(settlementDetail.revision_requests[0]).toMatchObject({
      id: paidRevision.id,
      status: "declined",
      reason: DECLINE_REASON,
      payment_status: settledBeforeClosure ? "settled" : "unpaid",
      confirmed_at: null,
      due_at: null,
    });
    const settlementManagerDetail = await readManagerOrderDetail(
      paidManager,
      SETTLEMENT_RACE_ORDER_ID,
    );
    expect(settlementManagerDetail.revision_requests[0]).toMatchObject({
      id: paidRevision.id,
      status: "declined",
      confirmed_at: null,
      due_at: null,
    });

    const raceRefundCalls = refundCalls().filter(
      (call) => call.body.telegram_payment_charge_id === CHARGE_ID,
    );
    expect(raceRefundCalls).toHaveLength(settledBeforeClosure ? 1 : 0);
    if (settledBeforeClosure) {
      expect(raceRefundCalls[0]?.body).toMatchObject({
        user_id: OWNER_ACTOR,
        telegram_payment_charge_id: CHARGE_ID,
      });
    }

    // Replaying either side of the race cannot reopen the request, create a
    // second refund path, or send another Telegram refund.
    const replayCharge = await ingestSuccessfulCharge(invoice.payload, 822_023);
    expect(replayCharge.status).toBe(200);
    expect(replayCharge.body.outcome).toBe("duplicate");
    const replayDecline = await postRevisionAction(
      paidManager,
      paidRevision.id,
      "decline",
      { content_version: "1", reason: DECLINE_REASON },
    );
    expect(replayDecline.status).toBe(409);
    expect(await readWallet()).toBe(WALLET_PORTION);
    const afterReplayStatus = await readOrderStatus(SETTLEMENT_RACE_ORDER_ID);
    expect(afterReplayStatus.refunds).toHaveLength(1);
    expect(
      refundCalls().filter(
        (call) => call.body.telegram_payment_charge_id === CHARGE_ID,
      ),
    ).toHaveLength(settledBeforeClosure ? 1 : 0);
    const afterReplayDetail = await readCustomerOrderDetail(
      SETTLEMENT_RACE_ORDER_ID,
    );
    expect(afterReplayDetail.revision_requests).toHaveLength(1);
    expect(afterReplayDetail.revision_requests[0]).toMatchObject({
      id: paidRevision.id,
      status: "declined",
      confirmed_at: null,
      due_at: null,
    });
  } finally {
    await database.close();
  }
}, 30_000);
