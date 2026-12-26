import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_603;
const CUSTOMER_PHONE = "+989121242603";
const ORDER_ID = "order-s06-t01-file-ref";
const DRAFT_ID = "draft-s06-t01-file-ref";
const DELIVERABLE_ID = "deliverable-s06-t01-file-ref";
const WORK_ID = "work-s06-t01-file-ref";
const ATTEMPT_ID = "attempt-s06-t01-file-ref";
const ARCHIVED_FILE_ID = "telegram-file-s06-t01-archive-raw";
const ATTEMPT_FILE_ID = "telegram-file-s06-t01-attempt-raw";
const BOT_TOKEN = "test-bot-token-s06-t01";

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

test("an authorized Manager sees package delivery and attempt statuses in a redacted Order view without raw Telegram file references", async () => {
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
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const verifyResponse = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "600003:verify-contact",
          },
          body: JSON.stringify({
            update_id: 600_003,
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

    const fulfilmentManager = await signIn("manager-fulfilment");

    // Initialize the owning Order view schema before seeding the scenario.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilmentManager.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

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
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, 'delivered', 1, $5::jsonb, $6::jsonb, $7, $8, $9)",
      [
        ORDER_ID,
        customerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({ title: "confidential-s06-t01-file-ref" }),
        createdAt,
        acceptedAt,
        dueAt,
      ],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, $3, $4, $5, $6, $7, $8)",
      [
        DELIVERABLE_ID,
        ORDER_ID,
        "paper.zip",
        "a".repeat(64),
        -100_123,
        94701,
        ARCHIVED_FILE_ID,
        createdAt,
      ],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'pending', $4)",
      [WORK_ID, customerId, ORDER_ID, createdAt],
    );
    await database.query(
      "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'review', null, $6::jsonb, $7)",
      [
        ATTEMPT_ID,
        WORK_ID,
        customerId,
        CUSTOMER_ACTOR,
        ATTEMPT_FILE_ID,
        JSON.stringify({ reason: "ambiguous_send" }),
        createdAt,
      ],
    );

    const response = await handleDashboardRequest(
      new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
        method: "GET",
        headers: { Cookie: fulfilmentManager.cookie },
      }),
    );
    const text = await response.text();
    expect(response.status).toBe(200);
    const body = parseBody(text);
    expect(body.outcome).toBe("order_detail_read");

    const orderView =
      body.order && typeof body.order === "object"
        ? (body.order as Record<string, any>)
        : body;
    expect(orderView.id).toBe(ORDER_ID);
    expect(orderView.deliverables).toEqual([
      expect.objectContaining({
        version: 1,
        package_name: "paper.zip",
      }),
    ]);
    expect(orderView.delivery_attempts).toEqual([
      expect.objectContaining({
        id: ATTEMPT_ID,
        status: "review",
      }),
    ]);

    // The Manager Order view exposes package and attempt statuses without raw
    // Telegram archive file references.
    expect(text).not.toContain(ARCHIVED_FILE_ID);
    expect(text).not.toContain(ATTEMPT_FILE_ID);
    expect(text).not.toContain(BOT_TOKEN);
    for (const deliverable of orderView.deliverables) {
      expect(deliverable).not.toHaveProperty("archive_file_id");
    }
    for (const attempt of orderView.delivery_attempts) {
      expect(attempt).not.toHaveProperty("archive_file_id");
    }

    const auditRows = (
      await database.query<{
        manager: string;
        role: string;
        target: string;
        reason: string;
        created_at: string | Date;
      }>(
        "select manager, role, target, reason, created_at from audit_entries where manager = $1 order by id",
        ["manager-fulfilment"],
      )
    ).rows;
    const viewAudit = auditRows.find((row) => row.target.includes(ORDER_ID));
    expect(viewAudit).toBeTruthy();
    const auditText = JSON.stringify(viewAudit);
    expect(auditText).not.toContain(ARCHIVED_FILE_ID);
    expect(auditText).not.toContain(ATTEMPT_FILE_ID);
    expect(auditText).not.toContain(BOT_TOKEN);
  } finally {
    await database.close();
  }
}, 30_000);
