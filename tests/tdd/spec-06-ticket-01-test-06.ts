import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";

const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const SERVICE = "thesis-proposal-writing";
const DEGREE = "PhD";

type Session = { cookie: string; csrfToken: string };

type CatalogService = {
  service: string;
  version: number;
  base_prices: Array<{ degree: string; base_price: number }>;
};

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

test("a Manager price update action requires the prices permission, fresh MFA, and the expected catalog version, rejecting stale credentials and versions while a valid save updates the catalog and audits the change", async () => {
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
      const csrfCookie =
        cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
      expect(sessionCookie).not.toBe("");
      expect(csrfCookie).not.toBe("");
      return {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        csrfToken: csrfCookie.slice("manager_csrf=".length),
      };
    };

    const readCatalog = async (session: Session): Promise<CatalogService> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/prices", {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const entries = (await response.json()) as CatalogService[];
      const service = entries.find((entry) => entry.service === SERVICE);
      expect(service).toBeDefined();
      return service as CatalogService;
    };

    const postPrice = (session: Session | null, fields: Record<string, string>) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/prices", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            ...(session
              ? {
                  Cookie: session.cookie,
                  "X-CSRF-Token": session.csrfToken,
                }
              : {}),
          },
          body: new URLSearchParams(fields),
        }),
      );

    const pricesManager = await signIn("manager-prices");
    const fulfilmentManager = await signIn("manager-fulfilment");

    const initial = await readCatalog(pricesManager);
    const initialVersion = Number(initial.version);
    const initialPrice = initial.base_prices.find(
      (entry) => entry.degree === DEGREE,
    );
    expect(initialPrice?.base_price).toBe(800);

    const validFields: Record<string, string> = {
      service: SERVICE,
      degree: DEGREE,
      basePrice: "850",
      standardDays: "7",
      rushDays: "3",
      rushSurcharge: "150",
      version: String(initialVersion),
    };

    // A Manager without the prices permission cannot change catalog terms even
    // with fresh MFA and the expected version.
    const forbidden = await postPrice(fulfilmentManager, {
      ...validFields,
      totp: totpAt(TOTP_SECRET, NOW_MS),
    });
    expect(forbidden.status).toBe(403);
    expect(Number((await readCatalog(pricesManager)).version)).toBe(
      initialVersion,
    );

    // A named action without a current MFA proof is refused.
    const missingMfa = await postPrice(pricesManager, validFields);
    expect(missingMfa.status).toBe(403);
    expect(Number((await readCatalog(pricesManager)).version)).toBe(
      initialVersion,
    );

    // An active prices Manager session with stale MFA is refused as well.
    const staleMfa = await postPrice(pricesManager, {
      ...validFields,
      totp: totpAt(TOTP_SECRET, NOW_MS - 60_000),
    });
    expect(staleMfa.status).toBe(403);
    expect(Number((await readCatalog(pricesManager)).version)).toBe(
      initialVersion,
    );

    // Fresh MFA with a stale catalog version is a conflict and leaves terms
    // unchanged.
    const staleVersion = await postPrice(pricesManager, {
      ...validFields,
      version: String(initialVersion + 1),
      totp: totpAt(TOTP_SECRET, NOW_MS),
    });
    expect(staleVersion.status).toBe(409);
    expect(Number((await readCatalog(pricesManager)).version)).toBe(
      initialVersion,
    );

    // With fresh MFA and the expected version, the named action saves the
    // change and appends a redacted audit record.
    const saved = await postPrice(pricesManager, {
      ...validFields,
      totp: totpAt(TOTP_SECRET, NOW_MS),
    });
    expect(saved.status).toBe(204);

    const updated = await readCatalog(pricesManager);
    expect(Number(updated.version)).toBe(initialVersion + 1);
    expect(
      updated.base_prices.find((entry) => entry.degree === DEGREE)?.base_price,
    ).toBe(850);

    const auditRows = (
      await database.query<{
        manager: string;
        role: string;
        target: string;
        reason: string;
        created_at: string | Date;
      }>(
        "select manager, role, target, reason, created_at from audit_entries where manager = $1 order by id",
        ["manager-prices"],
      )
    ).rows;
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.role).toBe("prices");
    expect(auditRows[0]?.target).toContain(SERVICE);
    expect(auditRows[0]?.target).toContain(DEGREE);
    expect(auditRows[0]?.reason).toContain("basePrice=850");
    expect(Number.isNaN(Date.parse(String(auditRows[0]?.created_at)))).toBe(
      false,
    );
    const auditText = JSON.stringify(auditRows[0]);
    expect(auditText).not.toContain(PASSWORD);
    expect(auditText).not.toContain(TOTP_SECRET);
  } finally {
    await database.close();
  }
}, 30_000);
