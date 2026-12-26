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

test("leaving the public channel revokes access for the next interactive shop action instead of reusing a previous allow decision", async () => {
  const telegramCalls: TelegramCall[] = [];
  let membershipLookups = 0;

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
      membershipLookups += 1;
      const status = membershipLookups === 1 ? "member" : "left";
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            status,
            user: { id: 555, is_bot: false, first_name: "Customer" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({ ok: true, result: { message_id: membershipLookups } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", externalFetch);

  const publicChannelId = "-1001234567890";
  const handleWebhook = createTelegramWebhookHandler({
    webhookSecret: "configured-webhook-secret",
    botToken: "test-bot-token",
    publicChannelId,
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

  const firstResponse = await postUpdate({
    update_id: 1011,
    message: {
      message_id: 20,
      from: { id: 555, is_bot: false, first_name: "Customer" },
      chat: { id: 555, type: "private" },
      date: 1700000010,
      text: "/start",
      entities: [{ offset: 0, length: 6, type: "bot_command" }],
    },
  });
  expect(firstResponse.status).toBe(200);

  const firstMenu = telegramCalls
    .filter((call) => call.method === "sendMessage")
    .map((call) => call.body)
    .find((body) => body.chat_id === 555 && "reply_markup" in body);
  expect(firstMenu).toBeDefined();

  const secondResponse = await postUpdate({
    update_id: 1012,
    message: {
      message_id: 21,
      from: { id: 555, is_bot: false, first_name: "Customer" },
      chat: { id: 555, type: "private" },
      date: 1700000011,
      text: "/purchase",
      entities: [{ offset: 0, length: 9, type: "bot_command" }],
    },
  });
  expect(secondResponse.status).toBe(200);

  const membershipChecks = telegramCalls.filter(
    (call) => call.method === "getChatMember" && call.body.user_id === 555,
  );
  expect(membershipChecks).toHaveLength(2);
  expect(membershipChecks[1]?.body.chat_id).toBe(publicChannelId);

  const secondMessages = telegramCalls
    .filter((call) => call.method === "sendMessage")
    .map((call) => call.body)
    .filter((body) => body.chat_id === 555);
  expect(secondMessages).toHaveLength(2);
  const joinMessage = secondMessages[1];
  expect(joinMessage.text).toMatch(/\p{Script=Arabic}/u);
  expect(joinMessage.reply_markup).toBeUndefined();
  expect(JSON.stringify(joinMessage)).not.toMatch(/فروشگاه/);
  expect(JSON.stringify(joinMessage)).not.toMatch(/phone|payment|order/i);
});
