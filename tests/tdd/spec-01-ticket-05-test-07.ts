import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const PASSWORD = "correct horse battery staple";

const signIn = (
  handleDashboardRequest: (request: Request) => Promise<Response>,
  fields: { name: string; password: string; totp: string },
) =>
  handleDashboardRequest(
    new Request("https://shop.example/managers/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
  );

test("Repeated failed Manager sign-ins are rate limited and even valid credentials are rejected while limited", async () => {
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-one",
        password: PASSWORD,
        totpSecret: TOTP_SECRET,
        permissions: ["prices"],
      },
      {
        name: "manager-two",
        password: PASSWORD,
        totpSecret: TOTP_SECRET,
        permissions: ["prices"],
      },
    ],
    now: () => new Date(59_000),
  });

  const failedAttempts = 10;
  for (let attempt = 0; attempt < failedAttempts; attempt += 1) {
    const failed = await signIn(handleDashboardRequest, {
      name: "manager-one",
      password: "wrong-password",
      totp: CURRENT_TOTP,
    });
    expect(failed.status).toBe(401);
    expect(failed.headers.get("set-cookie")).toBeNull();
  }

  const rateLimitedValid = await signIn(handleDashboardRequest, {
    name: "manager-one",
    password: PASSWORD,
    totp: CURRENT_TOTP,
  });
  expect(rateLimitedValid.status).toBe(429);
  expect(rateLimitedValid.headers.get("set-cookie")).toBeNull();

  const anotherManager = await signIn(handleDashboardRequest, {
    name: "manager-two",
    password: PASSWORD,
    totp: CURRENT_TOTP,
  });
  expect(anotherManager.status).toBe(204);
  expect(anotherManager.headers.get("set-cookie")).not.toBeNull();
});
