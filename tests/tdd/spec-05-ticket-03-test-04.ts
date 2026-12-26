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
const SUBMIT_MS = Date.parse("2026-03-01T09:00:00.000Z");
const REVIEW_MS = Date.parse("2026-03-01T09:10:00.000Z");
const COMMIT_MS = Date.parse("2026-03-01T09:20:00.000Z");
const SETTLE_MS = Date.parse("2026-03-01T09:25:00.000Z");
const WITHDRAW_MS = Date.parse("2026-03-01T09:30:00.000Z");
const DECLINE_MS = Date.parse("2026-03-01T09:40:00.000Z");
const WITHDRAW_ACTOR = 561_570_401;
const WITHDRAW_PHONE = "+989121257401";
const DECLINE_ACTOR = 561_570_402;
const DECLINE_PHONE = "+989121257402";
const WITHDRAW_ORDER_ID = "order-s05-t03-withdraw-settled-refund";
const DECLINE_ORDER_ID = "order-s05-t03-decline-settled-refund";
const WITHDRAW_CHARGE_ID = "tg-charge-s05-t03-withdraw-settled-xtr";
const DECLINE_CHARGE_ID = "tg-charge-s05-t03-decline-settled-xtr";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const DECLINE_REASON = "The requested changes are outside the revision scope.";
const WALLET_PORTION = 200;
const XTR_PORTION = 150;
const HOUR_MS = 60 * 60_000;

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

type GrantTotalRow = {
  source: string;
  total: number;
  entries: number;
};

type RefundRequestRow = {
  id: string;
  status: string;
  order_id: string;
};

type RefundAttemptRow = {
  id: string;
  refund_request_id: string;
  telegram_charge_id: string;
  payer_telegram_id: number | string;
  amount: number | string;
  status: string;
  evidence: unknown;
};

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

