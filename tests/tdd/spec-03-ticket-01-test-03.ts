import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const NOW_ISO = "1970-01-01T00:00:59.000Z";
const FIRST_ACTOR = 3201;
const SECOND_ACTOR = 3202;
const FIRST_PHONE = "+989121230501";
const SECOND_PHONE = "+989121230502";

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

test("a verified active Customer redeems a valid Gift Code through the actor-bound private DRF Wallet action for whole-Star spendable Wallet Credit, while replay, another Customer, expired codes, and unknown codes grant nothing and leak no prior redemption details", async () => {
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

    let nextIdentityUpdateId = 93_101;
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
    expect(await readWallet(FIRST_ACTOR)).toBe(0);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);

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
    const issueGiftCode = async (fields: Record<string, string>) => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/gift-codes", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: commerceManager.cookie,
            "X-CSRF-Token": commerceManager.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as {
        outcome?: string;
        gift_code?: { code?: unknown; amount?: unknown };
      };
      expect(body.outcome).toBe("gift_code_issued");
      expect(body.gift_code?.amount).toBe(Number(fields.amount));
      const code = String(body.gift_code?.code ?? "");
      expect(code.length).toBeGreaterThan(0);
      return code;
    };

    const validAmount = 175;
    const validCode = await issueGiftCode({ amount: String(validAmount) });
    const expiredCode = await issueGiftCode({
      amount: "90",
      expiresAt: NOW_ISO,
    });
    const unknownCode = "never-issued-gift-code";

    let nextRedeemUpdateId = 95_101;
    const redeemGiftCode = async (
      actorId: number,
      code: string,
    ): Promise<DrfResponse> => {
      const updateId = nextRedeemUpdateId;
      nextRedeemUpdateId += 1;
      return postPrivate(
        "wallet",
        {
          update_id: updateId,
          action: "redeem-gift-code",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          code,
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

    // A verified active Customer redeems a valid Gift Code through the
    // actor-bound Wallet action and the Wallet read exposes the exact
    // whole-Star amount as spendable balance.
    const redeemed = await redeemGiftCode(FIRST_ACTOR, validCode);
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.outcome).toBe("gift_code_redeemed");
    expect(redeemed.body.credited_stars).toBe(validAmount);
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);

    // The redemption records one append-only, source-aware gift-code grant
    // bound to the redeeming Customer.
    const grantsAfterRedemption = await readGrants();
    expect(grantsAfterRedemption).toHaveLength(1);
    expect(grantsAfterRedemption[0].customer_id).toBe(firstCustomerId);
    expect(grantsAfterRedemption[0].source).toBe("gift_code");
    expect(Number(grantsAfterRedemption[0].amount)).toBe(validAmount);

    const expectRejected = async (
      actorId: number,
      code: string,
      forbiddenDetails: string[] = [],
    ) => {
      const response = await redeemGiftCode(actorId, code);
      expect(response.status).toBe(422);
      expect(response.body).toEqual({ outcome: "gift_code_rejected" });
      expect(response.body.credited_stars).toBeUndefined();
      for (const detail of forbiddenDetails) {
        expect(response.text).not.toContain(detail);
      }
      return response;
    };

    // Replaying the same already-redeemed code for the same Customer grants
    // nothing again and leaves the balance and ledger unchanged.
    await expectRejected(FIRST_ACTOR, validCode, [firstCustomerId]);
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    expect(await readGrants()).toHaveLength(1);

    // Another Customer cannot redeem the already-redeemed code, and the
    // rejection exposes neither the first Customer nor the earlier redemption.
    await expectRejected(SECOND_ACTOR, validCode, [
      firstCustomerId,
      FIRST_PHONE,
      String(FIRST_ACTOR),
      "redeemed_by",
      "redeemed_at",
    ]);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    expect(await readGrants()).toHaveLength(1);

    // An expired code at the exact explicit expiry instant and an unknown code
    // grant nothing and leave both balances and the ledger unchanged.
    await expectRejected(FIRST_ACTOR, expiredCode, [firstCustomerId]);
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    await expectRejected(SECOND_ACTOR, unknownCode, [firstCustomerId]);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    const finalGrants = await readGrants();
    expect(finalGrants).toHaveLength(1);
    expect(finalGrants[0].customer_id).toBe(firstCustomerId);
    expect(finalGrants[0].source).toBe("gift_code");
    expect(Number(finalGrants[0].amount)).toBe(validAmount);
  } finally {
    await database.close();
  }
}, 30_000);
