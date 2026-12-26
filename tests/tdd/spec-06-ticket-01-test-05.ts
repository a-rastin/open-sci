import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const SERVICE = "thesis-proposal-writing";

type Session = { cookie: string };

const decodeBase32 = (input: string): Buffer => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/=+$/, "")) {
    const index = alphabet.indexOf(char);
    if (index === -1) {
      continue;
    }
    value = (value << 5) | index;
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
  const digest = createHmac("sha1", decodeBase32(secret))
    .update(message)
    .digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

test("a Manager without the prices permission is denied the Research Service pricing and Standard/Rush settings view while a prices Manager reads the current catalog", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
        {
          name: "manager-support",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["customer-access"],
        },
        {
          name: "manager-audit",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["audit"],
        },
      ],
      database,
      now,
    });

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, NOW_MS),
          }),
        }),
      );
      expect(response.status).toBe(204);
      const cookies = response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0]);
      const sessionCookie =
        cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
      expect(sessionCookie).not.toBe("");
      return { cookie: sessionCookie };
    };

    const readPrices = async (session: Session | null) => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/prices", {
          method: "GET",
          headers: session ? { Cookie: session.cookie } : {},
        }),
      );
      const text = await response.text();
      return { status: response.status, text };
    };

    const assertDeniedWithoutCatalog = (response: {
      status: number;
      text: string;
    }) => {
      expect(response.status).toBeGreaterThanOrEqual(401);
      expect([401, 403]).toContain(response.status);
      expect(response.text).not.toContain(SERVICE);
      expect(response.text).not.toContain("standard_days");
      expect(response.text).not.toContain("rush_surcharge");
    };

    const anonymous = await readPrices(null);
    expect(anonymous.status).toBe(401);
    assertDeniedWithoutCatalog(anonymous);

    for (const deniedName of [
      "manager-fulfilment",
      "manager-commerce",
      "manager-support",
      "manager-audit",
    ]) {
      const deniedSession = await signIn(deniedName);
      const denied = await readPrices(deniedSession);
      expect(denied.status).toBe(403);
      assertDeniedWithoutCatalog(denied);
    }

    const pricesSession = await signIn("manager-prices");
    const allowed = await readPrices(pricesSession);
    expect(allowed.status).toBe(200);
    expect(allowed.text).toContain(SERVICE);
    expect(allowed.text).toContain("standard_days");
    expect(allowed.text).toContain("rush_days");
    expect(allowed.text).toContain("rush_surcharge");
  } finally {
    await database.close();
  }
}, 30_000);
