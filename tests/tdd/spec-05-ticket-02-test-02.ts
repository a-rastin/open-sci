import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const BOT_TOKEN = "test-bot-token";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const SUBMIT_MS = CUTOFF_MS;
const EDIT_MS = Date.parse("2026-02-28T12:00:00.000Z");
const LATE_CHARGE_MS = Date.parse("2026-02-28T12:05:00.000Z");
const OWNER_ACTOR = 561_570_202;
const OWNER_PHONE = "+989121257202";
const ORDER_ID = "order-s05-t02-late-charge-compensation";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const EDITED_TEXT = "Please revise chapter three and remove the old appendix.";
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

test("a late verified charge for an attempt invalidated by a Revision Request edit is compensated through the shared rules against the owning Order, so the Customer and authorized Manager can read the pending refund while the revised request stays unpaid and unchanged", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = SUBMIT_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
      botToken: BOT_TOKEN,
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
          name: "manager-refunds",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["refund-decisions"],
        },
      ],
      database,
      now: () => new Date(currentTimeMs),
      botToken: BOT_TOKEN,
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
        update_id: 814_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "814001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const quote = {
      draft_id: "draft-s05-t02-late-charge-compensation",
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
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      ["grant-s05-t02-late-charge", customerId, new Date(SUBMIT_MS).toISOString()],
    );

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      return Number(response.body.wallet?.spendable_stars ?? NaN);
    };

    const readOrderStatus = async () => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: ORDER_ID,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body as Record<string, any>;
    };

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

    const postRevisionReview = (session: Session, revisionId: string) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/revision-requests/${revisionId}/review`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrfToken,
            },
            body: new URLSearchParams({ content_version: "1" }),
          },
        ),
      );

    const submitted = await postPrivate(
      "revision-requests",
      {
        update_id: 814_010,
        action: "submit-revision-request",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: ORDER_ID,
        content: REVISION_TEXT,
      },
      "814010:submit-revision-request",
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body.outcome).toBe("revision_request_submitted");
    const revision = submitted.body.revision_request as Record<string, any>;
    expect(revision).toMatchObject({
      order_id: ORDER_ID,
      status: "open",
      kind: "paid",
      fee_stars: 350,
      content_version: 1,
    });

    const fulfilmentManager = await signInManager("manager-fulfilment");
    const reviewed = await postRevisionReview(fulfilmentManager, revision.id);
    expect(reviewed.status).toBe(200);

    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: 814_020,
        action: "commit-checkout",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        revision_request_id: revision.id,
        version: 1,
        funding: "wallet",
        expected_split: { wallet_amount: 120, xtr_amount: 230 },
      },
      "814020:commit-checkout",
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    const oldInvoice = committed.body.invoice as Record<string, any>;
    expect(await readWallet()).toBe(0);

    currentTimeMs = EDIT_MS;

    const edited = await postPrivate(
      "revision-requests",
      {
        update_id: 814_030,
        action: "edit-revision-request",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        revision_request_id: revision.id,
        content_version: 1,
        content: EDITED_TEXT,
      },
      "814030:edit-revision-request",
    );
    expect(edited.status).toBe(200);
    expect(edited.body.outcome).toBe("revision_request_edited");
    expect(edited.body.revision_request).toMatchObject({
      id: revision.id,
      content: EDITED_TEXT,
      content_version: 2,
      payment_status: "unpaid",
    });
    expect(await readWallet()).toBe(120);

    // Telegram pre-checkout for the invalidated attempt is rejected.
    const stalePreCheckout = await postPrivate("customer-identity/pre-checkout-eligibility", {
      update_id: 814_031,
      action: "pre-checkout-eligibility",
      actor: { telegram_id: OWNER_ACTOR },
      chat: { id: OWNER_ACTOR, type: "private" },
      query_id: "pre-checkout-s05-t02-stale-attempt",
      attempt_id: oldInvoice.payload,
      currency: "XTR",
      total_amount: 230,
      member: true,
    });
    expect(stalePreCheckout.status).toBe(200);
    expect(stalePreCheckout.body.outcome).toBe("ineligible");

    currentTimeMs = LATE_CHARGE_MS;

    const lateCharge = await postPrivate(
      "payments/events",
      {
        update_id: 814_040,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: 230,
          invoice_payload: oldInvoice.payload,
          telegram_payment_charge_id: "charge-s05-t02-late-compensation",
          provider_payment_charge_id: "",
        },
      },
      "814040:successful_payment",
    );
    expect(lateCharge.status).toBe(200);
    expect(lateCharge.body.outcome).toBe("compensation_recorded");
    expect(await readWallet()).toBe(120);

    // The compensation belongs to the owning Order so the Customer and an
    // authorized Manager can see the pending refund through their reads.
    const statusAfterLateCharge = await readOrderStatus();
    expect(statusAfterLateCharge.refunds).toHaveLength(1);
    expect(statusAfterLateCharge.refunds[0]).toMatchObject({
      status: "requested",
    });

    const refundsManager = await signInManager("manager-refunds");
    const managerRefunds = await handleDashboardRequest(
      new Request(
        `https://shop.example/managers/refunds?orderId=${encodeURIComponent(ORDER_ID)}`,
        {
          method: "GET",
          headers: { Cookie: refundsManager.cookie },
        },
      ),
    );
    expect(managerRefunds.status).toBe(200);
    const refundsBody = parseBody(await managerRefunds.text());
    expect(refundsBody.outcome).toBe("refunds_read");
    expect(refundsBody.refund_requests).toHaveLength(1);
    expect(refundsBody.refund_requests[0]).toMatchObject({
      status: "requested",
      attempts: [
        expect.objectContaining({
          status: "pending",
        }),
      ],
    });

    const detailAfterLateCharge = await readCustomerOrder();
    expect(detailAfterLateCharge.revision_requests).toHaveLength(1);
    expect(detailAfterLateCharge.revision_requests[0]).toMatchObject({
      id: revision.id,
      content: EDITED_TEXT,
      content_version: 2,
      kind: "paid",
      fee_stars: 350,
      payment_status: "unpaid",
      confirmed_at: null,
      due_at: null,
    });
  } finally {
    await database.close();
  }
}, 30_000);
