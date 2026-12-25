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

test("private /paysupport stays available to a nonmember without exposing Customer or payment data", async () => {
  const telegramCalls: TelegramCall[] = [];
  const externalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = url.split("/").pop() ?? "";
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    telegramCalls.push({ url, method, body });

    if (method === "getChatMember") {
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            status: "left",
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
  });
  vi.stubGlobal("fetch", externalFetch);

  const handleWebhook = createTelegramWebhookHandler({
    webhookSecret: "configured-webhook-secret",
    botToken: "test-bot-token",
    publicChannelId: "-1001234567890",
  });

  const response = await handleWebhook(
    new Request("https://shop.example/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
      },
      body: JSON.stringify({
        update_id: 1005,
        message: {
          message_id: 14,
          from: { id: 555, is_bot: false, first_name: "Customer" },
          chat: { id: 555, type: "private" },
          date: 1700000004,
          text: "/paysupport",
          entities: [{ offset: 0, length: 11, type: "bot_command" }],
        },
      }),
    }),
  );

  expect(response.status).toBe(200);

  const replies = telegramCalls
    .filter((call) => call.method === "sendMessage")
    .map((call) => call.body);

  expect(replies).toHaveLength(1);
  expect(replies[0].chat_id).toBe(555);
  expect(replies[0].text).toMatch(/\p{Script=Arabic}/u);
  expect(String(replies[0].text)).toContain("@open_science_admin");
  expect(JSON.stringify(replies[0])).not.toMatch(/فروشگاه/);
  expect(JSON.stringify(replies[0])).not.toMatch(/phone|payment|order/i);
});
