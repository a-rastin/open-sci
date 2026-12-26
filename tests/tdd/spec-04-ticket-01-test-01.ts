import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const PHONE = "+989121240401";
const ACTOR = 556_401_001;
const UNVERIFIED_ACTOR = 556_401_002;
const INVITATION_MESSAGE =
  "می‌توانید با معرفی ربات به دوستان خود از طریق لینک اختصاصی خود، اعتبار رایگان دریافت کنید";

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

test("the authorized Customer's invitation menu shows the required invitation message, referral statistics without invitee identities, and their dedicated Telegram Invitation Link, while an unverified actor is asked to verify", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        if (request.url.startsWith("https://django.internal/")) {
          const body = parseBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const bodyText = await response.clone().text();
          drfCalls.push({
            url: request.url,
            body,
            status: response.status,
            bodyText,
          });
          return response;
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

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    const verifyId = 401_001;
    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: verifyId,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      `${verifyId}:verify-contact`,
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    const referralCallback = (updateId: number, actorId: number) => ({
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
        data: "referral",
      },
    });

    const postUpdate = async (update: Record<string, unknown>) => {
      const telegramStart = telegramCalls.length;
      const drfStart = drfCalls.length;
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
        drf: drfCalls.slice(drfStart),
      };
    };

    // An authorized Customer opening `کد دعوت` sees the required invitation
    // wording, the Customer's own referral statistics, and their dedicated
    // Telegram deep link without any invited Customer identity.
    const authorized = await postUpdate(referralCallback(401_010, ACTOR));
    expect(
      authorized.telegram.some(
        (call) =>
          call.method === "getChatMember" && call.body.user_id === ACTOR,
      ),
    ).toBe(true);

    const referralMessage = authorized.telegram
      .filter(
        (call) =>
          call.method === "sendMessage" && call.body.chat_id === ACTOR,
      )
      .map((call) => call.body)
      .find(
        (body) =>
          typeof body.text === "string" &&
          body.text.includes(INVITATION_MESSAGE),
      );
    expect(referralMessage).toBeDefined();
    const invitationText = String(referralMessage?.text ?? "");
    expect(invitationText).toContain(INVITATION_MESSAGE);
    expect(invitationText).toContain(
      `https://t.me/open_science_bot?start=ref_${ACTOR}`,
    );
    expect(invitationText).toMatch(/0/);
    expect(invitationText).not.toContain(PHONE);

    const statsRead = authorized.drf.find(
      (call) =>
        call.url === "https://django.internal/private/v1/referrals" &&
        call.body.action === "read-referral-stats",
    );
    expect(statsRead).toBeDefined();
    expect(statsRead?.body.actor).toMatchObject({ telegram_id: ACTOR });
    expect(statsRead?.body.chat).toMatchObject({
      id: ACTOR,
      type: "private",
    });
    expect(statsRead?.status).toBe(200);
    const statsBody = parseBody(String(statsRead?.bodyText ?? ""));
    expect(statsBody.outcome).toBe("referral_stats_read");

    // A member without a verified Customer association is asked to verify and
    // receives neither referral statistics nor an Invitation Link.
    const unverified = await postUpdate(
      referralCallback(401_011, UNVERIFIED_ACTOR),
    );
    const unverifiedMessage = unverified.telegram
      .filter(
        (call) =>
          call.method === "sendMessage" &&
          call.body.chat_id === UNVERIFIED_ACTOR,
      )
      .map((call) => call.body)
      .find(
        (body) =>
          typeof body.text === "string" &&
          body.text.includes("شماره تماس"),
      );
    expect(unverifiedMessage).toBeDefined();
    expect(JSON.stringify(unverifiedMessage)).not.toContain("start=ref_");
    expect(JSON.stringify(unverifiedMessage)).not.toContain(
      INVITATION_MESSAGE,
    );
  } finally {
    await database.close();
  }
}, 30_000);
