import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");
const HOUR_MS = 3_600_000;

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  idempotencyKey: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

type DraftView = {
  id?: string;
  customer_id?: string;
  service?: string;
  version?: number;
  step?: string;
  started_at?: string | number;
  expires_at?: string | number;
  answers?: Record<string, unknown>;
  quote?: {
    draft_id?: string;
    draft_version?: number;
    option?: string;
    total?: number;
    delivery_days?: number;
  } | null;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  quote?: unknown;
  customer?: { id?: string };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

test("an explicit outside command or menu action discards the active Order Draft and its unconsumed Quote before the destination proceeds", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = START_MS;
    const now = () => new Date(currentTimeMs);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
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
          const requestBody = parseBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            authorization: request.headers.get("authorization"),
            idempotencyKey: request.headers.get("idempotency-key"),
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body = parseBody(await request.clone().text());
        telegramCalls.push({ url, method, body });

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
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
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
        body: parseBody(text) as IntakeResponse,
      };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
      const drfStart = drfCalls.length;
      const telegramStart = telegramCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );
      expect(response.status).toBe(200);
      return {
        drf: drfCalls.slice(drfStart),
        messages: telegramCalls
          .slice(telegramStart)
          .filter((call) => call.method === "sendMessage")
          .map((call) => call.body),
      };
    };

    const commandUpdate = (updateId: number, actorId: number, text: string) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        text,
        entities: [{ offset: 0, length: text.length, type: "bot_command" }],
      },
    });

    const callbackUpdate = (updateId: number, actorId: number, data: string) => ({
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

    const readIntake = () =>
      postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
      });

    const draftRows = async (customerId: string) => {
      const result = await database.query<{ count: number | string }>(
        "select count(*)::int as count from order_drafts where customer_id = $1",
        [customerId],
      );
      return Number(result.rows[0]?.count ?? 0);
    };

    const selectOfferCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "select-offer",
      );

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 42000,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "42000:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");
    const customerId = String(verifyContact.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // Start an Order Draft and reach a locked, unconsumed Quote.
    const start = await postPrivate(
      "intake",
      {
        update_id: 42001,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-proposal-writing",
      },
      "42001:start-intake",
    );
    expect(start.status).toBe(200);
    expect(start.body.outcome).toBe("draft_started");
    const firstDraftId = String(start.body.draft?.id ?? "");
    expect(firstDraftId.length).toBeGreaterThan(0);

    const answer = async (
      updateId: number,
      version: number,
      field: string,
      payload: { value: string } | { skip: true },
    ) => {
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: 555 },
          chat: { id: 555, type: "private" },
          draft_id: firstDraftId,
          version,
          field,
          ...payload,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status, field).toBe(200);
      expect(result.body.outcome, field).toBe("answer_accepted");
    };

    await answer(42002, 1, "university", { value: "دانشگاه علوم پزشکی تهران" });
    await answer(42003, 2, "degree", { value: "PhD" });
    await answer(42004, 3, "major", { value: "مهندسی هوافضا" });
    await answer(42005, 4, "title", { value: "بررسی سازه‌های هوافضایی" });
    await answer(42006, 5, "study_type", { value: "مقطعی (Cross-sectional)" });
    await answer(42007, 6, "student", { value: "سارا محمدی" });
    await answer(42008, 7, "supervisor", { value: "دکتر علی رضایی" });
    await answer(42009, 8, "advisor", { skip: true });
    await answer(42010, 9, "extra_details", { value: "توضیحات اضافه نمونه" });

    const lock = await postUpdate(
      callbackUpdate(42011, 555, `offer:${firstDraftId}:10:standard`),
    );
    const lockCalls = selectOfferCalls(lock.drf);
    expect(lockCalls).toHaveLength(1);
    expect(lockCalls[0].status).toBe(200);
    const lockBody = JSON.parse(lockCalls[0].responseText) as IntakeResponse;
    expect(lockBody.outcome).toBe("quote_locked");

    const locked = await readIntake();
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("draft_read");
    expect(locked.body.draft?.quote).toMatchObject({
      draft_id: firstDraftId,
      draft_version: 10,
      option: "standard",
      total: 800,
      delivery_days: 7,
    });

    // An explicit outside command (/price) discards the draft and its locked
    // Quote before showing the price destination.
    const price = await postUpdate(commandUpdate(42012, 555, "/price"));
    expect(price.messages.length).toBeGreaterThan(0);
    for (const message of price.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    expect(
      price.messages.some((message) => String(message.text).includes("قیمت")),
    ).toBe(true);

    const afterPriceRead = await readIntake();
    expect(afterPriceRead.status).toBe(404);
    expect(afterPriceRead.body.outcome).toBe("not_found");
    expect(await draftRows(customerId)).toBe(0);

    // The removed draft and Quote cannot be revived by an old offer callback.
    const staleOffer = await postUpdate(
      callbackUpdate(42013, 555, `offer:${firstDraftId}:10:rush`),
    );
    const staleCalls = selectOfferCalls(staleOffer.drf);
    expect(staleCalls).toHaveLength(1);
    expect(staleCalls[0].status).toBe(404);
    const staleBody = JSON.parse(staleCalls[0].responseText) as IntakeResponse;
    expect(staleBody.outcome).toBe("not_found");
    expect(staleBody.quote).toBeUndefined();

    // The price destination proceeding lets the Customer start a fresh draft.
    currentTimeMs = START_MS + 10 * 60 * 1000;
    const secondStart = await postUpdate(
      callbackUpdate(42014, 555, "service:thesis-proposal-writing"),
    );
    const secondStartCalls = secondStart.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "start-intake",
    );
    expect(secondStartCalls).toHaveLength(1);
    expect(secondStartCalls[0].status).toBe(200);
    const secondStartBody = JSON.parse(
      secondStartCalls[0].responseText,
    ) as IntakeResponse;
    expect(secondStartBody.outcome).toBe("draft_started");
    const secondDraftId = String(secondStartBody.draft?.id ?? "");
    expect(secondDraftId.length).toBeGreaterThan(0);
    expect(secondDraftId).not.toBe(firstDraftId);
    expect(Date.parse(String(secondStartBody.draft?.started_at))).toBe(
      currentTimeMs,
    );
    expect(Date.parse(String(secondStartBody.draft?.expires_at))).toBe(
      currentTimeMs + HOUR_MS,
    );

    // Visiting the separate Wallet menu is also an outside menu action: it
    // discards the active draft before showing the Wallet destination.
    const wallet = await postUpdate(callbackUpdate(42015, 555, "wallet"));
    expect(wallet.messages.length).toBeGreaterThan(0);
    for (const message of wallet.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    expect(
      wallet.messages.some((message) => String(message.text).includes("کیف پول")),
    ).toBe(true);

    const afterWalletRead = await readIntake();
    expect(afterWalletRead.status).toBe(404);
    expect(afterWalletRead.body.outcome).toBe("not_found");
    expect(await draftRows(customerId)).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
