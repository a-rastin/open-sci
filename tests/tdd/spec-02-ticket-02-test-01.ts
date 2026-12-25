import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");

const RESEARCH_SERVICES = [
  ["thesis-proposal-writing", "نگارش پروپوزال پایان‌نامه"],
  ["research-project-proposal-writing", "نگارش پروپوزال طرح تحقیقاتی"],
  ["proposal-editing", "ویرایش پروپوزال نوشته شده"],
  ["thesis-writing", "نگارش پایان‌نامه"],
  ["thesis-editing", "ویرایش پایان‌نامه نوشته شده"],
  ["article-writing", "نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی"],
] as const;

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

type DraftResponse = {
  outcome?: string;
  draft?: {
    id?: string;
    customer_id?: string;
    service?: string;
    version?: number;
    step?: string;
    started_at?: string | number;
    expires_at?: string | number;
  };
};

type InlineButton = {
  text?: string;
  callback_data?: string;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const inlineButtons = (reply: Record<string, unknown>): InlineButton[] => {
  const markup = reply.reply_markup as
    | { inline_keyboard?: InlineButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
};

test("a verified Customer sees the six Research Services on /purchase and its menu action, and selecting thesis proposal writing starts one Customer-owned versioned Order Draft that prompts for university", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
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
          const requestBody = (await request
            .clone()
            .json()
            .catch(() => ({}))) as Record<string, unknown>;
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
        const body = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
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

    const postUpdate = (update: Record<string, unknown>) =>
      handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );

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
        id: `callback-${data}-${updateId}`,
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

    // Establish the active Customer association for actor 555.
    const verifyResponse = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "1:verify-contact",
          },
          body: JSON.stringify({
            update_id: 1,
            action: "verify-contact",
            actor: { telegram_id: 555 },
            chat: { id: 555, type: "private" },
            contact: { user_id: 555, phone_number: PHONE },
          }),
        },
      ),
    );
    expect(verifyResponse.status).toBe(200);
    const verifyBody = (await verifyResponse.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(verifyBody.outcome).toBe("customer_active");
    const customerId = String(verifyBody.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const replyFor = async (update: Record<string, unknown>) => {
      const start = telegramCalls.length;
      const response = await postUpdate(update);
      expect(response.status).toBe(200);
      return telegramCalls
        .slice(start)
        .filter((call) => call.method === "sendMessage")
        .map((call) => call.body);
    };

    // /purchase lists all six Research Services in Persian with a service
    // selection button for each one.
    const purchaseReplies = await replyFor(commandUpdate(10_001, 555, "/purchase"));
    expect(purchaseReplies.length).toBeGreaterThan(0);
    const purchaseReply = purchaseReplies[0];
    expect(purchaseReply.chat_id).toBe(555);
    expect(String(purchaseReply.text)).toMatch(/\p{Script=Arabic}/u);
    const purchaseButtons = inlineButtons(purchaseReply);
    for (const [code, label] of RESEARCH_SERVICES) {
      const button = purchaseButtons.find(
        (candidate) => candidate.callback_data === `service:${code}`,
      );
      expect(button, code).toBeDefined();
      expect(String(button?.text), code).toContain(label);
    }

    // The shop menu action shows the same Research Service choices.
    const menuReplies = await replyFor(callbackUpdate(10_002, 555, "shop"));
    expect(menuReplies).toHaveLength(1);
    const menuReply = menuReplies[0];
    expect(menuReply.chat_id).toBe(555);
    expect(menuReply.text).toBe(purchaseReply.text);
    expect(JSON.stringify(menuReply.reply_markup ?? null)).toBe(
      JSON.stringify(purchaseReply.reply_markup ?? null),
    );

    // Selecting thesis proposal writing starts one Customer-owned, versioned
    // Order Draft and prompts for the university.
    const startUpdate = callbackUpdate(
      10_003,
      555,
      "service:thesis-proposal-writing",
    );
    const drfBeforeStart = drfCalls.length;
    const telegramBeforeStart = telegramCalls.length;
    const startResponse = await postUpdate(startUpdate);
    expect(startResponse.status).toBe(200);

    const startCalls = drfCalls
      .slice(drfBeforeStart)
      .filter((call) => call.url === "https://django.internal/private/v1/intake");
    expect(startCalls).toHaveLength(1);
    const startCall = startCalls[0];
    expect(startCall.method).toBe("POST");
    expect(startCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(startCall.idempotencyKey).toBe("10003:start-intake");
    expect(startCall.body).toMatchObject({
      update_id: 10_003,
      action: "start-intake",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      service: "thesis-proposal-writing",
    });
    expect(startCall.status).toBe(200);

    const startBody = JSON.parse(startCall.responseText) as DraftResponse;
    expect(startBody.outcome).toBe("draft_started");
    const draft = startBody.draft;
    expect(draft).toBeDefined();
    const draftId = String(draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(draft?.customer_id).toBe(customerId);
    expect(draft?.service).toBe("thesis-proposal-writing");
    expect(draft?.version).toBe(1);
    expect(draft?.step).toBe("university");
    expect(Date.parse(String(draft?.started_at))).toBe(NOW_MS);
    expect(Date.parse(String(draft?.expires_at))).toBe(NOW_MS + 3_600_000);

    const startTelegramCalls = telegramCalls.slice(telegramBeforeStart);
    expect(
      startTelegramCalls.some(
        (call) => call.method === "getChatMember" && call.body.user_id === 555,
      ),
    ).toBe(true);
    const startMessages = startTelegramCalls
      .filter((call) => call.method === "sendMessage")
      .map((call) => call.body);
    expect(startMessages.length).toBeGreaterThan(0);
    expect(
      startMessages.some(
        (message) =>
          message.chat_id === 555 &&
          String(message.text).includes("نام دانشگاه محل تحصیل خود را وارد کنید"),
      ),
    ).toBe(true);

    // Replaying the same callback returns the same durable draft outcome and
    // does not start another draft.
    const drfBeforeReplay = drfCalls.length;
    const replayResponse = await postUpdate(startUpdate);
    expect(replayResponse.status).toBe(200);
    const replayCalls = drfCalls
      .slice(drfBeforeReplay)
      .filter((call) => call.url === "https://django.internal/private/v1/intake");
    expect(replayCalls).toHaveLength(1);
    expect(replayCalls[0].status).toBe(200);
    const replayBody = JSON.parse(replayCalls[0].responseText) as DraftResponse;
    expect(replayBody.outcome).toBe("draft_started");
    expect(replayBody.draft?.id).toBe(draftId);

    // A verified channel member without an active Customer association cannot
    // open an Order Draft or receive the university prompt.
    const drfBeforeUnassociated = drfCalls.length;
    const telegramBeforeUnassociated = telegramCalls.length;
    const unassociatedResponse = await postUpdate(
      callbackUpdate(10_004, 556, "service:thesis-proposal-writing"),
    );
    expect(unassociatedResponse.status).toBe(200);
    const intakeForUnassociated = drfCalls
      .slice(drfBeforeUnassociated)
      .filter((call) => call.url === "https://django.internal/private/v1/intake");
    expect(intakeForUnassociated).toHaveLength(0);
    const unassociatedMessages = telegramCalls
      .slice(telegramBeforeUnassociated)
      .filter((call) => call.method === "sendMessage")
      .map((call) => call.body);
    expect(unassociatedMessages.length).toBeGreaterThan(0);
    for (const message of unassociatedMessages) {
      expect(message.chat_id).toBe(556);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
      expect(String(message.text)).not.toContain(
        "نام دانشگاه محل تحصیل خود را وارد کنید",
      );
    }
  } finally {
    await database.close();
  }
}, 30_000);
