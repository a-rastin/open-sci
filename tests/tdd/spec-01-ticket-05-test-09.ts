import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;

type Session = { cookie: string; csrfToken: string };

test("Sensitive Manager decisions require fresh MFA in addition to an active session and operation permission", async () => {
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-decisions",
        password: PASSWORD,
        totpSecret: TOTP_SECRET,
        permissions: ["customer-access-recovery", "refund-decisions"],
      },
      {
        name: "manager-fulfilment",
        password: PASSWORD,
        totpSecret: TOTP_SECRET,
        permissions: ["fulfilment"],
      },
    ],
    now: () => new Date(NOW_MS),
  });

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
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
    const sessionCookie = cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    const csrfCookie = cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
    expect(sessionCookie).not.toBe("");
    expect(csrfCookie).not.toBe("");
    return {
      cookie: `${sessionCookie}; ${csrfCookie}`,
      csrfToken: csrfCookie.slice("manager_csrf=".length),
    };
  };

  const postDecision = (session: Session, path: string, fields: Record<string, string>) =>
    handleDashboardRequest(
      new Request(`https://shop.example${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: session.cookie,
          "X-CSRF-Token": session.csrfToken,
        },
        body: new URLSearchParams(fields),
      }),
    );

  const authorizedManager = await signIn("manager-decisions");
  const unauthorizedManager = await signIn("manager-fulfilment");

  const decisionBodies = {
    "/managers/customer-access-recovery": {
      customerId: "customer-1",
      action: "approve-transfer",
      version: "1",
      reason: "Support verified the claim",
    },
    "/managers/refund-decisions": {
      orderId: "order-1",
      action: "refund-deposit",
      version: "1",
      reason: "Order rejected",
    },
  };

  for (const [path, fields] of Object.entries(decisionBodies)) {
    const withoutFreshMfa = await postDecision(authorizedManager, path, fields);
    expect(withoutFreshMfa.status).toBe(403);

    const staleMfa = await postDecision(authorizedManager, path, { ...fields, totp: "000000" });
    expect(staleMfa.status).toBe(403);

    const withFreshMfa = await postDecision(authorizedManager, path, {
      ...fields,
      totp: CURRENT_TOTP,
    });
    expect(withFreshMfa.status).toBe(204);

    const withoutPermission = await postDecision(unauthorizedManager, path, {
      ...fields,
      totp: CURRENT_TOTP,
    });
    expect(withoutPermission.status).toBe(403);
  }
});
