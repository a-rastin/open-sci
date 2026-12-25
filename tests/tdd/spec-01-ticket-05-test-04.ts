import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

test("Manager session expires after 30 minutes idle, and authenticated activity refreshes the idle window", async () => {
  let currentTime = 59_000;
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-prices",
        password: "correct horse battery staple",
        totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        permissions: ["prices"],
      },
    ],
    prices: [{ service: "thesis-proposal-writing", degree: "PhD", basePrice: 800 }],
    now: () => new Date(currentTime),
  });

  const signedIn = await handleDashboardRequest(
    new Request("https://shop.example/managers/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "manager-prices",
        password: "correct horse battery staple",
        totp: "287082",
      }),
    }),
  );
  expect(signedIn.status).toBe(204);

  const cookies = signedIn.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
  const sessionCookie = cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
  const csrfCookie = cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
  const csrfToken = csrfCookie.slice("manager_csrf=".length);
  expect(sessionCookie).not.toBe("");
  expect(csrfToken).not.toBe("");

  const readPrices = () =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: sessionCookie },
      }),
    );

  const setBasePrice = (basePrice: string) =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `${sessionCookie}; ${csrfCookie}`,
          "X-CSRF-Token": csrfToken,
        },
        body: new URLSearchParams({
          service: "thesis-proposal-writing",
          degree: "PhD",
          basePrice,
        }),
      }),
    );

  currentTime = 59_000 + 20 * 60_000;
  const beforeIdleCutoff = await readPrices();
  expect(beforeIdleCutoff.status).toBe(200);

  currentTime = 59_000 + 45 * 60_000;
  const afterSignInCutoffButActiveRecently = await readPrices();
  expect(afterSignInCutoffButActiveRecently.status).toBe(200);

  currentTime = 59_000 + 75 * 60_000;
  const expiredRead = await readPrices();
  expect(expiredRead.status).toBe(401);

  const expiredWrite = await setBasePrice("1200");
  expect(expiredWrite.status).toBe(401);
});
