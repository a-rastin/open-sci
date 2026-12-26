import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_010;
const CUSTOMER_PHONE = "+989121242410";
const ARCHIVE_CHAT_ID = -1001987654326;
const BOT_TOKEN = "test-bot-token";
const ORDER_DESTINATION_GATE = "order-s04-t05-destination-gate";
const WORK_DESTINATION_GATE = "work-s04-t05-destination-gate";
const ORDER_MISSING_ARCHIVE = "order-s04-t05-missing-archive";
const WORK_MISSING_ARCHIVE = "work-s04-t05-missing-archive";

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("delivery work is blocked without a Telegram send when the active delivery destination is inactive or the frozen package archive reference is missing, leaving both paid Orders undelivered", async () => {
  const database = new PGlite();

  try {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      throw new Error(`unexpected fetch ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchStub);

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      botToken: BOT_TOKEN,
      archiveChatId: ARCHIVE_CHAT_ID,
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
      now: () => new Date(NOW_MS),
    } as Parameters<typeof createManagerDashboard>[0]);

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return { status: response.status, text, body: parseBody(text) };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 705_005,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "705005:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const signInResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-fulfilment",
          password: PASSWORD,
          totp: totpAt(TOTP_SECRET, NOW_MS),
        }),
      }),
    );
    expect(signInResponse.status).toBe(204);
    const cookies = signInResponse.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0]);
    const sessionCookie =
      cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    expect(sessionCookie).not.toBe("");

    // Reading a Manager order initializes the Deliverable schema; the probe
    // itself is outside the visible order set.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: sessionCookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quote = {
      draft_id: "draft-s04-t05-availability-gates",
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
    const seedPaidOrder = async (orderId: string, workId: string) => {
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, selected_deliverable_version) values ($1, $2, $3, $4, 'awaiting_delivery', 5, $5::jsonb, $6::jsonb, $7, $8, $9, 2)",
        [
          orderId,
          customerId,
          `${quote.draft_id}-${orderId}`,
          "article-writing",
          JSON.stringify(quote),
          JSON.stringify({}),
          new Date(NOW_MS - 3 * 24 * 60 * 60_000).toISOString(),
          new Date(NOW_MS - 2 * 24 * 60 * 60_000).toISOString(),
          new Date(NOW_MS + 5 * 24 * 60 * 60_000).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
        [
          `${orderId}-deposit`,
          orderId,
          new Date(NOW_MS - 2 * 24 * 60 * 60_000).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
        [
          `${orderId}-final`,
          orderId,
          new Date(NOW_MS - 60 * 60_000).toISOString(),
        ],
      );
      await database.query(
        "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'pending', $4)",
        [
          workId,
          customerId,
          orderId,
          new Date(NOW_MS - 30 * 60_000).toISOString(),
        ],
      );
    };

    await seedPaidOrder(ORDER_DESTINATION_GATE, WORK_DESTINATION_GATE);
    await seedPaidOrder(ORDER_MISSING_ARCHIVE, WORK_MISSING_ARCHIVE);

    // The first Order has its selected package archived, but the Customer has
    // no active linked private destination.
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 2, 'paper.zip', $3, $4, 94702, $5, $6)",
      [
        "deliverable-s04-t05-destination-v2",
        ORDER_DESTINATION_GATE,
        `sha256-${"2".repeat(64)}`,
        ARCHIVE_CHAT_ID,
        "s04-t05-archive-paper-destination-v2",
        new Date(NOW_MS - 60 * 60_000).toISOString(),
      ],
    );
    // The second Order still has an active destination, but only an older
    // version is registered; the selected version's archive bytes are missing.
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, $4, 94701, $5, $6)",
      [
        "deliverable-s04-t05-missing-v1",
        ORDER_MISSING_ARCHIVE,
        `sha256-${"1".repeat(64)}`,
        ARCHIVE_CHAT_ID,
        "s04-t05-archive-paper-missing-v1",
        new Date(NOW_MS - 90 * 60_000).toISOString(),
      ],
    );

    await database.query(
      "update customer_associations set active = false where telegram_id = $1",
      [CUSTOMER_ACTOR],
    );

    const destinationBlocked = await postPrivate("work/process", {
      action: "process-work",
      work_id: WORK_DESTINATION_GATE,
    });

    expect(fetchStub).not.toHaveBeenCalled();
    expect(destinationBlocked.status).toBe(409);
    expect(destinationBlocked.body.outcome).toBe("delivery_blocked");

    await database.query(
      "update customer_associations set active = true where telegram_id = $1",
      [CUSTOMER_ACTOR],
    );

    const archiveMissing = await postPrivate("work/process", {
      action: "process-work",
      work_id: WORK_MISSING_ARCHIVE,
    });

    expect(fetchStub).not.toHaveBeenCalled();
    expect(archiveMissing.status).toBe(409);
    expect(archiveMissing.body.outcome).toBe("delivery_blocked");

    for (const orderId of [ORDER_DESTINATION_GATE, ORDER_MISSING_ARCHIVE]) {
      const orders = await database.query<{
        status: string;
        first_delivered_at: string | null;
        free_revision_closes_at: string | null;
      }>(
        "select status, first_delivered_at, free_revision_closes_at from orders where id = $1",
        [orderId],
      );
      expect(orders.rows[0]?.status).toBe("awaiting_delivery");
      expect(orders.rows[0]?.first_delivered_at).toBeNull();
      expect(orders.rows[0]?.free_revision_closes_at).toBeNull();

      const installments = await database.query<{
        kind: string;
        status: string;
      }>(
        "select kind, status from installment_payments where order_id = $1 order by kind",
        [orderId],
      );
      expect(installments.rows).toEqual([
        { kind: "deposit", status: "settled" },
        { kind: "final_payment", status: "settled" },
      ]);
    }
  } finally {
    await database.close();
  }
}, 30_000);
