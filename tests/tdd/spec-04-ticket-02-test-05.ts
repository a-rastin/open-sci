import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const WEBHOOK_SECRET = "configured-webhook-secret";
const PUBLIC_CHANNEL = "-1001234567890";
const NOW_MS = Date.parse("2026-01-06T09:00:00.000Z");
const CUSTOMER_PHONE = "+989121240205";
const OTHER_PHONE = "+989121240206";
const CUSTOMER_ACTOR = 557_406_001;
const OTHER_ACTOR = 557_406_002;
const UNVERIFIED_ACTOR = 557_406_003;
const PAYER_IDENTIFIER = 778_406_009;
const CHARGE_IDENTIFIER = "tg-charge-s04-t02-auth-identifier";
const ARCHIVE_REFERENCE = "private-archive-reference-s04-t02-auth";
const CONFIRMED_SERVICE_CODE = "research-project-proposal-writing";
const CONFIRMED_SERVICE_LABEL = "نگارش پروپوزال طرح تحقیقاتی";
const UNCONFIRMED_SERVICE_CODE = "thesis-writing";
const UNCONFIRMED_SERVICE_LABEL = "نگارش پایان‌نامه";
const OTHER_SERVICE_CODE = "thesis-editing";
const OTHER_SERVICE_LABEL = "ویرایش پایان‌نامه نوشته شده";

type TelegramCall = {
  method: string;
  body: Record<string, any>;
};

