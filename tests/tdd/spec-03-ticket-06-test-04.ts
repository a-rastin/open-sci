import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");
const MINUTE_MS = 60_000;
const BOT_TOKEN = "test-bot-token";
const PHONE = "+989121230610";
const ACTOR = 555_123_610;
const TOP_UP = 180;
const CHARGE_ID = "tg-charge-s03-t06-stale-missed-topup-0001";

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

const decodeBase32 = (input: string): Buffer => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/=+$/, "")) {
    value = (value << 5) | alphabet.indexOf(char);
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
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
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

test("reconciling a ledger-matched missed Top-Up charge that is stale at scan time rechecks eligibility with the transition clock, compensates with one refund request instead of backdating settlement from the charge date, and a repeat scan or later webhook cannot apply the charge or compensate twice", async () => {
  const database = new PGlite();

  try {
    let currentTime = START_MS;
    const now = () => new Date(currentTime);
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
      return Number(
        (wallet.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 99_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "99001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    expect(await readWallet()).toBe(0);

    const topUp = await postPrivate(
      "wallet",
      {
        update_id: 99_100,
        action: "start-topup",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        amount: TOP_UP,
      },
      "99100:start-topup",
    );
    expect(topUp.status).toBe(200);
    expect(topUp.body.outcome).toBe("invoice_issued");
    const payloadToken = String(topUp.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    // Pre-checkout approval is granted before the 15-minute issuance cutoff,
    // so the attempt would have been eligible inside its grace window.
    currentTime = START_MS + 14 * MINUTE_MS;
    const preCheckout = await postPrivate(
      "customer-identity/pre-checkout-eligibility",
      {
        action: "pre-checkout-eligibility",
        query_id: `pcq-s03-t06-stale-${payloadToken}`,
        actor: { telegram_id: ACTOR },
        attempt_id: payloadToken,
        currency: "XTR",
        total_amount: TOP_UP,
        member: true,
      },
    );
    expect(preCheckout.status).toBe(200);
    expect(preCheckout.body.outcome).toBe("eligible");

    // Telegram shows the missed charge happened while the attempt was still
    // eligible, but the webhook never arrived and the scan runs after the
    // 20-minute approved settlement window has closed.
    starTransactions = [
      {
        id: CHARGE_ID,
        amount: TOP_UP,
        date: Math.floor((START_MS + 16 * MINUTE_MS) / 1000),
        source: {
          type: "user",
          user: { id: ACTOR, is_bot: false, first_name: "Customer" },
          invoice_payload: payloadToken,
        },
        receiver: { type: "bot" },
      },
    ];
    currentTime = START_MS + 25 * MINUTE_MS;

    const signIn = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-commerce",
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

    const manager = await signIn();
    const reconciliation = () =>
      handleDashboardRequest(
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

    const firstScan = await reconciliation();
    expect(firstScan.status).toBe(200);
    expect(parseRecordBody(await firstScan.text()).outcome).toBe(
      "reconciliation_completed",
    );

    // The scanned charge must not be backdated into a settlement: the Wallet
    // receives no Top-Up credit, and the verified stale charge is compensated
    // with a full refund request to its original payer instead.
    expect(await readWallet()).toBe(0);
    const eventAfterScan = await database.query<{
      kind: string;
      outcome: string;
      order_id: string | null;
    }>(
      "select kind, outcome, order_id from payment_events where telegram_charge_id = $1",
      [CHARGE_ID],
    );
    expect(eventAfterScan.rows).toEqual([
      {
        kind: "successful_payment",
        outcome: "compensation_recorded",
        order_id: null,
      },
    ]);

    const refundRows = async () =>
      (
        await database.query<{
          request_status: string;
          telegram_charge_id: string;
          payer_telegram_id: number | string;
          amount: number | string;
          attempt_status: string;
        }>(
          `select r.status as request_status, a.telegram_charge_id,
                  a.payer_telegram_id, a.amount, a.status as attempt_status
           from refund_requests r
           join refund_attempts a on a.refund_request_id = r.id
           order by a.created_at, a.id`,
        )
      ).rows;

    const refundsAfterScan = await refundRows();
    expect(refundsAfterScan).toHaveLength(1);
    expect(refundsAfterScan[0]?.request_status).toBe("requested");
    expect(refundsAfterScan[0]?.telegram_charge_id).toBe(CHARGE_ID);
    expect(Number(refundsAfterScan[0]?.payer_telegram_id)).toBe(ACTOR);
    expect(Number(refundsAfterScan[0]?.amount)).toBe(TOP_UP);
    expect(refundsAfterScan[0]?.attempt_status).toBe("pending");

    const grantsAfterScan = await database.query<{ count: number }>(
      "select count(*)::int as count from wallet_grants",
    );
    expect(Number(grantsAfterScan.rows[0]?.count)).toBe(0);
    expect(
      telegramCalls.filter((call) => call.method === "refundStarPayment"),
    ).toHaveLength(0);

    // Repeating the scan cannot apply the charge or request compensation
    // again, and a later webhook for the same charge is a duplicate.
    const secondScan = await reconciliation();
    expect(secondScan.status).toBe(200);
    expect((await refundRows())).toHaveLength(1);
    expect(await readWallet()).toBe(0);

    const lateWebhook = await postPrivate(
      "payments/events",
      {
        update_id: 99_200,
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
      "99200:successful_payment",
    );
    expect(lateWebhook.status).toBe(200);
    expect(lateWebhook.body.outcome).toBe("duplicate");

    const finalCounts = await database.query<{
      payment_events: number;
      wallet_grants: number;
      refund_requests: number;
      refund_attempts: number;
    }>(
      `select (select count(*)::int from payment_events) as payment_events,
              (select count(*)::int from wallet_grants) as wallet_grants,
              (select count(*)::int from refund_requests) as refund_requests,
              (select count(*)::int from refund_attempts) as refund_attempts`,
    );
    expect(finalCounts.rows[0]).toEqual({
      payment_events: 1,
      wallet_grants: 0,
      refund_requests: 1,
      refund_attempts: 1,
    });
    expect(await readWallet()).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
