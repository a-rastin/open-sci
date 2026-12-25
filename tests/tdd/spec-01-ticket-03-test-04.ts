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

test("a channel member reads Persian terms that describe private archive retention without an archive reference or indefinite Telegram promise", async () => {
  const telegramCalls: TelegramCall[] = [];
  let membershipOutcome: "member" | "left" | "error" = "member";

  const externalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = url.split("/").pop() ?? "";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    telegramCalls.push({ url, method, body });

    if (method === "getChatMember") {
      if (membershipOutcome === "error") {
        throw new Error("Telegram membership lookup failed");
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            status: membershipOutcome === "member" ? "member" : "left",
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
  });

  let nextUpdateId = 13_400;

  const postTerms = async () => {
    const updateId = nextUpdateId++;
    const start = telegramCalls.length;
    const response = await handleWebhook(
      new Request("https://shop.example/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
        },
        body: JSON.stringify({
          update_id: updateId,
          message: {
            message_id: updateId,
            from: { id: 555, is_bot: false, first_name: "Customer" },
            chat: { id: 555, type: "private" },
            date: 1_700_000_000 + updateId,
            text: "/terms",
            entities: [{ offset: 0, length: 6, type: "bot_command" }],
          },
        }),
      }),
    );
    expect(response.status).toBe(200);

    const calls = telegramCalls.slice(start);
    const membershipChecks = calls.filter((call) => call.method === "getChatMember");
    expect(membershipChecks).toHaveLength(1);
    expect(membershipChecks[0].body.user_id).toBe(555);
    expect(membershipChecks[0].body.chat_id).toBe("-1001234567890");

    return calls.filter((call) => call.method === "sendMessage").map((call) => call.body);
  };

  membershipOutcome = "member";
  const termsReplies = await postTerms();
  expect(termsReplies).toHaveLength(1);
  const termsMessage = termsReplies[0];
  expect(termsMessage.chat_id).toBe(555);
  expect(termsMessage.reply_markup).toBeUndefined();

  const termsText = String(termsMessage.text);
  expect(termsText).toMatch(/\p{Script=Arabic}/u);
  expect(termsText).toMatch(/اسناد|مدارک/);
  expect(termsText).toMatch(/تأیید|تایید/);
  expect(termsText).toMatch(/آرشیو/);
  expect(termsText).toMatch(/خصوصی/);
  expect(termsText).toMatch(/فروشگاه/);
  expect(termsText).toMatch(/فعال/);

  // No indefinite Telegram retention promise and no archive reference.
  expect(termsText).not.toMatch(
    /(تلگرام|Telegram)[^.،\n]{0,40}(همیشه|دائمی|برای همیشه|نامحدود|indefinitely)|(همیشه|دائمی|برای همیشه|نامحدود|indefinitely)[^.،\n]{0,40}(تلگرام|Telegram)/i,
  );
  expect(termsText).not.toMatch(/t\.me\/|https?:\/\/|-[0-9]{6,}|file_id|message_id/i);

  // A failed membership check must not reveal the terms text.
  for (const outcome of ["left", "error"] as const) {
    membershipOutcome = outcome;
    const deniedReplies = await postTerms();
    expect(deniedReplies, outcome).toHaveLength(1);
    const deniedMessage = deniedReplies[0];
    expect(deniedMessage.chat_id, outcome).toBe(555);
    expect(String(deniedMessage.text), outcome).toMatch(/\p{Script=Arabic}/u);
    expect(JSON.stringify(deniedMessage), outcome).not.toMatch(/آرشیو|اسناد|مدارک/);
  }
}, 30_000);
