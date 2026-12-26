import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230530";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_530;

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

type InvoiceBody = {
  payload?: unknown;
  currency?: unknown;
  provider_token?: unknown;
  prices?: Array<{ amount?: unknown }>;
};

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a valid settled Wallet Top-Up successful_payment grants equal Top-Up Wallet Credit visible through the private DRF wallet read, does not create an Order or Installment Payment, replays or delayed updates for the same Telegram charge ID grant no additional credit, and an invalid or ineligible top-up charge grants no credit", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      topUpLimits: { min: 10, max: 20_000 },
    });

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
        update_id: 93_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "93001:verify-contact",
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
      return (wallet.body.wallet as { spendable_stars?: number })
        .spendable_stars;
    };
    expect(await readWallet()).toBe(0);

    let nextUpdateId = 93_100;
    const nextUpdate = () => nextUpdateId++;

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

    const startTopUp = async (amount: string): Promise<string> => {
      const opened = await postUpdate(callbackUpdate("wallet:topup"));
      expect(opened.status).toBe(200);
      const submitted = await postUpdate(messageUpdate(amount));
      expect(submitted.status).toBe(200);
      const invoices = submitted.telegram.filter(
        (call) => call.method === "sendInvoice",
      );
      expect(invoices).toHaveLength(1);
      const invoice = invoices[0].body as InvoiceBody;
      expect(invoice.currency).toBe("XTR");
      expect(invoice.provider_token).toBe("");
      expect(invoice.prices).toHaveLength(1);
      expect(invoice.prices?.[0]?.amount).toBe(Number(amount));
      const payload = String(invoice.payload ?? "");
      expect(payload.length).toBeGreaterThan(0);
      return payload;
    };

    const paymentUpdate = (
      updateId: number,
      chargeId: string,
      payload: string,
      amount: number,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_767_258_400 + updateId,
        successful_payment: {
          currency: "XTR",
          total_amount: amount,
          invoice_payload: payload,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    });

    // Issue a 250-Star Wallet Top-Up invoice, approve its pre-checkout query,
    // and settle it with a successful_payment for exactly 250 XTR.
    const topUpPayload = await startTopUp("250");

    const preCheckout = await postUpdate({
      update_id: nextUpdate(),
      pre_checkout_query: {
        id: "pcq-s03-t03-topup-settlement",
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        currency: "XTR",
        total_amount: 250,
        invoice_payload: topUpPayload,
        chat_instance: "private-chat",
      },
    });
    expect(preCheckout.status).toBe(200);
    expect(
      preCheckout.telegram.filter(
        (call) => call.method === "answerPreCheckoutQuery",
      ),
    ).toHaveLength(1);

    const chargeId = "tg-charge-s03-t03-topup-settlement-0001";
    const settleUpdate = paymentUpdate(93_401, chargeId, topUpPayload, 250);
    const settled = await postUpdate(settleUpdate);
    expect(settled.status).toBe(200);
    const settleEvents = settled.drf.filter((call) =>
      call.url.endsWith("/private/v1/payments/events"),
    );
    expect(settleEvents).toHaveLength(1);
    expect(settleEvents[0].status).toBe(200);

    // Equal Top-Up Wallet Credit is visible through the private DRF wallet
    // interface, and the Top-Up settlement creates no Order or Installment
    // Payment records.
    expect(await readWallet()).toBe(250);
    const snapshot = async () =>
      (
        await database.query<{
          orders: number;
          installments: number;
        }>(
          "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments",
        )
      ).rows[0];
    expect(await snapshot()).toEqual({ orders: 0, installments: 0 });

    // Replaying the identical update and a later delayed update carrying the
    // same Telegram charge ID are acknowledged without granting credit twice.
    const replay = await postUpdate(settleUpdate);
    expect(replay.status).toBe(200);
    expect(await readWallet()).toBe(250);

    const delayed = await postUpdate(
      paymentUpdate(93_402, chargeId, topUpPayload, 250),
    );
    expect(delayed.status).toBe(200);
    expect(await readWallet()).toBe(250);

    // A different Telegram charge ID against the already settled attempt is
    // ineligible and grants no additional credit.
    const settledAttemptRecharge = await postUpdate(
      paymentUpdate(
        93_501,
        "tg-charge-s03-t03-topup-settled-attempt-0002",
        topUpPayload,
        250,
      ),
    );
    expect(settledAttemptRecharge.status).toBe(200);
    expect(await readWallet()).toBe(250);

    // A successful_payment whose total amount does not match its Top-Up
    // attempt is inapplicable and grants no credit.
    const wrongAmountPayload = await startTopUp("100");
    const wrongAmount = await postUpdate(
      paymentUpdate(
        93_502,
        "tg-charge-s03-t03-topup-wrong-amount-0003",
        wrongAmountPayload,
        400,
      ),
    );
    expect(wrongAmount.status).toBe(200);
    expect(await readWallet()).toBe(250);

    expect(await snapshot()).toEqual({ orders: 0, installments: 0 });
  } finally {
    await database.close();
  }
}, 30_000);
