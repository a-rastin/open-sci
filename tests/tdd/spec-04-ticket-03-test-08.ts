import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-03T09:00:00.000Z");
const REJECT_MS = Date.parse("2026-03-03T09:01:00.000Z");
const BOT_TOKEN = "test-bot-token";
const DEPOSIT = 400;

const PROMO_ACTOR = 558_417_101;
const PROMO_PHONE = "+989121247101";
const TOPUP_ACTOR = 558_417_102;
const TOPUP_PHONE = "+989121247102";
const MIXED_ACTOR = 558_417_103;
const MIXED_PHONE = "+989121247103";
const MIXED_XTR = 150;

type DrfResponse = {
  status: number;
  body: Record<string, any>;
};

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type OrderSummary = {
  id: string;
  status: string;
  version?: number;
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

type WalletSpendRow = {
  grant_id: string;
  source: string;
  amount: number;
};

type WalletRefundAllocationRow = {
  spend_id: string;
  spend_grant_id: string;
  spend_source: string;
  spend_amount: number;
  refunded_amount: number;
  sources_preserved: boolean | null;
  allocation_rows: number;
};

type GrantTotalRow = {
  source: string;
  total: number;
  entries: number;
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

test("rejecting an awaiting Order refunds the full Deposit in source-preserving Spec 03 allocations across promotional Wallet Credit, Top-Up Wallet Credit, and mixed XTR plus Wallet Credit funding, while Customer history keeps the rejected Order with distinct confirmed refund outcomes and replays cannot refund twice", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);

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

        if (method === "refundStarPayment") {
          return Response.json({ ok: true, result: true });
        }

        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ): Promise<DrfResponse> => {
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

    let nextUpdateId = 581_000;

    const verifyCustomer = async (
      actor: number,
      phone: string,
    ): Promise<string> => {
      const updateId = nextUpdateId++;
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

    const readWallet = async (actor: number): Promise<number> => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars ?? Number.NaN);
    };

    const postIntake = async (
      actor: number,
      action: string,
      fields: Record<string, unknown>,
    ) => {
      const updateId = nextUpdateId++;
      return postPrivate(
        "intake",
        {
          update_id: updateId,
          action,
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          ...fields,
        },
        `${updateId}:${action}`,
      );
    };

    const startLockedDraft = async (actor: number) => {
      const started = await postIntake(actor, "start-intake", {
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
        const result = await postIntake(actor, "answer-intake", {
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

      const locked = await postIntake(actor, "select-offer", {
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

    const commitWalletOnlyDeposit = async (actor: number) => {
      const draft = await startLockedDraft(actor);
      const updateId = nextUpdateId++;
      const committed = await postPrivate(
        "payments/checkout",
        {
          update_id: updateId,
          action: "commit-checkout",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          funding: "wallet",
          expected_split: { wallet_amount: DEPOSIT, xtr_amount: 0 },
        },
        `${updateId}:commit-checkout`,
      );
      expect(committed.status).toBe(200);
      expect(committed.body.outcome).toBe("checkout_committed");
      const history = await postPrivate("orders/history", {
        action: "read-order-history",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
      });
      expect(history.status).toBe(200);
      expect(history.body.outcome).toBe("order_history_read");
      const orders = (history.body.orders ?? []) as OrderSummary[];
      expect(orders).toHaveLength(1);
      expect(orders[0]?.status).toBe("awaiting_manager_acceptance");
      return String(orders[0]?.id ?? "");
    };

    const commitMixedDeposit = async (
      actor: number,
      walletAmount: number,
      xtrAmount: number,
      chargeId: string,
    ) => {
      const draft = await startLockedDraft(actor);
      const commitUpdateId = nextUpdateId++;
      const committed = await postPrivate(
        "payments/checkout",
        {
          update_id: commitUpdateId,
          action: "commit-checkout",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          funding: "wallet",
          expected_split: {
            wallet_amount: walletAmount,
            xtr_amount: xtrAmount,
          },
        },
        `${commitUpdateId}:commit-checkout`,
      );
      expect(committed.status).toBe(200);
      expect(committed.body.outcome).toBe("invoice_issued");
      expect(committed.body.invoice?.prices?.[0]?.amount).toBe(xtrAmount);
      const invoicePayload = String(committed.body.invoice?.payload ?? "");
      expect(invoicePayload.length).toBeGreaterThan(0);

      const eventUpdateId = nextUpdateId++;
      const paymentEvent = await postPrivate(
        "payments/events",
        {
          update_id: eventUpdateId,
          action: "ingest-payment-event",
          kind: "successful_payment",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          payment: {
            currency: "XTR",
            total_amount: xtrAmount,
            invoice_payload: invoicePayload,
            telegram_payment_charge_id: chargeId,
            provider_payment_charge_id: "",
          },
        },
        `${eventUpdateId}:successful_payment`,
      );
      expect(paymentEvent.status).toBe(200);
      expect(paymentEvent.body.outcome).toBe("settled");
      const order = paymentEvent.body.order as OrderSummary | undefined;
      expect(order?.status).toBe("awaiting_manager_acceptance");
      return String(order?.id ?? "");
    };

    const seedGrant = async (
      customerId: string,
      id: string,
      source: string,
      amount: number,
      createdAtMs: number,
    ) => {
      await database.query(
        "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, $3, $4, $5)",
        [id, customerId, source, amount, new Date(createdAtMs).toISOString()],
      );
    };

    const spendsForOrder = async (
      orderId: string,
    ): Promise<WalletSpendRow[]> =>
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

    const grantTotals = async (
      customerId: string,
    ): Promise<GrantTotalRow[]> =>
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

    const refundAllocationsForOrder = async (
      orderId: string,
    ): Promise<WalletRefundAllocationRow[]> =>
      (
        await database.query<{
          spend_id: string;
          spend_grant_id: string;
          spend_source: string;
          spend_amount: number | string;
          refunded_amount: number | string;
          sources_preserved: boolean | null;
          allocation_rows: number | string;
        }>(
          `select ws.id as spend_id,
                  ws.grant_id as spend_grant_id,
                  wg.source as spend_source,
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
        spend_grant_id: row.spend_grant_id,
        spend_source: row.spend_source,
        spend_amount: Number(row.spend_amount),
        refunded_amount: Number(row.refunded_amount),
        sources_preserved: row.sources_preserved,
        allocation_rows: Number(row.allocation_rows),
      }));

    const promoCustomerId = await verifyCustomer(PROMO_ACTOR, PROMO_PHONE);
    const topupCustomerId = await verifyCustomer(TOPUP_ACTOR, TOPUP_PHONE);
    const mixedCustomerId = await verifyCustomer(MIXED_ACTOR, MIXED_PHONE);

    const promoGiftGrantId = "grant-s04-t03-reject-promo-gift";
    const promoReferralGrantId = "grant-s04-t03-reject-promo-referral";
    await seedGrant(
      promoCustomerId,
      promoGiftGrantId,
      "gift_code",
      210,
      NOW_MS - 5_000,
    );
    await seedGrant(
      promoCustomerId,
      promoReferralGrantId,
      "referral_reward",
      190,
      NOW_MS - 4_000,
    );

    const topUpGrantId = "grant-s04-t03-reject-topup";
    await seedGrant(topupCustomerId, topUpGrantId, "top_up", 400, NOW_MS - 3_000);

    const mixedGiftGrantId = "grant-s04-t03-reject-mixed-gift";
    const mixedTopUpGrantId = "grant-s04-t03-reject-mixed-topup";
    await seedGrant(
      mixedCustomerId,
      mixedGiftGrantId,
      "gift_code",
      150,
      NOW_MS - 2_000,
    );
    await seedGrant(
      mixedCustomerId,
      mixedTopUpGrantId,
      "top_up",
      100,
      NOW_MS - 1_000,
    );

    expect(await readWallet(PROMO_ACTOR)).toBe(DEPOSIT);
    expect(await readWallet(TOPUP_ACTOR)).toBe(DEPOSIT);
    expect(await readWallet(MIXED_ACTOR)).toBe(250);

    expect(await grantTotals(promoCustomerId)).toEqual([
      { source: "gift_code", total: 210, entries: 1 },
      { source: "referral_reward", total: 190, entries: 1 },
    ]);
    expect(await grantTotals(topupCustomerId)).toEqual([
      { source: "top_up", total: 400, entries: 1 },
    ]);
    expect(await grantTotals(mixedCustomerId)).toEqual([
      { source: "gift_code", total: 150, entries: 1 },
      { source: "top_up", total: 100, entries: 1 },
    ]);

    const promoOrderId = await commitWalletOnlyDeposit(PROMO_ACTOR);
    expect(promoOrderId.length).toBeGreaterThan(0);
    const topupOrderId = await commitWalletOnlyDeposit(TOPUP_ACTOR);
    expect(topupOrderId.length).toBeGreaterThan(0);
    const mixedChargeId = "tg-charge-s04-t03-reject-mixed-0001";
    const mixedOrderId = await commitMixedDeposit(
      MIXED_ACTOR,
      250,
      MIXED_XTR,
      mixedChargeId,
    );
    expect(mixedOrderId.length).toBeGreaterThan(0);

    expect(await readWallet(PROMO_ACTOR)).toBe(0);
    expect(await readWallet(TOPUP_ACTOR)).toBe(0);
    expect(await readWallet(MIXED_ACTOR)).toBe(0);

    expect(await spendsForOrder(promoOrderId)).toEqual([
      { grant_id: promoGiftGrantId, source: "gift_code", amount: 210 },
      { grant_id: promoReferralGrantId, source: "referral_reward", amount: 190 },
    ]);
    expect(await spendsForOrder(topupOrderId)).toEqual([
      { grant_id: topUpGrantId, source: "top_up", amount: 400 },
    ]);
    expect(await spendsForOrder(mixedOrderId)).toEqual([
      { grant_id: mixedGiftGrantId, source: "gift_code", amount: 150 },
      { grant_id: mixedTopUpGrantId, source: "top_up", amount: 100 },
    ]);

    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, currentTime),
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

    const postReject = (
      session: Session,
      id: string,
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${id}/reject`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );

    const readCustomerOrderDetail = async (actor: number, id: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
        order_id: id,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as OrderSummary;
    };

    const readCustomerOrderStatus = async (actor: number, id: string) => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
        order_id: id,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body;
    };

    const rejectAndVerify = async ({
      actor,
      customerId,
      orderId,
      walletPortion,
      xtrAmount,
      chargeId,
      expectedWalletAfter,
      expectedGrantTotalsAfter,
    }: {
      actor: number;
      customerId: string;
      orderId: string;
      walletPortion: number;
      xtrAmount: number;
      chargeId: string | null;
      expectedWalletAfter: number;
      expectedGrantTotalsAfter: GrantTotalRow[];
    }) => {
      const spendsBefore = await spendsForOrder(orderId);
      expect(spendsBefore.length).toBeGreaterThan(0);

      currentTime = REJECT_MS;
      const session = await signIn("manager-refunds");
      const callsBefore = refundCalls().length;
      const rejected = await postReject(session, orderId, {
        version: "1",
        reason: "Order rejected after review",
        totp: totpAt(TOTP_SECRET, currentTime),
      });
      expect([200, 204]).toContain(rejected.status);

      const newCalls = refundCalls().slice(callsBefore);
      if (chargeId === null) {
        expect(xtrAmount).toBe(0);
        expect(newCalls).toHaveLength(0);
      } else {
        expect(newCalls).toHaveLength(1);
        expect(newCalls[0]?.url).toContain(
          `/bot${BOT_TOKEN}/refundStarPayment`,
        );
        expect(newCalls[0]?.body).toMatchObject({
          user_id: actor,
          telegram_payment_charge_id: chargeId,
        });
      }

      const requests = (
        await database.query<RefundRequestRow>(
          "select id, status, order_id from refund_requests where order_id = $1 order by created_at, id",
          [orderId],
        )
      ).rows;
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((row) => row.status === "confirmed")).toBe(true);

      const attempts = (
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
      if (chargeId === null) {
        expect(attempts).toHaveLength(0);
      } else {
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          telegram_charge_id: chargeId,
          status: "confirmed",
        });
        expect(Number(attempts[0]?.payer_telegram_id)).toBe(actor);
        expect(Number(attempts[0]?.amount)).toBe(xtrAmount);
        expect(attempts[0]?.evidence).not.toBeNull();
        expect(attempts[0]?.evidence).not.toBeUndefined();
      }

      const allocations = await refundAllocationsForOrder(orderId);
      expect(allocations).toHaveLength(spendsBefore.length);
      const totalRefunded = allocations.reduce(
        (sum, row) => sum + row.refunded_amount,
        0,
      );
      expect(totalRefunded).toBe(walletPortion);
      for (const row of allocations) {
        expect(row.refunded_amount).toBe(row.spend_amount);
        expect(row.sources_preserved).toBe(true);
        expect(row.allocation_rows).toBeGreaterThan(0);
      }
      expect(await spendsForOrder(orderId)).toEqual(spendsBefore);
      expect(await readWallet(actor)).toBe(expectedWalletAfter);
      expect(await grantTotals(customerId)).toEqual(expectedGrantTotalsAfter);

      const detailBeforeReplay = await readCustomerOrderDetail(actor, orderId);
      expect(detailBeforeReplay.status).toBe("rejected");
      expect(detailBeforeReplay.version).toBe(2);

      const history = await postPrivate("orders/history", {
        action: "read-order-history",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
      });
      expect(history.status).toBe(200);
      expect(history.body.outcome).toBe("order_history_read");
      const historyOrders = (history.body.orders ?? []) as OrderSummary[];
      expect(historyOrders.find((order) => order.id === orderId)?.status).toBe(
        "rejected",
      );

      const statusBeforeReplay = await readCustomerOrderStatus(actor, orderId);
      expect(statusBeforeReplay.order).toMatchObject({
        id: orderId,
        status: "rejected",
      });
      const refunds = (statusBeforeReplay.refunds ?? []) as Array<{
        id: string;
        status: string;
      }>;
      expect(refunds.length).toBeGreaterThan(0);
      expect(refunds.every((refund) => refund.status === "confirmed")).toBe(
        true,
      );

      const requestCountBeforeReplay = requests.length;
      const attemptCountBeforeReplay = attempts.length;
      const allocationCountBeforeReplay = allocations.reduce(
        (sum, row) => sum + row.allocation_rows,
        0,
      );
      const callsBeforeReplay = refundCalls().length;

      const replayedStale = await postReject(session, orderId, {
        version: "1",
        reason: "Replay rejected Order decision",
        totp: totpAt(TOTP_SECRET, currentTime),
      });
      expect(replayedStale.status).toBe(409);
      const replayedCurrent = await postReject(session, orderId, {
        version: "2",
        reason: "Replay rejected Order decision",
        totp: totpAt(TOTP_SECRET, currentTime),
      });
      expect(replayedCurrent.status).toBe(409);

      expect(refundCalls().length).toBe(callsBeforeReplay);
      const countsAfterReplay = (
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
      expect(Number(countsAfterReplay?.requests ?? 0)).toBe(
        requestCountBeforeReplay,
      );
      expect(Number(countsAfterReplay?.attempts ?? 0)).toBe(
        attemptCountBeforeReplay,
      );
      expect(Number(countsAfterReplay?.allocations ?? 0)).toBe(
        allocationCountBeforeReplay,
      );
      expect(await spendsForOrder(orderId)).toEqual(spendsBefore);
      expect(await readWallet(actor)).toBe(expectedWalletAfter);
      expect(await grantTotals(customerId)).toEqual(expectedGrantTotalsAfter);
    };

    await rejectAndVerify({
      actor: PROMO_ACTOR,
      customerId: promoCustomerId,
      orderId: promoOrderId,
      walletPortion: DEPOSIT,
      xtrAmount: 0,
      chargeId: null,
      expectedWalletAfter: DEPOSIT,
      expectedGrantTotalsAfter: [
        { source: "gift_code", total: 420, entries: 2 },
        { source: "referral_reward", total: 380, entries: 2 },
      ],
    });

    await rejectAndVerify({
      actor: TOPUP_ACTOR,
      customerId: topupCustomerId,
      orderId: topupOrderId,
      walletPortion: DEPOSIT,
      xtrAmount: 0,
      chargeId: null,
      expectedWalletAfter: DEPOSIT,
      expectedGrantTotalsAfter: [
        { source: "top_up", total: 800, entries: 2 },
      ],
    });

    await rejectAndVerify({
      actor: MIXED_ACTOR,
      customerId: mixedCustomerId,
      orderId: mixedOrderId,
      walletPortion: 250,
      xtrAmount: MIXED_XTR,
      chargeId: mixedChargeId,
      expectedWalletAfter: 250,
      expectedGrantTotalsAfter: [
        { source: "gift_code", total: 300, entries: 2 },
        { source: "top_up", total: 200, entries: 2 },
      ],
    });
  } finally {
    await database.close();
  }
}, 30_000);
