import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

test("Manager session expires eight hours after sign-in even while activity keeps the idle window fresh", async () => {
  const signInAt = 59_000;
  let currentTime = signInAt;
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
  expect(sessionCookie).not.toBe("");

  const readPrices = () =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: sessionCookie },
      }),
    );

  for (let minutesAfterSignIn = 20; minutesAfterSignIn < 8 * 60; minutesAfterSignIn += 20) {
    currentTime = signInAt + minutesAfterSignIn * 60_000;
    const activeRead = await readPrices();
    expect(activeRead.status).toBe(200);
  }

  currentTime = signInAt + 8 * 60 * 60_000;
  const expiredRead = await readPrices();
  expect(expiredRead.status).toBe(401);
});
