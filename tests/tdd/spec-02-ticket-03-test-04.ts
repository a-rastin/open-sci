import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");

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

const inlineButtons = (reply: Record<string, unknown>): InlineButton[] => {
  const markup = reply.reply_markup as
    | { inline_keyboard?: InlineButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
};

test("an invalid answer, a stale callback, or a duplicate callback does not discard the draft, advance twice, or reopen intake", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(START_MS),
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

    const messageUpdate = (updateId: number, actorId: number, text: string) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        text,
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

    const readDraft = async (): Promise<DraftView> => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const acceptedAnswers = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "answer-intake" &&
          call.status === 200,
      );

    const discardCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "discard-intake",
      );

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 43000,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "43000:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const start = await postPrivate(
      "intake",
      {
        update_id: 43001,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-proposal-writing",
      },
      "43001:start-intake",
    );
    expect(start.status).toBe(200);
    expect(start.body.outcome).toBe("draft_started");
    const draftId = String(start.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);

    // Reach the Degree step through the bot so its prompt exposes the inline
    // degree buttons this Customer can actually tap.
    const universityStep = await postUpdate(
      messageUpdate(43002, 555, "دانشگاه علوم پزشکی تهران"),
    );
    expect(acceptedAnswers(universityStep.drf)).toHaveLength(1);
    const degreeButton = universityStep.messages
      .flatMap((message) => inlineButtons(message))
      .find((button) => button.text === "PhD");
    expect(degreeButton?.callback_data).toBeTruthy();

    const degreeStep = await postUpdate(
      callbackUpdate(43003, 555, String(degreeButton?.callback_data)),
    );
    expect(acceptedAnswers(degreeStep.drf)).toHaveLength(1);
    const afterDegree = await readDraft();
    expect(afterDegree.version).toBe(3);
    expect(afterDegree.step).toBe("major");
    expect(afterDegree.answers?.degree).toBe("PhD");

    const majorStep = await postUpdate(
      messageUpdate(43004, 555, "مهندسی هوافضا"),
    );
    expect(acceptedAnswers(majorStep.drf)).toHaveLength(1);
    const titleStep = await postUpdate(
      messageUpdate(43005, 555, "بررسی سازه‌های هوافضایی"),
    );
    expect(acceptedAnswers(titleStep.drf)).toHaveLength(1);

    // An invalid answer at the study-type step is rejected without discarding
    // the draft or advancing it.
    const invalidAnswer = await postUpdate(
      messageUpdate(43006, 555, "نوع مطالعه نامعتبر"),
    );
    const invalidCalls = invalidAnswer.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "answer-intake",
    );
    expect(invalidCalls).toHaveLength(1);
    expect(invalidCalls[0].status).toBe(422);
    expect(
      (JSON.parse(invalidCalls[0].responseText) as IntakeResponse).outcome,
    ).toBe("invalid_answer");
    expect(discardCalls(invalidAnswer.drf)).toHaveLength(0);
    expect(invalidAnswer.messages.length).toBeGreaterThan(0);
    for (const message of invalidAnswer.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    const afterInvalid = await readDraft();
    expect(afterInvalid.id).toBe(draftId);
    expect(afterInvalid.version).toBe(5);
    expect(afterInvalid.step).toBe("study_type");
    expect(
      Object.prototype.hasOwnProperty.call(
        afterInvalid.answers ?? {},
        "study_type",
      ),
    ).toBe(false);

    // A stale callback from the earlier Degree step must not be applied to the
    // current study-type step, advance the draft, or discard it.
    const staleCallback = await postUpdate(
      callbackUpdate(43007, 555, String(degreeButton?.callback_data)),
    );
    expect(acceptedAnswers(staleCallback.drf)).toHaveLength(0);
    expect(discardCalls(staleCallback.drf)).toHaveLength(0);
    const afterStale = await readDraft();
    expect(afterStale.id).toBe(draftId);
    expect(afterStale.version).toBe(5);
    expect(afterStale.step).toBe("study_type");
    expect(
      Object.prototype.hasOwnProperty.call(
        afterStale.answers ?? {},
        "study_type",
      ),
    ).toBe(false);

    // Advance through the remaining intake steps to the Advisor step and
    // capture the skip button the bot actually emitted.
    const studyTypeStep = await postUpdate(
      messageUpdate(43008, 555, "مقطعی (Cross-sectional)"),
    );
    expect(acceptedAnswers(studyTypeStep.drf)).toHaveLength(1);
    const studentStep = await postUpdate(messageUpdate(43009, 555, "سارا محمدی"));
    expect(acceptedAnswers(studentStep.drf)).toHaveLength(1);
    const supervisorStep = await postUpdate(
      messageUpdate(43010, 555, "دکتر علی رضایی"),
    );
    expect(acceptedAnswers(supervisorStep.drf)).toHaveLength(1);
    const advisorSkipButton = supervisorStep.messages
      .flatMap((message) => inlineButtons(message))
      .find((button) => /بدون|رد|خالی/.test(String(button.text ?? "")));
    expect(advisorSkipButton?.callback_data).toBeTruthy();

    const advisorSkip = await postUpdate(
      callbackUpdate(43011, 555, String(advisorSkipButton?.callback_data)),
    );
    expect(acceptedAnswers(advisorSkip.drf)).toHaveLength(1);
    const afterAdvisorSkip = await readDraft();
    expect(afterAdvisorSkip.version).toBe(9);
    expect(afterAdvisorSkip.step).toBe("extra_details");
    expect(afterAdvisorSkip.answers?.advisor).toBeNull();
    expect(
      Object.prototype.hasOwnProperty.call(
        afterAdvisorSkip.answers ?? {},
        "extra_details",
      ),
    ).toBe(false);

    const extraDetailsSkipButton = advisorSkip.messages
      .flatMap((message) => inlineButtons(message))
      .find((button) => /بدون|رد|خالی/.test(String(button.text ?? "")));
    expect(extraDetailsSkipButton?.callback_data).toBeTruthy();

    // A duplicate callback on the same button must not advance the draft a
    // second time or discard it.
    const duplicateCallback = await postUpdate(
      callbackUpdate(43012, 555, String(advisorSkipButton?.callback_data)),
    );
    expect(acceptedAnswers(duplicateCallback.drf)).toHaveLength(0);
    expect(discardCalls(duplicateCallback.drf)).toHaveLength(0);
    const afterDuplicate = await readDraft();
    expect(afterDuplicate.id).toBe(draftId);
    expect(afterDuplicate.version).toBe(9);
    expect(afterDuplicate.step).toBe("extra_details");
    expect(
      Object.prototype.hasOwnProperty.call(
        afterDuplicate.answers ?? {},
        "extra_details",
      ),
    ).toBe(false);

    // Reach the Price Offer, then replay the old callbacks: they must not
    // reopen an intake step or alter the locked offer state.
    const extraSkip = await postUpdate(
      callbackUpdate(43013, 555, String(extraDetailsSkipButton?.callback_data)),
    );
    expect(acceptedAnswers(extraSkip.drf)).toHaveLength(1);
    const atOffer = await readDraft();
    expect(atOffer.version).toBe(10);
    expect(atOffer.step).toBe("price_offer");
    expect(atOffer.offer?.alternatives?.standard).toMatchObject({
      total: 800,
      delivery_days: 7,
    });

    for (const [updateId, data] of [
      [43014, String(degreeButton?.callback_data)],
      [43015, String(advisorSkipButton?.callback_data)],
    ] as const) {
      const replay = await postUpdate(callbackUpdate(updateId, 555, data));
      expect(acceptedAnswers(replay.drf)).toHaveLength(0);
      expect(discardCalls(replay.drf)).toHaveLength(0);
    }
    const afterReplay = await readDraft();
    expect(afterReplay.id).toBe(draftId);
    expect(afterReplay.version).toBe(10);
    expect(afterReplay.step).toBe("price_offer");
    expect(afterReplay.offer?.alternatives?.standard).toMatchObject({
      total: 800,
      delivery_days: 7,
    });
    expect(afterReplay.answers?.advisor).toBeNull();
    expect(afterReplay.answers?.extra_details).toBeNull();
  } finally {
    await database.close();
  }
}, 30_000);
