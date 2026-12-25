import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

test("Manager sign-in requires password and a current TOTP code and issues a secure HTTP-only session cookie", async () => {
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-one",
        password: "correct horse battery staple",
        totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      },
    ],
    now: () => new Date(59_000),
  });

  const signIn = (fields: Record<string, string>) =>
    handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields),
      }),
    );

  const wrongTotp = await signIn({
    name: "manager-one",
    password: "correct horse battery staple",
    totp: "000000",
  });
  expect(wrongTotp.status).toBe(401);
  expect(wrongTotp.headers.get("set-cookie")).toBeNull();

  const wrongPassword = await signIn({
    name: "manager-one",
    password: "wrong-password",
    totp: "287082",
  });
  expect(wrongPassword.status).toBe(401);
  expect(wrongPassword.headers.get("set-cookie")).toBeNull();

  const signedIn = await signIn({
    name: "manager-one",
    password: "correct horse battery staple",
    totp: "287082",
  });
  expect(signedIn.status).toBe(204);
  const sessionCookie = signedIn.headers.get("set-cookie") ?? "";
  expect(sessionCookie).toMatch(/=[^;]+/);
  expect(sessionCookie).toMatch(/HttpOnly/i);
  expect(sessionCookie).toMatch(/Secure/i);
});
