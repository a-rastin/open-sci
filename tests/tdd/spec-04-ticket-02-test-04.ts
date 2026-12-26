import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const WEBHOOK_SECRET = "configured-webhook-secret";
const PUBLIC_CHANNEL = "-1001234567890";
const NOW_MS = Date.parse("2026-01-05T09:00:00.000Z");
const CUSTOMER_PHONE = "+989121240205";
const OTHER_PHONE = "+989121240206";
const CUSTOMER_ACTOR = 557_405_001;
const OTHER_ACTOR = 557_405_002;
const PAYER_IDENTIFIER = 778_405_009;
const CHARGE_IDENTIFIER = "tg-charge-s04-t02-exclusion-identifier";
const STALE_CHARGE_IDENTIFIER = "tg-charge-s04-t02-exclusion-stale";
const STALE_PAYLOAD_IDENTIFIER = "s04-t02-exclusion-stale-payload";
const ARCHIVE_REFERENCE = "private-archive-reference-s04-t02-exclusion";
const CONFIRMED_SERVICE_LABEL = "نگارش پروپوزال طرح تحقیقاتی";
const UNCONFIRMED_SERVICE_LABEL = "نگارش پایان‌نامه";
const OTHER_SERVICE_LABEL = "ویرایش پایان‌نامه نوشته شده";

type TelegramCall = {
  method: string;
  body: Record<string, any>;
};

