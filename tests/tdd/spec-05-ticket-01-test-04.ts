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
const SUBMIT_MS = Date.parse("2026-03-01T09:00:00.000Z");
const OWNER_ACTOR = 561_053_001;
const OWNER_PHONE = "+989121253001";
const WALLET_ORDER_ID = "order-s05-t01-paid-settle-wallet";
const STARS_ORDER_ID = "order-s05-t01-paid-settle-stars";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";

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

test("a Paid Revision can be settled only after a Manager reviews the current content version, through a separate Paid Revision charge subject using Telegram Stars alone or maximum Wallet Credit plus a Stars remainder, and replaying settlement cannot settle twice", async () => {
  const database = new PGlite();

  try {
    const nowMs = SUBMIT_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(nowMs),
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
      now: () => new Date(nowMs),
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
        update_id: 808_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "808001:verify-contact",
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

    await seedDeliveredOrder(WALLET_ORDER_ID);
    await seedDeliveredOrder(STARS_ORDER_ID);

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

    const submitRevision = async (orderId: string, updateId: number) => {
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
      const revision = response.body.revision_request as Record<string, any>;
      expect(revision.kind).toBe("paid");
      expect(revision.fee_stars).toBe(350);
      return revision;
    };

    const signInManager = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, nowMs),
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

    const postReview = (
      session: Session,
      revisionId: string,
      fields: Record<string, string>,
    ) =>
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
            body: new URLSearchParams(fields),
          },
        ),
      );

    const proposeCheckout = (
      revisionId: string,
      version: number,
      funding: "xtr" | "wallet",
      updateId: number,
    ) =>
      postPrivate("payments/checkout", {
        update_id: updateId,
        action: "propose-checkout",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        revision_request_id: revisionId,
        version,
        funding,
      });

    const commitCheckout = (
      revisionId: string,
      version: number,
      funding: "xtr" | "wallet",
      expectedSplit: { wallet_amount: number; xtr_amount: number },
      updateId: number,
    ) =>
      postPrivate(
        "payments/checkout",
        {
          update_id: updateId,
          action: "commit-checkout",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          revision_request_id: revisionId,
          version,
          funding,
          expected_split: expectedSplit,
        },
        `${updateId}:commit-checkout`,
      );

    const ingestSuccessfulCharge = async (
      chargeId: string,
      payload: string,
      amount: number,
      updateId: number,
    ) => {
      const response = await postPrivate(
        "payments/events",
        {
          update_id: updateId,
          action: "ingest-payment-event",
          kind: "successful_payment",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          payment: {
            currency: "XTR",
            total_amount: amount,
            invoice_payload: payload,
            telegram_payment_charge_id: chargeId,
            provider_payment_charge_id: "",
          },
        },
        `${updateId}:successful_payment`,
      );
      expect(response.status).toBe(200);
      return response.body.outcome as string;
    };

    const fulfilmentManager = await signInManager("manager-fulfilment");
    const commerceManager = await signInManager("manager-commerce");

    // The Customer has 120 Stars of Wallet Credit; the 350-Star Paid Revision
    // fee should use all 120 from Wallet and 230 from Telegram Stars.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      ["grant-s05-t01-mixed", customerId, new Date(nowMs).toISOString()],
    );
    expect(await readWallet()).toBe(120);

    const walletRevision = await submitRevision(WALLET_ORDER_ID, 808_010);
    expect(walletRevision.content_version).toBe(1);

    // Settlement is not enabled before the Manager reviews the current
    // content version.
    const beforeReview = await proposeCheckout(
      walletRevision.id,
      1,
      "wallet",
      808_020,
    );
    expect(beforeReview.status).toBe(409);
    expect(beforeReview.body.outcome).toBe("review_required");
    expect(beforeReview.body.split).toBeUndefined();
    expect(beforeReview.body.invoice).toBeUndefined();
    expect(await readWallet()).toBe(120);

    // Review requires the fulfilment permission and the current content
    // version; a manager without it or a stale version cannot mark review.
    const unauthorisedReview = await postReview(
      commerceManager,
      walletRevision.id,
      { content_version: "1" },
    );
    expect(unauthorisedReview.status).toBe(403);

    const staleReview = await postReview(
      fulfilmentManager,
      walletRevision.id,
      { content_version: "2" },
    );
    expect(staleReview.status).toBe(409);

    const reviewed = await postReview(fulfilmentManager, walletRevision.id, {
      content_version: "1",
    });
    expect(reviewed.status).toBe(200);
    expect(parseBody(await reviewed.text()).outcome).toBe(
      "revision_request_reviewed",
    );

    const proposed = await proposeCheckout(
      walletRevision.id,
      1,
      "wallet",
      808_021,
    );
    expect(proposed.status).toBe(200);
    expect(proposed.body.outcome).toBe("checkout_proposed");
    expect(proposed.body.split).toMatchObject({
      revision_request_id: walletRevision.id,
      funding: "wallet",
      amount_due: 350,
      spendable_stars: 120,
      wallet_amount: 120,
      xtr_amount: 230,
    });
    expect(await readWallet()).toBe(120);

    const committed = await commitCheckout(
      walletRevision.id,
      1,
      "wallet",
      { wallet_amount: 120, xtr_amount: 230 },
      808_022,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    const mixedInvoice = committed.body.invoice as Record<string, any>;
    expect(mixedInvoice.currency).toBe("XTR");
    expect(mixedInvoice.provider_token).toBe("");
    expect(mixedInvoice.prices).toEqual([
      expect.objectContaining({ amount: 230 }),
    ]);
    expect(typeof mixedInvoice.payload).toBe("string");
    expect(mixedInvoice.payload.length).toBeGreaterThan(0);
    expect(await readWallet()).toBe(0);

    const mixedChargeId = "charge-s05-t01-mixed-paid-revision";
    expect(
      await ingestSuccessfulCharge(
        mixedChargeId,
        mixedInvoice.payload,
        230,
        808_023,
      ),
    ).toBe("settled");
    expect(
      await ingestSuccessfulCharge(
        mixedChargeId,
        mixedInvoice.payload,
        230,
        808_024,
      ),
    ).toBe("duplicate");
    expect(await readWallet()).toBe(0);

    const afterMixedSettlement = await readOrderDetail(WALLET_ORDER_ID);
    expect(afterMixedSettlement.installments).toHaveLength(2);
    expect(afterMixedSettlement.revision_requests).toHaveLength(1);
    expect(afterMixedSettlement.revision_requests[0]).toMatchObject({
      id: walletRevision.id,
      order_id: WALLET_ORDER_ID,
      status: "open",
      content: REVISION_TEXT,
      content_version: 1,
      kind: "paid",
      fee_stars: 350,
      payment_status: "settled",
    });

    const alreadySettled = await proposeCheckout(
      walletRevision.id,
      1,
      "xtr",
      808_025,
    );
    expect(alreadySettled.status).toBe(409);
    expect(alreadySettled.body.outcome).toBe("conflict");

    // Telegram Stars alone can settle another reviewed Paid Revision even when
    // Wallet Credit is available; the Wallet balance must remain untouched.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 30, $3)",
      ["grant-s05-t01-stars-only", customerId, new Date(nowMs).toISOString()],
    );
    expect(await readWallet()).toBe(30);

    const starsRevision = await submitRevision(STARS_ORDER_ID, 808_030);
    const starsReviewed = await postReview(
      fulfilmentManager,
      starsRevision.id,
      { content_version: "1" },
    );
    expect(starsReviewed.status).toBe(200);
    expect(parseBody(await starsReviewed.text()).outcome).toBe(
      "revision_request_reviewed",
    );

    const starsProposed = await proposeCheckout(
      starsRevision.id,
      1,
      "xtr",
      808_031,
    );
    expect(starsProposed.status).toBe(200);
    expect(starsProposed.body.outcome).toBe("checkout_proposed");
    expect(starsProposed.body.split).toMatchObject({
      revision_request_id: starsRevision.id,
      funding: "xtr",
      amount_due: 350,
      spendable_stars: 30,
      wallet_amount: 0,
      xtr_amount: 350,
    });
    expect(await readWallet()).toBe(30);

    const starsCommitted = await commitCheckout(
      starsRevision.id,
      1,
      "xtr",
      { wallet_amount: 0, xtr_amount: 350 },
      808_032,
    );
    expect(starsCommitted.status).toBe(200);
    expect(starsCommitted.body.outcome).toBe("invoice_issued");
    const starsInvoice = starsCommitted.body.invoice as Record<string, any>;
    expect(starsInvoice.currency).toBe("XTR");
    expect(starsInvoice.provider_token).toBe("");
    expect(starsInvoice.prices).toEqual([
      expect.objectContaining({ amount: 350 }),
    ]);
    expect(starsInvoice.payload).not.toBe(mixedInvoice.payload);
    expect(await readWallet()).toBe(30);

    const starsChargeId = "charge-s05-t01-stars-paid-revision";
    expect(
      await ingestSuccessfulCharge(
        starsChargeId,
        starsInvoice.payload,
        350,
        808_033,
      ),
    ).toBe("settled");
    expect(
      await ingestSuccessfulCharge(
        starsChargeId,
        starsInvoice.payload,
        350,
        808_034,
      ),
    ).toBe("duplicate");
    expect(await readWallet()).toBe(30);

    const afterStarsSettlement = await readOrderDetail(STARS_ORDER_ID);
    expect(afterStarsSettlement.installments).toHaveLength(2);
    expect(afterStarsSettlement.revision_requests).toHaveLength(1);
    expect(afterStarsSettlement.revision_requests[0]).toMatchObject({
      id: starsRevision.id,
      order_id: STARS_ORDER_ID,
      status: "open",
      content: REVISION_TEXT,
      content_version: 1,
      kind: "paid",
      fee_stars: 350,
      payment_status: "settled",
    });
  } finally {
    await database.close();
  }
}, 30_000);
