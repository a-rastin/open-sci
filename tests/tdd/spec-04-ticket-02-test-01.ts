import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const WEBHOOK_SECRET = "configured-webhook-secret";
const PUBLIC_CHANNEL = "-1001234567890";
const NOW_MS = Date.parse("2026-01-02T09:00:00.000Z");
const CUSTOMER_PHONE = "+989121240201";
const OTHER_PHONE = "+989121240202";
const CUSTOMER_ACTOR = 557_402_001;
const OTHER_ACTOR = 557_402_002;
const UNVERIFIED_ACTOR = 557_402_003;
const PAYER_IDENTIFIER = 778_402_009;
const CHARGE_IDENTIFIER = "tg-charge-s04-t02-private-identifier";
const STALE_CHARGE_IDENTIFIER = "tg-charge-s04-t02-stale-deposit";
const STALE_PAYLOAD_IDENTIFIER = "s04-t02-stale-payload-token";
const ARCHIVE_REFERENCE = "private-archive-reference-s04-t02";
const CONFIRMED_SERVICE_LABEL = "نگارش پروپوزال طرح تحقیقاتی";
const OTHER_SERVICE_LABEL = "ویرایش پایان‌نامه نوشته شده";
const UNCONFIRMED_SERVICE_LABEL = "نگارش پایان‌نامه";
const EMPTY_HISTORY_PATTERN =
  /هنوز|خالی|ثبت نشده|سفارشی ندارید|بدون سفارش|وجود ندارد/u;

