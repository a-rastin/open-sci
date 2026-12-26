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
const ACTOR = 555_123_440;
const PHONE = "+989121230440";
const PHONE_DIGITS = "989121230440";
const OTHER_ACTOR = 555_123_441;
const OTHER_PHONE = "+989121230441";
const DEPOSIT = 400;

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("competing or replayed full XTR and Wallet refund decisions never over-refund or duplicate credit, partial XTR requests are rejected, Wallet Credit is never converted to XTR, and customer-facing status exposes no raw Telegram charge or payer identifiers", async () => {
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
          name: "manager-refunds",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["refund-decisions"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const method = new URL(request.url).pathname.split("/").pop() ?? "";
        const rawBody = await request.clone().text();
        let body: Record<string, unknown> = {};
        if (rawBody) {
          try {
            body = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            body = Object.fromEntries(new URLSearchParams(rawBody));
          }
        }
        telegramCalls.push({ url: request.url, method, body });
        return Response.json({ ok: true, result: true });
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

    const readWallet = async (actorId: number): Promise<number> => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return Number(
        (wallet.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    let nextUpdateId = 97_000;
    const postIntake = async (
      actorId: number,
      action: string,
      fields: Record<string, unknown>,
    ) => {
      const updateId = nextUpdateId++;
      return postPrivate(
        "intake",
        {
          update_id: updateId,
          action,
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          ...fields,
        },
        `${updateId}:${action}`,
      );
    };

    const createLockedDraft = async (actorId: number) => {
      const started = await postIntake(actorId, "start-intake", {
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
        const result = await postIntake(actorId, "answer-intake", {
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
      const locked = await postIntake(actorId, "select-offer", {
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
      return draft;
    };

    const verifyCustomer = async (actorId: number, phone: string) => {
      const updateId = nextUpdateId++;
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

    const customerId = await verifyCustomer(ACTOR, PHONE);
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      [
        "grant-s03-t04-compete-a-gift",
        customerId,
        new Date(NOW_MS - 3_000).toISOString(),
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', 80, $3)",
      [
        "grant-s03-t04-compete-b-referral",
        customerId,
        new Date(NOW_MS - 2_000).toISOString(),
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 150, $3)",
      [
        "grant-s03-t04-compete-c-topup",
        customerId,
        new Date(NOW_MS - 1_000).toISOString(),
      ],
    );
    expect(await readWallet(ACTOR)).toBe(350);

    // Mixed Deposit: 350 Stars from Wallet Credit, 50 Stars from one XTR charge.
    const mixedDraft = await createLockedDraft(ACTOR);
    const commitUpdateId = nextUpdateId++;
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: commitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: mixedDraft.id,
        version: mixedDraft.version,
        funding: "wallet",
        expected_split: { wallet_amount: 350, xtr_amount: 50 },
      },
      `${commitUpdateId}:commit-checkout`,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    expect(committed.body.invoice?.prices?.[0]?.amount).toBe(50);
    const mixedPayload = String(committed.body.invoice?.payload ?? "");
    expect(mixedPayload.length).toBeGreaterThan(0);

    const mixedChargeId = "tg-charge-s03-t04-competing-mixed-0001";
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
          total_amount: 50,
          invoice_payload: mixedPayload,
          telegram_payment_charge_id: mixedChargeId,
          provider_payment_charge_id: "",
        },
      },
      `${eventUpdateId}:successful_payment`,
    );
    expect(paymentEvent.status).toBe(200);
    expect(paymentEvent.body.outcome).toBe("settled");
    const mixedOrderId = String(paymentEvent.body.order?.id ?? "");
    expect(mixedOrderId.length).toBeGreaterThan(0);
    expect(await readWallet(ACTOR)).toBe(0);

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
    const refundsManager = await signIn("manager-refunds");
    const postRefundDecision = async (fields: Record<string, string>) => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/refund-decisions", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: refundsManager.cookie,
            "X-CSRF-Token": refundsManager.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );
      const text = await response.text();
      return { status: response.status, text, body: parseRecordBody(text) };
    };
    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");
    const readCustomerOrderStatus = async (
      actorId: number,
      orderId: string,
    ) => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body;
    };
    const countsForOrder = async (orderId: string) =>
      (
        await database.query<{ requests: number; attempts: number }>(
          "select (select count(*)::int from refund_requests where order_id = $1) as requests, (select count(*)::int from refund_attempts where refund_request_id in (select id from refund_requests where order_id = $1)) as attempts",
          [orderId],
        )
      ).rows[0];

    // A partial XTR request is rejected: a refund selects either the full XTR
    // charge or no XTR, so no request, attempt, version change, audit entry,
    // or Telegram call may result.
    const partialXtr = await postRefundDecision({
      orderId: mixedOrderId,
      action: "refund-deposit",
      amount: "25",
      version: "1",
      reason: "Attempt partial XTR refund",
      totp: CURRENT_TOTP,
    });
    expect([409, 422]).toContain(partialXtr.status);
    expect(refundCalls()).toHaveLength(0);
    expect(await countsForOrder(mixedOrderId)).toEqual({
      requests: 0,
      attempts: 0,
    });
    const versionAfterPartial = await database.query<{ version: number }>(
      "select version from orders where id = $1",
      [mixedOrderId],
    );
    expect(Number(versionAfterPartial.rows[0]?.version)).toBe(1);

    // Two competing full XTR refund decisions carrying the same expected
    // version cannot both succeed or both call Telegram: exactly one confirms
    // the original 50-Star charge and the other conflicts.
    const competingXtr = await Promise.all([
      postRefundDecision({
        orderId: mixedOrderId,
        action: "refund-deposit",
        version: "1",
        reason: "Competing full XTR refund decision",
        totp: CURRENT_TOTP,
      }),
      postRefundDecision({
        orderId: mixedOrderId,
        action: "refund-deposit",
        version: "1",
        reason: "Competing full XTR refund decision",
        totp: CURRENT_TOTP,
      }),
    ]);
    const xtrWinners = competingXtr.filter(
      (result) =>
        result.status === 200 && result.body.outcome === "refund_confirmed",
    );
    const xtrConflicts = competingXtr.filter(
      (result) => result.status === 409,
    );
    expect(xtrWinners).toHaveLength(1);
    expect(xtrConflicts).toHaveLength(1);
    expect(refundCalls()).toHaveLength(1);
    expect(refundCalls()[0]?.url).toContain(
      `/bot${BOT_TOKEN}/refundStarPayment`,
    );
    expect(refundCalls()[0]?.body).toMatchObject({
      user_id: ACTOR,
      telegram_payment_charge_id: mixedChargeId,
    });
    expect(await countsForOrder(mixedOrderId)).toEqual({
      requests: 1,
      attempts: 1,
    });

    // Replaying the winning decision with its now-stale version and issuing a
    // fresh-version duplicate full XTR refund are both refused: a confirmed
    // XTR charge cannot be refunded twice, and no extra Telegram call occurs.
    const replayXtr = await postRefundDecision({
      orderId: mixedOrderId,
      action: "refund-deposit",
      version: "1",
      reason: "Replay full XTR refund decision",
      totp: CURRENT_TOTP,
    });
    expect(replayXtr.status).toBe(409);
    const duplicateXtr = await postRefundDecision({
      orderId: mixedOrderId,
      action: "refund-deposit",
      version: "2",
      reason: "Duplicate full XTR refund with fresh version",
      totp: CURRENT_TOTP,
    });
    expect([409, 422]).toContain(duplicateXtr.status);
    expect(refundCalls()).toHaveLength(1);
    expect(await countsForOrder(mixedOrderId)).toEqual({
      requests: 1,
      attempts: 1,
    });

    // The settled Wallet portion is independently refundable in full with no
    // XTR selected, calling no Telegram refund API and adding no XTR credit.
    const walletRefund = await postRefundDecision({
      orderId: mixedOrderId,
      action: "refund-wallet",
      amount: "350",
      version: "2",
      reason: "Refund settled Wallet portion after XTR refund",
      totp: CURRENT_TOTP,
    });
    expect(walletRefund.status).toBe(200);
    expect(walletRefund.body.outcome).toBe("refund_confirmed");
    expect(walletRefund.body.refund_request?.status).toBe("confirmed");
    expect(refundCalls()).toHaveLength(1);
    expect(await readWallet(ACTOR)).toBe(350);
    expect(await countsForOrder(mixedOrderId)).toEqual({
      requests: 2,
      attempts: 1,
    });
    const excessiveWallet = await postRefundDecision({
      orderId: mixedOrderId,
      action: "refund-wallet",
      amount: "1",
      version: "3",
      reason: "Over-refund settled Wallet portion",
      totp: CURRENT_TOTP,
    });
    expect([409, 422]).toContain(excessiveWallet.status);
    expect(refundCalls()).toHaveLength(1);
    expect(await readWallet(ACTOR)).toBe(350);
    expect(await countsForOrder(mixedOrderId)).toEqual({
      requests: 2,
      attempts: 1,
    });

    const mixedCustomerStatus = await readCustomerOrderStatus(
      ACTOR,
      mixedOrderId,
    );
    expect(mixedCustomerStatus.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(mixedCustomerStatus.refunds).toHaveLength(2);
    expect(
      mixedCustomerStatus.refunds.every(
        (refund: { status: string }) => refund.status === "confirmed",
      ),
    ).toBe(true);
    const mixedCustomerJson = JSON.stringify(mixedCustomerStatus);
    for (const forbidden of [
      mixedChargeId,
      String(ACTOR),
      PHONE_DIGITS,
      "telegram_charge_id",
      "payer_telegram_id",
      "evidence",
    ]) {
      expect(mixedCustomerJson).not.toContain(forbidden);
    }

    // A Wallet-only Deposit has no XTR charge at all. Full XTR refund is
    // rejected, while competing partial Wallet refunds with the same expected
    // version produce exactly one compensating credit and no conversion to XTR.
    const otherCustomerId = await verifyCustomer(OTHER_ACTOR, OTHER_PHONE);
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 400, $3)",
      [
        "grant-s03-t04-wallet-only-topup",
        otherCustomerId,
        new Date(NOW_MS - 4_000).toISOString(),
      ],
    );
    expect(await readWallet(OTHER_ACTOR)).toBe(400);

    const walletOnlyDraft = await createLockedDraft(OTHER_ACTOR);
    const walletCommitUpdateId = nextUpdateId++;
    const walletCommit = await postPrivate(
      "payments/checkout",
      {
        update_id: walletCommitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: OTHER_ACTOR },
        chat: { id: OTHER_ACTOR, type: "private" },
        draft_id: walletOnlyDraft.id,
        version: walletOnlyDraft.version,
        funding: "wallet",
        expected_split: { wallet_amount: 400, xtr_amount: 0 },
      },
      `${walletCommitUpdateId}:commit-checkout`,
    );
    expect(walletCommit.status).toBe(200);
    expect(walletCommit.body.outcome).toBe("checkout_committed");
    expect(await readWallet(OTHER_ACTOR)).toBe(0);

    const walletOnlyOrders = await database.query<{ id: string }>(
      "select id from orders where customer_id = $1",
      [otherCustomerId],
    );
    expect(walletOnlyOrders.rows).toHaveLength(1);
    const walletOnlyOrderId = walletOnlyOrders.rows[0].id;
    const walletOnlyCharges = await database.query<{ count: number }>(
      "select count(*)::int as count from payment_events where order_id = $1",
      [walletOnlyOrderId],
    );
    expect(Number(walletOnlyCharges.rows[0]?.count)).toBe(0);

    const xtrOnWalletOnly = await postRefundDecision({
      orderId: walletOnlyOrderId,
      action: "refund-deposit",
      version: "1",
      reason: "Attempt XTR refund with no XTR charge",
      totp: CURRENT_TOTP,
    });
    expect([409, 422]).toContain(xtrOnWalletOnly.status);
    expect(refundCalls()).toHaveLength(1);
    expect(await countsForOrder(walletOnlyOrderId)).toEqual({
      requests: 0,
      attempts: 0,
    });

    const competingWallet = await Promise.all([
      postRefundDecision({
        orderId: walletOnlyOrderId,
        action: "refund-wallet",
        amount: "100",
        version: "1",
        reason: "Competing Wallet refund decision",
        totp: CURRENT_TOTP,
      }),
      postRefundDecision({
        orderId: walletOnlyOrderId,
        action: "refund-wallet",
        amount: "100",
        version: "1",
        reason: "Competing Wallet refund decision",
        totp: CURRENT_TOTP,
      }),
    ]);
    const walletWinners = competingWallet.filter(
      (result) =>
        result.status === 200 && result.body.outcome === "refund_confirmed",
    );
    const walletConflicts = competingWallet.filter(
      (result) => result.status === 409,
    );
    expect(walletWinners).toHaveLength(1);
    expect(walletConflicts).toHaveLength(1);
    expect(refundCalls()).toHaveLength(1);
    expect(await readWallet(OTHER_ACTOR)).toBe(100);
    expect(await countsForOrder(walletOnlyOrderId)).toEqual({
      requests: 1,
      attempts: 0,
    });
    const walletOnlyGrantTotals = await database.query<{
      entries: number;
      total: number;
    }>(
      "select count(*)::int as entries, coalesce(sum(amount), 0)::int as total from wallet_grants where customer_id = $1",
      [otherCustomerId],
    );
    expect(walletOnlyGrantTotals.rows[0]).toEqual({
      entries: 2,
      total: 500,
    });

    const walletOnlyCustomerStatus = await readCustomerOrderStatus(
      OTHER_ACTOR,
      walletOnlyOrderId,
    );
    expect(walletOnlyCustomerStatus.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(walletOnlyCustomerStatus.refunds).toHaveLength(1);
    expect(walletOnlyCustomerStatus.refunds[0]?.status).toBe("confirmed");
    const walletOnlyCustomerJson = JSON.stringify(walletOnlyCustomerStatus);
    for (const forbidden of [
      String(OTHER_ACTOR),
      OTHER_PHONE.slice(1),
      "telegram_charge_id",
      "payer_telegram_id",
      "evidence",
    ]) {
      expect(walletOnlyCustomerJson).not.toContain(forbidden);
    }
  } finally {
    await database.close();
  }
}, 30_000);
