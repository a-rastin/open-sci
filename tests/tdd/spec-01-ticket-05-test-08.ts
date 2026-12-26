import { createHmac } from "node:crypto";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

const OLD_TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const OLD_TOTP = "287082";
const NEW_TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const PASSWORD = "correct horse battery staple";
const SIGN_IN_AT = 59_000;

const decodeBase32 = (input: string): Buffer => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/=+$/, "")) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
};

const totpAt = (secret: string, timeMs: number): string => {
  const counter = Math.floor(timeMs / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

const NEW_TOTP = totpAt(NEW_TOTP_SECRET, SIGN_IN_AT);

const signIn = (
  handleDashboardRequest: (request: Request) => Promise<Response>,
  fields: Record<string, string>,
) =>
  handleDashboardRequest(
    new Request("https://shop.example/managers/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
  );

test("MFA recovery is operator-assisted: public sign-in cannot bypass TOTP and the new secret replaces the old one", async () => {
  const handleDashboardRequest = createManagerDashboard({
    managers: [
      {
        name: "manager-one",
        password: PASSWORD,
        totpSecret: OLD_TOTP_SECRET,
        permissions: ["prices"],
      },
    ],
    now: () => new Date(SIGN_IN_AT),
  });

  expect(NEW_TOTP).not.toBe(OLD_TOTP);

  const missingTotp = await signIn(handleDashboardRequest, {
    name: "manager-one",
    password: PASSWORD,
  });
  expect(missingTotp.status).toBe(401);
  expect(missingTotp.headers.get("set-cookie")).toBeNull();

  const recoveryFlagWithWrongTotp = await signIn(handleDashboardRequest, {
    name: "manager-one",
    password: PASSWORD,
    totp: "000000",
    recovery: "true",
    mfaRecovery: "true",
    skipTotp: "true",
  });
  expect(recoveryFlagWithWrongTotp.status).toBe(401);
  expect(recoveryFlagWithWrongTotp.headers.get("set-cookie")).toBeNull();

  for (const path of ["/managers/mfa-recovery", "/managers/recover-mfa"]) {
    const publicRecovery = await handleDashboardRequest(
      new Request(`https://shop.example${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-one",
          password: PASSWORD,
          totpSecret: NEW_TOTP_SECRET,
          newTotpSecret: NEW_TOTP_SECRET,
          recovery: "true",
        }),
      }),
    );
    expect(publicRecovery.status).not.toBe(204);
    expect(publicRecovery.headers.get("set-cookie")).toBeNull();
  }

  const stillRequiresOldTotp = await signIn(handleDashboardRequest, {
    name: "manager-one",
    password: PASSWORD,
    totp: OLD_TOTP,
  });
  expect(stillRequiresOldTotp.status).toBe(204);
  expect(stillRequiresOldTotp.headers.get("set-cookie")).not.toBeNull();

  const recoverManagerMfa = (
    handleDashboardRequest as typeof handleDashboardRequest & {
      recoverManagerMfa: (name: string, newTotpSecret: string) => Promise<void> | void;
    }
  ).recoverManagerMfa;
  await recoverManagerMfa("manager-one", NEW_TOTP_SECRET);

  const oldTotpAfterRecovery = await signIn(handleDashboardRequest, {
    name: "manager-one",
    password: PASSWORD,
    totp: OLD_TOTP,
  });
  expect(oldTotpAfterRecovery.status).toBe(401);
  expect(oldTotpAfterRecovery.headers.get("set-cookie")).toBeNull();

  const newTotpAfterRecovery = await signIn(handleDashboardRequest, {
    name: "manager-one",
    password: PASSWORD,
    totp: NEW_TOTP,
  });
  expect(newTotpAfterRecovery.status).toBe(204);
  expect(newTotpAfterRecovery.headers.get("set-cookie")).toMatch(/manager_session=/);
});