type TelegramCall = {
  url: string;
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

const flattenButtons = (messages: Array<Record<string, any>>) =>
  messages.flatMap((message) => {
    const keyboard =
      message.reply_markup?.inline_keyboard ?? [];
    return (keyboard as Array<Array<Record<string, any>>>)
      .flat()
      .filter((button) => typeof button.callback_data === "string");
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("/subscriptions and سفارش‌های من open the same authorized, paginated Persian Order history that shows one confirmed Order awaiting Manager Acceptance with its Research Service, locked Quote, both Installment Payments, and fulfilment status separately while hiding unconfirmed drafts, stale Deposits, other Customers, and private payment or archive references", async () => {
  const database = new PGlite();

  try {
    const currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
    });

    const members = new Set<number>([
      CUSTOMER_ACTOR,
      OTHER_ACTOR,
      UNVERIFIED_ACTOR,
    ]);
    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const body = parseBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            body,
            status: response.status,
            responseText,
          });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body = parseBody(await request.clone().text());
        telegramCalls.push({ url, method, body });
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

    let nextUpdateId = 310_000;
    const nextUpdate = () => nextUpdateId++;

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
      return { status: response.status, text, body: parseBody(text) };
    };

    const verifyContact = async (
      actorId: number,
      phone: string,
    ): Promise<string> => {
      const updateId = nextUpdate();
      const verified = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(verified.status).toBe(200);
      expect(verified.body.outcome).toBe("customer_active");
      const customerId = String(verified.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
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
      expect(response.status).toBe(200);
      return {
        telegram: telegramCalls.slice(telegramStart),
        drf: drfCalls.slice(drfStart),
      };
    };

    const messageUpdate = (actorId: number, text: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
          text,
          entities: [{ offset: 0, length: text.length, type: "bot_command" }],
        },
      };
    };

    const callbackUpdate = (actorId: number, data: string) => {
      const updateId = nextUpdate();
      return {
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
      };
    };

    const messagesFor = (
      result: { telegram: TelegramCall[] },
      actorId: number,
    ) =>
      result.telegram
        .filter(
          (call) =>
            call.method === "sendMessage" && call.body.chat_id === actorId,
        )
        .map((call) => call.body);

    const messageView = (messages: Array<Record<string, any>>) =>
      messages.map((message) => ({
        text: message.text,
        reply_markup: message.reply_markup ?? null,
      }));

    const messageText = (messages: Array<Record<string, any>>) =>
      messages
        .map((message) => String(message.text ?? ""))
        .join("\n");

    const openHistoryCommand = async (actorId: number) =>
      postUpdate(messageUpdate(actorId, "/subscriptions"));

    const openHistoryMenu = async (actorId: number) =>
      postUpdate(callbackUpdate(actorId, "orders"));

    const customerId = await verifyContact(CUSTOMER_ACTOR, CUSTOMER_PHONE);
    const otherCustomerId = await verifyContact(
      OTHER_ACTOR,
      OTHER_PHONE,
    );

    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 5000, $3)",
      [
        "grant-s04-t02-customer-wallet",
        customerId,
        new Date(currentTime).toISOString(),
      ],
    );

    const insertOrder = async (input: {
      id: string;
      customerId: string;
      draftId: string;
      service: string;
      total: number;
      createdAt: string;
    }) => {
      const deposit = Math.floor(input.total / 2);
      const finalPayment = input.total - deposit;
      const quote = {
        draft_id: input.draftId,
        draft_version: 1,
        service: input.service,
        degree: "all",
        option: "standard",
        total: input.total,
        delivery_days: 7,
        deposit_amount: deposit,
        final_payment_amount: finalPayment,
        catalog_version: 1,
      };
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, quote, created_at) values ($1, $2, $3, $4, 'awaiting_manager_acceptance', $5::jsonb, $6)",
        [
          input.id,
          input.customerId,
          input.draftId,
          input.service,
          JSON.stringify(quote),
          input.createdAt,
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
        [`${input.id}-deposit`, input.id, deposit, input.createdAt],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
        [`${input.id}-final`, input.id, finalPayment, input.createdAt],
      );
    };

    // Both entry points show the same Persian empty state before any Order is
    // confirmed.
    const emptyCommand = await openHistoryCommand(CUSTOMER_ACTOR);
    const emptyCommandMessages = messagesFor(emptyCommand, CUSTOMER_ACTOR);
    const emptyCommandText = messageText(emptyCommandMessages);
    expect(emptyCommandText).toContain("سفارش‌های من");
    expect(emptyCommandText).toMatch(EMPTY_HISTORY_PATTERN);
    const emptyMenu = await openHistoryMenu(CUSTOMER_ACTOR);
    expect(messageView(messagesFor(emptyMenu, CUSTOMER_ACTOR))).toEqual(
      messageView(emptyCommandMessages),
    );

    // A channel member with no active Customer association cannot open the
    // history through either entry point.
    const unverifiedCommand = await openHistoryCommand(UNVERIFIED_ACTOR);
    const unverifiedCommandText = messageText(
      messagesFor(unverifiedCommand, UNVERIFIED_ACTOR),
    );
    expect(unverifiedCommandText).toMatch(/شماره تماس|تأیید/u);
    expect(unverifiedCommandText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(unverifiedCommandText).not.toMatch(/\b800\b/);
    const unverifiedMenu = await openHistoryMenu(UNVERIFIED_ACTOR);
    const unverifiedMenuText = messageText(
      messagesFor(unverifiedMenu, UNVERIFIED_ACTOR),
    );
    expect(unverifiedMenuText).toMatch(/شماره تماس|تأیید/u);
    expect(unverifiedMenuText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(unverifiedMenuText).not.toMatch(/\b800\b/);

    // Confirm one real Order for the Customer from a settled Wallet-only
    // Deposit through the intake and settlement interfaces.
    const startUpdateId = nextUpdate();
    const started = await postPrivate(
      "intake",
      {
        update_id: startUpdateId,
        action: "start-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        service: "research-project-proposal-writing",
      },
      `${startUpdateId}:start-intake`,
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    let draft = started.body.draft as {
      id: string;
      version: number;
      step: string;
    };
    const answer = async (input: { value?: string; skip?: boolean }) => {
      const updateId = nextUpdate();
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: CUSTOMER_ACTOR },
          chat: { id: CUSTOMER_ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          field: draft.step,
          ...input,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      draft = result.body.draft as typeof draft;
    };
    await answer({ value: "دانشگاه علوم پزشکی تهران" });
    await answer({ value: "بررسی اثر داروی جدید بر فشار خون" });
    await answer({ value: "مقطعی (Cross-sectional)" });
    await answer({ value: "دکتر مریم کریمی" });
    await answer({ skip: true });
    await answer({ skip: true });
    await answer({ skip: true });
    expect(draft.step).toBe("price_offer");

    const selectUpdateId = nextUpdate();
    const locked = await postPrivate(
      "intake",
      {
        update_id: selectUpdateId,
        action: "select-offer",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      },
      `${selectUpdateId}:select-offer`,
    );
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("quote_locked");
    expect(locked.body.quote).toMatchObject({
      total: 800,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const commitUpdateId = nextUpdate();
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: commitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "wallet",
        expected_split: { wallet_amount: 400, xtr_amount: 0 },
      },
      `${commitUpdateId}:commit-checkout`,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("checkout_committed");

    const orderRows = await database.query<{ id: string }>(
      "select id from orders where customer_id = $1 and service = $2",
      [customerId, "research-project-proposal-writing"],
    );
    expect(orderRows.rows).toHaveLength(1);
    const confirmedOrderId = orderRows.rows[0]!.id;

    // Seed private payment and archive references attached to the confirmed
    // Order, a stale Deposit trace that never confirmed an Order, and another
    // Customer's Order. None of these may surface through this Customer's
    // history.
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
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'invalidated', '{}'::jsonb, $7)",
      [
        "attempt-s04-t02-stale",
        customerId,
        "stale-draft-s04-t02",
        "deposit:stale-draft-s04-t02",
        PAYER_IDENTIFIER,
        STALE_PAYLOAD_IDENTIFIER,
        new Date(currentTime).toISOString(),
      ],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'compensation_recorded', null, $2, $3::jsonb, $4)",
      [
        STALE_CHARGE_IDENTIFIER,
        PAYER_IDENTIFIER,
        JSON.stringify({ archive_ref: ARCHIVE_REFERENCE }),
        new Date(currentTime).toISOString(),
      ],
    );
    await insertOrder({
      id: "order-s04-t02-other-customer",
      customerId: otherCustomerId,
      draftId: "draft-s04-t02-other-customer",
      service: "thesis-editing",
      total: 999,
      createdAt: new Date(currentTime).toISOString(),
    });

    // Leave an unconfirmed Order Draft for the Customer; opening history
    // discards it and never displays it as an Order.
    const unconfirmedStartId = nextUpdate();
    const unconfirmed = await postPrivate(
      "intake",
      {
        update_id: unconfirmedStartId,
        action: "start-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        service: "thesis-writing",
      },
      `${unconfirmedStartId}:start-intake`,
    );
    expect(unconfirmed.status).toBe(200);
    expect(unconfirmed.body.outcome).toBe("draft_started");

    const historyCommand = await openHistoryCommand(CUSTOMER_ACTOR);
    const historyCommandMessages = messagesFor(
      historyCommand,
      CUSTOMER_ACTOR,
    );
    const historyText = messageText(historyCommandMessages);
    expect(historyText).toContain("سفارش‌های من");
    expect(historyText).toContain(CONFIRMED_SERVICE_LABEL);
    expect(historyText).toContain("800");
    expect((historyText.match(/400/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(historyText).toMatch(/در انتظار/u);
    expect(historyText).not.toContain(UNCONFIRMED_SERVICE_LABEL);
    expect(historyText).not.toContain(OTHER_SERVICE_LABEL);
    expect(historyText).not.toMatch(/\b999\b/);
    expect(historyText).not.toContain(CHARGE_IDENTIFIER);
    expect(historyText).not.toContain(STALE_CHARGE_IDENTIFIER);
    expect(historyText).not.toContain(STALE_PAYLOAD_IDENTIFIER);
    expect(historyText).not.toContain(ARCHIVE_REFERENCE);
    expect(historyText).not.toContain(String(PAYER_IDENTIFIER));
    expect(historyText).not.toContain(CUSTOMER_PHONE);

    const historyCall = historyCommand.drf.find(
      (call) =>
        call.status === 200 &&
        call.responseText.includes("research-project-proposal-writing"),
    );
    expect(historyCall).toBeDefined();
    expect(historyCall?.body.actor).toMatchObject({
      telegram_id: CUSTOMER_ACTOR,
    });
    expect(historyCall?.body.chat).toMatchObject({
      id: CUSTOMER_ACTOR,
      type: "private",
    });

    // The menu action opens exactly the same history as /subscriptions.
    const historyMenu = await openHistoryMenu(CUSTOMER_ACTOR);
    const historyMenuMessages = messagesFor(historyMenu, CUSTOMER_ACTOR);
    expect(messageView(historyMenuMessages)).toEqual(
      messageView(historyCommandMessages),
    );

    // A direct private DRF read cannot borrow the endpoint for an
    // unassociated Telegram actor.
    if (!historyCall) {
      throw new Error("history DRF call was not captured");
    }
    const tamperedResponse = await handlePrivateRequest(
      new Request(historyCall.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
        },
        body: JSON.stringify({
          ...historyCall.body,
          actor: { telegram_id: UNVERIFIED_ACTOR },
          chat: { id: UNVERIFIED_ACTOR, type: "private" },
        }),
      }),
    );
    const tamperedText = await tamperedResponse.text();
    expect(tamperedResponse.status).toBe(403);
    expect(tamperedText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(tamperedText).not.toContain("800");
    expect(tamperedText).not.toContain(ARCHIVE_REFERENCE);

    // The other Customer sees only their own Order.
    const otherHistory = await openHistoryCommand(OTHER_ACTOR);
    const otherHistoryText = messageText(
      messagesFor(otherHistory, OTHER_ACTOR),
    );
    expect(otherHistoryText).toContain(OTHER_SERVICE_LABEL);
    expect(otherHistoryText).toContain("999");
    expect(otherHistoryText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(otherHistoryText).not.toMatch(/\b800\b/);

    // An Order detail callback shows that Order and rechecks channel
    // membership before reading it.
    const detailButton = flattenButtons(historyCommandMessages).find(
      (button) =>
        !/بعد|بعدی|قبلی|بازگشت|منو/u.test(String(button.text ?? "")),
    );
    expect(detailButton?.callback_data).toBeTruthy();
    const detailData = String(detailButton?.callback_data ?? "");
    const detailResult = await postUpdate(
      callbackUpdate(CUSTOMER_ACTOR, detailData),
    );
    const detailText = messageText(
      messagesFor(detailResult, CUSTOMER_ACTOR),
    );
    expect(detailText).toContain(CONFIRMED_SERVICE_LABEL);
    expect(detailText).toContain("800");
    expect(detailText).not.toContain(CHARGE_IDENTIFIER);
    expect(detailText).not.toContain(ARCHIVE_REFERENCE);

    const foreignDetail = await openHistoryCommand(CUSTOMER_ACTOR);
    expect(messageText(messagesFor(foreignDetail, CUSTOMER_ACTOR))).toContain(
      CONFIRMED_SERVICE_LABEL,
    );
    const otherActorDetail = await postUpdate(
      callbackUpdate(OTHER_ACTOR, detailData),
    );
    const otherActorDetailText = messageText(
      messagesFor(otherActorDetail, OTHER_ACTOR),
    );
    expect(otherActorDetailText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(otherActorDetailText).not.toMatch(/\b800\b/);

    members.delete(CUSTOMER_ACTOR);
    const deniedDetail = await postUpdate(
      callbackUpdate(CUSTOMER_ACTOR, detailData),
    );
    const deniedDetailMessages = messagesFor(deniedDetail, CUSTOMER_ACTOR);
    const deniedDetailText = messageText(deniedDetailMessages);
    expect(deniedDetailMessages.length).toBeGreaterThan(0);
    expect(deniedDetailText).toMatch(/کانال/u);
    expect(deniedDetailText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(deniedDetailText).not.toMatch(/\b800\b/);
    members.add(CUSTOMER_ACTOR);

    // Seed enough earlier confirmed Orders to require pagination and make
    // each Order identifiable by its locked Quote total.
    for (let index = 0; index < 25; index += 1) {
      const total = 601 + index;
      await insertOrder({
        id: `order-s04-t02-page-${index}`,
        customerId,
        draftId: `draft-s04-t02-page-${index}`,
        service: "research-project-proposal-writing",
        total,
        createdAt: new Date(currentTime - (index + 1) * 60_000).toISOString(),
      });
    }

    const pageOne = await openHistoryCommand(CUSTOMER_ACTOR);
    const pageOneMessages = messagesFor(pageOne, CUSTOMER_ACTOR);
    const pageOneText = messageText(pageOneMessages);
    const pageTotals = Array.from({ length: 25 }, (_, index) => String(601 + index));
    const totalsOnPageOne = pageTotals.filter((total) =>
      pageOneText.includes(total),
    );
    expect(totalsOnPageOne.length).toBeGreaterThan(0);
    expect(totalsOnPageOne.length).toBeLessThan(pageTotals.length);

    const nextButton = flattenButtons(pageOneMessages).find((button) =>
      /بعد|بعدی/u.test(String(button.text ?? "")),
    );
    expect(nextButton?.callback_data).toBeTruthy();
    const nextPageData = String(nextButton?.callback_data ?? "");

    members.delete(CUSTOMER_ACTOR);
    const deniedPage = await postUpdate(
      callbackUpdate(CUSTOMER_ACTOR, nextPageData),
    );
    const deniedPageMessages = messagesFor(deniedPage, CUSTOMER_ACTOR);
    const deniedPageText = messageText(deniedPageMessages);
    expect(deniedPageMessages.length).toBeGreaterThan(0);
    expect(deniedPageText).toMatch(/کانال/u);
    expect(deniedPageText).not.toContain(CONFIRMED_SERVICE_LABEL);
    expect(deniedPageText).not.toMatch(/\b60[1-9]\b|\b6[12][0-9]\b/);
    members.add(CUSTOMER_ACTOR);

    const pageTwo = await postUpdate(
      callbackUpdate(CUSTOMER_ACTOR, nextPageData),
    );
    const pageTwoText = messageText(messagesFor(pageTwo, CUSTOMER_ACTOR));
    const totalsOnPageTwo = pageTotals.filter((total) =>
      pageTwoText.includes(total),
    );
    expect(totalsOnPageTwo.length).toBeGreaterThan(0);
    expect(totalsOnPageTwo.some((total) => !totalsOnPageOne.includes(total))).toBe(
      true,
    );
    expect(pageTwoText).not.toContain(CHARGE_IDENTIFIER);
    expect(pageTwoText).not.toContain(ARCHIVE_REFERENCE);
    expect(pageTwoText).not.toContain(CUSTOMER_PHONE);
  } finally {
    await database.close();
  }
}, 30_000);
