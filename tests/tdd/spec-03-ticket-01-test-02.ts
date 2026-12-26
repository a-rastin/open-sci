import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const EXPLICIT_EXPIRY = "2026-02-01T12:00:00.000Z";
const PHONE = "+989121230420";
const ACTOR = 1555;

type Session = { cookie: string; csrfToken: string };

type AuditRow = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: string | Date;
};

type IssueBody = {
  outcome?: string;
  gift_code?: {
    code?: unknown;
    amount?: unknown;
    expires_at?: unknown;
  };
};

test("an authorized commerce Manager issues single-use Gift Codes with a positive whole-Star amount and optional expiry through the named action, records redacted audit entries, and cannot mutate Wallet Credit", async () => {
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
      return {
        status: response.status,
        text,
        body: text ? (JSON.parse(text) as Record<string, any>) : {},
      };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 93_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "93001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return response.body.wallet?.spendable_stars;
    };
    expect(await readWallet()).toBe(0);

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

    const postGiftCode = (
      session: Session | null,
      fields: Record<string, string>,
      options: { csrfToken?: string | null } = {},
    ) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/x-www-form-urlencoded",
      };
      if (session) {
        headers.Cookie = session.cookie;
        const csrfToken =
          "csrfToken" in options ? options.csrfToken : session.csrfToken;
        if (csrfToken) {
          headers["X-CSRF-Token"] = csrfToken;
        }
      }
      return handleDashboardRequest(
        new Request("https://shop.example/managers/gift-codes", {
          method: "POST",
          headers,
          body: new URLSearchParams(fields),
        }),
      );
    };

    const readAuditEntries = async (): Promise<AuditRow[]> => {
      const result = await database.query<AuditRow>(
        "select manager, role, target, reason, created_at from audit_entries order by id",
      );
      return result.rows;
    };

    const commerceManager = await signIn("manager-commerce");
    const pricesManager = await signIn("manager-prices");

    // Establishing the dashboard catalog schema lets the audit assertions below
    // read audit_entries even before the first successful issuance.
    const dashboardPrices = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: commerceManager.cookie },
      }),
    );
    expect(dashboardPrices.status).toBe(200);
    expect(await readAuditEntries()).toHaveLength(0);

    // Issuance without expiry returns a redeemable code, whole-Star amount,
    // and an explicitly empty expiry.
    const withoutExpiry = await postGiftCode(commerceManager, {
      amount: "150",
    });
    expect(withoutExpiry.status).toBe(201);
    const withoutExpiryBody = (await withoutExpiry.json()) as IssueBody;
    expect(withoutExpiryBody.outcome).toBe("gift_code_issued");
    const firstCode = String(withoutExpiryBody.gift_code?.code ?? "");
    expect(firstCode.length).toBeGreaterThan(0);
    expect(withoutExpiryBody.gift_code?.amount).toBe(150);
    expect(withoutExpiryBody.gift_code?.expires_at).toBeNull();

    // Issuance with a valid explicit expiry returns the same details with that
    // instant and a distinct single-use code.
    const withExpiry = await postGiftCode(commerceManager, {
      amount: "275",
      expiresAt: EXPLICIT_EXPIRY,
    });
    expect(withExpiry.status).toBe(201);
    const withExpiryBody = (await withExpiry.json()) as IssueBody;
    expect(withExpiryBody.outcome).toBe("gift_code_issued");
    const secondCode = String(withExpiryBody.gift_code?.code ?? "");
    expect(secondCode.length).toBeGreaterThan(0);
    expect(secondCode).not.toBe(firstCode);
    expect(withExpiryBody.gift_code?.amount).toBe(275);
    expect(Date.parse(String(withExpiryBody.gift_code?.expires_at))).toBe(
      Date.parse(EXPLICIT_EXPIRY),
    );

    // Both issuances append one audit entry with the Manager, role, object,
    // time, and redacted amount/expiry reason, but never the raw Gift Code.
    const issuedAudits = await readAuditEntries();
    expect(issuedAudits).toHaveLength(2);
    for (const audit of issuedAudits) {
      expect(audit.manager).toBe("manager-commerce");
      expect(audit.role).toMatch(/manager|commerce/i);
      expect(String(audit.target).trim().length).toBeGreaterThan(0);
      expect(new Date(audit.created_at).getTime()).toBe(NOW_MS);
    }
    expect(issuedAudits[0].reason).toContain("150");
    expect(issuedAudits[1].reason).toContain("275");
    expect(issuedAudits[1].reason).toContain("2026-02-01");
    const auditJson = JSON.stringify(issuedAudits);
    expect(auditJson).not.toContain(firstCode);
    expect(auditJson).not.toContain(secondCode);

    const expectRejectedWithoutIssuance = async (response: Response) => {
      expect(response.status).toBe(422);
      const text = await response.text();
      expect(text).not.toContain("gift_code_issued");
      expect(text).not.toContain(firstCode);
      expect(text).not.toContain(secondCode);
      expect(await readAuditEntries()).toHaveLength(2);
    };

    // Non-positive, fractional/non-integer, empty, and malformed amounts are
    // rejected without issuing a Gift Code or appending an audit entry.
    for (const amount of ["0", "-5", "12.5", "25.0", "", "abc", "1e2"]) {
      await expectRejectedWithoutIssuance(
        await postGiftCode(commerceManager, { amount }),
      );
    }

    // A clearly malformed expiry is rejected without issuance or audit.
    await expectRejectedWithoutIssuance(
      await postGiftCode(commerceManager, {
        amount: "150",
        expiresAt: "not-a-date",
      }),
    );

    // Unauthenticated requests, missing or wrong CSRF, and a Manager lacking
    // the commerce permission issue nothing and audit nothing.
    const unauthenticated = await postGiftCode(null, { amount: "150" });
    expect(unauthenticated.status).toBe(401);
    await unauthenticated.text();

    const missingCsrf = await postGiftCode(
      commerceManager,
      { amount: "150" },
      { csrfToken: null },
    );
    expect(missingCsrf.status).toBe(403);
    await missingCsrf.text();

    const wrongCsrf = await postGiftCode(
      commerceManager,
      { amount: "150" },
      { csrfToken: "not-the-csrf-token" },
    );
    expect(wrongCsrf.status).toBe(403);
    await wrongCsrf.text();

    const lackingPermission = await postGiftCode(pricesManager, {
      amount: "150",
    });
    expect(lackingPermission.status).toBe(403);
    await lackingPermission.text();
    expect(await readAuditEntries()).toHaveLength(2);

    // The named action is issuance-only: extra target/customer operations that
    // try to edit a Customer's balance, transfer Wallet Credit, or withdraw it
    // as Telegram Stars are rejected without issuing, auditing, or mutating
    // the Customer's Wallet balance.
    for (const unsupported of [
      { amount: "50", action: "edit-balance", customerId },
      {
        amount: "50",
        action: "transfer-wallet-credit",
        customerId,
        toCustomerId: "customer-2",
      },
      { amount: "50", action: "withdraw-stars", customerId },
      { amount: "50", target: "customer-wallet", customerId },
    ]) {
      const response = await postGiftCode(commerceManager, unsupported);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      const text = await response.text();
      expect(text).not.toContain("gift_code_issued");
      expect(text).not.toContain(firstCode);
      expect(text).not.toContain(secondCode);
    }
    expect(await readAuditEntries()).toHaveLength(2);
    expect(await readWallet()).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