type DrfCall = {
  responseText: string;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

const messageText = (messages: Array<Record<string, any>>) =>
  messages.map((message) => String(message.text ?? "")).join("\n");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("Order history excludes unconfirmed intake, stale Deposits, other Customers, and private payment or archive references", async () => {
  const database = new PGlite();

  try {
    const currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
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
          const response = await handlePrivateRequest(request);
          drfCalls.push({ responseText: await response.clone().text() });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body = parseBody(await request.clone().text());
        telegramCalls.push({ method, body });
        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: { id: body.user_id, is_bot: false, first_name: "Customer" },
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

    let nextUpdateId = 340_000;
    const verifyContact = async (actorId: number, phone: string) => {
      const verifyId = nextUpdateId++;
      const response = await handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/verify-contact",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": `${verifyId}:verify-contact`,
            },
            body: JSON.stringify({
              update_id: verifyId,
              action: "verify-contact",
              actor: { telegram_id: actorId },
              chat: { id: actorId, type: "private" },
              contact: { user_id: actorId, phone_number: phone },
            }),
          },
        ),
      );
      const body = parseBody(await response.text());
      expect(response.status).toBe(200);
      expect(body.outcome).toBe("customer_active");
      return String(body.customer?.id ?? "");
    };

    const customerId = await verifyContact(CUSTOMER_ACTOR, CUSTOMER_PHONE);
    const otherCustomerId = await verifyContact(OTHER_ACTOR, OTHER_PHONE);
    expect(customerId.length).toBeGreaterThan(0);
    expect(otherCustomerId.length).toBeGreaterThan(0);

    const insertOrder = async (input: {
      id: string;
      customerId: string;
      service: string;
      status: string;
      total: number;
      depositStatus: string;
      createdAt: string;
    }) => {
      const deposit = Math.floor(input.total / 2);
      const quote = {
        draft_id: `draft-${input.id}`,
        draft_version: 1,
        service: input.service,
        degree: "all",
        option: "standard",
        total: input.total,
        delivery_days: 7,
        deposit_amount: deposit,
        final_payment_amount: input.total - deposit,
        catalog_version: 1,
      };
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, quote, created_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7)",
        [
          input.id,
          input.customerId,
          quote.draft_id,
          input.service,
          input.status,
          JSON.stringify(quote),
          input.createdAt,
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', $3, $4, $5)",
        [
          `${input.id}-deposit`,
          input.id,
          input.depositStatus,
          deposit,
          input.createdAt,
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
        [
          `${input.id}-final`,
          input.id,
          input.total - deposit,
          input.createdAt,
        ],
      );
    };

    const confirmedOrderId = "order-s04-t02-exclusion-confirmed";
    await insertOrder({
      id: confirmedOrderId,
      customerId,
      service: "research-project-proposal-writing",
      status: "awaiting_manager_acceptance",
      total: 800,
      depositStatus: "settled",
      createdAt: new Date(currentTime).toISOString(),
    });

    // An unconfirmed intake record whose Deposit never settled must not
    // surface as an Order.
    await insertOrder({
      id: "order-s04-t02-exclusion-unconfirmed",
      customerId,
      service: "thesis-writing",
      status: "pending_deposit",
      total: 733,
      depositStatus: "pending",
      createdAt: new Date(currentTime - 30_000).toISOString(),
    });

    await insertOrder({
      id: "order-s04-t02-exclusion-other-customer",
      customerId: otherCustomerId,
      service: "thesis-editing",
      status: "awaiting_manager_acceptance",
      total: 999,
      depositStatus: "settled",
      createdAt: new Date(currentTime).toISOString(),
    });

    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        CHARGE_IDENTIFIER,
        confirmedOrderId,
        PAYER_IDENTIFIER,
        JSON.stringify({ archive_ref: ARCHIVE_REFERENCE }),
        new Date(currentTime).toISOString(),
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 366, $6, 'invalidated', '{}'::jsonb, $7)",
      [
        "attempt-s04-t02-exclusion-stale",
        customerId,
        "draft-s04-t02-exclusion-unconfirmed",
        "deposit:draft-s04-t02-exclusion-unconfirmed",
        PAYER_IDENTIFIER,
        STALE_PAYLOAD_IDENTIFIER,
        new Date(currentTime - 30_000).toISOString(),
      ],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'compensation_recorded', null, $2, $3::jsonb, $4)",
      [
        STALE_CHARGE_IDENTIFIER,
        PAYER_IDENTIFIER,
        JSON.stringify({ archive_ref: ARCHIVE_REFERENCE }),
        new Date(currentTime - 30_000).toISOString(),
      ],
    );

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
      expect(response.status).toBe(200);
      return {
        telegram: telegramCalls.slice(telegramStart),
        drf: drfCalls.slice(drfStart),
      };
    };

    const messagesFor = (
      calls: TelegramCall[],
      actorId: number,
    ): Array<Record<string, any>> =>
      calls
        .filter(
          (call) =>
            call.method === "sendMessage" && call.body.chat_id === actorId,
        )
        .map((call) => call.body);

    const commandUpdateId = nextUpdateId++;
    const history = await postUpdate({
      update_id: commandUpdateId,
      message: {
        message_id: commandUpdateId,
        from: { id: CUSTOMER_ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        date: 1_700_000_000 + commandUpdateId,
        text: "/subscriptions",
        entities: [
          { offset: 0, length: "/subscriptions".length, type: "bot_command" },
        ],
      },
    });
    const historyMessages = messagesFor(history.telegram, CUSTOMER_ACTOR);
    const historyText = messageText(historyMessages);
    expect(historyText).toContain("سفارش‌های من");
    expect(historyText).toContain(CONFIRMED_SERVICE_LABEL);
    expect(historyText).toContain("800");
    expect((historyText.match(/400/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(historyText).toMatch(/در انتظار/u);

    expect(historyText).not.toContain(UNCONFIRMED_SERVICE_LABEL);
    expect(historyText).not.toContain("733");
    expect(historyText).not.toContain(OTHER_SERVICE_LABEL);
    expect(historyText).not.toMatch(/\b999\b/);
    expect(historyText).not.toContain(CHARGE_IDENTIFIER);
    expect(historyText).not.toContain(STALE_CHARGE_IDENTIFIER);
    expect(historyText).not.toContain(STALE_PAYLOAD_IDENTIFIER);
    expect(historyText).not.toContain(ARCHIVE_REFERENCE);
    expect(historyText).not.toContain(String(PAYER_IDENTIFIER));
    expect(historyText).not.toContain(CUSTOMER_PHONE);

    const historyDrf = history.drf.find((call) =>
      call.responseText.includes("research-project-proposal-writing"),
    );
    expect(historyDrf).toBeDefined();
    expect(historyDrf?.responseText).not.toContain("thesis-writing");
    expect(historyDrf?.responseText).not.toContain("thesis-editing");
    expect(historyDrf?.responseText).not.toContain(CHARGE_IDENTIFIER);
    expect(historyDrf?.responseText).not.toContain(STALE_CHARGE_IDENTIFIER);
    expect(historyDrf?.responseText).not.toContain(STALE_PAYLOAD_IDENTIFIER);
    expect(historyDrf?.responseText).not.toContain(ARCHIVE_REFERENCE);
    expect(historyDrf?.responseText).not.toContain(String(PAYER_IDENTIFIER));

    const menuUpdateId = nextUpdateId++;
    const menuHistory = await postUpdate({
      update_id: menuUpdateId,
      callback_query: {
        id: `callback-${menuUpdateId}`,
        from: { id: CUSTOMER_ACTOR, is_bot: false, first_name: "Customer" },
        message: {
          message_id: menuUpdateId,
          chat: { id: CUSTOMER_ACTOR, type: "private" },
          date: 1_700_000_000 + menuUpdateId,
        },
        chat_instance: "private-chat",
        data: "orders",
      },
    });
    expect(messageText(messagesFor(menuHistory.telegram, CUSTOMER_ACTOR))).toBe(
      historyText,
    );
  } finally {
    await database.close();
  }
}, 30_000);
