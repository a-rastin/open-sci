import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

test("Manager action requires its operation permission and leaves Base Prices unchanged when denied", async () => {
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-prices",
        password: "correct horse battery staple",
        totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        permissions: ["prices"],
      },
      {
        name: "manager-fulfilment",
        password: "correct horse battery staple",
        totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        permissions: ["fulfilment"],
      },
    ],
    prices: [{ service: "thesis-proposal-writing", degree: "PhD", basePrice: 800 }],
    now: () => new Date(59_000),
  });

  const signIn = async (name: string) => {
    const response = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name,
          password: "correct horse battery staple",
          totp: "287082",
        }),
      }),
    );
    expect(response.status).toBe(204);
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
    const sessionCookie = cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    const csrfCookie = cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
    const csrfToken = csrfCookie.slice("manager_csrf=".length);
    return { cookie: `${sessionCookie}; ${csrfCookie}`, csrfToken };
  };

  const setBasePrice = (session: { cookie: string; csrfToken: string } | null, basePrice: string) =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrfToken } : {}),
        },
        body: new URLSearchParams({
          service: "thesis-proposal-writing",
          degree: "PhD",
          basePrice,
        }),
      }),
    );

  const readPrices = (session: { cookie: string }) =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: session.cookie },
      }),
    );

  const pricesManagerCookie = await signIn("manager-prices");
  const fulfilmentManagerCookie = await signIn("manager-fulfilment");

  const unauthenticated = await setBasePrice(null, "1200");
  expect(unauthenticated.status).toBe(401);

  const denied = await setBasePrice(fulfilmentManagerCookie, "1200");
  expect(denied.status).toBe(403);

  const pricesAfterDenied = await readPrices(pricesManagerCookie);
  expect(pricesAfterDenied.status).toBe(200);
  expect(await pricesAfterDenied.json()).toEqual([
    { service: "thesis-proposal-writing", degree: "PhD", basePrice: 800 },
  ]);

  const allowed = await setBasePrice(pricesManagerCookie, "1200");
  expect(allowed.status).toBe(204);

  const pricesAfterAllowed = await readPrices(pricesManagerCookie);
  expect(pricesAfterAllowed.status).toBe(200);
  expect(await pricesAfterAllowed.json()).toEqual([
    { service: "thesis-proposal-writing", degree: "PhD", basePrice: 1200 },
  ]);
});
