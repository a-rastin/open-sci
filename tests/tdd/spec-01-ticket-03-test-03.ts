import { afterEach, expect, test, vi } from "vitest";

import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a verified member cannot reach Customer-specific destinations when the association check cannot be authenticated", async () => {
  const telegramCalls: TelegramCall[] = [];
  const privateDrfCalls: string[] = [];

  const externalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = url.split("/").pop() ?? "";

    if (url.startsWith("https://django.internal/")) {
      privateDrfCalls.push(url);
      return new Response(JSON.stringify({ outcome: "customer_active" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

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
      JSON.stringify({ ok: true, result: { message_id: telegramCalls.length } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", externalFetch);

  const handleWebhook = createTelegramWebhookHandler({
    webhookSecret: "configured-webhook-secret",
    botToken: "test-bot-token",
    publicChannelId: "-1001234567890",
    privateDrfBaseUrl: "https://django.internal",
  });

  const response = await handleWebhook(
    new Request("https://shop.example/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
      },
      body: JSON.stringify({
        update_id: 13_200,
        message: {
          message_id: 13_200,
          from: { id: 555, is_bot: false, first_name: "Customer" },
          chat: { id: 555, type: "private" },
          date: 1_700_000_000,
          text: "/wallet",
          entities: [{ offset: 0, length: 7, type: "bot_command" }],
        },
      }),
    }),
  );

  expect(response.status).toBe(200);
  expect(privateDrfCalls).toHaveLength(0);

  const membershipChecks = telegramCalls.filter((call) => call.method === "getChatMember");
  expect(membershipChecks).toHaveLength(1);
  expect(membershipChecks[0].body.user_id).toBe(555);

  const replies = telegramCalls
    .filter((call) => call.method === "sendMessage")
    .map((call) => call.body);
  expect(replies).toHaveLength(1);
  expect(replies[0].chat_id).toBe(555);
  expect(String(replies[0].text)).toMatch(/\p{Script=Arabic}/u);
  expect(JSON.stringify(replies[0])).not.toMatch(/کیف پول|موجودی/);
});
