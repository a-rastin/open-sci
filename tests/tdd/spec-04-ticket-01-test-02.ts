import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const REFERRER_PHONE = "+989121240411";
const INVITEE_PHONE = "+989121240412";
const REFERRER_ACTOR = 556_411_001;
const INVITEE_ACTOR = 556_411_002;

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  body: Record<string, unknown>;
  status: number;
  bodyText: string;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a /start Invitation Link from an unverified actor is attributed only after the actor verifies contact, and the referrer sees the invited Customer count without invitee identity", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const telegramCalls: TelegramCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        if (request.url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
        }

        const body = parseBody(await request.clone().text());
        const method = request.url.split("/").pop() ?? "";
        telegramCalls.push({ method, body });
        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: { id: body.user_id, is_bot: false, first_name: "Customer" },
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
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const postPrivate = async (path: string, body: Record<string, unknown>) => {
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
          },
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        body: parseBody(text),
        text,
      };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
      const telegramStart = telegramCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );
      expect(response.status).toBe(200);
      return {
        telegram: telegramCalls.slice(telegramStart),
      };
    };

    const readReferralStats = async (actorId: number) => {
      const result = await postPrivate("referrals", {
        action: "read-referral-stats",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("referral_stats_read");
      return result;
    };

    const contactUpdate = (
      updateId: number,
      actorId: number,
      phoneNumber: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        contact: {
          phone_number: phoneNumber,
          first_name: "Customer",
          user_id: actorId,
        },
      },
    });

    const startUpdate = (
      updateId: number,
      actorId: number,
      payload: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        text: `/start ${payload}`,
        entities: [{ offset: 0, length: 6, type: "bot_command" }],
      },
    });

    // Establish the verified Customer who owns the Invitation Link.
    await postUpdate(contactUpdate(402_001, REFERRER_ACTOR, REFERRER_PHONE));
    const initialStats = await readReferralStats(REFERRER_ACTOR);
    expect(initialStats.body.stats).toMatchObject({
      invited_customers: 0,
      qualifying_purchases: 0,
      earned_stars: 0,
    });

    // An unverified actor follows the Invitation Link. The candidate cannot be
    // attributed to any Customer until the actor verifies contact.
    const openedStart = await postUpdate(
      startUpdate(402_010, INVITEE_ACTOR, `ref_${REFERRER_ACTOR}`),
    );
    expect(
      openedStart.telegram.some(
        (call) =>
          call.method === "sendMessage" &&
          call.body.chat_id === INVITEE_ACTOR &&
          "reply_markup" in call.body,
      ),
    ).toBe(true);
    const beforeVerification = await readReferralStats(REFERRER_ACTOR);
    expect(beforeVerification.body.stats).toMatchObject({
      invited_customers: 0,
      qualifying_purchases: 0,
      earned_stars: 0,
    });

    // Verified access applies the deferred candidate to the resulting Customer.
    const verified = await postUpdate(
      contactUpdate(402_011, INVITEE_ACTOR, INVITEE_PHONE),
    );
    expect(
      verified.telegram.some(
        (call) =>
          call.method === "sendMessage" &&
          call.body.chat_id === INVITEE_ACTOR &&
          typeof call.body.text === "string" &&
          call.body.text.includes("تأیید"),
      ),
    ).toBe(true);

    const afterVerification = await readReferralStats(REFERRER_ACTOR);
    expect(afterVerification.body.stats).toMatchObject({
      invited_customers: 1,
      qualifying_purchases: 0,
      earned_stars: 0,
    });
    expect(afterVerification.text).not.toContain(INVITEE_PHONE);
    expect(afterVerification.text).not.toContain(INVITEE_PHONE.slice(1));
    expect(afterVerification.text).not.toContain(String(INVITEE_ACTOR));
  } finally {
    await database.close();
  }
}, 30_000);
