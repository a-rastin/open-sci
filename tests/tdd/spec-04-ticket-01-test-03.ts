import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const REFERRER_A_PHONE = "+989121240421";
const REFERRER_B_PHONE = "+989121240422";
const INVITEE_PHONE = "+989121240423";
const REFERRER_A_ACTOR = 556_421_001;
const REFERRER_B_ACTOR = 556_421_002;
const INVITEE_ACTOR = 556_421_003;

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  body: Record<string, any>;
  status: number;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("invalid and self Invitation Links are ignored without replacing a prior valid candidate, while successive valid links keep the latest valid referrer", async () => {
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
          drfCalls.push({ url: request.url, body, status: response.status });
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
      return { status: response.status, body: parseBody(await response.text()) };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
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
      return { drf: drfCalls.slice(drfStart) };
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

    const readReferralStats = async (actorId: number) => {
      const result = await postPrivate("referrals", {
        action: "read-referral-stats",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("referral_stats_read");
      return result.body.stats as {
        invited_customers: number;
        qualifying_purchases: number;
        earned_stars: number;
      };
    };

    const captureCalls = (drf: DrfCall[]) =>
      drf.filter((call) => call.body.action === "capture-referral");

    // Two verified Customers own Invitation Links.
    await postUpdate(contactUpdate(403_001, REFERRER_A_ACTOR, REFERRER_A_PHONE));
    await postUpdate(contactUpdate(403_002, REFERRER_B_ACTOR, REFERRER_B_PHONE));

    // An unverified actor follows a valid Invitation Link, then sends invalid
    // and self links before verifying. None of those may discard the valid
    // candidate.
    await postUpdate(
      startUpdate(403_010, INVITEE_ACTOR, `ref_${REFERRER_A_ACTOR}`),
    );
    const malformed = await postUpdate(
      startUpdate(403_011, INVITEE_ACTOR, "ref_not-a-number"),
    );
    const zero = await postUpdate(startUpdate(403_012, INVITEE_ACTOR, "ref_0"));
    const self = await postUpdate(
      startUpdate(403_013, INVITEE_ACTOR, `ref_${INVITEE_ACTOR}`),
    );

    expect(captureCalls(malformed.drf)).toHaveLength(0);
    expect(captureCalls(zero.drf)).toHaveLength(0);
    expect(captureCalls(self.drf)).toHaveLength(0);
    expect((await readReferralStats(REFERRER_A_ACTOR)).invited_customers).toBe(0);

    await postUpdate(contactUpdate(403_020, INVITEE_ACTOR, INVITEE_PHONE));

    expect((await readReferralStats(REFERRER_A_ACTOR)).invited_customers).toBe(1);
    expect((await readReferralStats(REFERRER_B_ACTOR)).invited_customers).toBe(0);

    // Invalid and self links after verification still leave the prior valid
    // candidate intact.
    await postUpdate(startUpdate(403_030, INVITEE_ACTOR, "ref_bad"));
    await postUpdate(
      startUpdate(403_031, INVITEE_ACTOR, `ref_${INVITEE_ACTOR}`),
    );
    expect((await readReferralStats(REFERRER_A_ACTOR)).invited_customers).toBe(1);

    // A successive valid Invitation Link keeps the latest valid candidate.
    await postUpdate(
      startUpdate(403_040, INVITEE_ACTOR, `ref_${REFERRER_B_ACTOR}`),
    );
    expect((await readReferralStats(REFERRER_B_ACTOR)).invited_customers).toBe(1);
    expect((await readReferralStats(REFERRER_A_ACTOR)).invited_customers).toBe(0);

    // A later invalid link does not undo the latest valid candidate.
    await postUpdate(startUpdate(403_041, INVITEE_ACTOR, "ref_invalid"));
    expect((await readReferralStats(REFERRER_B_ACTOR)).invited_customers).toBe(1);
  } finally {
    await database.close();
  }
}, 30_000);
