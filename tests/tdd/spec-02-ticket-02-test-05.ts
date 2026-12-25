import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = 59_000;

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
  answers?: Record<string, unknown>;
  offer?: {
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: unknown;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  customer?: { id?: string };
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

const normalizeDigits = (text: string): string =>
  text
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[,٬،]/g, "");

const inlineButtons = (reply: Record<string, unknown>): InlineButton[] => {
  const markup = reply.reply_markup as
    | { inline_keyboard?: InlineButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
};

test("skipping optional extra details stores null and reaches the Price Offer, while attachments or non-text messages at extra details are rejected in Persian without advancing the draft", async () => {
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

    const callPrivate = async (
      handler: (request: Request) => Promise<Response>,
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
      const response = await handler(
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

    const postPrivate = (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ) => callPrivate(handlePrivateRequest, path, body, idempotencyKey);

    const readDraftFrom = async (
      handler: (request: Request) => Promise<Response>,
    ): Promise<DraftView> => {
      const result = await callPrivate(handler, "intake/read", {
        action: "read-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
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

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 50001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "50001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const start = await postPrivate(
      "intake",
      {
        update_id: 50002,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-proposal-writing",
      },
      "50002:start-intake",
    );
    expect(start.status).toBe(200);
    expect(start.body.outcome).toBe("draft_started");
    const draftId = String(start.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);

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
          draft_id: draftId,
          version,
          field,
          ...payload,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status, field).toBe(200);
      expect(result.body.outcome, field).toBe("answer_accepted");
      return result.body.draft as DraftView;
    };

    // Reach the optional advisor step through private DRF.
    await answer(50003, 1, "university", { value: "دانشگاه علوم پزشکی تهران" });
    await answer(50004, 2, "degree", { value: "PhD" });
    await answer(50005, 3, "major", { value: "مهندسی هوافضا" });
    await answer(50006, 4, "title", { value: "بررسی سازه‌های هوافضایی" });
    await answer(50007, 5, "study_type", { value: "مقطعی (Cross-sectional)" });
    await answer(50008, 6, "student", { value: "سارا محمدی" });
    await answer(50009, 7, "supervisor", { value: "دکتر علی رضایی" });

    // Skip the optional advisor through the Persian bot; the bot must prompt
    // for optional extra details and offer an explicit skip action.
    const extraDetailsPromptStep = await postUpdate(
      callbackUpdate(50010, 555, "intake:skip"),
    );
    const extraDetailsPrompt = extraDetailsPromptStep.messages[0];
    expect(extraDetailsPrompt).toBeDefined();
    expect(extraDetailsPrompt.chat_id).toBe(555);
    expect(String(extraDetailsPrompt.text)).toContain(
      "توضیحات اضافه خود را وارد کنید",
    );
    const skipExtraButton = inlineButtons(extraDetailsPrompt).find((button) =>
      /بدون|رد|خالی/.test(String(button.text ?? "")),
    );
    expect(skipExtraButton?.callback_data).toBeTruthy();

    // A Telegram document with a caption at the extra-details step is an
    // attachment: reject it with a Persian error and keep the draft current.
    const documentStep = await postUpdate({
      update_id: 50011,
      message: {
        message_id: 50011,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_511,
        document: {
          file_id: "document-file-id",
          file_unique_id: "document-unique-id",
          file_name: "extra-details.pdf",
          mime_type: "application/pdf",
          file_size: 1024,
        },
        caption: "توضیحات اضافه به صورت فایل",
      },
    });
    expect(documentStep.messages.length).toBeGreaterThan(0);
    for (const message of documentStep.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    expect(
      documentStep.drf.filter(
        (call) => call.body.action === "answer-intake" && call.status === 200,
      ),
    ).toHaveLength(0);

    // A non-text message without a text body (a photo) is rejected the same
    // way and does not advance the draft either.
    const photoStep = await postUpdate({
      update_id: 50012,
      message: {
        message_id: 50012,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_512,
        photo: [
          {
            file_id: "photo-file-id",
            file_unique_id: "photo-unique-id",
            width: 90,
            height: 90,
          },
        ],
        caption: "عکس توضیحات",
      },
    });
    expect(photoStep.messages.length).toBeGreaterThan(0);
    for (const message of photoStep.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    expect(
      photoStep.drf.filter(
        (call) => call.body.action === "answer-intake" && call.status === 200,
      ),
    ).toHaveLength(0);

    const afterAttachments = await readDraftFrom(handlePrivateRequest);
    expect(afterAttachments.version).toBe(9);
    expect(afterAttachments.step).toBe("extra_details");
    expect(afterAttachments.offer ?? null).toBeNull();
    expect(afterAttachments.quote ?? null).toBeNull();
    expect(afterAttachments.answers?.advisor).toBeNull();
    expect(
      Object.prototype.hasOwnProperty.call(
        afterAttachments.answers ?? {},
        "extra_details",
      ),
    ).toBe(false);

    // The explicit extra-details skip is accepted, stored as null, and
    // reaches the Price Offer with both Standard and Rush alternatives.
    const skippedStep = await postUpdate(
      callbackUpdate(50013, 555, String(skipExtraButton?.callback_data)),
    );
    const skipCalls = skippedStep.drf.filter(
      (call) => call.url === "https://django.internal/private/v1/intake",
    );
    expect(skipCalls).toHaveLength(1);
    const skipCall = skipCalls[0];
    expect(skipCall.method).toBe("POST");
    expect(skipCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(skipCall.idempotencyKey).toBe("50013:answer-intake");
    expect(skipCall.body).toMatchObject({
      update_id: 50013,
      action: "answer-intake",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      draft_id: draftId,
      version: 9,
      field: "extra_details",
      skip: true,
    });
    expect(skipCall.status).toBe(200);
    const skipBody = JSON.parse(skipCall.responseText) as IntakeResponse;
    expect(skipBody.outcome).toBe("answer_accepted");
    expect(skipBody.draft?.version).toBe(10);
    expect(skipBody.draft?.step).toBe("price_offer");
    expect(
      Object.prototype.hasOwnProperty.call(
        skipBody.draft?.answers ?? {},
        "extra_details",
      ),
    ).toBe(true);
    expect(skipBody.draft?.answers?.extra_details).toBeNull();
    expect(skipBody.draft?.offer?.alternatives).toMatchObject({
      standard: { total: 800, delivery_days: 7 },
      rush: { total: 950, delivery_days: 3 },
    });

    expect(skippedStep.messages.length).toBeGreaterThan(0);
    const offerText = normalizeDigits(
      skippedStep.messages
        .map((message) => String(message.text ?? ""))
        .join("\n"),
    );
    expect(offerText).toMatch(/\p{Script=Arabic}/u);
    for (const number of [800, 7, 950, 3]) {
      expect(offerText, String(number)).toMatch(new RegExp(`\\b${number}\\b`));
    }
    const offerButtons = skippedStep.messages.flatMap((message) =>
      inlineButtons(message),
    );
    expect(
      offerButtons.some((button) =>
        String(button.text ?? "").includes("استاندارد"),
      ),
    ).toBe(true);
    expect(
      offerButtons.some((button) =>
        String(button.text ?? "").includes("عجله دارم"),
      ),
    ).toBe(true);

    const freshAfterSkip = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });
    const persistedDraft = await readDraftFrom(freshAfterSkip);
    expect(persistedDraft.version).toBe(10);
    expect(persistedDraft.step).toBe("price_offer");
    expect(persistedDraft.answers?.extra_details).toBeNull();
    expect(persistedDraft.offer?.alternatives).toMatchObject({
      standard: { total: 800, delivery_days: 7 },
      rush: { total: 950, delivery_days: 3 },
    });
  } finally {
    await database.close();
  }
}, 30_000);
