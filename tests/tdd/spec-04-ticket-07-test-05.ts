import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-13T09:00:00.000Z");
const DECISION_MS = Date.parse("2026-03-13T09:01:00.000Z");
const CUSTOMER_ACTOR = 557_424_075;
const CUSTOMER_PHONE = "+989121242475";
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t07-wallet-refund-provenance";
const DRAFT_ID = "draft-s04-t07-wallet-refund-provenance";
const FINAL_CHARGE_ID = "tg-charge-s04-t07-wallet-final-0001";
const FINAL_ATTEMPT_ID = "attempt-s04-t07-wallet-final";
const GIFT_GRANT_ID = "grant-s04-t07-wallet-gift";
const TOPUP_GRANT_ID = "grant-s04-t07-wallet-topup";
const GIFT_SPEND_ID = "spend-s04-t07-wallet-gift";
const TOPUP_SPEND_ID = "spend-s04-t07-wallet-topup";
const SUPPORT_REQUEST =
  "Customer asked Support to cancel and refund part of the Wallet-funded Deposit";
const APPROVAL_REASON =
  "Customer cancellation approved with independent Wallet refund preserving funding provenance";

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

test("an approved Customer Cancellation independently refunds a selected Wallet portion by reversing original spend allocations and preserving funding provenance while only the selected XTR charge is refunded in full", async () => {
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
        update_id: 707_400,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "707400:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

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

    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilmentManager.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quote = {
      draft_id: DRAFT_ID,
      draft_version: 1,
      service: "article-writing",
      degree: "all",
      option: "standard",
      total: 801,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 401,
      catalog_version: 1,
    };
    const giftGrantAt = new Date(NOW_MS - 5 * 60 * 60_000).toISOString();
    const topupGrantAt = new Date(NOW_MS - 4 * 60 * 60_000).toISOString();
    const depositAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const finalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 7 * 24 * 60 * 60_000).toISOString();

    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 100, $3)",
      [GIFT_GRANT_ID, customerId, giftGrantAt],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 300, $3)",
      [TOPUP_GRANT_ID, customerId, topupGrantAt],
    );
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, selected_deliverable_version) values ($1, $2, $3, $4, 'awaiting_delivery', 1, $5::jsonb, $6::jsonb, $7, $8, $9, 1)",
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
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 401, $3)",
      [`${ORDER_ID}-final`, ORDER_ID, finalAt],
    );
    await database.query(
      "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 100, $5)",
      [GIFT_SPEND_ID, customerId, ORDER_ID, GIFT_GRANT_ID, new Date(NOW_MS - 3 * 60 * 60_000).toISOString()],
    );
    await database.query(
      "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, 300, $5)",
      [TOPUP_SPEND_ID, customerId, ORDER_ID, TOPUP_GRANT_ID, new Date(NOW_MS - 2 * 60 * 60_000).toISOString()],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        FINAL_CHARGE_ID,
        ORDER_ID,
        CUSTOMER_ACTOR,
        JSON.stringify({ amount: 401 }),
        finalAt,
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 401, $6, 'settled', $7::jsonb, $8)",
      [
        FINAL_ATTEMPT_ID,
        customerId,
        DRAFT_ID,
        `final_payment:${ORDER_ID}`,
        CUSTOMER_ACTOR,
        "payload-s04-t07-wallet-final",
        JSON.stringify({ prices: [{ label: "final", amount: 401 }] }),
        finalAt,
      ],
    );

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars);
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

    const postCancellation = (session: Session, fields: URLSearchParams) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${ORDER_ID}/cancellation`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrfToken,
            },
            body: fields,
          },
        ),
      );

    const before = await readCustomerOrderDetail();
    expect(before.status).toBe("awaiting_delivery");
    expect(before.version).toBe(1);
    expect(await readWallet()).toBe(0);

    currentTime = DECISION_MS;
    const fields = new URLSearchParams({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
      refund_wallet_amount: "250",
    });
    fields.append("refund_xtr_charge_id", FINAL_CHARGE_ID);
    const approved = await postCancellation(refundsManager, fields);
    expect(approved.status).toBe(200);
    const approvedBody = parseBody(await approved.text());
    expect(approvedBody.outcome).toBe("customer_cancellation_approved");
    expect(approvedBody.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
      version: 2,
    });

    // Only the selected XTR charge is refunded in full; the Wallet portion is
    // handled independently rather than converted to XTR.
    const refundCalls = telegramCalls.filter(
      (call) => call.method === "refundStarPayment",
    );
    expect(refundCalls).toHaveLength(1);
    expect(refundCalls[0]?.body).toMatchObject({
      user_id: CUSTOMER_ACTOR,
      telegram_payment_charge_id: FINAL_CHARGE_ID,
    });
    const refundAttempts = (
      await database.query<{
        telegram_charge_id: string;
        amount: number | string;
        status: string;
      }>(
        "select ra.telegram_charge_id, ra.amount, ra.status from refund_attempts ra join refund_requests rr on rr.id = ra.refund_request_id where rr.order_id = $1 order by ra.telegram_charge_id",
        [ORDER_ID],
      )
    ).rows;
    expect(refundAttempts).toHaveLength(1);
    expect(refundAttempts[0]).toMatchObject({
      telegram_charge_id: FINAL_CHARGE_ID,
      status: "confirmed",
    });
    expect(Number(refundAttempts[0]?.amount)).toBe(401);

    // The aggregate partial Wallet refund reverses the original Deposit spend
    // allocations (Top-Up spend later than Gift Code spend), retaining sources.
    const walletAllocations = (
      await database.query<{
        spend_id: string;
        grant_id: string;
        amount: number | string;
      }>(
        "select spend_id, grant_id, amount from wallet_refund_allocations where order_id = $1 order by amount desc, spend_id",
        [ORDER_ID],
      )
    ).rows;
    expect(walletAllocations).toHaveLength(1);
    expect(walletAllocations[0]?.spend_id).toBe(TOPUP_SPEND_ID);
    expect(Number(walletAllocations[0]?.amount)).toBe(250);

    const refundGrants = (
      await database.query<{
        id: string;
        source: string;
        amount: number | string;
        created_at: Date | string;
      }>(
        "select id, source, amount, created_at from wallet_grants where customer_id = $1 and id not in ($2, $3)",
        [customerId, GIFT_GRANT_ID, TOPUP_GRANT_ID],
      )
    ).rows;
    expect(refundGrants).toHaveLength(1);
    expect(refundGrants[0]?.source).toBe("top_up");
    expect(Number(refundGrants[0]?.amount)).toBe(250);
    expect(new Date(refundGrants[0]!.created_at).toISOString()).toBe(
      new Date(DECISION_MS).toISOString(),
    );
    expect(walletAllocations[0]?.grant_id).toBe(refundGrants[0]?.id);

    const spendsAfterRefund = await database.query<{
      id: string;
      amount: number | string;
    }>(
      "select id, amount from wallet_spends where order_id = $1 order by id",
      [ORDER_ID],
    );
    expect(
      spendsAfterRefund.rows.map((row) => ({
        id: row.id,
        amount: Number(row.amount),
      })),
    ).toEqual([
      { id: GIFT_SPEND_ID, amount: 100 },
      { id: TOPUP_SPEND_ID, amount: 300 },
    ]);
    expect(await readWallet()).toBe(250);

    const after = await readCustomerOrderDetail();
    expect(after.status).toBe("cancelled");
    expect(after.version).toBe(2);
    const afterStatus = await readCustomerOrderStatus();
    expect(afterStatus.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
    });
    expect(afterStatus.refunds.length).toBeGreaterThan(0);
    expect(
      (afterStatus.refunds as Array<Record<string, any>>).every(
        (refund) => refund.status === "confirmed",
      ),
    ).toBe(true);
    const refundRequests = await database.query<{ count: number | string }>(
      "select count(*) as count from refund_requests where order_id = $1 and status = 'confirmed'",
      [ORDER_ID],
    );
    expect(Number(refundRequests.rows[0]?.count ?? 0)).toBe(
      afterStatus.refunds.length,
    );
  } finally {
    await database.close();
  }
}, 30_000);
