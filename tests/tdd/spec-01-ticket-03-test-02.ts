import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a verified member still needs an active Customer association for Customer-specific shop destinations", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const telegramCalls: TelegramCall[] = [];
    const members = new Set<number>([555, 556]);

    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
        }

        const method = url.split("/").pop() ?? "";
        const body = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          const userId = body.user_id as number;
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                status: members.has(userId) ? "member" : "left",
                user: { id: userId, is_bot: false, first_name: "Customer" },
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

    let nextUpdateId = 13_000;

    const contactUpdate = (actorId: number) => {
      const updateId = nextUpdateId++;
      return {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
          contact: {
            phone_number: PHONE,
            first_name: "Customer",
            user_id: actorId,
          },
        },
      };
    };

    const messageUpdate = (actorId: number, text: string) => {
      const updateId = nextUpdateId++;
      return {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
          text,
          entities: [{ offset: 0, length: text.length, type: "bot_command" }],
        },
      };
    };

    const callbackUpdate = (actorId: number, data: string) => {
      const updateId = nextUpdateId++;
      return {
        update_id: updateId,
        callback_query: {
          id: `cb-${data}-${updateId}`,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          message: {
            message_id: updateId,
            chat: { id: actorId, type: "private" },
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
      return telegramCalls
        .slice(start)
        .filter((call) => call.method === "sendMessage")
        .map((call) => call.body);
    };

    // Actor 555 shares their own contact in private chat and gains an active
    // Customer association.
    const verified = await perform(contactUpdate(555));
    expect(verified.length).toBeGreaterThan(0);

    const walletForAssociated = await perform(messageUpdate(555, "/wallet"));
    expect(walletForAssociated.length).toBeGreaterThan(0);
    expect(walletForAssociated.every((reply) => reply.chat_id === 555)).toBe(true);
    expect(
      walletForAssociated.some(
        (reply) =>
          typeof reply.text === "string" && reply.text.includes("کیف پول"),
      ),
    ).toBe(true);

    // Actor 556 is a verified channel member but has no active association, so
    // Customer-specific commands and callbacks must not route to the destination.
    const walletForUnassociated = await perform(
      messageUpdate(556, "/wallet"),
    );
    expect(walletForUnassociated.length).toBeGreaterThan(0);
    for (const reply of walletForUnassociated) {
      expect(reply.chat_id).toBe(556);
      expect(String(reply.text)).toMatch(/\p{Script=Arabic}/u);
      expect(JSON.stringify(reply)).not.toMatch(/کیف پول|موجودی/);
    }

    const ordersForUnassociated = await perform(
      callbackUpdate(556, "orders"),
    );
    expect(ordersForUnassociated.length).toBeGreaterThan(0);
    for (const reply of ordersForUnassociated) {
      expect(reply.chat_id).toBe(556);
      expect(String(reply.text)).toMatch(/\p{Script=Arabic}/u);
      expect(JSON.stringify(reply)).not.toMatch(/سفارش/);
    }

    // Even a Customer with an active association rechecks membership and loses
    // Customer-specific destinations after leaving the channel.
    members.delete(555);
    const walletAfterLeaving = await perform(messageUpdate(555, "/wallet"));
    expect(walletAfterLeaving).toHaveLength(1);
    expect(walletAfterLeaving[0].chat_id).toBe(555);
    expect(String(walletAfterLeaving[0].text)).toMatch(/\p{Script=Arabic}/u);
    expect(JSON.stringify(walletAfterLeaving[0])).not.toMatch(/کیف پول/);
  } finally {
    await database.close();
  }
}, 30_000);
