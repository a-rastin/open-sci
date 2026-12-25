import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

const signInAs = (
  handleDashboardRequest: (request: Request) => Promise<Response>,
  name: string,
) =>
  handleDashboardRequest(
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

test("Offboarding a named Manager deactivates the account and invalidates its issued sessions while another Manager stays signed in", async () => {
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-one",
        password: "correct horse battery staple",
        totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        permissions: ["prices"],
      },
      {
        name: "manager-two",
        password: "correct horse battery staple",
        totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        permissions: ["prices"],
      },
    ],
    prices: [
      { service: "thesis-proposal-writing", degree: "PhD", basePrice: 800 },
      { service: "thesis-writing", degree: "Masters", basePrice: 900 },
    ],
    now: () => new Date(59_000),
  });

  const signedInOne = await signInAs(handleDashboardRequest, "manager-one");
  const signedInTwo = await signInAs(handleDashboardRequest, "manager-two");
  expect(signedInOne.status).toBe(204);
  expect(signedInTwo.status).toBe(204);

  const cookiesOne = signedInOne.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
  const cookiesTwo = signedInTwo.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
  const sessionOne = cookiesOne.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
  const csrfOne = cookiesOne.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
  const sessionTwo = cookiesTwo.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
  expect(sessionOne).not.toBe("");
  expect(csrfOne).not.toBe("");
  expect(sessionTwo).not.toBe("");

  const readPrices = (sessionCookie: string) =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: sessionCookie },
      }),
    );

  const setBasePrice = (sessionCookie: string, csrfCookie: string, csrfToken: string) =>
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
          basePrice: "1200",
        }),
      }),
    );

  expect((await readPrices(sessionOne)).status).toBe(200);
  expect((await readPrices(sessionTwo)).status).toBe(200);

  const offboardManager = (
    handleDashboardRequest as typeof handleDashboardRequest & {
      offboardManager: (name: string) => Promise<void> | void;
    }
  ).offboardManager;
  await offboardManager("manager-one");

  const csrfToken = csrfOne.slice("manager_csrf=".length);
  expect((await readPrices(sessionOne)).status).toBe(401);
  expect((await setBasePrice(sessionOne, csrfOne, csrfToken)).status).toBe(401);

  const offboardedSignIn = await signInAs(handleDashboardRequest, "manager-one");
  expect(offboardedSignIn.status).toBe(401);
  expect(offboardedSignIn.headers.get("set-cookie")).toBeNull();

  expect((await readPrices(sessionTwo)).status).toBe(200);
});
