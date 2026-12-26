import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

test("Manager state-changing dashboard action is rejected without the dashboard-issued CSRF token", async () => {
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
    now: () => new Date(59_000),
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
  const sessionCookie = cookies.find((cookie) => cookie.startsWith("manager_session="));
  const csrfCookie = cookies.find((cookie) => cookie.startsWith("manager_csrf="));
  expect(sessionCookie).toBeDefined();
  expect(csrfCookie).toBeDefined();
  const csrfToken = (csrfCookie ?? "").slice("manager_csrf=".length);
  expect(csrfToken.length).toBeGreaterThan(0);

  const setBasePrice = (csrfHeader: string | null, basePrice: string) =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `${sessionCookie}; ${csrfCookie}`,
          ...(csrfHeader ? { "X-CSRF-Token": csrfHeader } : {}),
        },
        body: new URLSearchParams({
          service: "thesis-proposal-writing",
          degree: "PhD",
          basePrice,
        }),
      }),
    );

  const readPrices = () =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: sessionCookie ?? "" },
      }),
    );

  const missingToken = await setBasePrice(null, "1200");
  expect(missingToken.status).toBe(403);

  const wrongToken = await setBasePrice("not-the-dashboard-token", "1200");
  expect(wrongToken.status).toBe(403);

  const pricesAfterRejected = await readPrices();
  expect(pricesAfterRejected.status).toBe(200);
  expect(await pricesAfterRejected.json()).toEqual([
    { service: "thesis-proposal-writing", degree: "PhD", basePrice: 800 },
  ]);

  const accepted = await setBasePrice(csrfToken, "1200");
  expect(accepted.status).toBe(204);

  const pricesAfterAccepted = await readPrices();
  expect(pricesAfterAccepted.status).toBe(200);
  expect(await pricesAfterAccepted.json()).toEqual([
    { service: "thesis-proposal-writing", degree: "PhD", basePrice: 1200 },
  ]);
});
