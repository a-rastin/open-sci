import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const BOT_TOKEN = "test-bot-token";
const PHONE = "+989121230606";
const ACTOR = 555_123_606;
const TOP_UP = 300;
const CHARGE_ID = "tg-charge-s03-t06-missed-topup-0001";

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type StarTransaction = {
  id: string;
  amount: number;
  date: number;
  source: {
    type: string;
    user: { id: number; is_bot: boolean; first_name: string };
    invoice_payload: string;
  };
  receiver: { type: string };
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("an authorized Manager reconciles a missed Top-Up Star charge from Telegram Star Transactions through the same settlement and deduplication rules as a successful payment update, without exposing raw identifiers", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    let starTransactions: StarTransaction[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;
        const method = new URL(url).pathname.split("/").pop() ?? "";
        const rawBody = await request.clone().text();
        let body: Record<string, unknown> = {};
        if (rawBody) {
          try {
            body = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            body = Object.fromEntries(new URLSearchParams(rawBody));
          }
        }
        telegramCalls.push({ url, method, body });

        if (method === "getStarTransactions") {
          return Response.json({
            ok: true,
            result: { transactions: starTransactions },
          });
        }

        return Response.json({ ok: true, result: true });
      }),
    );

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
      return { status: response.status, text, body: parseRecordBody(text) };
    };

    const readWallet = async () => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return {
        spendable: Number(
          (wallet.body.wallet as { spendable_stars?: unknown })
            .spendable_stars,
        ),
        text: wallet.text,
      };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 95_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "95001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    expect((await readWallet()).spendable).toBe(0);

    // The Customer starts a Top-Up and Telegram approves pre-checkout, but the
    // successful-payment webhook is never delivered.
    const topUp = await postPrivate(
      "wallet",
      {
        update_id: 95_100,
        action: "start-topup",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        amount: TOP_UP,
      },
      "95100:start-topup",
    );
    expect(topUp.status).toBe(200);
    expect(topUp.body.outcome).toBe("invoice_issued");
    const payloadToken = String(topUp.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);
    expect(topUp.body.invoice?.prices?.[0]?.amount).toBe(TOP_UP);

    const preCheckout = await postPrivate(
      "customer-identity/pre-checkout-eligibility",
      {
        action: "pre-checkout-eligibility",
        query_id: `pcq-s03-t06-missed-topup-${payloadToken}`,
        actor: { telegram_id: ACTOR },
        attempt_id: payloadToken,
        currency: "XTR",
        total_amount: TOP_UP,
        member: true,
      },
    );
    expect(preCheckout.status).toBe(200);
    expect(preCheckout.body.outcome).toBe("eligible");
    expect((await readWallet()).spendable).toBe(0);

    const before = await database.query<{ status: string }>(
      "select status from settlement_attempts where payload_token = $1",
      [payloadToken],
    );
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]?.status).toBe("active");
    const eventsBefore = await database.query<{ count: number }>(
      "select count(*)::int as count from payment_events",
    );
    expect(Number(eventsBefore.rows[0]?.count)).toBe(0);

    // Telegram Star Transactions contains the missed incoming charge, matched
    // unambiguously by payer, payload, and amount.
    starTransactions = [
      {
        id: CHARGE_ID,
        amount: TOP_UP,
        date: Math.floor(NOW_MS / 1000),
        source: {
          type: "user",
          user: { id: ACTOR, is_bot: false, first_name: "Customer" },
          invoice_payload: payloadToken,
        },
        receiver: { type: "bot" },
      },
    ];

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: CURRENT_TOTP,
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

    const reconciliation = (session: Session) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/payment-reconciliation", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams(),
        }),
      );

    const commerceManager = await signIn("manager-commerce");
    const pricesManager = await signIn("manager-prices");

    const starTransactionCalls = () =>
      telegramCalls.filter((call) => call.method === "getStarTransactions");

    // The action is permissioned: a Manager without commerce permission gets
    // 403 and no Telegram evidence is fetched.
    const denied = await reconciliation(pricesManager);
    expect(denied.status).toBe(403);
    expect(starTransactionCalls()).toHaveLength(0);

    const firstScan = await reconciliation(commerceManager);
    expect(firstScan.status).toBe(200);
    expect(parseRecordBody(await firstScan.text()).outcome).toBe(
      "reconciliation_completed",
    );
    expect(starTransactionCalls()).toHaveLength(1);
    expect(starTransactionCalls()[0]?.url).toContain(
      `/bot${BOT_TOKEN}/getStarTransactions`,
    );
    expect(
      telegramCalls.filter((call) => call.method === "refundStarPayment"),
    ).toHaveLength(0);

    // The matched charge settles the Top-Up through the same rules as a
    // successful payment update and credits the Wallet exactly once.
    const walletAfterScan = await readWallet();
    expect(walletAfterScan.spendable).toBe(TOP_UP);
    expect(walletAfterScan.text).not.toContain(CHARGE_ID);
    expect(walletAfterScan.text).not.toContain(payloadToken);

    const eventAfterScan = await database.query<{
      kind: string;
      outcome: string;
      payer_telegram_id: number | string;
    }>(
      "select kind, outcome, payer_telegram_id from payment_events where telegram_charge_id = $1",
      [CHARGE_ID],
    );
    expect(eventAfterScan.rows).toHaveLength(1);
    expect(eventAfterScan.rows[0]?.kind).toBe("successful_payment");
    expect(eventAfterScan.rows[0]?.outcome).toBe("settled");
    expect(Number(eventAfterScan.rows[0]?.payer_telegram_id)).toBe(ACTOR);

    const attemptAfterScan = await database.query<{ status: string }>(
      "select status from settlement_attempts where payload_token = $1",
      [payloadToken],
    );
    expect(attemptAfterScan.rows[0]?.status).toBe("settled");

    // A repeated reconciliation scan and a later webhook for the same charge
    // cannot apply the charge, grant credit, or request compensation twice.
    const secondScan = await reconciliation(commerceManager);
    expect(secondScan.status).toBe(200);
    expect((await readWallet()).spendable).toBe(TOP_UP);

    const lateWebhook = await postPrivate(
      "payments/events",
      {
        update_id: 95_200,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: TOP_UP,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      "95200:successful_payment",
    );
    expect(lateWebhook.status).toBe(200);
    expect(lateWebhook.body.outcome).toBe("duplicate");
    expect((await readWallet()).spendable).toBe(TOP_UP);

    const counts = await database.query<{
      payment_events: number;
      top_up_grants: number;
      orders: number;
      refund_requests: number;
      refund_attempts: number;
    }>(
      `select (select count(*)::int from payment_events) as payment_events,
              (select count(*)::int from wallet_grants where customer_id = (select id from customers where phone = $1) and source = 'top_up' and amount = $2) as top_up_grants,
              (select count(*)::int from orders) as orders,
              (select count(*)::int from refund_requests) as refund_requests,
              (select count(*)::int from refund_attempts) as refund_attempts`,
      [PHONE, TOP_UP],
    );
    expect(counts.rows[0]).toEqual({
      payment_events: 1,
      top_up_grants: 1,
      orders: 0,
      refund_requests: 0,
      refund_attempts: 0,
    });
  } finally {
    await database.close();
  }
}, 30_000);
