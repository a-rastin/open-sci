import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const PUBLIC_CHANNEL_ID = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";

const ACTOR = 3501;
const SECOND_ACTOR = 3502;
const UNVERIFIED_ACTOR = 3503;
const NON_MEMBER_ACTOR = 3504;
const ACTOR_PHONE = "+989121230701";
const SECOND_PHONE = "+989121230702";

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  idempotencyKey: string | null;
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
  body: Record<string, any>;
  text: string;
};

type GrantRow = {
  customer_id: string;
  source: string;
  amount: number | string;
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

test("a verified active Customer redeems a Gift Code through the Persian Wallet UI and actor-bound private DRF action after discarding a live Order Draft, recovers from an invalid code, shows the updated whole-Star balance and Wallet actions once, and ignores replay and unauthorized redemption without exposing another Customer", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];
    const members = new Set<number>([
      ACTOR,
      SECOND_ACTOR,
      UNVERIFIED_ACTOR,
    ]);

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
            idempotencyKey: request.headers.get("idempotency-key"),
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

    const basePrivateUrl = "https://django.internal/private/v1";
    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ): Promise<ParsedResponse> => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request(`${basePrivateUrl}/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text), text };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
      const telegramStart = telegramCalls.length;
      const drfStart = drfCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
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

    let nextUpdateId = 95_500;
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
        },
      };
    };

    const commandUpdate = (actorId: number, command: string) => {
      const update = messageUpdate(actorId, command);
      return {
        ...update,
        message: {
          ...update.message,
          entities: [
            { offset: 0, length: command.length, type: "bot_command" },
          ],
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

    let nextIdentityUpdateId = 93_501;
    const verifyCustomer = async (actorId: number, phone: string) => {
      const updateId = nextIdentityUpdateId;
      nextIdentityUpdateId += 1;
      const response = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("customer_active");
      const customerId = String(response.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const firstCustomerId = await verifyCustomer(ACTOR, ACTOR_PHONE);
    const secondCustomerId = await verifyCustomer(SECOND_ACTOR, SECOND_PHONE);
    expect(secondCustomerId).not.toBe(firstCustomerId);

    const readWallet = async (actorId: number) => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars);
    };

    const readIntake = () =>
      postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });

    const readGrants = async (): Promise<GrantRow[]> => {
      const result = await database.query<GrantRow>(
        "select customer_id, source, amount from wallet_grants order by created_at, id",
      );
      return result.rows;
    };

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

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: CURRENT_TOTP,
          }),
        }),
      );
      expect(response.status).toBe(204);
      const cookies = response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0]);
      const sessionCookie =
        cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
      const csrfCookie =
        cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
      expect(sessionCookie).not.toBe("");
      expect(csrfCookie).not.toBe("");
      return {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        csrfToken: csrfCookie.slice("manager_csrf=".length),
      };
    };

    const commerceManager = await signIn("manager-commerce");
    const giftAmount = 215;
    const issueResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/gift-codes", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: commerceManager.cookie,
          "X-CSRF-Token": commerceManager.csrfToken,
        },
        body: new URLSearchParams({ amount: String(giftAmount) }),
      }),
    );
    expect(issueResponse.status).toBe(201);
    const issueBody = (await issueResponse.json()) as {
      outcome?: string;
      gift_code?: { code?: unknown; amount?: unknown };
    };
    expect(issueBody.outcome).toBe("gift_code_issued");
    expect(issueBody.gift_code?.amount).toBe(giftAmount);
    const giftCode = String(issueBody.gift_code?.code ?? "");
    expect(giftCode.length).toBeGreaterThan(0);

    const isWalletCall = (call: DrfCall) =>
      new URL(call.url).pathname === "/private/v1/wallet";
    const redeemCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          isWalletCall(call) && call.body.action === "redeem-gift-code",
      );
    const discardCallIndex = (calls: DrfCall[]) =>
      calls.findIndex(
        (call) =>
          call.url === `${basePrivateUrl}/intake` &&
          call.body.action === "discard-intake",
      );
    const walletReadCallIndex = (calls: DrfCall[]) =>
      calls.findIndex(
        (call) => isWalletCall(call) && call.body.action === "read-wallet",
      );

    const assertWalletDisplay = (
      messages: Record<string, unknown>[],
      expectedSpendableStars: number,
      actorId: number,
    ) => {
      expect(messages.length).toBeGreaterThan(0);
      expect(messages.every((message) => message.chat_id === actorId)).toBe(
        true,
      );
      const walletMessage =
        messages.find((message) =>
          String(message.text ?? "").includes("کیف پول"),
        ) ?? messages[0];
      const text = String(walletMessage.text ?? "");
      expect(text).toMatch(/\p{Script=Arabic}/u);
      expect(text).toContain("کیف پول");
      expect(text).toContain(String(expectedSpendableStars));

      const buttons = inlineButtons(walletMessage);
      for (const label of ["افزایش موجودی", "اعمال کد هدیه"]) {
        const button = buttons.find((candidate) =>
          String(candidate.text ?? "").includes(label),
        );
        expect(button, label).toBeDefined();
        expect(String(button?.callback_data ?? "").length).toBeGreaterThan(0);
      }
      return { walletMessage, buttons };
    };

    const assertPersianRejection = (
      messages: Record<string, unknown>[],
      actorId: number,
    ) => {
      expect(messages.length).toBeGreaterThan(0);
      expect(messages.every((message) => message.chat_id === actorId)).toBe(
        true,
      );
      const rejection = messages.find((message) => {
        const text = String(message.text ?? "");
        return /\p{Script=Arabic}/u.test(text) && /(نامعتبر|نادرست|دوباره|تلاش|رد)/u.test(text);
      });
      expect(rejection, "Persian Gift Code rejection").toBeDefined();
      return rejection as Record<string, unknown>;
    };

    const messagesForFirst: Record<string, unknown>[] = [];
    const messagesForSecond: Record<string, unknown>[] = [];
    const collect = (
      target: Record<string, unknown>[],
      messages: Record<string, unknown>[],
    ) => {
      target.push(...messages);
      return messages;
    };

    // A verified active Customer with a live Order Draft opens Wallet via
    // /wallet. The live draft is discarded before the Wallet read, and the
    // Wallet message offers the Persian Gift Code action.
    const draftId = await startDraft("thesis-proposal-writing");
    expect(draftId.length).toBeGreaterThan(0);
    const beforeWallet = await readIntake();
    expect(beforeWallet.status).toBe(200);
    expect(beforeWallet.body.outcome).toBe("draft_read");

    const openWallet = await postUpdate(commandUpdate(ACTOR, "/wallet"));
    expect(openWallet.status).toBe(200);
    collect(messagesForFirst, openWallet.messages);
    const { buttons: walletButtons } = assertWalletDisplay(
      openWallet.messages,
      0,
      ACTOR,
    );
    const giftButton = walletButtons.find((candidate) =>
      String(candidate.text ?? "").includes("اعمال کد هدیه"),
    );
    const giftCallbackData = String(giftButton?.callback_data ?? "");
    expect(giftCallbackData.length).toBeGreaterThan(0);

    const openedDiscardIndex = discardCallIndex(openWallet.drf);
    const openedWalletReadIndex = walletReadCallIndex(openWallet.drf);
    expect(openedDiscardIndex).toBeGreaterThanOrEqual(0);
    expect(openedWalletReadIndex).toBeGreaterThan(openedDiscardIndex);
    expect(openWallet.drf[openedDiscardIndex].status).toBe(200);
    expect(openWallet.drf[openedWalletReadIndex].status).toBe(200);

    const afterWalletRead = await readIntake();
    expect(afterWalletRead.status).toBe(404);
    expect(afterWalletRead.body.outcome).toBe("not_found");

    // Unverified channel members and non-members cannot start or complete a
    // Wallet redemption, even if they replay the Gift Code callback or send
    // the code directly, and the code remains unused.
    for (const unauthorizedActor of [UNVERIFIED_ACTOR, NON_MEMBER_ACTOR]) {
      const click = await postUpdate(
        callbackUpdate(unauthorizedActor, giftCallbackData),
      );
      expect(click.status).toBe(200);
      expect(redeemCalls(click.drf)).toHaveLength(0);
      for (const message of click.messages) {
        expect(message.chat_id).toBe(unauthorizedActor);
        expect(String(message.text ?? "")).toMatch(/\p{Script=Arabic}/u);
        expect(JSON.stringify(message)).not.toMatch(
          /افزایش موجودی|اعمال کد هدیه|موجودی قابل استفاده|spendable/i,
        );
      }

      const directText = await postUpdate(
        messageUpdate(unauthorizedActor, giftCode),
      );
      expect(directText.status).toBe(200);
      expect(redeemCalls(directText.drf)).toHaveLength(0);

      const directDrf = await postPrivate(
        "wallet",
        {
          update_id: 94_900 + unauthorizedActor,
          action: "redeem-gift-code",
          actor: { telegram_id: unauthorizedActor },
          chat: { id: unauthorizedActor, type: "private" },
          code: giftCode,
        },
        `${94_900 + unauthorizedActor}:redeem-gift-code`,
      );
      expect([403, 404]).toContain(directDrf.status);
      expect(directDrf.body.outcome).not.toBe("gift_code_redeemed");
    }
    expect(await readGrants()).toHaveLength(0);
    expect(await readWallet(ACTOR)).toBe(0);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);

    // Clicking the displayed Gift Code action prompts in Persian for the code.
    const giftPrompt = await postUpdate(
      callbackUpdate(ACTOR, giftCallbackData),
    );
    expect(giftPrompt.status).toBe(200);
    collect(messagesForFirst, giftPrompt.messages);
    expect(giftPrompt.messages.length).toBeGreaterThan(0);
    expect(
      giftPrompt.messages.every((message) => message.chat_id === ACTOR),
    ).toBe(true);
    const promptMessage = giftPrompt.messages.find((message) => {
      const text = String(message.text ?? "");
      return /\p{Script=Arabic}/u.test(text) && text.includes("کد هدیه");
    });
    expect(promptMessage, "Persian Gift Code prompt").toBeDefined();
    expect(redeemCalls(giftPrompt.drf)).toHaveLength(0);

    // An invalid code is rejected in Persian through the actor-bound Wallet
    // action, leaves the balance and ledger unchanged, and leaves the flow
    // ready to accept a retry immediately.
    const invalidCode = "not-a-valid-gift-code";
    const invalidUpdate = messageUpdate(ACTOR, invalidCode);
    const invalidAttempt = await postUpdate(invalidUpdate);
    expect(invalidAttempt.status).toBe(200);
    collect(messagesForFirst, invalidAttempt.messages);
    assertPersianRejection(invalidAttempt.messages, ACTOR);
    const invalidRedeemCalls = redeemCalls(invalidAttempt.drf);
    expect(invalidRedeemCalls).toHaveLength(1);
    expect(invalidRedeemCalls[0].authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(invalidRedeemCalls[0].body.actor).toEqual({
      telegram_id: ACTOR,
    });
    expect(invalidRedeemCalls[0].body.chat).toEqual({
      id: ACTOR,
      type: "private",
    });
    expect(invalidRedeemCalls[0].body.code).toBe(invalidCode);
    expect(invalidRedeemCalls[0].idempotencyKey).toBe(
      `${invalidUpdate.update_id}:redeem-gift-code`,
    );
    expect(invalidRedeemCalls[0].status).toBe(422);
    expect(parseBody(invalidRedeemCalls[0].responseText)).toEqual({
      outcome: "gift_code_rejected",
    });
    expect(await readWallet(ACTOR)).toBe(0);
    expect(await readGrants()).toHaveLength(0);

    // Retrying with the valid Gift Code immediately redeems through the
    // actor-bound private DRF Wallet action (without an injected callback),
    // displays the updated whole-Star balance with Wallet actions in Persian,
    // leaves no Order Draft, and appends one source-aware ledger credit.
    const validUpdate = messageUpdate(ACTOR, giftCode);
    const redeemed = await postUpdate(validUpdate);
    expect(redeemed.status).toBe(200);
    collect(messagesForFirst, redeemed.messages);
    assertWalletDisplay(redeemed.messages, giftAmount, ACTOR);
    const validRedeemCalls = redeemCalls(redeemed.drf);
    expect(validRedeemCalls).toHaveLength(1);
    expect(validRedeemCalls[0].authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(validRedeemCalls[0].body.actor).toEqual({
      telegram_id: ACTOR,
    });
    expect(validRedeemCalls[0].body.chat).toEqual({
      id: ACTOR,
      type: "private",
    });
    expect(validRedeemCalls[0].body.code).toBe(giftCode);
    expect(validRedeemCalls[0].idempotencyKey).toBe(
      `${validUpdate.update_id}:redeem-gift-code`,
    );
    expect(validRedeemCalls[0].status).toBe(200);
    expect(parseBody(validRedeemCalls[0].responseText)).toEqual({
      outcome: "gift_code_redeemed",
      credited_stars: giftAmount,
    });

    expect(await readWallet(ACTOR)).toBe(giftAmount);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);
    const grantsAfterFirstRedemption = await readGrants();
    expect(grantsAfterFirstRedemption).toHaveLength(1);
    expect(grantsAfterFirstRedemption[0].customer_id).toBe(firstCustomerId);
    expect(grantsAfterFirstRedemption[0].source).toBe("gift_code");
    expect(Number(grantsAfterFirstRedemption[0].amount)).toBe(giftAmount);
    const noDraftAfterRedemption = await readIntake();
    expect(noDraftAfterRedemption.status).toBe(404);
    expect(noDraftAfterRedemption.body.outcome).toBe("not_found");

    // Re-clicking the Wallet Gift Code action and replaying the same code,
    // plus re-delivering the successful update, grants nothing again.
    const reclicked = await postUpdate(
      callbackUpdate(ACTOR, giftCallbackData),
    );
    expect(reclicked.status).toBe(200);
    collect(messagesForFirst, reclicked.messages);
    expect(reclicked.messages.length).toBeGreaterThan(0);
    expect(
      reclicked.messages.some((message) => {
        const text = String(message.text ?? "");
        return /\p{Script=Arabic}/u.test(text) && text.includes("کد هدیه");
      }),
    ).toBe(true);

    const replayAttempt = await postUpdate(messageUpdate(ACTOR, giftCode));
    expect(replayAttempt.status).toBe(200);
    collect(messagesForFirst, replayAttempt.messages);
    assertPersianRejection(replayAttempt.messages, ACTOR);
    const replayRedeemCalls = redeemCalls(replayAttempt.drf);
    expect(replayRedeemCalls).toHaveLength(1);
    expect(replayRedeemCalls[0].status).toBe(422);
    expect(parseBody(replayRedeemCalls[0].responseText)).toEqual({
      outcome: "gift_code_rejected",
    });

    const redelivered = await postUpdate(validUpdate);
    expect(redelivered.status).toBe(200);
    collect(messagesForFirst, redelivered.messages);
    expect(
      redelivered.messages.every((message) => message.chat_id === ACTOR),
    ).toBe(true);

    expect(await readWallet(ACTOR)).toBe(giftAmount);
    const grantsAfterReplay = await readGrants();
    expect(grantsAfterReplay).toHaveLength(1);
    expect(grantsAfterReplay[0].customer_id).toBe(firstCustomerId);
    expect(grantsAfterReplay[0].source).toBe("gift_code");
    expect(Number(grantsAfterReplay[0].amount)).toBe(giftAmount);

    // Another verified Customer entering the already-redeemed Gift Code
    // through Wallet receives a Persian rejection that exposes neither the
    // first Customer's identifiers nor any earlier redemption details.
    const secondOpen = await postUpdate(commandUpdate(SECOND_ACTOR, "/wallet"));
    expect(secondOpen.status).toBe(200);
    collect(messagesForSecond, secondOpen.messages);
    assertWalletDisplay(secondOpen.messages, 0, SECOND_ACTOR);

    const secondPrompt = await postUpdate(
      callbackUpdate(SECOND_ACTOR, giftCallbackData),
    );
    expect(secondPrompt.status).toBe(200);
    collect(messagesForSecond, secondPrompt.messages);
    expect(secondPrompt.messages.length).toBeGreaterThan(0);
    expect(
      secondPrompt.messages.every(
        (message) => message.chat_id === SECOND_ACTOR,
      ),
    ).toBe(true);

    const secondAttempt = await postUpdate(
      messageUpdate(SECOND_ACTOR, giftCode),
    );
    expect(secondAttempt.status).toBe(200);
    collect(messagesForSecond, secondAttempt.messages);
    assertPersianRejection(secondAttempt.messages, SECOND_ACTOR);
    const secondRedeemCalls = redeemCalls(secondAttempt.drf);
    expect(secondRedeemCalls).toHaveLength(1);
    expect(secondRedeemCalls[0].body.actor).toEqual({
      telegram_id: SECOND_ACTOR,
    });
    expect(secondRedeemCalls[0].status).toBe(422);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);
    expect(await readWallet(ACTOR)).toBe(giftAmount);
    expect(await readGrants()).toHaveLength(1);

    const firstIdentifiers = [
      firstCustomerId,
      ACTOR_PHONE,
      String(ACTOR),
      "redeemed_by",
      "redeemed_at",
    ];
    const secondIdentifiers = [
      secondCustomerId,
      SECOND_PHONE,
      String(SECOND_ACTOR),
    ];
    const secondJson = JSON.stringify(messagesForSecond);
    for (const identifier of firstIdentifiers) {
      expect(secondJson).not.toContain(identifier);
    }
    const firstJson = JSON.stringify(messagesForFirst);
    for (const identifier of secondIdentifiers) {
      expect(firstJson).not.toContain(identifier);
    }
  } finally {
    await database.close();
  }
}, 30_000);
