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

test("losing Valkey navigation hints does not rewind Order Draft progress or extend expiry, and the Persian bot recovers the current step from authoritative state", async () => {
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

    const webhookOptions = {
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    };
    const handleWebhook = createTelegramWebhookHandler(webhookOptions);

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

    const postUpdate = async (
      handler: ReturnType<typeof createTelegramWebhookHandler>,
      update: Record<string, unknown>,
    ) => {
      const drfStart = drfCalls.length;
      const telegramStart = telegramCalls.length;
      const response = await handler(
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

    const readIntakeCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake/read" &&
          call.body.action === "read-intake",
      );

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
        update_id: 46000,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "46000:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const start = await postPrivate(
      "intake",
      {
        update_id: 46001,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-proposal-writing",
      },
      "46001:start-intake",
    );
    expect(start.status).toBe(200);
    expect(start.body.outcome).toBe("draft_started");
    const draftId = String(start.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);

    // Drive the bot to the Major step and capture the Degree button that
    // belongs to an earlier step.
    const universityStep = await postUpdate(
      handleWebhook,
      messageUpdate(46002, 555, "دانشگاه علوم پزشکی تهران"),
    );
    expect(acceptedAnswers(universityStep.drf)).toHaveLength(1);
    const degreeButton = universityStep.messages
      .flatMap((message) => inlineButtons(message))
      .find((button) => button.text === "PhD");
    expect(degreeButton?.callback_data).toBeTruthy();

    const degreeStep = await postUpdate(
      handleWebhook,
      callbackUpdate(46003, 555, String(degreeButton?.callback_data)),
    );
    expect(acceptedAnswers(degreeStep.drf)).toHaveLength(1);

    const beforeLoss = await readDraft();
    expect(beforeLoss.id).toBe(draftId);
    expect(beforeLoss.version).toBe(3);
    expect(beforeLoss.step).toBe("major");
    expect(beforeLoss.answers?.degree).toBe("PhD");
    expect(Date.parse(String(beforeLoss.started_at))).toBe(START_MS);
    expect(Date.parse(String(beforeLoss.expires_at))).toBe(START_MS + HOUR_MS);

    // Time passes while transient Valkey navigation hints are lost. A fresh
    // webhook process has no navigation state, and an old Degree callback
    // arrives. The bot must rebuild the current step from read-intake without
    // rewinding PostgreSQL progress or extending the expiry deadline.
    currentTimeMs = START_MS + 30 * 60 * 1000;
    const freshWebhook = createTelegramWebhookHandler(webhookOptions);
    const staleAfterLoss = await postUpdate(
      freshWebhook,
      callbackUpdate(46004, 555, String(degreeButton?.callback_data)),
    );

    expect(readIntakeCalls(staleAfterLoss.drf).length).toBeGreaterThan(0);
    expect(acceptedAnswers(staleAfterLoss.drf)).toHaveLength(0);
    expect(discardCalls(staleAfterLoss.drf)).toHaveLength(0);

    // Recovery: the Persian bot re-presents the authoritative Major step.
    expect(staleAfterLoss.messages.length).toBeGreaterThan(0);
    for (const message of staleAfterLoss.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    expect(
      staleAfterLoss.messages.some((message) =>
        String(message.text).includes("رشته تحصیلی"),
      ),
    ).toBe(true);

    const afterLoss = await readDraft();
    expect(afterLoss.id).toBe(draftId);
    expect(afterLoss.version).toBe(3);
    expect(afterLoss.step).toBe("major");
    expect(afterLoss.answers?.degree).toBe("PhD");
    expect(Date.parse(String(afterLoss.started_at))).toBe(START_MS);
    expect(Date.parse(String(afterLoss.expires_at))).toBe(START_MS + HOUR_MS);

    // Continuing intake from the recovered prompt still advances from the
    // authoritative step and leaves the one-hour deadline untouched.
    const majorStep = await postUpdate(
      freshWebhook,
      messageUpdate(46005, 555, "مهندسی هوافضا"),
    );
    expect(acceptedAnswers(majorStep.drf)).toHaveLength(1);
    const afterContinue = await readDraft();
    expect(afterContinue.id).toBe(draftId);
    expect(afterContinue.version).toBe(4);
    expect(afterContinue.step).toBe("title");
    expect(afterContinue.answers?.major).toBe("مهندسی هوافضا");
    expect(Date.parse(String(afterContinue.started_at))).toBe(START_MS);
    expect(Date.parse(String(afterContinue.expires_at))).toBe(START_MS + HOUR_MS);
  } finally {
    await database.close();
  }
}, 30_000);
