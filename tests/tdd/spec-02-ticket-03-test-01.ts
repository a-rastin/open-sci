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
  offer?: {
    draft_id?: string;
    draft_version?: number;
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: {
    draft_id?: string;
    draft_version?: number;
    option?: string;
    total?: number;
    delivery_days?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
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

test("an Order Draft becomes invalid at the exact one-hour cutoff and locking a Quote does not extend its expiry", async () => {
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

    const selectOfferCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "select-offer",
      );

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 40001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "40001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    // The one-hour deadline starts at original creation.
    const start = await postPrivate(
      "intake",
      {
        update_id: 40002,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-proposal-writing",
      },
      "40002:start-intake",
    );
    expect(start.status).toBe(200);
    expect(start.body.outcome).toBe("draft_started");
    const draftId = String(start.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(Date.parse(String(start.body.draft?.started_at))).toBe(START_MS);
    expect(Date.parse(String(start.body.draft?.expires_at))).toBe(
      START_MS + HOUR_MS,
    );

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
    };

    await answer(40003, 1, "university", { value: "دانشگاه علوم پزشکی تهران" });
    await answer(40004, 2, "degree", { value: "PhD" });
    await answer(40005, 3, "major", { value: "مهندسی هوافضا" });
    await answer(40006, 4, "title", { value: "بررسی سازه‌های هوافضایی" });
    await answer(40007, 5, "study_type", {
      value: "مقطعی (Cross-sectional)",
    });
    await answer(40008, 6, "student", { value: "سارا محمدی" });
    await answer(40009, 7, "supervisor", { value: "دکتر علی رضایی" });
    await answer(40010, 8, "advisor", { skip: true });
    await answer(40011, 9, "extra_details", { value: "توضیحات اضافه نمونه" });

    // One second before the cutoff, a current selection locks the Quote. The
    // draft's deadline stays one hour from original creation.
    currentTimeMs = START_MS + HOUR_MS - 1_000;
    const beforeCutoff = await postUpdate(
      callbackUpdate(40020, 555, `offer:${draftId}:10:standard`),
    );
    const lockCalls = selectOfferCalls(beforeCutoff.drf);
    expect(lockCalls).toHaveLength(1);
    expect(lockCalls[0].status).toBe(200);
    const lockBody = JSON.parse(lockCalls[0].responseText) as IntakeResponse;
    expect(lockBody.outcome).toBe("quote_locked");
    expect(lockBody.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 10,
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const lockedDraft = await readDraft();
    expect(Date.parse(String(lockedDraft.started_at))).toBe(START_MS);
    expect(Date.parse(String(lockedDraft.expires_at))).toBe(START_MS + HOUR_MS);
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 10,
      option: "standard",
      total: 800,
      delivery_days: 7,
    });

    // At the exact expiry instant the draft is invalid even before cleanup,
    // so an offer callback cannot proceed against the locked Quote.
    currentTimeMs = START_MS + HOUR_MS;
    const expired = await postUpdate(
      callbackUpdate(40021, 555, `offer:${draftId}:10:rush`),
    );
    const expiredCalls = selectOfferCalls(expired.drf);
    expect(expiredCalls).toHaveLength(1);
    expect(expiredCalls[0].status).toBe(409);
    const expiredBody = JSON.parse(
      expiredCalls[0].responseText,
    ) as IntakeResponse;
    expect(expiredBody.outcome).toBe("draft_expired");
    expect(expiredBody.quote).toBeUndefined();

    expect(expired.messages.length).toBeGreaterThan(0);
    for (const message of expired.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
      expect(String(message.text)).not.toContain("انتخاب شما ثبت شد");
    }
  } finally {
    await database.close();
  }
}, 30_000);
