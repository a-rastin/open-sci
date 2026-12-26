import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0401";
const PHONE_DIGITS = "989121230401";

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

test("a matching normalized phone on an unlinked account opens a pending transfer without disclosing the incumbent while the incumbent keeps access", async () => {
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

    const incumbentActorId = 555;
    const newActorId = 556;

    // The incumbent establishes the active association for the phone.
    const incumbentResponse = await postUpdate(
      contactMessage(7401, incumbentActorId, PHONE),
    );
    expect(incumbentResponse.status).toBe(200);
    expect(drfCalls).toHaveLength(1);
    expect(drfCalls[0].status).toBe(200);
    const incumbentBody = JSON.parse(drfCalls[0].responseText) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(incumbentBody.outcome).toBe("customer_active");
    const customerId = incumbentBody.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);

    // An unlinked account sharing the same normalized phone opens a pending
    // transfer rather than receiving the Customer or a conflict.
    telegramCalls.length = 0;
    const newAccountResponse = await postUpdate(
      contactMessage(7402, newActorId, "0098 912 123 0401"),
    );
    expect(newAccountResponse.status).toBe(200);
    const newAccountResponseText = await newAccountResponse.text();
    expect(newAccountResponseText).not.toContain(PHONE_DIGITS);
    expect(newAccountResponseText).not.toContain(customerId);
    expect(newAccountResponseText).not.toContain(WORKLOAD_CREDENTIAL);

    expect(drfCalls).toHaveLength(2);
    const pendingCall = drfCalls[1];
    expect(pendingCall.method).toBe("POST");
    expect(pendingCall.url).toBe(
      "https://django.internal/private/v1/customer-identity/verify-contact",
    );
    expect(pendingCall.authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(pendingCall.idempotencyKey).toBe("7402:verify-contact");
    expect(pendingCall.body).toMatchObject({
      update_id: 7402,
      action: "verify-contact",
      actor: { telegram_id: newActorId },
      chat: { id: newActorId, type: "private" },
      contact: { user_id: newActorId, phone_number: "0098 912 123 0401" },
    });
    expect(pendingCall.status).toBe(202);

    const pendingBody = JSON.parse(pendingCall.responseText) as {
      outcome?: string;
      customer?: unknown;
    };
    expect(pendingBody.outcome).toBe("transfer_pending");
    expect(pendingBody.customer).toBeUndefined();
    expect(pendingCall.responseText).not.toContain(PHONE_DIGITS);
    expect(pendingCall.responseText).not.toContain(customerId);
    expect(pendingCall.responseText).not.toContain(WORKLOAD_CREDENTIAL);

    const newAccountMessages = telegramCalls.filter(
      (call) => call.method === "sendMessage",
    );
    expect(newAccountMessages).toHaveLength(1);
    const newAccountMessage = newAccountMessages[0].body;
    expect(newAccountMessage.chat_id).toBe(newActorId);
    expect(String(newAccountMessage.text)).toMatch(/\p{Script=Arabic}/u);
    const newAccountMessageJson = JSON.stringify(newAccountMessage);
    expect(newAccountMessageJson).not.toContain(PHONE_DIGITS);
    expect(newAccountMessageJson).not.toContain(customerId);
    expect(newAccountMessageJson).not.toContain(WORKLOAD_CREDENTIAL);
    expect(String(newAccountMessage.text)).not.toContain(
      String(incumbentActorId),
    );

    // Until approval commits, the incumbent keeps access and the new account
    // remains pending without an active association.
    const incumbentStillActive = await postUpdate(
      contactMessage(7403, incumbentActorId, "+989121230401"),
    );
    expect(incumbentStillActive.status).toBe(200);
    expect(drfCalls).toHaveLength(3);
    expect(drfCalls[2].status).toBe(200);
    const incumbentStillActiveBody = JSON.parse(drfCalls[2].responseText) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(incumbentStillActiveBody.outcome).toBe("customer_active");
    expect(incumbentStillActiveBody.customer?.id).toBe(customerId);

    const newAccountStillPending = await postUpdate(
      contactMessage(7404, newActorId, "+989121230401"),
    );
    expect(newAccountStillPending.status).toBe(200);
    expect(drfCalls).toHaveLength(4);
    expect(drfCalls[3].status).toBe(202);
    const newAccountStillPendingBody = JSON.parse(
      drfCalls[3].responseText,
    ) as { outcome?: string; customer?: unknown };
    expect(newAccountStillPendingBody.outcome).toBe("transfer_pending");
    expect(newAccountStillPendingBody.customer).toBeUndefined();
    expect(drfCalls[3].responseText).not.toContain(customerId);
    expect(drfCalls[3].responseText).not.toContain(PHONE_DIGITS);
  } finally {
    await database.close();
  }
}, 30_000);