type DrfCall = {
  url: string;
  body: Record<string, any>;
  status: number;
  responseText: string;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

const messageText = (messages: Array<Record<string, any>>) =>
  messages.map((message) => String(message.text ?? "")).join("\n");

const flattenButtons = (messages: Array<Record<string, any>>) =>
  messages.flatMap((message) =>
    ((message.reply_markup?.inline_keyboard ?? []) as Array<
      Array<Record<string, any>>
    >)
      .flat()
      .filter((button) => typeof button.callback_data === "string"),
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("Order history navigation and detail callbacks recheck channel membership, and Telegram and direct DRF detail reads never expose another Customer's or an unconfirmed Order", async () => {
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
    const members = new Set<number>([
      CUSTOMER_ACTOR,
      OTHER_ACTOR,
      UNVERIFIED_ACTOR,
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const body = parseBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          drfCalls.push({
            url,
            body,
            status: response.status,
            responseText: await response.clone().text(),
          });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body = parseBody(await request.clone().text());
        telegramCalls.push({ method, body });
        if (method === "getChatMember") {
          const userId = Number(body.user_id);
          return Response.json({
            ok: true,
            result: {
              status: members.has(userId) ? "member" : "left",
              user: { id: userId, is_bot: false, first_name: "Customer" },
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

    let nextUpdateId = 350_000;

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

    const confirmedOrderId = "order-s04-t02-auth-confirmed";
    await insertOrder({
      id: confirmedOrderId,
      customerId,
      service: CONFIRMED_SERVICE_CODE,
      status: "awaiting_manager_acceptance",
      total: 800,
      depositStatus: "settled",
      createdAt: new Date(currentTime).toISOString(),
    });
    const unconfirmedOrderId = "order-s04-t02-auth-unconfirmed";
    await insertOrder({
      id: unconfirmedOrderId,
      customerId,
      service: UNCONFIRMED_SERVICE_CODE,
      status: "pending_deposit",
      total: 732,
      depositStatus: "pending",
      createdAt: new Date(currentTime - 30_000).toISOString(),
    });
    await insertOrder({
      id: "order-s04-t02-auth-other-customer",
      customerId: otherCustomerId,
      service: OTHER_SERVICE_CODE,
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

    // Add enough confirmed Orders to produce navigation callbacks.
    for (let index = 0; index < 10; index += 1) {
      await insertOrder({
        id: `order-s04-t02-auth-page-${index}`,
        customerId,
        service: CONFIRMED_SERVICE_CODE,
        status: "awaiting_manager_acceptance",
        total: 621 + index,
        depositStatus: "settled",
        createdAt: new Date(currentTime - (index + 2) * 60_000).toISOString(),
      });
    }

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

    const openHistory = async () => {
      const updateId = nextUpdateId++;
      const result = await postUpdate({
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
      return messagesFor(result.telegram, CUSTOMER_ACTOR);
    };

    const clickButton = async (actorId: number, data: string) => {
      const updateId = nextUpdateId++;
      const result = await postUpdate({
        update_id: updateId,
        callback_query: {
          id: `callback-${updateId}`,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          message: {
            message_id: updateId,
            chat: { id: actorId, type: "private" },
            date: 1_700_000_000 + updateId,
          },
          chat_instance: "private-chat",
          data,
        },
      });
      return {
        messages: messagesFor(result.telegram, actorId),
        drf: result.drf,
      };
    };

    const readDetailDirect = async (input: {
      actorId: number;
      chatId: number;
      orderId: string;
    }) => {
      const response = await handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/orders/history",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            },
            body: JSON.stringify({
              action: "read-order-detail",
              actor: { telegram_id: input.actorId },
              chat: { id: input.chatId, type: "private" },
              order_id: input.orderId,
            }),
          },
        ),
      );
      const text = await response.text();
      return { status: response.status, text, body: parseBody(text) };
    };

    const historyMessages = await openHistory();
    const historyText = messageText(historyMessages);
    expect(historyText).toContain(CONFIRMED_SERVICE_LABEL);
    expect(historyText).toContain("800");
    expect(historyText).not.toContain(UNCONFIRMED_SERVICE_LABEL);
    expect(historyText).not.toContain("732");

    const buttons = flattenButtons(historyMessages);
    const detailButton = buttons.find(
      (button) =>
        button.callback_data === `orders:detail:${confirmedOrderId}`,
    );
    expect(detailButton?.callback_data).toBeTruthy();
    const detailData = String(detailButton?.callback_data ?? "");
    const nextButton = buttons.find((button) =>
      /بعد|بعدی/u.test(String(button.text ?? "")),
    );
    expect(nextButton?.callback_data).toBeTruthy();
    const nextPageData = String(nextButton?.callback_data ?? "");

    // An unassociated Telegram actor cannot read an Order through the detail
    // or navigation callbacks.
    const unverifiedDetail = await clickButton(
      UNVERIFIED_ACTOR,
      detailData,
    );
    const unverifiedDetailText = messageText(unverifiedDetail.messages);
    expect(unverifiedDetailText).toMatch(/شماره تماس|تأیید/u);
    expect(unverifiedDetailText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(unverifiedDetailText).not.toContain("800");
    expect(
      unverifiedDetail.drf.filter((call) =>
        call.url.endsWith("/private/v1/orders/history"),
      ),
    ).toHaveLength(0);

    const unverifiedPage = await clickButton(
      UNVERIFIED_ACTOR,
      nextPageData,
    );
    const unverifiedPageText = messageText(unverifiedPage.messages);
    expect(unverifiedPageText).toMatch(/شماره تماس|تأیید/u);
    expect(unverifiedPageText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(unverifiedPageText).not.toContain("800");
    expect(
      unverifiedPage.drf.filter((call) =>
        call.url.endsWith("/private/v1/orders/history"),
      ),
    ).toHaveLength(0);

    // Another verified Customer cannot open this Customer's Order detail.
    const foreignDetail = await clickButton(OTHER_ACTOR, detailData);
    const foreignDetailText = messageText(foreignDetail.messages);
    expect(foreignDetailText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(foreignDetailText).not.toContain(UNCONFIRMED_SERVICE_LABEL);
    expect(foreignDetailText).not.toContain("800");
    expect(foreignDetailText).not.toContain("999");
    expect(foreignDetailText).not.toContain(CHARGE_IDENTIFIER);
    expect(foreignDetailText).not.toContain(ARCHIVE_REFERENCE);

    // Direct DRF detail reads reject an unverified actor, a mismatched chat,
    // and another Customer's Order.
    const directUnverified = await readDetailDirect({
      actorId: UNVERIFIED_ACTOR,
      chatId: UNVERIFIED_ACTOR,
      orderId: confirmedOrderId,
    });
    expect(directUnverified.status).toBe(403);
    expect(directUnverified.body.outcome).toBe("forbidden");
    expect(directUnverified.text).not.toContain(CONFIRMED_SERVICE_CODE);
    expect(directUnverified.text).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(directUnverified.text).not.toContain("800");
    expect(directUnverified.text).not.toContain(CHARGE_IDENTIFIER);
    expect(directUnverified.text).not.toContain(ARCHIVE_REFERENCE);

    const directMismatchedChat = await readDetailDirect({
      actorId: CUSTOMER_ACTOR,
      chatId: OTHER_ACTOR,
      orderId: confirmedOrderId,
    });
    expect(directMismatchedChat.status).toBe(403);
    expect(directMismatchedChat.body.outcome).toBe("forbidden");
    expect(directMismatchedChat.text).not.toContain(CONFIRMED_SERVICE_CODE);
    expect(directMismatchedChat.text).not.toContain("800");

    const directForeign = await readDetailDirect({
      actorId: OTHER_ACTOR,
      chatId: OTHER_ACTOR,
      orderId: confirmedOrderId,
    });
    expect(directForeign.status).toBe(404);
    expect(directForeign.body.outcome).toBe("not_found");
    expect(directForeign.text).not.toContain(CONFIRMED_SERVICE_CODE);
    expect(directForeign.text).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(directForeign.text).not.toContain("800");
    expect(directForeign.text).not.toContain(CHARGE_IDENTIFIER);
    expect(directForeign.text).not.toContain(ARCHIVE_REFERENCE);
    expect(directForeign.text).not.toContain(String(PAYER_IDENTIFIER));

    // The owning Customer can read the confirmed Order with only safe fields.
    const directConfirmed = await readDetailDirect({
      actorId: CUSTOMER_ACTOR,
      chatId: CUSTOMER_ACTOR,
      orderId: confirmedOrderId,
    });
    expect(directConfirmed.status).toBe(200);
    expect(directConfirmed.body.outcome).toBe("order_detail_read");
    expect(directConfirmed.body.order).toMatchObject({
      id: confirmedOrderId,
      service: CONFIRMED_SERVICE_CODE,
      status: "awaiting_manager_acceptance",
    });
    expect(directConfirmed.body.order.quote).toMatchObject({
      total: 800,
      deposit_amount: 400,
      final_payment_amount: 400,
    });
    expect(directConfirmed.text).not.toContain(CHARGE_IDENTIFIER);
    expect(directConfirmed.text).not.toContain(ARCHIVE_REFERENCE);
    expect(directConfirmed.text).not.toContain(String(PAYER_IDENTIFIER));
    expect(directConfirmed.text).not.toContain(CUSTOMER_PHONE);

    // Revoking channel membership blocks both detail and navigation callbacks
    // before any Order read reaches DRF.
    members.delete(CUSTOMER_ACTOR);
    const deniedDetail = await clickButton(CUSTOMER_ACTOR, detailData);
    const deniedDetailText = messageText(deniedDetail.messages);
    expect(deniedDetail.messages.length).toBeGreaterThan(0);
    expect(deniedDetailText).toMatch(/کانال/u);
    expect(deniedDetailText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(deniedDetailText).not.toContain("800");
    expect(deniedDetailText).not.toContain(CHARGE_IDENTIFIER);
    expect(deniedDetailText).not.toContain(ARCHIVE_REFERENCE);
    expect(
      deniedDetail.drf.filter((call) =>
        call.url.endsWith("/private/v1/orders/history"),
      ),
    ).toHaveLength(0);

    const deniedPage = await clickButton(CUSTOMER_ACTOR, nextPageData);
    const deniedPageText = messageText(deniedPage.messages);
    expect(deniedPage.messages.length).toBeGreaterThan(0);
    expect(deniedPageText).toMatch(/کانال/u);
    expect(deniedPageText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(deniedPageText).not.toContain("800");
    expect(
      deniedPage.drf.filter((call) =>
        call.url.endsWith("/private/v1/orders/history"),
      ),
    ).toHaveLength(0);
    members.add(CUSTOMER_ACTOR);

    // An unconfirmed Order never appears through the detail callback or a
    // direct DRF detail read.
    const unconfirmedCallback = await clickButton(
      CUSTOMER_ACTOR,
      `orders:detail:${unconfirmedOrderId}`,
    );
    const unconfirmedCallbackText = messageText(unconfirmedCallback.messages);
    expect(unconfirmedCallbackText).toMatch(/یافت نشد/u);
    expect(unconfirmedCallbackText).not.toContain(UNCONFIRMED_SERVICE_LABEL);
    expect(unconfirmedCallbackText).not.toContain(UNCONFIRMED_SERVICE_CODE);
    expect(unconfirmedCallbackText).not.toContain("732");
    expect(unconfirmedCallbackText).not.toContain("366");

    const directUnconfirmed = await readDetailDirect({
      actorId: CUSTOMER_ACTOR,
      chatId: CUSTOMER_ACTOR,
      orderId: unconfirmedOrderId,
    });
    expect(directUnconfirmed.status).toBe(404);
    expect(directUnconfirmed.body.outcome).toBe("not_found");
    expect(directUnconfirmed.text).not.toContain(UNCONFIRMED_SERVICE_LABEL);
    expect(directUnconfirmed.text).not.toContain(UNCONFIRMED_SERVICE_CODE);
    expect(directUnconfirmed.text).not.toContain("732");
    expect(directUnconfirmed.text).not.toContain("366");
  } finally {
    await database.close();
  }
}, 30_000);
