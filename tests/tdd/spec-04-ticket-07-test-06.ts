import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-14T09:00:00.000Z");
const DECISION_MS = Date.parse("2026-03-14T09:01:00.000Z");
const CUSTOMER_ACTOR = 557_424_076;
const CUSTOMER_PHONE = "+989121242476";
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t07-repeated-decisions";
const DRAFT_ID = "draft-s04-t07-repeated-decisions";
const DEPOSIT_CHARGE_ID = "tg-charge-s04-t07-repeat-deposit-0001";
const DEPOSIT_ATTEMPT_ID = "attempt-s04-t07-repeat-deposit";
const SUPPORT_REQUEST =
  "Customer asked Support to cancel the Order before delivery";
const APPROVAL_REASON = "Customer cancellation approved before delivery";
const LATER_SUPPORT_REQUEST = "A later duplicate Support request";
const LATER_REASON = "Attempt to overwrite the closed decision";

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

test("repeated Customer Cancellation decisions on an already-cancelled Order are rejected with the current version and cannot overwrite the recorded decision, audit, or refund outcome", async () => {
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

        if (method === "refundStarPayment") {
          return Response.json({ ok: true, result: true });
        }

        throw new Error(`unexpected Telegram call ${method}`);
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
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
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
        update_id: 707_500,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "707500:verify-contact",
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
    const depositAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 6 * 24 * 60 * 60_000).toISOString();
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, 'in_progress', 1, $5::jsonb, $6::jsonb, $7, $8, $9)",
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
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        DEPOSIT_CHARGE_ID,
        ORDER_ID,
        CUSTOMER_ACTOR,
        JSON.stringify({ amount: 400 }),
        depositAt,
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'settled', $7::jsonb, $8)",
      [
        DEPOSIT_ATTEMPT_ID,
        customerId,
        DRAFT_ID,
        `deposit:${DRAFT_ID}`,
        CUSTOMER_ACTOR,
        "payload-s04-t07-repeat-deposit",
        JSON.stringify({ prices: [{ label: "deposit", amount: 400 }] }),
        depositAt,
      ],
    );

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, currentTime),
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

    const refundsManager = await signIn("manager-refunds");
    const fulfilmentManager = await signIn("manager-fulfilment");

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

    const readManagerOrderDetail = async () => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: { Cookie: fulfilmentManager.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const postCancellation = (fields: URLSearchParams) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${ORDER_ID}/cancellation`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: refundsManager.cookie,
              "X-CSRF-Token": refundsManager.csrfToken,
            },
            body: fields,
          },
        ),
      );

    currentTime = DECISION_MS;
    const firstFields = new URLSearchParams({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    firstFields.append("refund_xtr_charge_id", DEPOSIT_CHARGE_ID);
    const approved = await postCancellation(firstFields);
    expect(approved.status).toBe(200);
    const approvedBody = parseBody(await approved.text());
    expect(approvedBody.outcome).toBe("customer_cancellation_approved");
    expect(approvedBody.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
      version: 2,
    });
    expect(
      telegramCalls.filter((call) => call.method === "refundStarPayment"),
    ).toHaveLength(1);

    const closedDetail = await readCustomerOrderDetail();
    expect(closedDetail.status).toBe("cancelled");
    expect(closedDetail.version).toBe(2);
    const closedStatus = await readCustomerOrderStatus();
    expect(closedStatus.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
    });
    expect(closedStatus.refunds).toHaveLength(1);
    expect(closedStatus.refunds[0]).toMatchObject({ status: "confirmed" });

    // A later declined decision using the current version must not overwrite
    // the approved closure or change the Order.
    const repeatedDeclined = await postCancellation(
      new URLSearchParams({
        support_request: LATER_SUPPORT_REQUEST,
        decision: "declined",
        reason: LATER_REASON,
        version: "2",
        totp: totpAt(TOTP_SECRET, currentTime),
      }),
    );
    expect(repeatedDeclined.status).toBe(409);

    // Nor can a repeated approved decision using the current version refund
    // again or rewrite the recorded decision.
    const repeatedApprovedFields = new URLSearchParams({
      support_request: LATER_SUPPORT_REQUEST,
      decision: "approved",
      reason: LATER_REASON,
      version: "2",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    repeatedApprovedFields.append("refund_xtr_charge_id", DEPOSIT_CHARGE_ID);
    const repeatedApproved = await postCancellation(repeatedApprovedFields);
    expect(repeatedApproved.status).toBe(409);

    expect(
      telegramCalls.filter((call) => call.method === "refundStarPayment"),
    ).toHaveLength(1);
    const refundRequests = await database.query<{ count: number | string }>(
      "select count(*) as count from refund_requests where order_id = $1",
      [ORDER_ID],
    );
    expect(Number(refundRequests.rows[0]?.count ?? 0)).toBe(1);

    const afterRepeats = await readCustomerOrderDetail();
    expect(afterRepeats.status).toBe("cancelled");
    expect(afterRepeats.version).toBe(2);
    expect(afterRepeats.accepted_at).toBe(acceptedAt);
    expect(afterRepeats.due_at).toBe(dueAt);
    expect(afterRepeats.first_delivered_at).toBeNull();
    const afterStatus = await readCustomerOrderStatus();
    expect(afterStatus.refunds).toEqual([
      expect.objectContaining({ status: "confirmed" }),
    ]);

    const managerAfter = await readManagerOrderDetail();
    expect(managerAfter.status).toBe("cancelled");
    expect(managerAfter.version).toBe(2);
    expect(managerAfter.cancellation).toMatchObject({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      decided_at: new Date(DECISION_MS).toISOString(),
    });

    const cancellationAudit = (
      await database.query<{ manager: string; reason: string }>(
        "select manager, reason from audit_entries where target = $1 and reason like 'customer_cancellation%' order by id",
        [ORDER_ID],
      )
    ).rows;
    expect(cancellationAudit).toHaveLength(1);
    expect(cancellationAudit[0]?.manager).toBe("manager-refunds");
    expect(cancellationAudit[0]?.reason).toContain("customer_cancellation_approved");
    expect(cancellationAudit[0]?.reason).toContain(APPROVAL_REASON);
    expect(cancellationAudit[0]?.reason).not.toContain(LATER_REASON);
  } finally {
    await database.close();
  }
}, 30_000);
