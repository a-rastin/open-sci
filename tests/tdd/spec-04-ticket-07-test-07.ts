import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-15T09:00:00.000Z");
const DECISION_MS = Date.parse("2026-03-15T09:01:00.000Z");
const LATE_MS = Date.parse("2026-03-15T09:02:00.000Z");
const CUSTOMER_ACTOR = 557_424_077;
const CUSTOMER_PHONE = "+989121242477";
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t07-late-invalidated-charge";
const DRAFT_ID = "draft-s04-t07-late-invalidated-charge";
const FINAL_ATTEMPT_ID = "attempt-s04-t07-late-final";
const FINAL_PAYLOAD_TOKEN = "payload-s04-t07-late-final";
const LATE_CHARGE_ID = "tg-charge-s04-t07-late-final-0001";
const WALLET_GRANT_ID = "grant-s04-t07-late-deposit-wallet";
const WALLET_SPEND_ID = "spend-s04-t07-late-deposit-wallet";
const SUPPORT_REQUEST =
  "Customer asked Support to cancel before paying the Final Payment";
const APPROVAL_REASON =
  "Customer cancellation approved while the Final Payment attempt was open";

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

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

test("a late verified charge on a payment attempt invalidated by Customer Cancellation is compensated and recorded against the cancelled Order without reopening it", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);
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
        return Response.json({ ok: true, result: true });
      }),
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-refunds",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["refund-decisions"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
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
        update_id: 707_600,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "707600:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const quote = {
      draft_id: DRAFT_ID,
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
    const depositAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 5 * 24 * 60 * 60_000).toISOString();
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 400, $3)",
      [WALLET_GRANT_ID, customerId, new Date(NOW_MS - 4 * 60 * 60_000).toISOString()],
    );
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, 'awaiting_final_payment', 1, $5::jsonb, $6::jsonb, $7, $8, $9)",
      [
        ORDER_ID,
        customerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({}),
        depositAt,
        acceptedAt,
        dueAt,
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
      [`${ORDER_ID}-deposit`, ORDER_ID, depositAt],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', 400, $3)",
      [`${ORDER_ID}-final`, ORDER_ID, depositAt],
    );
    await database.query(
      "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 400, $5)",
      [WALLET_SPEND_ID, customerId, ORDER_ID, WALLET_GRANT_ID, depositAt],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'active', $7::jsonb, $8)",
      [
        FINAL_ATTEMPT_ID,
        customerId,
        DRAFT_ID,
        `final_payment:${ORDER_ID}`,
        CUSTOMER_ACTOR,
        FINAL_PAYLOAD_TOKEN,
        JSON.stringify({ prices: [{ label: "final", amount: 400 }] }),
        new Date(NOW_MS - 60_000).toISOString(),
      ],
    );

    const signInResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-refunds",
          password: PASSWORD,
          totp: totpAt(TOTP_SECRET, currentTime),
        }),
      }),
    );
    expect(signInResponse.status).toBe(204);
    const cookies = signInResponse.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0]);
    const sessionCookie =
      cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    const csrfCookie =
      cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
    expect(sessionCookie).not.toBe("");
    expect(csrfCookie).not.toBe("");
    const session: Session = {
      cookie: `${sessionCookie}; ${csrfCookie}`,
      csrfToken: csrfCookie.slice("manager_csrf=".length),
    };

    const readCustomerOrderDetail = async () => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: ORDER_ID,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readCustomerOrderStatus = async () => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: ORDER_ID,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body;
    };

    currentTime = DECISION_MS;
    const cancelled = await handleDashboardRequest(
      new Request(
        `https://shop.example/managers/orders/${ORDER_ID}/cancellation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams({
            support_request: SUPPORT_REQUEST,
            decision: "approved",
            reason: APPROVAL_REASON,
            version: "1",
            totp: totpAt(TOTP_SECRET, currentTime),
          }),
        },
      ),
    );
    expect(cancelled.status).toBe(200);
    const cancelledBody = parseBody(await cancelled.text());
    expect(cancelledBody.outcome).toBe("customer_cancellation_approved");
    expect(cancelledBody.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
      version: 2,
    });

    const invalidatedAttempt = (
      await database.query<{ status: string }>(
        "select status from settlement_attempts where id = $1",
        [FINAL_ATTEMPT_ID],
      )
    ).rows[0];
    expect(invalidatedAttempt?.status).toBe("invalidated");
    const beforeLateCharge = await readCustomerOrderStatus();
    expect(beforeLateCharge.refunds).toEqual([]);

    // A verified successful charge arrives for the invalidated attempt after
    // the Order was cancelled.
    currentTime = LATE_MS;
    const lateEventUpdateId = 707_601;
    const lateEvent = await postPrivate(
      "payments/events",
      {
        update_id: lateEventUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: 400,
          invoice_payload: FINAL_PAYLOAD_TOKEN,
          telegram_payment_charge_id: LATE_CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      `${lateEventUpdateId}:successful_payment`,
    );
    expect(lateEvent.status).toBe(200);
    expect(lateEvent.body.outcome).toBe("compensation_recorded");
    expect(telegramCalls).toHaveLength(0);

    const latePaymentEvent = (
      await database.query<{ outcome: string }>(
        "select outcome from payment_events where telegram_charge_id = $1",
        [LATE_CHARGE_ID],
      )
    ).rows[0];
    expect(latePaymentEvent?.outcome).toBe("compensation_recorded");

    const compensationRequests = (
      await database.query<{
        id: string;
        order_id: string | null;
        status: string;
      }>("select id, order_id, status from refund_requests order by created_at, id")
    ).rows;
    expect(compensationRequests).toHaveLength(1);
    expect(compensationRequests[0]?.order_id).toBe(ORDER_ID);
    expect(compensationRequests[0]?.status).toBe("requested");

    const compensationAttempts = (
      await database.query<{
        telegram_charge_id: string;
        payer_telegram_id: number | string;
        amount: number | string;
        status: string;
      }>(
        "select telegram_charge_id, payer_telegram_id, amount, status from refund_attempts where refund_request_id = $1",
        [compensationRequests[0]!.id],
      )
    ).rows;
    expect(compensationAttempts).toHaveLength(1);
    expect(compensationAttempts[0]).toMatchObject({
      telegram_charge_id: LATE_CHARGE_ID,
      status: "pending",
    });
    expect(Number(compensationAttempts[0]?.payer_telegram_id)).toBe(
      CUSTOMER_ACTOR,
    );
    expect(Number(compensationAttempts[0]?.amount)).toBe(400);

    // The cancelled Order is not reopened, and its history shows the late
    // charge compensation separately from closure.
    const afterLate = await readCustomerOrderDetail();
    expect(afterLate.status).toBe("cancelled");
    expect(afterLate.version).toBe(2);
    expect(afterLate.accepted_at).toBe(acceptedAt);
    expect(afterLate.due_at).toBe(dueAt);
    expect(afterLate.first_delivered_at).toBeNull();
    const afterStatus = await readCustomerOrderStatus();
    expect(afterStatus.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
    });
    expect(afterStatus.refunds).toEqual([
      expect.objectContaining({
        id: compensationRequests[0]?.id,
        status: "requested",
      }),
    ]);
    expect(telegramCalls).toHaveLength(0);
  } finally {
    await database.close();
  }
}, 30_000);
