import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230500";
const PHONE_DIGITS = "989121230500";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_500;

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("the Persian Wallet افزایش موجودی flow accepts only a positive whole number within configured and Telegram limits, rejects invalid amounts without creating a charge subject, and issues a separate XTR-only Wallet Top-Up invoice for a valid amount", async () => {
  const database = new PGlite();

  try {
    const handlerOptions = {
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      topUpLimits: { min: 10, max: 20_000 },
    };
    const handlePrivateRequest = createPrivateDrfHandler(handlerOptions);

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const requestBody = parseRecordBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            authorization: request.headers.get("authorization"),
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body = parseRecordBody(await request.clone().text());
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: {
                id: Number(body.user_id),
                is_bot: false,
                first_name: "Customer",
              },
            },
          });
        }

        return Response.json({
          ok: true,
          result: { message_id: telegramCalls.length },
        });
      }),
    );

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: WEBHOOK_SECRET,
      botToken: "test-bot-token",
      publicChannelId: PUBLIC_CHANNEL,
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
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
      return {
        status: response.status,
        text,
        body: parseRecordBody(text),
      };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
      const telegramStart = telegramCalls.length;
      const drfStart = drfCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify(update),
        }),
      );
      return {
        status: response.status,
        telegram: telegramCalls.slice(telegramStart),
        drf: drfCalls.slice(drfStart),
      };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 92_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "92001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    const readWallet = async () => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return (wallet.body.wallet as { spendable_stars?: number }).spendable_stars;
    };
    expect(await readWallet()).toBe(0);

    const attemptCount = async () => {
      const result = await database.query<{ count: number }>(
        "select count(*)::int as count from settlement_attempts",
      );
      return Number(result.rows[0]?.count ?? 0);
    };
    expect(await attemptCount()).toBe(0);

    let nextUpdateId = 92_100;
    const nextUpdate = () => {
      const updateId = nextUpdateId;
      nextUpdateId += 1;
      return updateId;
    };

    const messageUpdate = (text: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: ACTOR, is_bot: false, first_name: "Customer" },
          chat: { id: ACTOR, type: "private" },
          date: 1_700_000_000 + updateId,
          text,
        },
      };
    };

    const callbackUpdate = (data: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        callback_query: {
          id: `callback-${updateId}`,
          from: { id: ACTOR, is_bot: false, first_name: "Customer" },
          message: {
            message_id: updateId,
            chat: { id: ACTOR, type: "private" },
            date: 1_700_000_000 + updateId,
          },
          chat_instance: "private-chat",
          data,
        },
      };
    };

    // The verified Customer opens the Persian Wallet Top-Up flow from the
    // افزایش موجودی action and is prompted for a positive whole-Star amount
    // before any charge subject or Telegram invoice exists.
    const opened = await postUpdate(callbackUpdate("wallet:topup"));
    expect(opened.status).toBe(200);
    const prompts = opened.telegram.filter(
      (call) => call.method === "sendMessage",
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0].body.chat_id).toBe(ACTOR);
    const promptText = String(prompts[0].body.text ?? "");
    expect(promptText).toMatch(/\p{Script=Arabic}/u);
    expect(promptText).toContain("موجودی");
    expect(promptText).toMatch(/ستاره|عدد صحیح|مبلغ|مقدار/);
    expect(
      opened.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    expect(await attemptCount()).toBe(0);

    // Invalid, fractional, non-numeric, below-configured, above-configured,
    // and beyond-Telegram-range amounts are rejected with a recoverable
    // Persian reply and create no charge subject or credit.
    for (const amount of [
      "0",
      "-25",
      "12.5",
      "abc",
      "9",
      "20001",
      "1000000000",
    ]) {
      const attemptsBefore = await attemptCount();
      const rejected = await postUpdate(messageUpdate(amount));
      expect(rejected.status).toBe(200);
      expect(
        rejected.telegram.filter((call) => call.method === "sendInvoice"),
      ).toHaveLength(0);
      const replies = rejected.telegram.filter(
        (call) => call.method === "sendMessage",
      );
      expect(replies).toHaveLength(1);
      expect(replies[0].body.chat_id).toBe(ACTOR);
      const rejectionText = String(replies[0].body.text ?? "");
      expect(rejectionText).toMatch(/\p{Script=Arabic}/u);
      expect(rejectionText).toMatch(/نامعتبر|عدد صحیح|مثبت|حد|بازه/);
      expect(await attemptCount()).toBe(attemptsBefore);
      expect(await readWallet()).toBe(0);
    }

    // A valid allowed whole-Star amount issues one native XTR-only Wallet
    // Top-Up invoice for exactly that amount, with one price line, an empty
    // provider token, and an opaque payload that exposes no intake, phone, or
    // charge identifiers.
    const attemptsBeforeValid = await attemptCount();
    const valid = await postUpdate(messageUpdate("250"));
    expect(valid.status).toBe(200);
    const sentInvoices = valid.telegram.filter(
      (call) => call.method === "sendInvoice",
    );
    expect(sentInvoices).toHaveLength(1);
    const invoiceCall = sentInvoices[0].body;
    expect(invoiceCall.chat_id).toBe(ACTOR);
    expect(invoiceCall.currency).toBe("XTR");
    expect(invoiceCall.provider_token).toBe("");
    const title = String(invoiceCall.title ?? "");
    expect(title.length).toBeGreaterThan(0);
    expect(title.length).toBeLessThanOrEqual(32);
    const description = String(invoiceCall.description ?? "");
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(255);
    const prices = invoiceCall.prices as Array<{
      label?: unknown;
      amount?: unknown;
    }>;
    expect(prices).toHaveLength(1);
    expect(typeof prices[0]?.label).toBe("string");
    expect(String(prices[0]?.label ?? "").length).toBeGreaterThan(0);
    expect(prices[0]?.amount).toBe(250);
    const payload = String(invoiceCall.payload ?? "");
    expect(payload.length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(payload).byteLength).toBeLessThanOrEqual(
      128,
    );
    expect(payload).not.toContain(PHONE_DIGITS);
    expect(payload).not.toContain(String(ACTOR));
    const exposedTelegram = JSON.stringify(sentInvoices);
    expect(exposedTelegram).not.toContain(PHONE_DIGITS);
    expect(exposedTelegram).not.toContain(WORKLOAD_CREDENTIAL);

    const invoiceDrf = valid.drf.filter(
      (call) =>
        call.status === 200 &&
        parseRecordBody(call.responseText).outcome === "invoice_issued",
    );
    expect(invoiceDrf).toHaveLength(1);
    expect(invoiceDrf[0].authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    const drfBody = parseRecordBody(invoiceDrf[0].responseText);
    expect(drfBody.invoice).toMatchObject({
      currency: "XTR",
      provider_token: "",
      prices: [{ amount: 250 }],
    });
    expect((drfBody.invoice as { payload?: unknown }).payload).toBe(payload);

    // The valid top-up is one active XTR charge subject separate from any
    // Quote Deposit, and issuing its invoice creates no Order, installment,
    // payment settlement, or Wallet Credit.
    expect(await attemptCount()).toBe(attemptsBeforeValid + 1);
    const attempts = await database.query<{
      subject: string;
      amount: number | string;
      funding: string;
      status: string;
    }>("select subject, amount, funding, status from settlement_attempts");
    expect(attempts.rows).toHaveLength(1);
    expect(attempts.rows[0]).toMatchObject({
      amount: 250,
      funding: "xtr",
      status: "active",
    });
    expect(attempts.rows[0]?.subject.startsWith("deposit:")).toBe(false);

    const snapshot = await database.query<{
      orders: number;
      installments: number;
      events: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from payment_events) as events",
    );
    expect(snapshot.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      events: 0,
    });
    expect(await readWallet()).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
