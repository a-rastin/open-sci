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

test("Support menu callback replies with only the Persian Support contact even for a nonmember", async () => {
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
        update_id: 1006,
        callback_query: {
          id: "cb-support-1",
          from: { id: 555, is_bot: false, first_name: "Customer" },
          message: {
            message_id: 15,
            chat: { id: 555, type: "private" },
            date: 1700000005,
          },
          chat_instance: "private-chat",
          data: "support",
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
  expect(replies[0].text).toBe("کاربر گرامی، برای ارتباط با پشتیبانی با آی‌دی زیر در تماس باشید: @open_science_admin");
  expect(replies[0].reply_markup).toBeUndefined();
  expect(JSON.stringify(replies[0])).not.toMatch(/phone|payment|order/i);
  expect(JSON.stringify(replies[0])).not.toMatch(/فروشگاه/);
});
