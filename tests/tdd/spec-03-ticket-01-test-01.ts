import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555;
const UNASSOCIATED_ACTOR = 777;
const NON_MEMBER_ACTOR = 778;
const PUBLIC_CHANNEL_ID = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

type InlineButton = {
  text?: string;
  callback_data?: string;
};

type ParsedResponse = {
  status: number;
  body: Record<string, unknown>;
  text: string;
};

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const inlineButtons = (reply: Record<string, unknown>): InlineButton[] => {
  const markup = reply.reply_markup as
    | { inline_keyboard?: InlineButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a verified active Customer opens Wallet from /wallet or its menu action with whole-Star spendable balance and Persian actions after discarding any live Order Draft, while unverified users and invalid contexts stay protected", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];
    const members = new Set<number>([ACTOR, UNASSOCIATED_ACTOR]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const requestBody = parseBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            authorization: request.headers.get("authorization"),
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body = parseBody(await request.clone().text());
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          const userId = Number(body.user_id);
          return Response.json({
            ok: true,
            result: {
              status: members.has(userId) ? "member" : "left",
              user: { id: userId, is_bot: false, first_name: "Customer" },
            },
          });
        }

        return Response.json({
          ok: true,
          result: { message_id: telegramCalls.length },
        });
      }),
    );

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: WEBHOOK_SECRET,
      botToken: "test-bot-token",
      publicChannelId: PUBLIC_CHANNEL_ID,
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const sendPrivate = async (
      url: string,
      body: Record<string, unknown>,
      authorization = `Bearer ${WORKLOAD_CREDENTIAL}`,
      idempotencyKey?: string,
    ): Promise<ParsedResponse> => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: authorization,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text), text };
    };

    const basePrivateUrl = "https://django.internal/private/v1";
    const postPrivate = (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ) =>
      sendPrivate(
        `${basePrivateUrl}/${path}`,
        body,
        `Bearer ${WORKLOAD_CREDENTIAL}`,
        idempotencyKey,
      );

    const postUpdate = async (
      update: Record<string, unknown>,
      secret = WEBHOOK_SECRET,
    ) => {
      const telegramStart = telegramCalls.length;
      const drfStart = drfCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": secret,
          },
          body: JSON.stringify(update),
        }),
      );
      return {
        status: response.status,
        messages: telegramCalls
          .slice(telegramStart)
          .filter((call) => call.method === "sendMessage")
          .map((call) => call.body),
        drf: drfCalls.slice(drfStart),
      };
    };

    let nextUpdateId = 95_000;
    const nextUpdate = () => {
      const updateId = nextUpdateId;
      nextUpdateId += 1;
      return updateId;
    };

    const messageUpdate = (actorId: number, text: string) => {
      const updateId = nextUpdate();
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
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        callback_query: {
          id: `callback-${updateId}`,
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

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 94_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "94001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    const readIntake = () =>
      postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });

    const startDraft = async (service: string) => {
      const updateId = nextUpdate();
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "start-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          service,
        },
        `${updateId}:start-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_started");
      const draft = result.body.draft as { id?: string } | undefined;
      expect(typeof draft?.id).toBe("string");
      return String(draft?.id ?? "");
    };

    const walletActionLabels = ["افزایش موجودی", "اعمال کد هدیه"];
    const walletReadPath = (call: DrfCall) =>
      /\/wallet(?:\/|$)/i.test(new URL(call.url).pathname);
    const discardCallIndex = (calls: DrfCall[]) =>
      calls.findIndex(
        (call) =>
          call.url === `${basePrivateUrl}/intake` &&
          call.body.action === "discard-intake",
      );
    const walletReadCallIndex = (calls: DrfCall[]) =>
      calls.findIndex((call) => walletReadPath(call));

    const assertWalletDisplay = (
      messages: Record<string, unknown>[],
      expectedSpendableStars: number,
    ) => {
      expect(messages.length).toBeGreaterThan(0);
      expect(messages.every((message) => message.chat_id === ACTOR)).toBe(true);
      const walletMessage =
        messages.find((message) =>
          String(message.text ?? "").includes("کیف پول"),
        ) ?? messages[0];
      const text = String(walletMessage.text ?? "");
      expect(text).toMatch(/\p{Script=Arabic}/u);
      expect(text).toContain("کیف پول");
      expect(text).toContain(String(expectedSpendableStars));

      const buttons = inlineButtons(walletMessage);
      for (const label of walletActionLabels) {
        const button = buttons.find((candidate) =>
          String(candidate.text ?? "").includes(label),
        );
        expect(button, label).toBeDefined();
        expect(String(button?.callback_data ?? "").length).toBeGreaterThan(0);
      }
    };

    // A live Order Draft exists before /wallet; opening Wallet discards it
    // before the Wallet read runs and displays the zero whole-Star balance
    // with the Top-Up and Gift Code actions.
    const firstDraftId = await startDraft("thesis-proposal-writing");
    expect(firstDraftId.length).toBeGreaterThan(0);
    const beforeCommand = await readIntake();
    expect(beforeCommand.status).toBe(200);
    expect(beforeCommand.body.outcome).toBe("draft_read");

    const commandOpen = await postUpdate(messageUpdate(ACTOR, "/wallet"));
    expect(commandOpen.status).toBe(200);
    assertWalletDisplay(commandOpen.messages, 0);

    const commandDiscardIndex = discardCallIndex(commandOpen.drf);
    const commandWalletIndex = walletReadCallIndex(commandOpen.drf);
    expect(commandDiscardIndex).toBeGreaterThanOrEqual(0);
    expect(commandWalletIndex).toBeGreaterThan(commandDiscardIndex);
    expect(commandOpen.drf[commandDiscardIndex].status).toBe(200);

    const walletReadCall = commandOpen.drf[commandWalletIndex];
    expect(walletReadCall.method).toBe("POST");
    expect(walletReadCall.authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(walletReadCall.body.actor).toEqual({ telegram_id: ACTOR });
    expect(walletReadCall.body.chat).toEqual({ id: ACTOR, type: "private" });
    expect(walletReadCall.status).toBe(200);
    const walletReadBody = parseBody(walletReadCall.responseText);
    expect(walletReadBody.outcome).toBe("wallet_read");
    expect(walletReadBody.wallet).toMatchObject({ spendable_stars: 0 });

    const afterCommand = await readIntake();
    expect(afterCommand.status).toBe(404);
    expect(afterCommand.body.outcome).toBe("not_found");

    // The menu "wallet" action resolves to the same Wallet display and also
    // discards a live Order Draft before the Wallet read runs.
    const secondDraftId = await startDraft("research-project-proposal-writing");
    expect(secondDraftId).not.toBe(firstDraftId);
    const beforeMenu = await readIntake();
    expect(beforeMenu.status).toBe(200);
    expect(beforeMenu.body.outcome).toBe("draft_read");

    const menuOpen = await postUpdate(callbackUpdate(ACTOR, "wallet"));
    expect(menuOpen.status).toBe(200);
    expect(menuOpen.messages).toEqual(commandOpen.messages);
    assertWalletDisplay(menuOpen.messages, 0);

    const menuDiscardIndex = discardCallIndex(menuOpen.drf);
    const menuWalletIndex = walletReadCallIndex(menuOpen.drf);
    expect(menuDiscardIndex).toBeGreaterThanOrEqual(0);
    expect(menuWalletIndex).toBeGreaterThan(menuDiscardIndex);
    expect(menuOpen.drf[menuDiscardIndex].status).toBe(200);
    expect(menuOpen.drf[menuWalletIndex].status).toBe(200);

    const afterMenu = await readIntake();
    expect(afterMenu.status).toBe(404);
    expect(afterMenu.body.outcome).toBe("not_found");

    // A verified channel member without an active Customer association cannot
    // open Wallet by command or menu, and no Wallet read is attempted.
    for (const unassociatedUpdate of [
      messageUpdate(UNASSOCIATED_ACTOR, "/wallet"),
      callbackUpdate(UNASSOCIATED_ACTOR, "wallet"),
    ]) {
      const denied = await postUpdate(unassociatedUpdate);
      expect(denied.status).toBe(200);
      expect(denied.drf.some((call) => walletReadPath(call))).toBe(false);
      expect(denied.messages.length).toBeGreaterThan(0);
      for (const message of denied.messages) {
        expect(message.chat_id).toBe(UNASSOCIATED_ACTOR);
        expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
        expect(JSON.stringify(message)).not.toMatch(
          /افزایش موجودی|اعمال کد هدیه|موجودی|spendable/i,
        );
      }
    }

    // A member who left the public channel receives only join instructions
    // and never reaches the Wallet read.
    const nonMember = await postUpdate(
      messageUpdate(NON_MEMBER_ACTOR, "/wallet"),
    );
    expect(nonMember.status).toBe(200);
    expect(nonMember.drf.some((call) => walletReadPath(call))).toBe(false);
    expect(nonMember.messages).toHaveLength(1);
    expect(nonMember.messages[0].chat_id).toBe(NON_MEMBER_ACTOR);
    expect(String(nonMember.messages[0].text)).toMatch(/\p{Script=Arabic}/u);
    expect(JSON.stringify(nonMember.messages[0])).not.toMatch(
      /افزایش موجودی|اعمال کد هدیه|موجودی/,
    );

    // The authenticated private DRF Wallet read rejects a bad workload
    // credential, invalid chat context, actor/chat mismatch, and an
    // unassociated actor without returning Wallet data.
    const walletUrl = walletReadCall.url;
    const walletRequestBody = JSON.parse(
      JSON.stringify(walletReadCall.body),
    ) as Record<string, unknown>;

    const wrongCredential = await sendPrivate(
      walletUrl,
      walletRequestBody,
      "Bearer wrong-workload-credential",
    );
    expect(wrongCredential.status).toBe(401);
    expect(wrongCredential.text).not.toMatch(/spendable|wallet_read/);

    const invalidChatType = await sendPrivate(walletUrl, {
      ...walletRequestBody,
      chat: {
        ...(walletRequestBody.chat as Record<string, unknown>),
        type: "group",
      },
    });
    expect(invalidChatType.status).toBe(422);
    expect(["invalid_request", "invalid_context"]).toContain(
      invalidChatType.body.outcome,
    );
    expect(invalidChatType.text).not.toMatch(/spendable|wallet_read/);

    const mismatchedContext = await sendPrivate(walletUrl, {
      ...walletRequestBody,
      chat: {
        ...(walletRequestBody.chat as Record<string, unknown>),
        id: UNASSOCIATED_ACTOR,
      },
    });
    expect([403, 422]).toContain(mismatchedContext.status);
    expect(mismatchedContext.text).not.toMatch(/spendable|wallet_read/);

    const unassociatedRead = await sendPrivate(walletUrl, {
      ...walletRequestBody,
      actor: { telegram_id: UNASSOCIATED_ACTOR },
      chat: { id: UNASSOCIATED_ACTOR, type: "private" },
    });
    expect([403, 404]).toContain(unassociatedRead.status);
    expect(unassociatedRead.text).not.toMatch(/spendable|wallet_read/);

    // An unauthenticated webhook update never reaches the Wallet read.
    const unauthenticated = await postUpdate(
      messageUpdate(ACTOR, "/wallet"),
      "wrong-secret",
    );
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.messages).toHaveLength(0);
    expect(unauthenticated.drf).toHaveLength(0);
  } finally {
    await database.close();
  }
}, 30_000);
