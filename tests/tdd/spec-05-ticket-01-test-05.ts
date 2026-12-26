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
const OWNER_ACTOR = 561_054_001;
const OWNER_PHONE = "+989121254001";
const FREE_ORDER_ID = "order-s05-t01-confirm-timely-free";
const PAID_ORDER_ID = "order-s05-t01-confirm-paid-guard";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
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

test("a Manager confirms a Revision Request only after current-version review and, for a Paid Revision, successful settlement, keeps a timely Free Revision free even after the cutoff, and surfaces status, confirmed_at and the due_at of confirmation plus 96 hours on Customer and Manager reads", async () => {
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
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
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
        update_id: 809_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "809001:verify-contact",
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

    await seedDeliveredOrder(FREE_ORDER_ID);
    await seedDeliveredOrder(PAID_ORDER_ID);

    const submitRevision = async (
      orderId: string,
      content: string,
      updateId: number,
    ) => {
      const response = await postPrivate(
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
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("revision_request_submitted");
      return response.body.revision_request as Record<string, any>;
    };

    const signInManager = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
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

    const readCustomerOrder = async (orderId: string) => {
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

    const readManagerOrder = async (session: Session, orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, any>;
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars ?? NaN);
    };

    // A timely Free Revision submitted before the cutoff stays free even
    // though review and confirmation happen after the cutoff.
    currentTimeMs = CUTOFF_MS - 11 * HOUR_MS;
    const freeRevision = await submitRevision(
      FREE_ORDER_ID,
      REVISION_TEXT,
      809_010,
    );
    expect(freeRevision.kind).toBe("free");
    expect(freeRevision.fee_stars).toBe(0);

    currentTimeMs = Date.parse("2026-03-02T12:34:56.000Z");
    const freeFulfilment = await signInManager("manager-fulfilment");
    const freeCommerce = await signInManager("manager-commerce");

    const unreviewedConfirm = await postRevisionAction(
      freeFulfilment,
      freeRevision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(unreviewedConfirm.status).toBe(409);
    expect(parseBody(await unreviewedConfirm.text()).outcome).toBe(
      "review_required",
    );

    const unauthorisedConfirm = await postRevisionAction(
      freeCommerce,
      freeRevision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(unauthorisedConfirm.status).toBe(403);

    const freeReviewed = await postRevisionAction(
      freeFulfilment,
      freeRevision.id,
      "review",
      { content_version: "1" },
    );
    expect(freeReviewed.status).toBe(200);
    expect(parseBody(await freeReviewed.text()).outcome).toBe(
      "revision_request_reviewed",
    );

    const staleConfirm = await postRevisionAction(
      freeFulfilment,
      freeRevision.id,
      "confirm",
      { content_version: "2" },
    );
    expect(staleConfirm.status).toBe(409);

    const freeConfirmedAtMs = currentTimeMs;
    const freeConfirmed = await postRevisionAction(
      freeFulfilment,
      freeRevision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(freeConfirmed.status).toBe(200);
    expect(parseBody(await freeConfirmed.text()).outcome).toBe(
      "revision_request_confirmed",
    );
    const freeDueAt = new Date(freeConfirmedAtMs + 4 * 24 * HOUR_MS).toISOString();

    const freeCustomerDetail = await readCustomerOrder(FREE_ORDER_ID);
    expect(freeCustomerDetail.revision_requests).toHaveLength(1);
    expect(freeCustomerDetail.revision_requests[0]).toMatchObject({
      id: freeRevision.id,
      order_id: FREE_ORDER_ID,
      status: "confirmed",
      content: REVISION_TEXT,
      content_version: 1,
      kind: "free",
      fee_stars: 0,
      confirmed_at: new Date(freeConfirmedAtMs).toISOString(),
      due_at: freeDueAt,
    });

    const freeManagerDetail = await readManagerOrder(
      freeFulfilment,
      FREE_ORDER_ID,
    );
    expect(freeManagerDetail.revision_requests).toHaveLength(1);
    expect(freeManagerDetail.revision_requests[0]).toMatchObject({
      id: freeRevision.id,
      order_id: FREE_ORDER_ID,
      status: "confirmed",
      content: REVISION_TEXT,
      content_version: 1,
      kind: "free",
      fee_stars: 0,
      confirmed_at: new Date(freeConfirmedAtMs).toISOString(),
      due_at: freeDueAt,
    });

    // A Paid Revision submitted at the cutoff requires both current-version
    // review and successful settlement before confirmation.
    currentTimeMs = CUTOFF_MS;
    const paidRevision = await submitRevision(
      PAID_ORDER_ID,
      "Please expand the literature review.",
      809_020,
    );
    expect(paidRevision.kind).toBe("paid");
    expect(paidRevision.fee_stars).toBe(350);

    currentTimeMs = Date.parse("2026-03-02T14:05:00.000Z");
    const paidFulfilment = await signInManager("manager-fulfilment");

    const paidUnreviewed = await postRevisionAction(
      paidFulfilment,
      paidRevision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(paidUnreviewed.status).toBe(409);
    expect(parseBody(await paidUnreviewed.text()).outcome).toBe(
      "review_required",
    );

    const paidReviewed = await postRevisionAction(
      paidFulfilment,
      paidRevision.id,
      "review",
      { content_version: "1" },
    );
    expect(paidReviewed.status).toBe(200);

    const paidUnsettled = await postRevisionAction(
      paidFulfilment,
      paidRevision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(paidUnsettled.status).toBe(409);
    expect(parseBody(await paidUnsettled.text()).outcome).toBe(
      "payment_required",
    );
    const stillOpen = await readCustomerOrder(PAID_ORDER_ID);
    expect(stillOpen.revision_requests[0]).toMatchObject({
      id: paidRevision.id,
      status: "open",
      payment_status: "unpaid",
    });
    expect(stillOpen.revision_requests[0].due_at ?? null).toBeNull();

    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 350, $3)",
      [
        "grant-s05-t01-confirm-paid",
        customerId,
        new Date(currentTimeMs).toISOString(),
      ],
    );
    expect(await readWallet()).toBe(350);

    const proposed = await postPrivate("payments/checkout", {
      update_id: 809_021,
      action: "propose-checkout",
      actor: { telegram_id: OWNER_ACTOR },
      chat: { id: OWNER_ACTOR, type: "private" },
      revision_request_id: paidRevision.id,
      version: 1,
      funding: "wallet",
    });
    expect(proposed.status).toBe(200);
    expect(proposed.body.outcome).toBe("checkout_proposed");
    expect(proposed.body.split).toMatchObject({
      revision_request_id: paidRevision.id,
      wallet_amount: 350,
      xtr_amount: 0,
    });

    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: 809_022,
        action: "commit-checkout",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        revision_request_id: paidRevision.id,
        version: 1,
        funding: "wallet",
        expected_split: { wallet_amount: 350, xtr_amount: 0 },
      },
      "809022:commit-checkout",
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("checkout_committed");
    expect(await readWallet()).toBe(0);

    currentTimeMs = Date.parse("2026-03-02T14:15:00.000Z");
    const paidConfirmedAtMs = currentTimeMs;
    const paidConfirmed = await postRevisionAction(
      paidFulfilment,
      paidRevision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(paidConfirmed.status).toBe(200);
    expect(parseBody(await paidConfirmed.text()).outcome).toBe(
      "revision_request_confirmed",
    );
    const paidDueAt = new Date(
      paidConfirmedAtMs + 4 * 24 * HOUR_MS,
    ).toISOString();

    const paidCustomerDetail = await readCustomerOrder(PAID_ORDER_ID);
    expect(paidCustomerDetail.revision_requests).toHaveLength(1);
    expect(paidCustomerDetail.revision_requests[0]).toMatchObject({
      id: paidRevision.id,
      order_id: PAID_ORDER_ID,
      status: "confirmed",
      content: "Please expand the literature review.",
      content_version: 1,
      kind: "paid",
      fee_stars: 350,
      payment_status: "settled",
      confirmed_at: new Date(paidConfirmedAtMs).toISOString(),
      due_at: paidDueAt,
    });

    const paidManagerDetail = await readManagerOrder(
      paidFulfilment,
      PAID_ORDER_ID,
    );
    expect(paidManagerDetail.revision_requests).toHaveLength(1);
    expect(paidManagerDetail.revision_requests[0]).toMatchObject({
      id: paidRevision.id,
      order_id: PAID_ORDER_ID,
      status: "confirmed",
      content: "Please expand the literature review.",
      content_version: 1,
      kind: "paid",
      fee_stars: 350,
      payment_status: "settled",
      confirmed_at: new Date(paidConfirmedAtMs).toISOString(),
      due_at: paidDueAt,
    });
  } finally {
    await database.close();
  }
}, 30_000);
