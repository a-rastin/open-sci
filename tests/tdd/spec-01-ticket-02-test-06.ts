import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260601";
const PHONE_DIGITS = "989121260601";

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("private-chat own contact verification calls the authenticated private DRF verify-contact action with an update/action idempotency key and sends a safe Persian Telegram response", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];

    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const requestBody = (await request.clone().json()) as Record<
            string,
            unknown
          >;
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
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                status: "member",
                user: { id: 555, is_bot: false, first_name: "Customer" },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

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

    const contactMessage = (updateId: number, actorId: number) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: {
          id: actorId,
          is_bot: false,
          first_name: "Customer",
          username: `customer_${actorId}`,
        },
        chat: { id: actorId, type: "private" },
        date: 1700000100,
        contact: {
          phone_number: PHONE,
          first_name: "Customer",
          user_id: actorId,
        },
      },
    });

    const firstResponse = await postUpdate(contactMessage(7001, 555));
    expect(firstResponse.status).toBe(200);
    const firstResponseText = await firstResponse.text();
    expect(firstResponseText).not.toContain(PHONE);
    expect(firstResponseText).not.toContain(PHONE_DIGITS);
    expect(firstResponseText).not.toContain(WORKLOAD_CREDENTIAL);

    expect(drfCalls).toHaveLength(1);
    const verifyCall = drfCalls[0];
    expect(verifyCall.method).toBe("POST");
    expect(verifyCall.url).toBe(
      "https://django.internal/private/v1/customer-identity/verify-contact",
    );
    expect(verifyCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(verifyCall.idempotencyKey).toBe("7001:verify-contact");
    expect(verifyCall.body).toMatchObject({
      update_id: 7001,
      action: "verify-contact",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      contact: { user_id: 555, phone_number: PHONE },
    });
    expect(verifyCall.body).not.toHaveProperty("customer_id");
    expect(verifyCall.body).not.toHaveProperty("username");
    expect(verifyCall.body).not.toHaveProperty("intake");
    expect(verifyCall.body.actor).not.toHaveProperty("username");
    expect(verifyCall.status).toBe(200);

    const verifyBody = JSON.parse(verifyCall.responseText) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(verifyBody.outcome).toBe("customer_active");
    const customerId = verifyBody.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);

    const firstMessages = telegramCalls.filter(
      (call) => call.method === "sendMessage",
    );
    expect(firstMessages).toHaveLength(1);
    const firstMessage = firstMessages[0].body;
    expect(firstMessage.chat_id).toBe(555);
    expect(String(firstMessage.text)).toMatch(/\p{Script=Arabic}/u);
    const firstMessageJson = JSON.stringify(firstMessage);
    expect(firstMessageJson).not.toContain(PHONE);
    expect(firstMessageJson).not.toContain(PHONE_DIGITS);
    expect(firstMessageJson).not.toContain(WORKLOAD_CREDENTIAL);
    expect(firstMessageJson).not.toContain(customerId);
    expect(JSON.stringify(telegramCalls)).not.toContain(WORKLOAD_CREDENTIAL);
    expect(JSON.stringify(telegramCalls)).not.toContain(customerId);

    // A competing account sharing the same phone receives a safe response that
    // does not disclose the owning Customer or whether the account exists.
    telegramCalls.length = 0;
    const competingResponse = await postUpdate(contactMessage(7002, 556));
    expect(competingResponse.status).toBe(200);

    expect(drfCalls).toHaveLength(2);
    const competingCall = drfCalls[1];
    expect(competingCall.method).toBe("POST");
    expect(competingCall.url).toBe(
      "https://django.internal/private/v1/customer-identity/verify-contact",
    );
    expect(competingCall.authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(competingCall.idempotencyKey).toBe("7002:verify-contact");
    expect(competingCall.body).toMatchObject({
      update_id: 7002,
      action: "verify-contact",
      actor: { telegram_id: 556 },
      chat: { id: 556, type: "private" },
      contact: { user_id: 556, phone_number: PHONE },
    });
    expect(competingCall.status).toBe(202);
    const competingBody = JSON.parse(competingCall.responseText) as {
      outcome?: string;
      customer?: unknown;
    };
    expect(competingBody.outcome).toBe("transfer_pending");
    expect(competingBody.customer).toBeUndefined();

    const competingMessages = telegramCalls.filter(
      (call) => call.method === "sendMessage",
    );
    expect(competingMessages).toHaveLength(1);
    const competingMessage = competingMessages[0].body;
    expect(competingMessage.chat_id).toBe(556);
    expect(String(competingMessage.text)).toMatch(/\p{Script=Arabic}/u);
    const competingMessageJson = JSON.stringify(competingMessage);
    expect(competingMessageJson).not.toContain(PHONE);
    expect(competingMessageJson).not.toContain(PHONE_DIGITS);
    expect(competingMessageJson).not.toContain(WORKLOAD_CREDENTIAL);
    expect(competingMessageJson).not.toContain(customerId);
    expect(JSON.stringify(telegramCalls)).not.toContain(WORKLOAD_CREDENTIAL);
    expect(JSON.stringify(telegramCalls)).not.toContain(customerId);
  } finally {
    await database.close();
  }
});
