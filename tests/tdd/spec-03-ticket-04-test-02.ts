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
const PHONE = "+989121230420";
const ACTOR = 555_123_420;
const DEPOSIT = 400;

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type GrantTotalRow = {
  source: string;
  total: number | string;
  entries: number | string;
};

type SpendRow = {
  grant_id: string;
  source: string;
  amount: number | string;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("an authorized Manager independently refunds a partial settled Wallet portion in reverse spend order with append-only compensating credits that preserve original funding categories, and replayed or excessive decisions never over-refund or duplicate credit", async () => {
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
      return {
        status: response.status,
        text,
        body: parseRecordBody(text),
      };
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
        update_id: 95_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "95001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // Three original Wallet Credit sources total 350 Stars. The mixed Deposit
    // spends all 350 in funding-priority order (Gift Code, Referral Reward,
    // Top-Up) and pays the 50-Star XTR remainder.
    const giftGrantId = "grant-s03-t04-wallet-a-gift";
    const referralGrantId = "grant-s03-t04-wallet-b-referral";
    const topUpGrantId = "grant-s03-t04-wallet-c-topup";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      [giftGrantId, customerId, new Date(NOW_MS - 3_000).toISOString()],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', 80, $3)",
      [referralGrantId, customerId, new Date(NOW_MS - 2_000).toISOString()],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 150, $3)",
      [topUpGrantId, customerId, new Date(NOW_MS - 1_000).toISOString()],
    );
    expect(await readWallet()).toBe(350);

    let nextUpdateId = 95_100;
    const postIntake = async (
      action: string,
      fields: Record<string, unknown>,
    ) => {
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
        funding: "wallet",
        expected_split: { wallet_amount: 350, xtr_amount: 50 },
      },
      `${commitUpdateId}:commit-checkout`,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    expect(committed.body.invoice?.prices?.[0]?.amount).toBe(50);
    const invoicePayload = String(committed.body.invoice?.payload ?? "");
    expect(invoicePayload.length).toBeGreaterThan(0);

    const chargeId = "tg-charge-s03-t04-wallet-refund-original-0001";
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
          invoice_payload: invoicePayload,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
      `${eventUpdateId}:successful_payment`,
    );
    expect(paymentEvent.status).toBe(200);
    expect(paymentEvent.body.outcome).toBe("settled");
    const orderId = String(paymentEvent.body.order?.id ?? "");
    expect(orderId.length).toBeGreaterThan(0);
    expect(paymentEvent.body.order?.status).toBe(
      "awaiting_manager_acceptance",
    );

    const spendsSnapshot = async () =>
      (
        await database.query<SpendRow>(
          "select ws.grant_id, wg.source, ws.amount from wallet_spends ws join wallet_grants wg on wg.id = ws.grant_id where ws.customer_id = $1 order by wg.source, ws.grant_id",
          [customerId],
        )
      ).rows.map((row) => ({
        grant_id: row.grant_id,
        source: row.source,
        amount: Number(row.amount),
      }));

    const grantTotals = async () =>
      (
        await database.query<GrantTotalRow>(
          "select source, sum(amount)::int as total, count(*)::int as entries from wallet_grants where customer_id = $1 group by source order by source",
          [customerId],
        )
      ).rows.map((row) => ({
        source: row.source,
        total: Number(row.total),
        entries: Number(row.entries),
      }));

    const originalSpends = await spendsSnapshot();
    expect(originalSpends).toEqual([
      { grant_id: giftGrantId, source: "gift_code", amount: 120 },
      { grant_id: referralGrantId, source: "referral_reward", amount: 80 },
      { grant_id: topUpGrantId, source: "top_up", amount: 150 },
    ]);
    expect(await grantTotals()).toEqual([
      { source: "gift_code", total: 120, entries: 1 },
      { source: "referral_reward", total: 80, entries: 1 },
      { source: "top_up", total: 150, entries: 1 },
    ]);
    expect(await readWallet()).toBe(0);

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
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
    const postRefundDecision = (fields: Record<string, string>) =>
      handleDashboardRequest(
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
    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");

    // Independently refund 200 of the 350-Star settled Wallet portion with no
    // XTR selection. Reverse spend order refunds the latest Top-Up allocation
    // (150) entirely, then 50 of the Referral Reward, as append-only
    // compensating credits in those same original funding categories.
    const firstFields: Record<string, string> = {
      orderId,
      action: "refund-wallet",
      amount: "200",
      version: "1",
      reason: "Partial Wallet refund after review",
    };
    const firstRefund = await postRefundDecision({
      ...firstFields,
      totp: CURRENT_TOTP,
    });
    expect(firstRefund.status).toBe(200);
    const firstBody = parseRecordBody(await firstRefund.text());
    expect(firstBody.outcome).toBe("refund_confirmed");
    expect(firstBody.refund_request?.status).toBe("confirmed");
    expect(refundCalls()).toHaveLength(0);

    expect(await readWallet()).toBe(200);
    expect(await spendsSnapshot()).toEqual(originalSpends);
    expect(await grantTotals()).toEqual([
      { source: "gift_code", total: 120, entries: 1 },
      { source: "referral_reward", total: 130, entries: 2 },
      { source: "top_up", total: 300, entries: 2 },
    ]);
    const orderRow = await database.query<{ status: string }>(
      "select status from orders where id = $1",
      [orderId],
    );
    expect(orderRow.rows[0]?.status).toBe("awaiting_manager_acceptance");

    // Replaying the same decision with its stale version neither calls
    // Telegram nor adds another compensating credit.
    const replayed = await postRefundDecision({
      ...firstFields,
      totp: CURRENT_TOTP,
    });
    expect(replayed.status).toBe(409);
    expect(refundCalls()).toHaveLength(0);
    expect(await readWallet()).toBe(200);
    expect(await grantTotals()).toEqual([
      { source: "gift_code", total: 120, entries: 1 },
      { source: "referral_reward", total: 130, entries: 2 },
      { source: "top_up", total: 300, entries: 2 },
    ]);

    // A second partial Wallet refund of the remaining 150 Stars reverses the
    // still-unrefunded allocations: 30 of the Referral Reward, then the full
    // 120 Gift Code allocation. Original spends remain untouched.
    const secondFields: Record<string, string> = {
      orderId,
      action: "refund-wallet",
      amount: "150",
      version: "2",
      reason: "Refund remaining settled Wallet portion",
    };
    const secondRefund = await postRefundDecision({
      ...secondFields,
      totp: CURRENT_TOTP,
    });
    expect(secondRefund.status).toBe(200);
    expect(parseRecordBody(await secondRefund.text()).outcome).toBe(
      "refund_confirmed",
    );
    expect(refundCalls()).toHaveLength(0);
    expect(await readWallet()).toBe(350);
    expect(await spendsSnapshot()).toEqual(originalSpends);
    expect(await grantTotals()).toEqual([
      { source: "gift_code", total: 240, entries: 2 },
      { source: "referral_reward", total: 160, entries: 3 },
      { source: "top_up", total: 300, entries: 2 },
    ]);

    // No settled Wallet portion remains, so another refund request cannot
    // over-refund or create credit.
    const overdueRefund = await postRefundDecision({
      orderId,
      action: "refund-wallet",
      amount: "1",
      version: "3",
      reason: "Attempt beyond settled Wallet portion",
      totp: CURRENT_TOTP,
    });
    expect([409, 422]).toContain(overdueRefund.status);
    expect(refundCalls()).toHaveLength(0);
    expect(await readWallet()).toBe(350);
    expect(await grantTotals()).toEqual([
      { source: "gift_code", total: 240, entries: 2 },
      { source: "referral_reward", total: 160, entries: 3 },
      { source: "top_up", total: 300, entries: 2 },
    ]);
  } finally {
    await database.close();
  }
}, 30_000);
