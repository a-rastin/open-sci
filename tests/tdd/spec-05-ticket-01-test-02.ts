import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const OWNER_ACTOR = 561_051_001;
const OWNER_PHONE = "+989121251001";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Revision Request submitted between first delivery and the month-end-clamped cutoff reserves the single Free Revision without a fee, while a request at the exact cutoff is paid with the service fee locked and shown at submission", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = DELIVERED_AT_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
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

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 806_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "806001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const seedDeliveredOrder = async (orderId: string, service: string) => {
      const quote = {
        draft_id: `draft-${orderId}`,
        draft_version: 1,
        service,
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
          service,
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

    const inclusiveOrderId = "order-s05-t01-inclusive-delivery";
    const clampedOrderId = "order-s05-t01-clamped-cutoff";
    const articleOrderId = "order-s05-t01-article-cutoff";
    const proposalOrderId = "order-s05-t01-proposal-cutoff";
    await seedDeliveredOrder(inclusiveOrderId, "article-writing");
    await seedDeliveredOrder(clampedOrderId, "article-writing");
    await seedDeliveredOrder(articleOrderId, "article-writing");
    await seedDeliveredOrder(proposalOrderId, "proposal-editing");

    const submitRevision = async (
      orderId: string,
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
          content: REVISION_TEXT,
        },
        `${updateId}:submit-revision-request`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("revision_request_submitted");
      return response.body.revision_request as Record<string, any>;
    };

    currentTimeMs = DELIVERED_AT_MS;
    const inclusive = await submitRevision(inclusiveOrderId, 806_010);
    expect(inclusive.submitted_at).toBe(new Date(DELIVERED_AT_MS).toISOString());
    expect(inclusive.kind).toBe("free");
    expect(inclusive.fee_stars).toBe(0);

    currentTimeMs = CUTOFF_MS - 1_000;
    const clamped = await submitRevision(clampedOrderId, 806_011);
    expect(clamped.submitted_at).toBe(
      new Date(CUTOFF_MS - 1_000).toISOString(),
    );
    expect(clamped.kind).toBe("free");
    expect(clamped.fee_stars).toBe(0);

    currentTimeMs = CUTOFF_MS;
    const articlePaid = await submitRevision(articleOrderId, 806_012);
    expect(articlePaid.submitted_at).toBe(new Date(CUTOFF_MS).toISOString());
    expect(articlePaid.kind).toBe("paid");
    expect(articlePaid.fee_stars).toBe(350);

    const proposalPaid = await submitRevision(proposalOrderId, 806_013);
    expect(proposalPaid.kind).toBe("paid");
    expect(proposalPaid.fee_stars).toBe(100);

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

    const clampedDetail = await readOrderDetail(clampedOrderId);
    expect(clampedDetail.revision_requests).toHaveLength(1);
    expect(clampedDetail.revision_requests[0]).toMatchObject({
      id: clamped.id,
      kind: "free",
      fee_stars: 0,
    });

    const articleDetail = await readOrderDetail(articleOrderId);
    expect(articleDetail.revision_requests).toHaveLength(1);
    expect(articleDetail.revision_requests[0]).toMatchObject({
      id: articlePaid.id,
      kind: "paid",
      fee_stars: 350,
    });
  } finally {
    await database.close();
  }
}, 30_000);
