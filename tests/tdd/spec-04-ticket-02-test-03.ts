import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const WEBHOOK_SECRET = "configured-webhook-secret";
const PUBLIC_CHANNEL = "-1001234567890";
const NOW_MS = Date.parse("2026-01-04T09:00:00.000Z");
const CUSTOMER_PHONE = "+989121240204";
const CUSTOMER_ACTOR = 557_404_001;
const UNVERIFIED_ACTOR = 557_404_002;
const CONFIRMED_SERVICE_LABEL = "نگارش پروپوزال طرح تحقیقاتی";

type TelegramCall = {
  method: string;
  body: Record<string, any>;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

const messageText = (messages: Array<Record<string, any>>) =>
  messages.map((message) => String(message.text ?? "")).join("\n");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("سفارش‌های من opens the same authorized Persian Order history as /subscriptions", async () => {
  const database = new PGlite();

  try {
    const currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
    });
    const telegramCalls: TelegramCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        if (request.url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
        }
        const method = request.url.split("/").pop() ?? "";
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

    let nextUpdateId = 330_000;
    const verifyId = nextUpdateId++;
    const verifiedResponse = await handlePrivateRequest(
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
            actor: { telegram_id: CUSTOMER_ACTOR },
            chat: { id: CUSTOMER_ACTOR, type: "private" },
            contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
          }),
        },
      ),
    );
    const verifiedBody = parseBody(await verifiedResponse.text());
    expect(verifiedResponse.status).toBe(200);
    expect(verifiedBody.outcome).toBe("customer_active");
    const customerId = String(verifiedBody.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const orderId = "order-s04-t02-persian-command";
    const quote = {
      draft_id: "draft-s04-t02-persian-command",
      draft_version: 1,
      service: "research-project-proposal-writing",
      degree: "all",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
      catalog_version: 1,
    };
    const createdAt = new Date(currentTime).toISOString();
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, quote, created_at) values ($1, $2, $3, $4, 'awaiting_manager_acceptance', $5::jsonb, $6)",
      [
        orderId,
        customerId,
        quote.draft_id,
        quote.service,
        JSON.stringify(quote),
        createdAt,
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
      [`${orderId}-deposit`, orderId, 400, createdAt],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
      [`${orderId}-final`, orderId, 400, createdAt],
    );

    const postPrivateMessage = async (actorId: number, text: string) => {
      const telegramStart = telegramCalls.length;
      const updateId = nextUpdateId++;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify({
            update_id: updateId,
            message: {
              message_id: updateId,
              from: { id: actorId, is_bot: false, first_name: "Customer" },
              chat: { id: actorId, type: "private" },
              date: 1_700_000_000 + updateId,
              text,
            },
          }),
        }),
      );
      expect(response.status).toBe(200);
      return telegramCalls
        .slice(telegramStart)
        .filter(
          (call) =>
            call.method === "sendMessage" && call.body.chat_id === actorId,
        )
        .map((call) => call.body);
    };

    const slashHistory = await postPrivateMessage(
      CUSTOMER_ACTOR,
      "/subscriptions",
    );
    expect(slashHistory.length).toBeGreaterThan(0);
    expect(messageText(slashHistory)).toContain(CONFIRMED_SERVICE_LABEL);
    expect(messageText(slashHistory)).toContain("800");

    const persianHistory = await postPrivateMessage(
      CUSTOMER_ACTOR,
      "سفارش‌های من",
    );
    expect(persianHistory.length).toBeGreaterThan(0);
    expect(persianHistory).toEqual(slashHistory);

    const unverifiedHistory = await postPrivateMessage(
      UNVERIFIED_ACTOR,
      "سفارش‌های من",
    );
    const unverifiedText = messageText(unverifiedHistory);
    expect(unverifiedHistory.length).toBeGreaterThan(0);
    expect(unverifiedText).toMatch(/شماره تماس|تأیید/u);
    expect(unverifiedText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(unverifiedText).not.toContain("800");
  } finally {
    await database.close();
  }
}, 30_000);
