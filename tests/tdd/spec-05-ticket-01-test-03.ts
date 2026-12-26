import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const NOW_MS = Date.parse("2026-02-02T08:30:00.000Z");
const OWNER_ACTOR = 561_052_001;
const OWNER_PHONE = "+989121252001";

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

test("an Order allows at most one open Revision Request, so a second or concurrent submission is rejected as a conflict without consuming the single Free Revision, and both Customer and Manager reads show the one reserved free request", async () => {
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

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 807_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "807001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const seedDeliveredOrder = async (orderId: string) => {
      const quote = {
        draft_id: `draft-${orderId}`,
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
          orderId,
          customerId,
          quote.draft_id,
          quote.service,
          JSON.stringify(quote),
          JSON.stringify({}),
          new Date(DELIVERED_AT_MS - 3 * 24 * 60 * 60_000).toISOString(),
          new Date(DELIVERED_AT_MS - 2 * 24 * 60 * 60_000).toISOString(),
          new Date(DELIVERED_AT_MS + 5 * 24 * 60 * 60_000).toISOString(),
          new Date(DELIVERED_AT_MS).toISOString(),
          new Date(CUTOFF_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
        [
          `${orderId}-deposit`,
          orderId,
          new Date(DELIVERED_AT_MS - 2 * 24 * 60 * 60_000).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
        [
          `${orderId}-final`,
          orderId,
          new Date(DELIVERED_AT_MS - 60 * 60_000).toISOString(),
        ],
      );
    };

    const sequentialOrderId = "order-s05-t01-one-open-sequential";
    const raceOrderId = "order-s05-t01-one-open-race";
    await seedDeliveredOrder(sequentialOrderId);
    await seedDeliveredOrder(raceOrderId);

    const submitRevision = (orderId: string, content: string, updateId: number) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          order_id: orderId,
          content,
        },
        `${updateId}:submit-revision-request`,
      );

    const signInManager = async () => {
      const response = await handleDashboardRequest(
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
      expect(response.status).toBe(204);
      const cookies = response.headers
        .getSetCookie()
        .map((cookie) => cookie.replace(/;[sS]*$/, ""));
      const sessionCookie =
        cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
      expect(sessionCookie).not.toBe("");
      return sessionCookie;
    };

    const fulfilmentCookie = await signInManager();

    const readOrderDetail = async (orderId: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readManagerOrderDetail = async (orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}`, {
          method: "GET",
          headers: { Cookie: fulfilmentCookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, any>;
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const first = await submitRevision(
      sequentialOrderId,
      "Please revise the first chapter.",
      807_010,
    );
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("revision_request_submitted");
    const firstRevision = first.body.revision_request as Record<string, any>;
    expect(firstRevision.kind).toBe("free");
    expect(firstRevision.fee_stars).toBe(0);

    const second = await submitRevision(
      sequentialOrderId,
      "Please rewrite the second chapter instead.",
      807_011,
    );
    expect(second.status).toBe(409);
    expect(second.body.outcome).toBe("conflict");
    expect(second.body.revision_request).toBeUndefined();

    const sequentialDetail = await readOrderDetail(sequentialOrderId);
    expect(sequentialDetail.revision_requests).toHaveLength(1);
    expect(sequentialDetail.revision_requests[0]).toMatchObject({
      id: firstRevision.id,
      order_id: sequentialOrderId,
      status: "open",
      content: "Please revise the first chapter.",
      content_version: 1,
      kind: "free",
      fee_stars: 0,
    });

    const sequentialManagerDetail =
      await readManagerOrderDetail(sequentialOrderId);
    expect(sequentialManagerDetail.revision_requests).toHaveLength(1);
    expect(sequentialManagerDetail.revision_requests[0]).toMatchObject({
      id: firstRevision.id,
      order_id: sequentialOrderId,
      status: "open",
      content: "Please revise the first chapter.",
      content_version: 1,
      kind: "free",
      fee_stars: 0,
    });

    const race = await Promise.all([
      submitRevision(raceOrderId, "Concurrent summary revision.", 807_020),
      submitRevision(raceOrderId, "Concurrent findings revision.", 807_021),
    ]);
    expect(race.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = race.find((response) => response.status === 200);
    const loser = race.find((response) => response.status === 409);
    expect(winner?.body.outcome).toBe("revision_request_submitted");
    expect(loser?.body.outcome).toBe("conflict");
    expect(loser?.body.revision_request).toBeUndefined();
    const winnerRevision = winner?.body.revision_request as Record<string, any>;
    expect(winnerRevision.kind).toBe("free");
    expect(winnerRevision.fee_stars).toBe(0);

    const raceDetail = await readOrderDetail(raceOrderId);
    expect(raceDetail.revision_requests).toHaveLength(1);
    expect(raceDetail.revision_requests[0]).toMatchObject({
      id: winnerRevision.id,
      order_id: raceOrderId,
      status: "open",
      content: winnerRevision.content,
      content_version: 1,
      kind: "free",
      fee_stars: 0,
    });

    const raceManagerDetail = await readManagerOrderDetail(raceOrderId);
    expect(raceManagerDetail.revision_requests).toHaveLength(1);
    expect(raceManagerDetail.revision_requests[0]).toMatchObject({
      id: winnerRevision.id,
      order_id: raceOrderId,
      status: "open",
      content: winnerRevision.content,
      content_version: 1,
      kind: "free",
      fee_stars: 0,
    });
  } finally {
    await database.close();
  }
}, 30_000);
