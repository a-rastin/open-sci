import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const WEBHOOK_SECRET = "configured-webhook-secret";
const PUBLIC_CHANNEL = "-1001234567890";
const NOW_MS = Date.parse("2026-01-03T09:00:00.000Z");
const CUSTOMER_PHONE = "+989121240203";
const CUSTOMER_ACTOR = 557_403_001;

type TelegramCall = {
  method: string;
  body: Record<string, any>;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

const flattenButtons = (messages: Array<Record<string, any>>) =>
  messages.flatMap((message) =>
    ((message.reply_markup?.inline_keyboard ?? []) as Array<
      Array<Record<string, any>>
    >)
      .flat()
      .filter((button) => typeof button.callback_data === "string"),
  );

const messageText = (messages: Array<Record<string, any>>) =>
  messages.map((message) => String(message.text ?? "")).join("\n");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("paginated Order history lets a Customer return to the previous page from a later page", async () => {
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

    let nextUpdateId = 320_000;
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

    for (let index = 0; index < 25; index += 1) {
      const orderId = `order-s04-t02-navigation-${index}`;
      const total = 701 + index;
      const deposit = Math.floor(total / 2);
      const quote = {
        draft_id: `draft-s04-t02-navigation-${index}`,
        draft_version: 1,
        service: "research-project-proposal-writing",
        degree: "all",
        option: "standard",
        total,
        delivery_days: 7,
        deposit_amount: deposit,
        final_payment_amount: total - deposit,
        catalog_version: 1,
      };
      const createdAt = new Date(
        currentTime - (index + 1) * 60_000,
      ).toISOString();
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
        [`${orderId}-deposit`, orderId, deposit, createdAt],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
        [`${orderId}-final`, orderId, total - deposit, createdAt],
      );
    }

    const postUpdate = async (update: Record<string, unknown>) => {
      const telegramStart = telegramCalls.length;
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
      return telegramCalls.slice(telegramStart);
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

    const openHistory = async () => {
      const updateId = nextUpdateId++;
      const calls = await postUpdate({
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: CUSTOMER_ACTOR, is_bot: false, first_name: "Customer" },
          chat: { id: CUSTOMER_ACTOR, type: "private" },
          date: 1_700_000_000 + updateId,
          text: "/subscriptions",
          entities: [
            { offset: 0, length: "/subscriptions".length, type: "bot_command" },
          ],
        },
      });
      return messagesFor(calls, CUSTOMER_ACTOR);
    };

    const clickButton = async (callbackData: string) => {
      const updateId = nextUpdateId++;
      const calls = await postUpdate({
        update_id: updateId,
        callback_query: {
          id: `callback-${updateId}`,
          from: { id: CUSTOMER_ACTOR, is_bot: false, first_name: "Customer" },
          message: {
            message_id: updateId,
            chat: { id: CUSTOMER_ACTOR, type: "private" },
            date: 1_700_000_000 + updateId,
          },
          chat_instance: "private-chat",
          data: callbackData,
        },
      });
      return messagesFor(calls, CUSTOMER_ACTOR);
    };

    const pageTotals = Array.from({ length: 25 }, (_, index) =>
      String(701 + index),
    );

    const pageOneMessages = await openHistory();
    const pageOneText = messageText(pageOneMessages);
    const totalsOnPageOne = pageTotals.filter((total) =>
      pageOneText.includes(total),
    );
    expect(totalsOnPageOne.length).toBeGreaterThan(0);
    expect(totalsOnPageOne.length).toBeLessThan(pageTotals.length);

    const nextButton = flattenButtons(pageOneMessages).find((button) =>
      /بعد|بعدی/u.test(String(button.text ?? "")),
    );
    expect(nextButton?.callback_data).toBeTruthy();

    const pageTwoMessages = await clickButton(
      String(nextButton?.callback_data ?? ""),
    );
    const pageTwoText = messageText(pageTwoMessages);
    const totalsOnPageTwo = pageTotals.filter((total) =>
      pageTwoText.includes(total),
    );
    expect(totalsOnPageTwo.length).toBeGreaterThan(0);
    expect(totalsOnPageTwo.some((total) => !totalsOnPageOne.includes(total))).toBe(
      true,
    );

    const previousButton = flattenButtons(pageTwoMessages).find((button) =>
      /قبلی|بازگشت|صفحه قبل/u.test(String(button.text ?? "")),
    );
    expect(previousButton?.callback_data).toBeTruthy();

    const backToPageOneMessages = await clickButton(
      String(previousButton?.callback_data ?? ""),
    );
    expect(messageText(backToPageOneMessages)).toBe(pageOneText);
  } finally {
    await database.close();
  }
}, 30_000);
