import { afterEach, expect, test, vi } from "vitest";

import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("public Telegram webhook rejects a missing configured webhook secret before parsing or acting on the update", async () => {
  const externalFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));
  vi.stubGlobal("fetch", externalFetch);

  const handleWebhook = createTelegramWebhookHandler({
    webhookSecret: "",
    botToken: "test-bot-token",
    publicChannelId: "-1001234567890",
  });

  const response = await handleWebhook(
    new Request("https://shop.example/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "",
      },
      body: JSON.stringify({
        update_id: 1010,
        message: {
          message_id: 19,
          from: { id: 555, is_bot: false, first_name: "Customer" },
          chat: { id: 555, type: "private" },
          date: 1700000009,
          text: "/start",
          entities: [{ offset: 0, length: 6, type: "bot_command" }],
        },
      }),
    }),
  );

  expect(response.status).toBe(401);
  expect(externalFetch).not.toHaveBeenCalled();
});
