import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_602;
const CUSTOMER_PHONE = "+989121242602";
const PHONE_DIGITS = "989121242602";
const ORDER_ID = "order-s06-t01-customer-view";
const DRAFT_ID = "draft-s06-t01-customer-view";
const SENSITIVE_INTAKE = "confidential-s06-t01-customer-thesis-title";

type Session = { cookie: string; csrfToken: string };

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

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

test("a Manager with Customer access sees a redacted Customer view with its Orders, while other Managers are denied and the read is audited", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-support",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["customer-access"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
    });

    const verifyResponse = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "600002:verify-contact",
          },
          body: JSON.stringify({
            update_id: 600_002,
            action: "verify-contact",
            actor: { telegram_id: CUSTOMER_ACTOR },
            chat: { id: CUSTOMER_ACTOR, type: "private" },
            contact: {
              user_id: CUSTOMER_ACTOR,
              phone_number: CUSTOMER_PHONE,
            },
          }),
        },
      ),
    );
    expect(verifyResponse.status).toBe(200);
    const verified = (await verifyResponse.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(verified.outcome).toBe("customer_active");
    const customerId = String(verified.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const quote = {
      draft_id: DRAFT_ID,
      draft_version: 1,
      service: "article-writing",
      degree: "all",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
      catalog_version: 1,
    };
    const createdAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 30 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 6 * 24 * 60 * 60_000).toISOString();
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, 'in_progress', 1, $5::jsonb, $6::jsonb, $7, $8, $9)",
      [
        ORDER_ID,
        customerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({ title: SENSITIVE_INTAKE }),
        createdAt,
        acceptedAt,
        dueAt,
      ],
    );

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

    const supportManager = await signIn("manager-support");
    const pricesManager = await signIn("manager-prices");

    const readCustomer = async (session: Session | null) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/customers/${customerId}`, {
          method: "GET",
          headers: session ? { Cookie: session.cookie } : {},
        }),
      );
      const text = await response.text();
      return { status: response.status, text, body: parseBody(text) };
    };

    const assertNoLeak = (text: string) => {
      expect(text).not.toContain(CUSTOMER_PHONE);
      expect(text).not.toContain(PHONE_DIGITS);
      expect(text).not.toContain(String(CUSTOMER_ACTOR));
      expect(text).not.toContain(SENSITIVE_INTAKE);
      expect(text).not.toContain(WORKLOAD_CREDENTIAL);
    };

    // A Manager without the Customer access permission (or any session)
    // cannot read the Customer view.
    const unauthenticated = await readCustomer(null);
    expect(unauthenticated.status).toBe(401);
    assertNoLeak(unauthenticated.text);

    const denied = await readCustomer(pricesManager);
    expect(denied.status).toBe(403);
    assertNoLeak(denied.text);

    const detail = await readCustomer(supportManager);
    expect(detail.status).toBe(200);
    expect(detail.body.outcome).toBe("customer_view_read");
    assertNoLeak(detail.text);

    const customerView =
      detail.body.customer && typeof detail.body.customer === "object"
        ? (detail.body.customer as Record<string, any>)
        : detail.body;
    expect(customerView.id).toBe(customerId);
    expect(customerView.orders).toEqual([
      expect.objectContaining({ id: ORDER_ID, status: "in_progress" }),
    ]);

    const auditRows = (
      await database.query<{
        manager: string;
        role: string;
        target: string;
        reason: string;
        created_at: string | Date;
      }>(
        "select manager, role, target, reason, created_at from audit_entries where manager = $1 order by id",
        ["manager-support"],
      )
    ).rows;
    const viewAudit = auditRows.find((row) => row.target.includes(customerId));
    expect(viewAudit).toBeTruthy();
    expect(viewAudit?.role.length).toBeGreaterThan(0);
    expect(viewAudit?.reason.length).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(String(viewAudit?.created_at)))).toBe(false);
    assertNoLeak(JSON.stringify(viewAudit));
  } finally {
    await database.close();
  }
}, 30_000);
