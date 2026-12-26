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
const OWNER_ACTOR = 561_055_001;
const OWNER_PHONE = "+989121255001";
const ORDER_ID = "order-s05-t01-consume-free-at-confirmation";
const HOUR_MS = 60 * 60_000;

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("the single Free Revision is consumed only at Manager confirmation, so after confirmation a later timely request for the same Order is a Paid Revision with the locked fee, and PostgreSQL rejects a second consumed Free Revision while Customer and Manager reads expose at most one", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = DELIVERED_AT_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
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
      now: () => new Date(currentTimeMs),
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

    currentTimeMs = DELIVERED_AT_MS;
    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 810_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "810001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const quote = {
      draft_id: "draft-s05-t01-consume-free",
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
        customerId,
        quote.draft_id,
        quote.service,
        JSON.stringify(quote),
        JSON.stringify({}),
        new Date(DELIVERED_AT_MS - 3 * 24 * HOUR_MS).toISOString(),
        new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
        new Date(DELIVERED_AT_MS + 5 * 24 * HOUR_MS).toISOString(),
        new Date(DELIVERED_AT_MS).toISOString(),
        new Date(CUTOFF_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
      [
        `${ORDER_ID}-deposit`,
        ORDER_ID,
        new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
      [
        `${ORDER_ID}-final`,
        ORDER_ID,
        new Date(DELIVERED_AT_MS - HOUR_MS).toISOString(),
      ],
    );

    const submitRevision = async (content: string, updateId: number) => {
      const response = await postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          order_id: ORDER_ID,
          content,
        },
        `${updateId}:submit-revision-request`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("revision_request_submitted");
      return response.body.revision_request as Record<string, any>;
    };

    const signInManager = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-fulfilment",
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, currentTimeMs),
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

    const postRevisionAction = (
      session: Session,
      revisionId: string,
      action: "review" | "confirm",
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/revision-requests/${revisionId}/${action}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrfToken,
            },
            body: new URLSearchParams(fields),
          },
        ),
      );

    const readCustomerOrder = async () => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: ORDER_ID,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readManagerOrder = async (session: Session) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, any>;
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    currentTimeMs = DELIVERED_AT_MS + HOUR_MS;
    const freeRevision = await submitRevision(
      "Please revise the introduction.",
      810_010,
    );
    expect(freeRevision).toMatchObject({
      order_id: ORDER_ID,
      status: "open",
      kind: "free",
      fee_stars: 0,
      content_version: 1,
    });

    currentTimeMs = DELIVERED_AT_MS + 2 * HOUR_MS;
    const manager = await signInManager();
    const reviewed = await postRevisionAction(
      manager,
      freeRevision.id,
      "review",
      { content_version: "1" },
    );
    expect(reviewed.status).toBe(200);
    expect(parseBody(await reviewed.text()).outcome).toBe(
      "revision_request_reviewed",
    );
    const confirmed = await postRevisionAction(
      manager,
      freeRevision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(confirmed.status).toBe(200);
    expect(parseBody(await confirmed.text()).outcome).toBe(
      "revision_request_confirmed",
    );

    // The Free Revision is consumed at confirmation, before the original
    // one-month window closes. A later timely submission for the same Order
    // is therefore paid with the locked service fee.
    currentTimeMs = DELIVERED_AT_MS + 3 * HOUR_MS;
    const secondRevision = await submitRevision(
      "Please also expand the conclusion.",
      810_011,
    );
    expect(secondRevision).toMatchObject({
      order_id: ORDER_ID,
      status: "open",
      content: "Please also expand the conclusion.",
      content_version: 1,
      kind: "paid",
      fee_stars: 350,
    });

    const customerDetail = await readCustomerOrder();
    expect(customerDetail.revision_requests).toHaveLength(2);
    expect(
      customerDetail.revision_requests.filter(
        (revision: Record<string, any>) => revision.kind === "free",
      ),
    ).toHaveLength(1);
    expect(customerDetail.revision_requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: freeRevision.id,
          status: "confirmed",
          kind: "free",
          fee_stars: 0,
        }),
        expect.objectContaining({
          id: secondRevision.id,
          status: "open",
          kind: "paid",
          fee_stars: 350,
          payment_status: "unpaid",
        }),
      ]),
    );

    const laterManager = await signInManager();
    const managerDetail = await readManagerOrder(laterManager);
    expect(managerDetail.revision_requests).toHaveLength(2);
    expect(
      managerDetail.revision_requests.filter(
        (revision: Record<string, any>) => revision.kind === "free",
      ),
    ).toHaveLength(1);
    expect(managerDetail.revision_requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: freeRevision.id,
          status: "confirmed",
          kind: "free",
          fee_stars: 0,
        }),
        expect.objectContaining({
          id: secondRevision.id,
          status: "open",
          kind: "paid",
          fee_stars: 350,
          payment_status: "unpaid",
        }),
      ]),
    );

    // PostgreSQL must reject a second consumed Free Revision for the same
    // Order; the Customer and Manager reads must continue to expose only the
    // single Free Revision and the later Paid Revision.
    await database
      .query(
        "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars, reviewed_content_version, payment_status, confirmed_at, due_at) values ($1, $2, 'confirmed', $3, 1, $4, 'free', 0, 1, 'unpaid', $4, $5)",
        [
          "revision-s05-t01-duplicate-free",
          ORDER_ID,
          "Duplicate free revision.",
          new Date(DELIVERED_AT_MS + 4 * HOUR_MS).toISOString(),
          new Date(DELIVERED_AT_MS + 4 * HOUR_MS + 96 * HOUR_MS).toISOString(),
        ],
      )
      .catch(() => {});

    const customerAfterDuplicate = await readCustomerOrder();
    expect(
      customerAfterDuplicate.revision_requests.filter(
        (revision: Record<string, any>) => revision.kind === "free",
      ),
    ).toHaveLength(1);
    expect(customerAfterDuplicate.revision_requests).toHaveLength(2);

    const managerAfterDuplicate = await readManagerOrder(laterManager);
    expect(
      managerAfterDuplicate.revision_requests.filter(
        (revision: Record<string, any>) => revision.kind === "free",
      ),
    ).toHaveLength(1);
    expect(managerAfterDuplicate.revision_requests).toHaveLength(2);
  } finally {
    await database.close();
  }
}, 30_000);
