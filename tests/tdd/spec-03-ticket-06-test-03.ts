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
const PHONE = "+989121230609";
const ACTOR = 555_123_609;
const TOP_UP = 120;
const CHARGE_ID = "tg-charge-s03-t06-paged-topup-0001";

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
  source?: {
    type: string;
    user?: { id: number; is_bot: boolean; first_name: string };
    invoice_payload?: string;
  };
  receiver: { type: string };
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("an authorized Manager pages through the complete Telegram Star Transactions window to reconcile a missed Top-Up Star charge beyond the first page", async () => {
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
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    const fillerTransactions: StarTransaction[] = Array.from(
      { length: 100 },
      (_, index) => ({
        id: `tg-filler-s03-t06-paged-${String(index).padStart(3, "0")}`,
        amount: 1,
        date: Math.floor(NOW_MS / 1000) - 200 - index,
        source: { type: "other" },
        receiver: { type: "bot" },
      }),
    );
    let allTransactions: StarTransaction[] = [];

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
          const search = new URL(url).searchParams;
          const offset = Number(search.get("offset") ?? body.offset ?? 0);
          const requestedLimit = Number(
            search.get("limit") ?? body.limit ?? 100,
          );
          const limit = Math.min(
            100,
            Number.isFinite(requestedLimit) && requestedLimit > 0
              ? Math.floor(requestedLimit)
              : 100,
          );
          return Response.json({
            ok: true,
            result: {
              transactions: allTransactions.slice(offset, offset + limit),
            },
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
      return Number(
        (wallet.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 96_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "96001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    const topUp = await postPrivate(
      "wallet",
      {
        update_id: 96_100,
        action: "start-topup",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        amount: TOP_UP,
      },
      "96100:start-topup",
    );
    expect(topUp.status).toBe(200);
    expect(topUp.body.outcome).toBe("invoice_issued");
    const payloadToken = String(topUp.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    const preCheckout = await postPrivate(
      "customer-identity/pre-checkout-eligibility",
      {
        action: "pre-checkout-eligibility",
        query_id: `pcq-s03-t06-paged-${payloadToken}`,
        actor: { telegram_id: ACTOR },
        attempt_id: payloadToken,
        currency: "XTR",
        total_amount: TOP_UP,
        member: true,
      },
    );
    expect(preCheckout.status).toBe(200);
    expect(preCheckout.body.outcome).toBe("eligible");

    // The missed charge is on the second Telegram Star Transactions page,
    // behind a full first page of unrelated transactions.
    allTransactions = [
      ...fillerTransactions,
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

    const signIn = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-commerce",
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

    const manager = await signIn();
    const reconciled = await handleDashboardRequest(
      new Request("https://shop.example/managers/payment-reconciliation", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: manager.cookie,
          "X-CSRF-Token": manager.csrfToken,
        },
        body: new URLSearchParams(),
      }),
    );
    expect(reconciled.status).toBe(200);
    expect(parseRecordBody(await reconciled.text()).outcome).toBe(
      "reconciliation_completed",
    );

    const starTransactionCalls = telegramCalls.filter(
      (call) => call.method === "getStarTransactions",
    );
    expect(starTransactionCalls.length).toBeGreaterThanOrEqual(2);
    const offsets = starTransactionCalls.map((call) => {
      const search = new URL(call.url).searchParams;
      return Number(search.get("offset") ?? call.body.offset ?? 0);
    });
    expect(offsets).toContain(0);
    expect(offsets).toContain(100);
    expect(
      telegramCalls.filter((call) => call.method === "refundStarPayment"),
    ).toHaveLength(0);

    expect(await readWallet()).toBe(TOP_UP);
    const events = await database.query<{
      kind: string;
      outcome: string;
    }>(
      "select kind, outcome from payment_events where telegram_charge_id = $1",
      [CHARGE_ID],
    );
    expect(events.rows).toEqual([{ kind: "successful_payment", outcome: "settled" }]);
    const attempt = await database.query<{ status: string }>(
      "select status from settlement_attempts where payload_token = $1",
      [payloadToken],
    );
    expect(attempt.rows[0]?.status).toBe("settled");
  } finally {
    await database.close();
  }
}, 30_000);
