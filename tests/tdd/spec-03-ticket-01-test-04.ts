import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const FIRST_ACTOR = 3301;
const SECOND_ACTOR = 3302;
const FIRST_PHONE = "+989121230601";
const SECOND_PHONE = "+989121230602";

type Session = { cookie: string; csrfToken: string };

type GrantRow = {
  customer_id: string;
  source: string;
  amount: number | string;
};

type DrfResponse = {
  status: number;
  text: string;
  body: Record<string, any>;
};

test("concurrent redemption of the same single-use Gift Code by two distinct verified Customers grants the exact whole-Star credit to at most one Customer, records exactly one source-aware grant, fails closed for the other, and leaves balances and the ledger unchanged on replay without exposing the other Customer", async () => {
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
      ],
      database,
      now,
    });

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ): Promise<DrfResponse> => {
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
      return {
        status: response.status,
        text,
        body: text ? (JSON.parse(text) as Record<string, any>) : {},
      };
    };

    let nextIdentityUpdateId = 93_301;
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

    const firstCustomerId = await verifyCustomer(FIRST_ACTOR, FIRST_PHONE);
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
      return response.body.wallet?.spendable_stars;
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

    const giftAmount = 240;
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
    const code = String(issueBody.gift_code?.code ?? "");
    expect(code.length).toBeGreaterThan(0);

    let nextRedeemUpdateId = 95_301;
    const redeemGiftCode = async (
      actorId: number,
      giftCode: string,
      updateId = nextRedeemUpdateId++,
    ): Promise<DrfResponse> => {
      return postPrivate(
        "wallet",
        {
          update_id: updateId,
          action: "redeem-gift-code",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          code: giftCode,
        },
        `${updateId}:redeem-gift-code`,
      );
    };

    const readGrants = async (): Promise<GrantRow[]> => {
      const result = await database.query<GrantRow>(
        "select customer_id, source, amount from wallet_grants",
      );
      return result.rows;
    };

    expect(await readWallet(FIRST_ACTOR)).toBe(0);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);

    const firstRedemptionUpdateId = nextRedeemUpdateId++;
    const secondRedemptionUpdateId = nextRedeemUpdateId++;
    const responses = await Promise.all([
      redeemGiftCode(FIRST_ACTOR, code, firstRedemptionUpdateId),
      redeemGiftCode(SECOND_ACTOR, code, secondRedemptionUpdateId),
    ]);
    const firstResponse = responses[0];
    const secondResponse = responses[1];

    const redeemedResponses = responses.filter(
      (response) =>
        response.status === 200 &&
        response.body.outcome === "gift_code_redeemed",
    );
    const rejectedResponses = responses.filter(
      (response) =>
        response.status === 422 &&
        response.body.outcome === "gift_code_rejected",
    );
    expect(redeemedResponses).toHaveLength(1);
    expect(rejectedResponses).toHaveLength(1);

    const winnerIndex = responses.findIndex(
      (response) => response.body.outcome === "gift_code_redeemed",
    );
    expect([0, 1]).toContain(winnerIndex);
    const winnerActor = winnerIndex === 0 ? FIRST_ACTOR : SECOND_ACTOR;
    const loserActor = winnerIndex === 0 ? SECOND_ACTOR : FIRST_ACTOR;
    const winnerCustomerId =
      winnerIndex === 0 ? firstCustomerId : secondCustomerId;
    const loserCustomerId =
      winnerIndex === 0 ? secondCustomerId : firstCustomerId;
    const winnerResponse = responses[winnerIndex];
    const loserResponse = responses[winnerIndex === 0 ? 1 : 0];

    expect(winnerResponse.body.credited_stars).toBe(giftAmount);
    expect(loserResponse.body.credited_stars).toBeUndefined();

    expect(await readWallet(winnerActor)).toBe(giftAmount);
    expect(await readWallet(loserActor)).toBe(0);
    expect(
      (await readWallet(FIRST_ACTOR)) + Number(await readWallet(SECOND_ACTOR)),
    ).toBe(giftAmount);

    const grantsAfterRace = await readGrants();
    expect(grantsAfterRace).toHaveLength(1);
    expect(grantsAfterRace[0].customer_id).toBe(winnerCustomerId);
    expect(grantsAfterRace[0].source).toBe("gift_code");
    expect(Number(grantsAfterRace[0].amount)).toBe(giftAmount);

    const forbiddenForResponse = (
      otherActor: number,
      otherCustomerId: string,
      otherPhone: string,
    ) => [
      otherCustomerId,
      otherPhone,
      String(otherActor),
      "redeemed_by",
      "redeemed_at",
    ];
    for (const detail of forbiddenForResponse(
      SECOND_ACTOR,
      secondCustomerId,
      SECOND_PHONE,
    )) {
      expect(firstResponse.text).not.toContain(detail);
    }
    for (const detail of forbiddenForResponse(
      FIRST_ACTOR,
      firstCustomerId,
      FIRST_PHONE,
    )) {
      expect(secondResponse.text).not.toContain(detail);
    }

    const winnerRedemptionUpdateId =
      winnerIndex === 0 ? firstRedemptionUpdateId : secondRedemptionUpdateId;
    const loserRedemptionUpdateId =
      winnerIndex === 0 ? secondRedemptionUpdateId : firstRedemptionUpdateId;
    const balancesBeforeReplay = [
      await readWallet(FIRST_ACTOR),
      await readWallet(SECOND_ACTOR),
    ];

    // Re-delivering the winner's exact Telegram update and idempotency key
    // returns the durable redemption outcome instead of re-executing and
    // turning the result into a rejection.
    const winnerDurableReplay = await redeemGiftCode(
      winnerActor,
      code,
      winnerRedemptionUpdateId,
    );
    expect(winnerDurableReplay.status).toBe(200);
    expect(winnerDurableReplay.body.outcome).toBe("gift_code_redeemed");
    expect(winnerDurableReplay.body.credited_stars).toBe(giftAmount);
    for (const detail of forbiddenForResponse(
      loserActor,
      loserCustomerId,
      winnerIndex === 0 ? SECOND_PHONE : FIRST_PHONE,
    )) {
      expect(winnerDurableReplay.text).not.toContain(detail);
    }

    // Re-delivering the loser's exact request keeps its durable rejection.
    const loserDurableReplay = await redeemGiftCode(
      loserActor,
      code,
      loserRedemptionUpdateId,
    );
    expect(loserDurableReplay.status).toBe(422);
    expect(loserDurableReplay.body).toEqual({ outcome: "gift_code_rejected" });
    expect(loserDurableReplay.body.credited_stars).toBeUndefined();

    // Fresh redemption attempts by either Customer also grant nothing more.
    const winnerReplay = await redeemGiftCode(winnerActor, code);
    const loserReplay = await redeemGiftCode(loserActor, code);
    for (const replay of [winnerReplay, loserReplay]) {
      expect(replay.status).toBe(422);
      expect(replay.body).toEqual({ outcome: "gift_code_rejected" });
      expect(replay.body.credited_stars).toBeUndefined();
    }
    expect(await readWallet(FIRST_ACTOR)).toBe(balancesBeforeReplay[0]);
    expect(await readWallet(SECOND_ACTOR)).toBe(balancesBeforeReplay[1]);
    expect(
      (await readWallet(FIRST_ACTOR)) + Number(await readWallet(SECOND_ACTOR)),
    ).toBe(giftAmount);
    const grantsAfterReplay = await readGrants();
    expect(grantsAfterReplay).toHaveLength(1);
    expect(grantsAfterReplay[0].customer_id).toBe(winnerCustomerId);
    expect(grantsAfterReplay[0].source).toBe("gift_code");
    expect(Number(grantsAfterReplay[0].amount)).toBe(giftAmount);
  } finally {
    await database.close();
  }
}, 30_000);
