import { afterEach, expect, test, vi } from "vitest";

import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("private /start gives Persian join instructions when the public-channel membership check times out", async () => {
  vi.useFakeTimers();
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
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          return;
        }
        if (signal.aborted) {
          reject(new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    }

    return new Response(
      JSON.stringify({ ok: true, result: { message_id: 1 } }),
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

  let response: Response | undefined;
  const pendingResponse = handleWebhook(
    new Request("https://shop.example/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
      },
      body: JSON.stringify({
        update_id: 1007,
        message: {
          message_id: 16,
          from: { id: 555, is_bot: false, first_name: "Customer" },
          chat: { id: 555, type: "private" },
          date: 1700000006,
          text: "/start",
          entities: [{ offset: 0, length: 6, type: "bot_command" }],
        },
      }),
    }),
  ).then((result) => {
    response = result;
    return result;
  });

  await vi.advanceTimersByTimeAsync(0);
  const membershipCheck = telegramCalls.find(
    (call) => call.method === "getChatMember" && call.body.user_id === 555,
  );
  expect(membershipCheck?.body.chat_id).toBe(publicChannelId);

  await vi.advanceTimersByTimeAsync(30_000);
  expect(response).toBeDefined();

  const sentMessages = telegramCalls
    .filter((call) => call.method === "sendMessage")
    .map((call) => call.body);
  expect(sentMessages).toHaveLength(1);

  const joinMessage = sentMessages[0];
  expect(joinMessage.chat_id).toBe(555);
  expect(joinMessage.text).toMatch(/\p{Script=Arabic}/u);
  expect(joinMessage.reply_markup).toBeUndefined();
  expect(JSON.stringify(joinMessage)).not.toMatch(/فروشگاه/);
  expect(JSON.stringify(joinMessage)).not.toMatch(/phone|payment|order/i);
  expect(response?.status).toBe(200);

  void pendingResponse;
});
