import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const BOT_TOKEN = "test-bot-token";
const PHONE = "+989121230615";
const ACTOR = 555_123_615;
const TOP_UP = 130;
const DEPOSIT = 400;
const MISMATCH_CHARGE_ID = "tg-charge-s03-t06-mismatch-review-0001";
const ORDER_CHARGE_ID = "tg-charge-s03-t06-timeout-refund-0001";

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type StarTransaction = {
  id: string;
  amount: number;
  date: number;
  source?: {
    type: string;
    user: { id: number; is_bot: boolean; first_name: string };
    invoice_payload: string;
  };
  receiver: {
    type: string;
    user?: { id: number; is_bot: boolean; first_name: string };
  };
};

type ReviewItem = {
  kind: string;
  status: string;
  evidence?: unknown;
};

type RefundRequestView = {
  id: string;
  status: string;
  attempts: Array<{
    id: string;
    status: string;
    evidence: unknown;
  }>;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("mismatched payment and refund evidence and a timeout or missing webhook without Telegram evidence surface in the Manager review interface without automatic resend, and are never treated as proof a charge failed or a refund succeeded", async () => {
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
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce", "refund-decisions"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    let starTransactions: StarTransaction[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;
        const method = new URL(url).pathname.split("/").pop() ?? "";
        const rawBody = await request.clone().text();
        let body: Record<string, unknown> = {};
        if (rawBody) {
          try {
            body = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            body = Object.fromEntries(new URLSearchParams(rawBody));
          }
        }
        telegramCalls.push({ url, method, body });

        if (method === "getStarTransactions") {
          return Response.json({
            ok: true,
            result: { transactions: starTransactions },
          });
        }

        if (method === "refundStarPayment") {
          // The outgoing refund never returns Telegram evidence.
          throw new Error("Telegram refund request timed out");
        }

        return Response.json({ ok: true, result: { message_id: 1 } });
      }),
    );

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
      return { status: response.status, text, body: parseRecordBody(text) };
    };

    const readWallet = async () => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return Number(
        (wallet.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 98_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "98001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    expect(await readWallet()).toBe(0);

    // A Top-Up awaits pre-checkout approval and its successful-payment webhook
    // is never delivered. No Telegram evidence proves what happened.
    const topUp = await postPrivate(
      "wallet",
      {
        update_id: 98_100,
        action: "start-topup",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        amount: TOP_UP,
      },
      "98100:start-topup",
    );
    expect(topUp.status).toBe(200);
    expect(topUp.body.outcome).toBe("invoice_issued");
    const topUpPayload = String(topUp.body.invoice?.payload ?? "");
    expect(topUpPayload.length).toBeGreaterThan(0);

    const preCheckout = await postPrivate(
      "customer-identity/pre-checkout-eligibility",
      {
        action: "pre-checkout-eligibility",
        query_id: `pcq-s03-t06-missing-${topUpPayload}`,
        actor: { telegram_id: ACTOR },
        attempt_id: topUpPayload,
        currency: "XTR",
        total_amount: TOP_UP,
        member: true,
      },
    );
    expect(preCheckout.status).toBe(200);
    expect(preCheckout.body.outcome).toBe("eligible");

    let nextUpdateId = 98_200;
    const postIntake = async (action: string, fields: Record<string, unknown>) => {
      const updateId = nextUpdateId++;
      return postPrivate(
        "intake",
        {
          update_id: updateId,
          action,
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          ...fields,
        },
        `${updateId}:${action}`,
      );
    };

    const started = await postIntake("start-intake", {
      service: "research-project-proposal-writing",
    });
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    let draft = started.body.draft as {
      id: string;
      version: number;
      step: string;
    };

    const answer = async (input: { value?: string; skip?: boolean }) => {
      const result = await postIntake("answer-intake", {
        draft_id: draft.id,
        version: draft.version,
        field: draft.step,
        ...input,
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      draft = result.body.draft as typeof draft;
    };

    await answer({ value: "دانشگاه علوم پزشکی تهران" });
    await answer({ value: "بررسی اثر داروی جدید بر فشار خون" });
    await answer({ value: "مقطعی (Cross-sectional)" });
    await answer({ value: "دکتر مریم کریمی" });
    await answer({ skip: true });
    await answer({ skip: true });
    await answer({ skip: true });
    expect(draft.step).toBe("price_offer");

    const locked = await postIntake("select-offer", {
      draft_id: draft.id,
      version: draft.version,
      option: "standard",
    });
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("quote_locked");
    expect(locked.body.quote).toMatchObject({
      total: 800,
      deposit_amount: DEPOSIT,
      final_payment_amount: DEPOSIT,
    });

    const commitUpdateId = nextUpdateId++;
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: commitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "xtr",
        expected_split: {
          wallet_amount: 0,
          xtr_amount: DEPOSIT,
        },
      },
      `${commitUpdateId}:commit-checkout`,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    expect(committed.body.invoice?.prices?.[0]?.amount).toBe(DEPOSIT);
    const orderPayload = String(committed.body.invoice?.payload ?? "");
    expect(orderPayload.length).toBeGreaterThan(0);

    const eventUpdateId = nextUpdateId++;
    const paymentEvent = await postPrivate(
      "payments/events",
      {
        update_id: eventUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: DEPOSIT,
          invoice_payload: orderPayload,
          telegram_payment_charge_id: ORDER_CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      `${eventUpdateId}:successful_payment`,
    );
    expect(paymentEvent.status).toBe(200);
    expect(paymentEvent.body.outcome).toBe("settled");
    const orderId = String(paymentEvent.body.order?.id ?? "");
    expect(orderId.length).toBeGreaterThan(0);

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: CURRENT_TOTP,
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

    const commerceManager = await signIn("manager-commerce");
    const pricesManager = await signIn("manager-prices");

    const postRefundDecision = (fields: Record<string, string>) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/refund-decisions", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: commerceManager.cookie,
            "X-CSRF-Token": commerceManager.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );

    const readManagerRefunds = async () => {
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/refunds?orderId=${encodeURIComponent(orderId)}`,
          { method: "GET", headers: { Cookie: commerceManager.cookie } },
        ),
      );
      return {
        status: response.status,
        body: parseRecordBody(await response.text()),
      };
    };

    const readReview = (session: Session) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/payment-reconciliation", {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );

    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");
    const starTransactionCalls = () =>
      telegramCalls.filter((call) => call.method === "getStarTransactions");

    // The Manager requests the XTR refund, Telegram times out, and no
    // Telegram evidence shows whether the refund succeeded or failed.
    const timedOutRefund = await postRefundDecision({
      orderId,
      action: "refund-deposit",
      version: "1",
      reason: "Refund Deposit after rejection",
      totp: CURRENT_TOTP,
    });
    expect(timedOutRefund.status).toBe(503);
    expect(refundCalls()).toHaveLength(1);

    const managerRefundBefore = await readManagerRefunds();
    expect(managerRefundBefore.status).toBe(200);
    const refundBefore = (
      managerRefundBefore.body.refund_requests as RefundRequestView[]
    )[0];
    expect(refundBefore?.status).toBe("in_review");
    expect(refundBefore?.attempts).toHaveLength(1);
    expect(refundBefore?.attempts[0]?.status).toBe("in_review");
    expect(refundBefore?.attempts[0]?.evidence).not.toBeNull();
    expect(refundBefore?.attempts[0]?.evidence).not.toBeUndefined();
    const refundRequestId = String(refundBefore?.id ?? "");
    expect(refundRequestId.length).toBeGreaterThan(0);

    // Telegram Star Transactions contains a charge for the Top-Up whose amount
    // does not match the attempt, plus an outgoing refund whose amount does
    // not match the timed-out refund attempt. Neither proves the missing
    // charge failed nor that the refund succeeded.
    const transactionDate = Math.floor(NOW_MS / 1000);
    starTransactions = [
      {
        id: MISMATCH_CHARGE_ID,
        amount: TOP_UP - 10,
        date: transactionDate,
        source: {
          type: "user",
          user: { id: ACTOR, is_bot: false, first_name: "Customer" },
          invoice_payload: topUpPayload,
        },
        receiver: { type: "bot" },
      },
      {
        id: ORDER_CHARGE_ID,
        amount: DEPOSIT - 1,
        date: transactionDate,
        receiver: {
          type: "user",
          user: { id: ACTOR, is_bot: false, first_name: "Customer" },
        },
      },
    ];

    const reconciliation = (session: Session) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/payment-reconciliation", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams(),
        }),
      );

    const deniedReview = await readReview(pricesManager);
    expect(deniedReview.status).toBe(403);

    const scanned = await reconciliation(commerceManager);
    expect(scanned.status).toBe(200);
    expect(parseRecordBody(await scanned.text()).outcome).toBe(
      "reconciliation_completed",
    );
    expect(starTransactionCalls()).toHaveLength(1);
    expect(refundCalls()).toHaveLength(1);

    // The mismatched charge is recorded for review, not settled or
    // compensated; the timed-out refund stays in review without a resend.
    expect(await readWallet()).toBe(0);
    const topUpAttempt = await database.query<{ status: string }>(
      "select status from settlement_attempts where payload_token = $1",
      [topUpPayload],
    );
    expect(topUpAttempt.rows[0]?.status).toBe("active");
    const mismatchEvent = await database.query<{
      kind: string;
      outcome: string;
      order_id: string | null;
    }>(
      "select kind, outcome, order_id from payment_events where telegram_charge_id = $1",
      [MISMATCH_CHARGE_ID],
    );
    expect(mismatchEvent.rows).toEqual([
      { kind: "successful_payment", outcome: "review_recorded", order_id: null },
    ]);

    const managerRefundAfterScan = await readManagerRefunds();
    expect(managerRefundAfterScan.status).toBe(200);
    const refundAfterScan = (
      managerRefundAfterScan.body.refund_requests as RefundRequestView[]
    ).find((request) => request.id === refundRequestId);
    expect(refundAfterScan?.status).toBe("in_review");
    expect(refundAfterScan?.attempts).toHaveLength(1);
    expect(refundAfterScan?.attempts[0]?.status).toBe("in_review");

    // All unresolved mismatches and ambiguous effects appear in the Manager
    // review interface, under the commerce permission.
    const review = await readReview(commerceManager);
    expect(review.status).toBe(200);
    const reviewBody = parseRecordBody(await review.text());
    expect(reviewBody.outcome).toBe("reconciliation_review_read");
    const reviewItems = reviewBody.review_items as ReviewItem[];
    expect(reviewItems.map((item) => item.kind).sort()).toEqual([
      "charge_unconfirmed",
      "payment_mismatch",
      "refund_ambiguous",
      "refund_mismatch",
    ]);
    for (const item of reviewItems) {
      expect(item.status).toBe("in_review");
    }
    for (const kind of [
      "payment_mismatch",
      "refund_mismatch",
      "refund_ambiguous",
    ]) {
      const item = reviewItems.find((candidate) => candidate.kind === kind);
      expect(item?.evidence).not.toBeNull();
      expect(item?.evidence).not.toBeUndefined();
    }

    // The charge is not treated as failed and the refund is not treated as
    // succeeded in customer-facing status either.
    const customerStatus = await postPrivate("orders/status", {
      action: "read-order-status",
      actor: { telegram_id: ACTOR },
      chat: { id: ACTOR, type: "private" },
      order_id: orderId,
    });
    expect(customerStatus.status).toBe(200);
    expect(customerStatus.body.outcome).toBe("order_status_read");
    expect(customerStatus.body.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(
      (
        customerStatus.body.refunds as Array<{ id: string; status: string }>
      ).find((refund) => refund.id === refundRequestId)?.status,
    ).toBe("in_review");
    expect(customerStatus.text).not.toContain(MISMATCH_CHARGE_ID);
    expect(customerStatus.text).not.toContain(ORDER_CHARGE_ID);

    // A repeated scan with the same mismatched evidence neither resends a
    // refund nor duplicates review items, settlements, or compensation.
    const rescanned = await reconciliation(commerceManager);
    expect(rescanned.status).toBe(200);
    expect(parseRecordBody(await rescanned.text()).outcome).toBe(
      "reconciliation_completed",
    );
    expect(starTransactionCalls()).toHaveLength(2);
    expect(refundCalls()).toHaveLength(1);
    expect(await readWallet()).toBe(0);

    const reviewAfterRescan = await readReview(commerceManager);
    expect(reviewAfterRescan.status).toBe(200);
    const itemsAfterRescan = parseRecordBody(await reviewAfterRescan.text())
      .review_items as ReviewItem[];
    expect(itemsAfterRescan.map((item) => item.kind).sort()).toEqual([
      "charge_unconfirmed",
      "payment_mismatch",
      "refund_ambiguous",
      "refund_mismatch",
    ]);

    const counts = await database.query<{
      payment_events: number;
      refund_requests: number;
      refund_attempts: number;
      wallet_grants: number;
    }>(
      `select (select count(*)::int from payment_events) as payment_events,
              (select count(*)::int from refund_requests) as refund_requests,
              (select count(*)::int from refund_attempts) as refund_attempts,
              (select count(*)::int from wallet_grants) as wallet_grants`,
    );
    expect(counts.rows[0]).toEqual({
      payment_events: 2,
      refund_requests: 1,
      refund_attempts: 1,
      wallet_grants: 0,
    });

    const finalRefunds = await readManagerRefunds();
    const finalRefund = (
      finalRefunds.body.refund_requests as RefundRequestView[]
    ).find((request) => request.id === refundRequestId);
    expect(finalRefund?.status).toBe("in_review");
    expect(finalRefund?.attempts).toHaveLength(1);
    expect(finalRefund?.attempts[0]?.status).toBe("in_review");
  } finally {
    await database.close();
  }
}, 30_000);
