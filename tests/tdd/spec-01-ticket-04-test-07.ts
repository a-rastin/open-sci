import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE_EXISTING = "+98 912 123 0411";
const PHONE_FRESH = "+98 912 123 0412";
const PHONE_EXISTING_DIGITS = "989121230411";
const PHONE_FRESH_DIGITS = "989121230412";

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a new Telegram account sharing a matching phone receives the same response as an unlinked phone without disclosing prior account existence", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const telegramCalls: TelegramCall[] = [];

    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
        }

        const method = url.split("/").pop() ?? "";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        telegramCalls.push({ url, method, body });

        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 1 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    );
    vi.stubGlobal("fetch", externalFetch);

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

    const contactMessage = (
      updateId: number,
      actorId: number,
      phoneNumber: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1700000100,
        contact: {
          phone_number: phoneNumber,
          first_name: "Customer",
          user_id: actorId,
        },
      },
    });

    const incumbentActorId = 1255;
    const freshActorId = 1256;
    const newActorId = 1257;

    // The incumbent establishes the active association for the existing phone.
    const incumbentResponse = await postUpdate(
      contactMessage(8301, incumbentActorId, PHONE_EXISTING),
    );
    expect(incumbentResponse.status).toBe(200);

    // An unlinked account verifying an unowned phone receives a response.
    telegramCalls.length = 0;
    const freshResponse = await postUpdate(
      contactMessage(8302, freshActorId, PHONE_FRESH),
    );
    expect(freshResponse.status).toBe(200);
    const freshMessages = telegramCalls.filter(
      (call) => call.method === "sendMessage" && call.body.chat_id === freshActorId,
    );
    expect(freshMessages).toHaveLength(1);
    const freshText = String(freshMessages[0].body.text);

    // An unlinked account sharing the existing phone must not be able to tell
    // from the response that a prior account exists for that phone.
    telegramCalls.length = 0;
    const newAccountResponse = await postUpdate(
      contactMessage(8303, newActorId, "0098 912 123 0411"),
    );
    expect(newAccountResponse.status).toBe(200);
    const newAccountMessages = telegramCalls.filter(
      (call) => call.method === "sendMessage" && call.body.chat_id === newActorId,
    );
    expect(newAccountMessages).toHaveLength(1);
    const newAccountText = String(newAccountMessages[0].body.text);

    expect(newAccountText).toBe(freshText);
    for (const forbidden of [
      PHONE_EXISTING,
      PHONE_FRESH,
      PHONE_EXISTING_DIGITS,
      PHONE_FRESH_DIGITS,
      String(incumbentActorId),
      WORKLOAD_CREDENTIAL,
    ]) {
      expect(newAccountText).not.toContain(forbidden);
    }
  } finally {
    await database.close();
  }
}, 30_000);
