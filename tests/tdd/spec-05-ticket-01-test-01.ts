import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const NOW_MS = Date.parse("2026-02-02T08:30:00.000Z");
const OWNER_ACTOR = 561_050_101;
const OWNER_PHONE = "+989121250101";
const OTHER_ACTOR = 561_050_102;
const OTHER_PHONE = "+989121250102";
const ORDER_ID = "order-s05-t01-delivered";
const UNDELIVERED_ORDER_ID = "order-s05-t01-undelivered";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";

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

test("the owning Customer can submit a text Revision Request after successful first delivery with the server submission time and initial content version, while pre-delivery and foreign submissions are rejected and the request is exposed only to that Customer and authorized Managers", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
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
      ],
      database,
      now: () => new Date(NOW_MS),
    });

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
      return { status: response.status, body: parseBody(text) };
    };

    const verifyCustomer = async (
      actorId: number,
      phone: string,
      updateId: number,
    ) => {
      const verified = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(verified.status).toBe(200);
      expect(verified.body.outcome).toBe("customer_active");
      const customerId = String(verified.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const ownerCustomerId = await verifyCustomer(
      OWNER_ACTOR,
      OWNER_PHONE,
      805_001,
    );
    const otherCustomerId = await verifyCustomer(
      OTHER_ACTOR,
      OTHER_PHONE,
      805_002,
    );
    expect(otherCustomerId).not.toBe(ownerCustomerId);

    const signInManager = async (name: string) => {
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
        .map((cookie) => cookie.replace(/;[sS]*$/, ""));
      const sessionCookie =
        cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
      expect(sessionCookie).not.toBe("");
      return sessionCookie;
    };

    const fulfilmentCookie = await signInManager("manager-fulfilment");
    const commerceCookie = await signInManager("manager-commerce");

    // Reading an Order initializes the shared Order and Deliverable schema
    // before controlled fixtures are installed.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilmentCookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quote = {
      draft_id: "draft-s05-t01",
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
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, first_delivered_at, free_revision_closes_at) values ($1, $2, $3, $4, 'delivered', 4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)",
      [
        ORDER_ID,
        ownerCustomerId,
        quote.draft_id,
        quote.service,
        JSON.stringify(quote),
        JSON.stringify({}),
        new Date(DELIVERED_AT_MS - 3 * 24 * 60 * 60_000).toISOString(),
        new Date(DELIVERED_AT_MS - 2 * 24 * 60 * 60_000).toISOString(),
        new Date(DELIVERED_AT_MS + 5 * 24 * 60 * 60_000).toISOString(),
        new Date(DELIVERED_AT_MS).toISOString(),
        "2026-02-28T10:00:00.000Z",
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
      [
        `${ORDER_ID}-deposit`,
        ORDER_ID,
        new Date(DELIVERED_AT_MS - 2 * 24 * 60 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
      [
        `${ORDER_ID}-final`,
        ORDER_ID,
        new Date(DELIVERED_AT_MS - 60 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, 'in_progress', 3, $5::jsonb, $6::jsonb, $7, $8, $9)",
      [
        UNDELIVERED_ORDER_ID,
        ownerCustomerId,
        "draft-s05-t01-undelivered",
        quote.service,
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
        `${UNDELIVERED_ORDER_ID}-deposit`,
        UNDELIVERED_ORDER_ID,
        new Date(NOW_MS - 2 * 24 * 60 * 60_000).toISOString(),
      ],
    );

    const submitRevision = (
      actorId: number,
      orderId: string,
      content: string,
      updateId: number,
      extra: Record<string, unknown> = {},
    ) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          order_id: orderId,
          content,
          ...extra,
        },
        `${updateId}:submit-revision-request`,
      );

    const submitted = await submitRevision(
      OWNER_ACTOR,
      ORDER_ID,
      REVISION_TEXT,
      805_010,
      { submitted_at: "2001-01-01T00:00:00.000Z" },
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body.outcome).toBe("revision_request_submitted");
    const revision = submitted.body.revision_request as Record<string, any>;
    expect(revision).toBeDefined();
    expect(typeof revision.id).toBe("string");
    expect(revision.id.length).toBeGreaterThan(0);
    expect(revision.order_id).toBe(ORDER_ID);
    expect(revision.status).toBe("open");
    expect(revision.content).toBe(REVISION_TEXT);
    expect(revision.content_version).toBe(1);
    expect(revision.submitted_at).toBe(new Date(NOW_MS).toISOString());

    const preDelivery = await submitRevision(
      OWNER_ACTOR,
      UNDELIVERED_ORDER_ID,
      "Please change the abstract.",
      805_011,
    );
    expect(preDelivery.status).toBe(409);
    expect(preDelivery.body.outcome).toBe("order_not_delivered");

    const foreign = await submitRevision(
      OTHER_ACTOR,
      ORDER_ID,
      "Please change someone else's order.",
      805_012,
    );
    expect(foreign.status).toBe(404);
    expect(foreign.body.outcome).toBe("not_found");

    const blank = await submitRevision(
      OWNER_ACTOR,
      ORDER_ID,
      "   ",
      805_013,
    );
    expect(blank.status).toBe(422);
    expect(blank.body.outcome).toBe("invalid_request");

    const detail = await postPrivate("orders/history", {
      action: "read-order-detail",
      actor: { telegram_id: OWNER_ACTOR },
      chat: { id: OWNER_ACTOR, type: "private" },
      order_id: ORDER_ID,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.outcome).toBe("order_detail_read");
    const ownerRevisions = detail.body.order?.revision_requests as Array<
      Record<string, any>
    >;
    expect(ownerRevisions).toHaveLength(1);
    expect(ownerRevisions[0]).toMatchObject({
      id: revision.id,
      order_id: ORDER_ID,
      status: "open",
      content: REVISION_TEXT,
      content_version: 1,
      submitted_at: new Date(NOW_MS).toISOString(),
    });

    const foreignDetail = await postPrivate("orders/history", {
      action: "read-order-detail",
      actor: { telegram_id: OTHER_ACTOR },
      chat: { id: OTHER_ACTOR, type: "private" },
      order_id: ORDER_ID,
    });
    expect(foreignDetail.status).toBe(404);

    const managerDetail = await handleDashboardRequest(
      new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
        method: "GET",
        headers: { Cookie: fulfilmentCookie },
      }),
    );
    expect(managerDetail.status).toBe(200);
    const managerBody = (await managerDetail.json()) as Record<string, any>;
    expect(managerBody.outcome).toBe("order_detail_read");
    const managerRevisions = managerBody.order?.revision_requests as Array<
      Record<string, any>
    >;
    expect(managerRevisions).toHaveLength(1);
    expect(managerRevisions[0]).toMatchObject({
      id: revision.id,
      order_id: ORDER_ID,
      status: "open",
      content: REVISION_TEXT,
      content_version: 1,
      submitted_at: new Date(NOW_MS).toISOString(),
    });

    const unauthorizedManager = await handleDashboardRequest(
      new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
        method: "GET",
        headers: { Cookie: commerceCookie },
      }),
    );
    expect(unauthorizedManager.status).toBe(403);
  } finally {
    await database.close();
  }
}, 30_000);
