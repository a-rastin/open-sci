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

test("Persian shop commands and menu actions route to matching destinations only after checking channel membership", async () => {
  const telegramCalls: TelegramCall[] = [];
  let isMember = true;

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
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            status: isMember ? "member" : "left",
            user: { id: 555, is_bot: false, first_name: "Customer" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ ok: true, result: { message_id: telegramCalls.length } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", externalFetch);

  const publicChannelId = "-1001234567890";
  const handleWebhook = createTelegramWebhookHandler({
    webhookSecret: "configured-webhook-secret",
    botToken: "test-bot-token",
    publicChannelId,
  });

  let nextUpdateId = 12_000;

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

  const messageUpdate = (text: string) => {
    const updateId = nextUpdateId++;
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_000 + updateId,
        text,
        entities: [{ offset: 0, length: text.length, type: "bot_command" }],
      },
    };
  };

  const callbackUpdate = (data: string) => {
    const updateId = nextUpdateId++;
    return {
      update_id: updateId,
      callback_query: {
        id: `cb-${data}-${updateId}`,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        message: {
          message_id: updateId,
          chat: { id: 555, type: "private" },
          date: 1_700_000_000 + updateId,
        },
        chat_instance: "private-chat",
        data,
      },
    };
  };

  const perform = async (update: Record<string, unknown>) => {
    const start = telegramCalls.length;
    const response = await postUpdate(update);
    expect(response.status).toBe(200);

    const calls = telegramCalls.slice(start);
    const membershipChecks = calls.filter((call) => call.method === "getChatMember");
    expect(membershipChecks).toHaveLength(1);
    expect(membershipChecks[0].body.user_id).toBe(555);
    expect(membershipChecks[0].body.chat_id).toBe(publicChannelId);

    const replies = calls
      .filter((call) => call.method === "sendMessage")
      .map((call) => call.body);
    return { replies };
  };

  const routes = [
    { command: "/purchase", menuAction: "shop" },
    { command: "/subscriptions", menuAction: "orders" },
    { command: "/wallet", menuAction: "wallet" },
    { command: "/price", menuAction: "prices" },
  ];

  const destinations = new Set<string>();

  for (const route of routes) {
    isMember = true;

    const commandResult = await perform(messageUpdate(route.command));
    expect(commandResult.replies.length, route.command).toBeGreaterThan(0);
    expect(commandResult.replies.every((reply) => reply.chat_id === 555), route.command).toBe(true);
    expect(
      commandResult.replies.some(
        (reply) =>
          typeof reply.text === "string" && /\p{Script=Arabic}/u.test(reply.text),
      ),
      route.command,
    ).toBe(true);
    destinations.add(JSON.stringify(commandResult.replies));

    const menuResult = await perform(callbackUpdate(route.menuAction));
    expect(menuResult.replies, route.menuAction).toEqual(commandResult.replies);
  }

  expect(destinations.size).toBe(routes.length);

  isMember = true;
  const invitationResult = await perform(callbackUpdate("referral"));
  expect(invitationResult.replies.length).toBeGreaterThan(0);
  expect(invitationResult.replies[0].chat_id).toBe(555);
  expect(
    invitationResult.replies.some(
      (reply) => typeof reply.text === "string" && /\p{Script=Arabic}/u.test(reply.text),
    ),
  ).toBe(true);

  // A returning member's callback is rechecked; a failed check shows only
  // Persian join instructions and no destination or Customer data.
  isMember = false;
  const deniedResult = await perform(callbackUpdate("wallet"));
  expect(deniedResult.replies).toHaveLength(1);
  const deniedMessage = deniedResult.replies[0];
  expect(deniedMessage.chat_id).toBe(555);
  expect(deniedMessage.text).toMatch(/\p{Script=Arabic}/u);
  expect(deniedMessage.reply_markup).toBeUndefined();
  expect(JSON.stringify(deniedMessage)).not.toMatch(/فروشگاه|کیف پول|موجودی|سفارش/);
  expect(JSON.stringify(deniedMessage)).not.toMatch(/phone|payment|wallet|order/i);
}, 30_000);