test("closing a settled Paid Revision Request before confirmation by Customer withdrawal or authorized Manager decline arranges a full source-preserving refund that restores Wallet Credit to its original funding categories and refunds the mixed XTR portion to the original payer, keeps refund status distinct from closure, and replaying closure cannot duplicate refunds", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = SUBMIT_MS;
    const telegramCalls: TelegramCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const method = new URL(request.url).pathname.split("/").pop() ?? "";
        const rawBody = await request.clone().text();
        const body = rawBody
          ? (JSON.parse(rawBody) as Record<string, unknown>)
          : {};
        telegramCalls.push({ method, body });
        if (method === "refundStarPayment") {
          return Response.json({ ok: true, result: true });
        }
        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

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

    const verifyCustomer = async (
      actor: number,
      phone: string,
      updateId: number,
    ) => {
      const verified = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          contact: { user_id: actor, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(verified.status).toBe(200);
      expect(verified.body.outcome).toBe("customer_active");
      const customerId = String(verified.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const seedDeliveredOrder = async (orderId: string, customerId: string) => {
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
          `${orderId}-deposit`,
          orderId,
          new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
        [
          `${orderId}-final`,
          orderId,
          new Date(DELIVERED_AT_MS - HOUR_MS).toISOString(),
        ],
      );
    };

    const withdrawCustomerId = await verifyCustomer(
      WITHDRAW_ACTOR,
      WITHDRAW_PHONE,
      821_001,
    );
    const declineCustomerId = await verifyCustomer(
      DECLINE_ACTOR,
      DECLINE_PHONE,
      821_002,
    );
    await seedDeliveredOrder(WITHDRAW_ORDER_ID, withdrawCustomerId);
    await seedDeliveredOrder(DECLINE_ORDER_ID, declineCustomerId);

    const withdrawGiftGrantId = "grant-s05-t03-withdraw-settled-gift";
    const withdrawTopUpGrantId = "grant-s05-t03-withdraw-settled-topup";
    const declineReferralGrantId = "grant-s05-t03-decline-settled-referral";
    const declineTopUpGrantId = "grant-s05-t03-decline-settled-topup";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      [
        withdrawGiftGrantId,
        withdrawCustomerId,
        new Date(SUBMIT_MS - 3_000).toISOString(),
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 80, $3)",
      [
        withdrawTopUpGrantId,
        withdrawCustomerId,
        new Date(SUBMIT_MS - 2_000).toISOString(),
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', 80, $3)",
      [
        declineReferralGrantId,
        declineCustomerId,
        new Date(SUBMIT_MS - 3_000).toISOString(),
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 120, $3)",
      [
        declineTopUpGrantId,
        declineCustomerId,
        new Date(SUBMIT_MS - 2_000).toISOString(),
      ],
    );

    const readWallet = async (actor: number) => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars ?? NaN);
    };

    const readCustomerOrderDetail = async (actor: number, orderId: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readCustomerOrderStatus = async (actor: number, orderId: string) => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body as Record<string, any>;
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
      action: "review" | "decline",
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

    const readManagerRefunds = async (session: Session, orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/refunds?orderId=${encodeURIComponent(orderId)}`,
          {
            method: "GET",
            headers: { Cookie: session.cookie },
          },
        ),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      expect(body.outcome).toBe("refunds_read");
      return body as Record<string, any>;
    };

    const submitRevision = async (
      actor: number,
      orderId: string,
      updateId: number,
    ) => {
      const response = await postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          order_id: orderId,
          content: REVISION_TEXT,
        },
        `${updateId}:submit-revision-request`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("revision_request_submitted");
      const revision = response.body.revision_request as Record<string, any>;
      expect(revision).toMatchObject({
        order_id: orderId,
        status: "open",
        kind: "paid",
        fee_stars: 350,
      });
      return revision;
    };

    const commitMixedCheckout = async (
      actor: number,
      revisionId: string,
      updateId: number,
    ) => {
      const response = await postPrivate(
        "payments/checkout",
        {
          update_id: updateId,
          action: "commit-checkout",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          revision_request_id: revisionId,
          version: 1,
          funding: "wallet",
          expected_split: {
            wallet_amount: WALLET_PORTION,
            xtr_amount: XTR_PORTION,
          },
        },
        `${updateId}:commit-checkout`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("invoice_issued");
      const invoice = response.body.invoice as Record<string, any>;
      expect(invoice.prices).toEqual([
        expect.objectContaining({ amount: XTR_PORTION }),
      ]);
      return invoice;
    };

    const ingestSuccessfulCharge = async (
      actor: number,
      chargeId: string,
      payload: string,
      updateId: number,
    ) => {
      const response = await postPrivate(
        "payments/events",
        {
          update_id: updateId,
          action: "ingest-payment-event",
          kind: "successful_payment",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          payment: {
            currency: "XTR",
            total_amount: XTR_PORTION,
            invoice_payload: payload,
            telegram_payment_charge_id: chargeId,
            provider_payment_charge_id: "",
          },
        },
        `${updateId}:successful_payment`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("settled");
    };

    const withdrawRevision = (
      actor: number,
      revisionId: string,
      updateId: number,
    ) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "withdraw-revision-request",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          revision_request_id: revisionId,
        },
        `${updateId}:withdraw-revision-request`,
      );

    const spendsForOrder = async (orderId: string) =>
      (
        await database.query<{
          grant_id: string;
          source: string;
          amount: number | string;
        }>(
          "select ws.grant_id, wg.source, ws.amount from wallet_spends ws join wallet_grants wg on wg.id = ws.grant_id where ws.order_id = $1 order by wg.source, ws.grant_id",
          [orderId],
        )
      ).rows.map((row) => ({
        grant_id: row.grant_id,
        source: row.source,
        amount: Number(row.amount),
      }));

    const grantTotals = async (customerId: string): Promise<GrantTotalRow[]> =>
      (
        await database.query<{
          source: string;
          total: number | string;
          entries: number | string;
        }>(
          "select source, sum(amount)::int as total, count(*)::int as entries from wallet_grants where customer_id = $1 group by source order by source",
          [customerId],
        )
      ).rows.map((row) => ({
        source: row.source,
        total: Number(row.total),
        entries: Number(row.entries),
      }));

    const refundAllocationsForOrder = async (orderId: string) =>
      (
        await database.query<{
          spend_id: string;
          spend_source: string;
          spend_amount: number | string;
          refunded_amount: number | string;
          sources_preserved: boolean | null;
          allocation_rows: number | string;
        }>(
          `select ws.id as spend_id, wg.source as spend_source,
                  ws.amount as spend_amount,
                  coalesce(sum(wra.amount), 0)::int as refunded_amount,
                  bool_and(wg_refund.source = wg.source) as sources_preserved,
                  count(wra.id)::int as allocation_rows
           from wallet_spends ws
           join wallet_grants wg on wg.id = ws.grant_id
           left join wallet_refund_allocations wra on wra.spend_id = ws.id
           left join wallet_grants wg_refund on wg_refund.id = wra.grant_id
           where ws.order_id = $1
           group by ws.id, ws.grant_id, wg.source, ws.amount
           order by wg.source, ws.grant_id`,
          [orderId],
        )
      ).rows.map((row) => ({
        spend_id: row.spend_id,
        spend_source: row.spend_source,
        spend_amount: Number(row.spend_amount),
        refunded_amount: Number(row.refunded_amount),
        sources_preserved: row.sources_preserved,
        allocation_rows: Number(row.allocation_rows),
      }));

    const refundRequestsForOrder = async (orderId: string) =>
      (
        await database.query<RefundRequestRow>(
          "select id, status, order_id from refund_requests where order_id = $1 order by created_at, id",
          [orderId],
        )
      ).rows;

    const refundAttemptsForOrder = async (orderId: string) =>
      (
        await database.query<RefundAttemptRow>(
          `select ra.id, ra.refund_request_id, ra.telegram_charge_id,
                  ra.payer_telegram_id, ra.amount, ra.status, ra.evidence
           from refund_attempts ra
           join refund_requests rr on rr.id = ra.refund_request_id
           where rr.order_id = $1
           order by ra.created_at, ra.id`,
          [orderId],
        )
      ).rows;

    const refundCountsForOrder = async (orderId: string) => {
      const row = (
        await database.query<{
          requests: number | string;
          attempts: number | string;
          allocations: number | string;
        }>(
          `select
             (select count(*)::int from refund_requests where order_id = $1) as requests,
             (select count(*)::int from refund_attempts ra join refund_requests rr on rr.id = ra.refund_request_id where rr.order_id = $1) as attempts,
             (select count(*)::int from wallet_refund_allocations where order_id = $1) as allocations`,
          [orderId],
        )
      ).rows[0];
      return {
        requests: Number(row?.requests ?? 0),
        attempts: Number(row?.attempts ?? 0),
        allocations: Number(row?.allocations ?? 0),
      };
    };

    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");

    expect(await readWallet(WITHDRAW_ACTOR)).toBe(WALLET_PORTION);
    expect(await readWallet(DECLINE_ACTOR)).toBe(WALLET_PORTION);

    currentTimeMs = SUBMIT_MS;
    const withdrawalRevision = await submitRevision(
      WITHDRAW_ACTOR,
      WITHDRAW_ORDER_ID,
      821_010,
    );
    const declineRevision = await submitRevision(
      DECLINE_ACTOR,
      DECLINE_ORDER_ID,
      821_011,
    );

    currentTimeMs = REVIEW_MS;
    const fulfilment = await signInManager("manager-fulfilment");
    for (const revisionId of [withdrawalRevision.id, declineRevision.id]) {
      const reviewed = await postRevisionAction(
        fulfilment,
        revisionId,
        "review",
        { content_version: "1" },
      );
      expect(reviewed.status).toBe(200);
      expect(parseBody(await reviewed.text()).outcome).toBe(
        "revision_request_reviewed",
      );
    }

    currentTimeMs = COMMIT_MS;
    const withdrawalInvoice = await commitMixedCheckout(
      WITHDRAW_ACTOR,
      withdrawalRevision.id,
      821_020,
    );
    const declineInvoice = await commitMixedCheckout(
      DECLINE_ACTOR,
      declineRevision.id,
      821_021,
    );
    expect(await readWallet(WITHDRAW_ACTOR)).toBe(0);
    expect(await readWallet(DECLINE_ACTOR)).toBe(0);

    currentTimeMs = SETTLE_MS;
    await ingestSuccessfulCharge(
      WITHDRAW_ACTOR,
      WITHDRAW_CHARGE_ID,
      withdrawalInvoice.payload,
      821_030,
    );
    await ingestSuccessfulCharge(
      DECLINE_ACTOR,
      DECLINE_CHARGE_ID,
      declineInvoice.payload,
      821_031,
    );
    expect(await readWallet(WITHDRAW_ACTOR)).toBe(0);
    expect(await readWallet(DECLINE_ACTOR)).toBe(0);

    const withdrawSpendsBefore = await spendsForOrder(WITHDRAW_ORDER_ID);
    expect(withdrawSpendsBefore).toEqual([
      {
        grant_id: withdrawGiftGrantId,
        source: "gift_code",
        amount: 120,
      },
      { grant_id: withdrawTopUpGrantId, source: "top_up", amount: 80 },
    ]);
    const declineSpendsBefore = await spendsForOrder(DECLINE_ORDER_ID);
    expect(declineSpendsBefore).toEqual([
      {
        grant_id: declineReferralGrantId,
        source: "referral_reward",
        amount: 80,
      },
      { grant_id: declineTopUpGrantId, source: "top_up", amount: 120 },
    ]);

    // Customer withdrawal closes the settled Paid Revision Request before
    // confirmation and arranges its full source-preserving refund.
    currentTimeMs = WITHDRAW_MS;
    const callsBeforeWithdraw = refundCalls().length;
    const withdrawn = await withdrawRevision(
      WITHDRAW_ACTOR,
      withdrawalRevision.id,
      821_040,
    );
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.outcome).toBe("revision_request_withdrawn");
    expect(withdrawn.body.revision_request).toMatchObject({
      id: withdrawalRevision.id,
      order_id: WITHDRAW_ORDER_ID,
      status: "withdrawn",
      kind: "paid",
      fee_stars: 350,
      confirmed_at: null,
      due_at: null,
    });

    const withdrawRefundCalls = refundCalls().slice(callsBeforeWithdraw);
    expect(withdrawRefundCalls).toHaveLength(1);
    expect(withdrawRefundCalls[0]?.body).toMatchObject({
      user_id: WITHDRAW_ACTOR,
      telegram_payment_charge_id: WITHDRAW_CHARGE_ID,
    });

    const withdrawRequests = await refundRequestsForOrder(WITHDRAW_ORDER_ID);
    expect(withdrawRequests.length).toBeGreaterThan(0);
    expect(withdrawRequests.every((row) => row.status === "confirmed")).toBe(
      true,
    );
    const withdrawAttempts = await refundAttemptsForOrder(WITHDRAW_ORDER_ID);
    expect(withdrawAttempts).toHaveLength(1);
    expect(withdrawAttempts[0]).toMatchObject({
      telegram_charge_id: WITHDRAW_CHARGE_ID,
      status: "confirmed",
    });
    expect(Number(withdrawAttempts[0]?.payer_telegram_id)).toBe(WITHDRAW_ACTOR);
    expect(Number(withdrawAttempts[0]?.amount)).toBe(XTR_PORTION);
    expect(withdrawAttempts[0]?.evidence).not.toBeNull();
    expect(withdrawAttempts[0]?.evidence).not.toBeUndefined();

    const withdrawAllocations = await refundAllocationsForOrder(
      WITHDRAW_ORDER_ID,
    );
    expect(withdrawAllocations).toHaveLength(withdrawSpendsBefore.length);
    expect(
      withdrawAllocations.reduce(
        (sum, row) => sum + row.refunded_amount,
        0,
      ),
    ).toBe(WALLET_PORTION);
    for (const row of withdrawAllocations) {
      expect(row.refunded_amount).toBe(row.spend_amount);
      expect(row.sources_preserved).toBe(true);
      expect(row.allocation_rows).toBeGreaterThan(0);
    }
    expect(await spendsForOrder(WITHDRAW_ORDER_ID)).toEqual(
      withdrawSpendsBefore,
    );
    expect(await readWallet(WITHDRAW_ACTOR)).toBe(WALLET_PORTION);
    expect(await grantTotals(withdrawCustomerId)).toEqual([
      { source: "gift_code", total: 240, entries: 2 },
      { source: "top_up", total: 160, entries: 2 },
    ]);

    const withdrawDetail = await readCustomerOrderDetail(
      WITHDRAW_ACTOR,
      WITHDRAW_ORDER_ID,
    );
    expect(withdrawDetail.status).toBe("delivered");
    expect(withdrawDetail.revision_requests).toHaveLength(1);
    expect(withdrawDetail.revision_requests[0]).toMatchObject({
      id: withdrawalRevision.id,
      status: "withdrawn",
      kind: "paid",
      fee_stars: 350,
      confirmed_at: null,
      due_at: null,
    });
    const withdrawStatus = await readCustomerOrderStatus(
      WITHDRAW_ACTOR,
      WITHDRAW_ORDER_ID,
    );
    expect(withdrawStatus.order).toMatchObject({
      id: WITHDRAW_ORDER_ID,
      status: "delivered",
    });
    expect(withdrawStatus.refunds).toHaveLength(withdrawRequests.length);
    expect(
      withdrawStatus.refunds.every(
        (refund: { status: string }) => refund.status === "confirmed",
      ),
    ).toBe(true);

    const refundsManager = await signInManager("manager-refunds");
    const withdrawManagerRefunds = await readManagerRefunds(
      refundsManager,
      WITHDRAW_ORDER_ID,
    );
    expect(withdrawManagerRefunds.order).toMatchObject({
      id: WITHDRAW_ORDER_ID,
      status: "delivered",
    });
    expect(withdrawManagerRefunds.refund_requests).toHaveLength(
      withdrawRequests.length,
    );
    expect(
      withdrawManagerRefunds.refund_requests.every(
        (request: Record<string, any>) => request.status === "confirmed",
      ),
    ).toBe(true);

    // Replaying withdrawal on the already closed request cannot reopen it or
    // produce another refund, Wallet credit, allocation, or Telegram call.
    const withdrawCountsBeforeReplay = await refundCountsForOrder(
      WITHDRAW_ORDER_ID,
    );
    const withdrawCallsBeforeReplay = refundCalls().length;
    const replayedWithdraw = await withdrawRevision(
      WITHDRAW_ACTOR,
      withdrawalRevision.id,
      821_041,
    );
    expect(replayedWithdraw.status).toBe(409);
    expect(replayedWithdraw.body.outcome).toBe("conflict");
    expect(await refundCountsForOrder(WITHDRAW_ORDER_ID)).toEqual(
      withdrawCountsBeforeReplay,
    );
    expect(refundCalls().length).toBe(withdrawCallsBeforeReplay);
    expect(await spendsForOrder(WITHDRAW_ORDER_ID)).toEqual(
      withdrawSpendsBefore,
    );
    expect(await readWallet(WITHDRAW_ACTOR)).toBe(WALLET_PORTION);
    expect(await grantTotals(withdrawCustomerId)).toEqual([
      { source: "gift_code", total: 240, entries: 2 },
      { source: "top_up", total: 160, entries: 2 },
    ]);

    // Authorized Manager decline likewise closes a settled Paid Revision
    // Request before confirmation and refunds the full fee to its sources.
    currentTimeMs = DECLINE_MS;
    const declineManager = await signInManager("manager-fulfilment");
    const callsBeforeDecline = refundCalls().length;
    const declined = await postRevisionAction(
      declineManager,
      declineRevision.id,
      "decline",
      { content_version: "1", reason: DECLINE_REASON },
    );
    expect(declined.status).toBe(200);
    expect(parseBody(await declined.text()).outcome).toBe(
      "revision_request_declined",
    );

    const declineRefundCalls = refundCalls().slice(callsBeforeDecline);
    expect(declineRefundCalls).toHaveLength(1);
    expect(declineRefundCalls[0]?.body).toMatchObject({
      user_id: DECLINE_ACTOR,
      telegram_payment_charge_id: DECLINE_CHARGE_ID,
    });

    const declineRequests = await refundRequestsForOrder(DECLINE_ORDER_ID);
    expect(declineRequests.length).toBeGreaterThan(0);
    expect(declineRequests.every((row) => row.status === "confirmed")).toBe(
      true,
    );
    const declineAttempts = await refundAttemptsForOrder(DECLINE_ORDER_ID);
    expect(declineAttempts).toHaveLength(1);
    expect(declineAttempts[0]).toMatchObject({
      telegram_charge_id: DECLINE_CHARGE_ID,
      status: "confirmed",
    });
    expect(Number(declineAttempts[0]?.payer_telegram_id)).toBe(DECLINE_ACTOR);
    expect(Number(declineAttempts[0]?.amount)).toBe(XTR_PORTION);
    expect(declineAttempts[0]?.evidence).not.toBeNull();
    expect(declineAttempts[0]?.evidence).not.toBeUndefined();

    const declineAllocations = await refundAllocationsForOrder(
      DECLINE_ORDER_ID,
    );
    expect(declineAllocations).toHaveLength(declineSpendsBefore.length);
    expect(
      declineAllocations.reduce((sum, row) => sum + row.refunded_amount, 0),
    ).toBe(WALLET_PORTION);
    for (const row of declineAllocations) {
      expect(row.refunded_amount).toBe(row.spend_amount);
      expect(row.sources_preserved).toBe(true);
      expect(row.allocation_rows).toBeGreaterThan(0);
    }
    expect(await spendsForOrder(DECLINE_ORDER_ID)).toEqual(declineSpendsBefore);
    expect(await readWallet(DECLINE_ACTOR)).toBe(WALLET_PORTION);
    expect(await grantTotals(declineCustomerId)).toEqual([
      { source: "referral_reward", total: 160, entries: 2 },
      { source: "top_up", total: 240, entries: 2 },
    ]);

    const declineDetail = await readCustomerOrderDetail(
      DECLINE_ACTOR,
      DECLINE_ORDER_ID,
    );
    expect(declineDetail.status).toBe("delivered");
    expect(declineDetail.revision_requests).toHaveLength(1);
    expect(declineDetail.revision_requests[0]).toMatchObject({
      id: declineRevision.id,
      status: "declined",
      kind: "paid",
      fee_stars: 350,
      reason: DECLINE_REASON,
      confirmed_at: null,
      due_at: null,
    });
    const declineStatus = await readCustomerOrderStatus(
      DECLINE_ACTOR,
      DECLINE_ORDER_ID,
    );
    expect(declineStatus.order).toMatchObject({
      id: DECLINE_ORDER_ID,
      status: "delivered",
    });
    expect(declineStatus.refunds).toHaveLength(declineRequests.length);
    expect(
      declineStatus.refunds.every(
        (refund: { status: string }) => refund.status === "confirmed",
      ),
    ).toBe(true);

    const declineManagerRefunds = await readManagerRefunds(
      refundsManager,
      DECLINE_ORDER_ID,
    );
    expect(declineManagerRefunds.order).toMatchObject({
      id: DECLINE_ORDER_ID,
      status: "delivered",
    });
    expect(declineManagerRefunds.refund_requests).toHaveLength(
      declineRequests.length,
    );
    expect(
      declineManagerRefunds.refund_requests.every(
        (request: Record<string, any>) => request.status === "confirmed",
      ),
    ).toBe(true);

    // Replaying decline on the already closed request cannot duplicate its
    // audit decision, refund request, Wallet credit, or Telegram refund.
    const declineCountsBeforeReplay = await refundCountsForOrder(
      DECLINE_ORDER_ID,
    );
    const declineCallsBeforeReplay = refundCalls().length;
    const replayedDecline = await postRevisionAction(
      declineManager,
      declineRevision.id,
      "decline",
      { content_version: "1", reason: DECLINE_REASON },
    );
    expect(replayedDecline.status).toBe(409);
    expect(await refundCountsForOrder(DECLINE_ORDER_ID)).toEqual(
      declineCountsBeforeReplay,
    );
    expect(refundCalls().length).toBe(declineCallsBeforeReplay);
    expect(await spendsForOrder(DECLINE_ORDER_ID)).toEqual(declineSpendsBefore);
    expect(await readWallet(DECLINE_ACTOR)).toBe(WALLET_PORTION);
    expect(await grantTotals(declineCustomerId)).toEqual([
      { source: "referral_reward", total: 160, entries: 2 },
      { source: "top_up", total: 240, entries: 2 },
    ]);
    const declineAudits = (
      await database.query<{ count: number | string }>(
        "select count(*)::int as count from audit_entries where target = $1",
        [`revision_decline:${declineRevision.id}`],
      )
    ).rows[0];
    expect(Number(declineAudits?.count ?? 0)).toBe(1);
  } finally {
    await database.close();
  }
}, 30_000);
