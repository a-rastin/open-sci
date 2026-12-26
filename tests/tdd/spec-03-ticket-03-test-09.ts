import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230890";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_890;
const DEPOSIT = 400;

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

type DraftView = {
  id: string;
  version: number;
  step: string;
  quote?: {
    total?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

type OrderRow = {
  id: string;
  status: string;
  quote: unknown;
  installments: Array<{
    id: string;
    kind: string;
    status: string;
    amount: number;
  }> | null;
};

type HoldRow = {
  grant_id: string;
  source: string;
  amount: number;
  status: string;
};

type SpendRow = {
  grant_id: string;
  source: string;
  amount: number;
};

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const parseJson = (value: unknown): unknown =>
  typeof value === "string" ? JSON.parse(value) : value;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a mixed Deposit attempt holds the exact Wallet allocations so spendable Wallet Credit cannot be reused by a competing checkout, a valid approved successful_payment of only the XTR remainder commits those held allocations as spends and atomically creates the Order with locked installments, replayed and duplicate charge events neither double-commit nor double-spend, and discard-intake invalidates the draft, releases its hold without creating an Order", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const requestBody = parseRecordBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            authorization: request.headers.get("authorization"),
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body = parseRecordBody(await request.clone().text());
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: {
                id: Number(body.user_id),
                is_bot: false,
                first_name: "Customer",
              },
            },
          });
        }

        return Response.json({
          ok: true,
          result: { message_id: telegramCalls.length },
        });
      }),
    );

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: WEBHOOK_SECRET,
      botToken: "test-bot-token",
      publicChannelId: PUBLIC_CHANNEL,
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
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
        update_id: 120_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "120001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    const customerRows = await database.query<{ id: string }>(
      "select id from customers where phone = $1",
      [PHONE],
    );
    const customerId = customerRows.rows[0]?.id;
    expect(customerId).toBeTruthy();
    if (!customerId) {
      throw new Error("verified Customer fixture is missing");
    }

    let nextUpdateId = 120_100;
    const nextUpdate = () => nextUpdateId++;

    // Three distinct Wallet Credit sources total 350 Stars, less than the
    // 400-Star Deposit, so the maximum-Wallet split is 350 Wallet / 50 XTR.
    const giftGrantId = "grant-s03-t03-hold-gift-1";
    const referralGrantId = "grant-s03-t03-hold-referral-1";
    const topUpGrantId = "grant-s03-t03-hold-topup-1";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      [giftGrantId, customerId, new Date(NOW_MS).toISOString()],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', 80, $3)",
      [referralGrantId, customerId, new Date(NOW_MS + 1_000).toISOString()],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 150, $3)",
      [topUpGrantId, customerId, new Date(NOW_MS + 2_000).toISOString()],
    );
    expect(await readWallet()).toBe(350);

    const postUpdate = async (update: Record<string, unknown>) => {
      const telegramStart = telegramCalls.length;
      const drfStart = drfCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify(update),
        }),
      );
      return {
        status: response.status,
        telegram: telegramCalls.slice(telegramStart),
        drf: drfCalls.slice(drfStart),
      };
    };

    const startLockedDraft = async () => {
      const startUpdateId = nextUpdate();
      const startIntake = await postPrivate(
        "intake",
        {
          update_id: startUpdateId,
          action: "start-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          service: "research-project-proposal-writing",
        },
        `${startUpdateId}:start-intake`,
      );
      expect(startIntake.status).toBe(200);
      expect(startIntake.body.outcome).toBe("draft_started");
      let draft = startIntake.body.draft as DraftView;

      const answer = async (input: { value?: string; skip?: boolean }) => {
        const updateId = nextUpdate();
        const result = await postPrivate(
          "intake",
          {
            update_id: updateId,
            action: "answer-intake",
            actor: { telegram_id: ACTOR },
            chat: { id: ACTOR, type: "private" },
            draft_id: draft.id,
            version: draft.version,
            field: draft.step,
            ...input,
          },
          `${updateId}:answer-intake`,
        );
        expect(result.status).toBe(200);
        expect(result.body.outcome).toBe("answer_accepted");
        draft = result.body.draft as DraftView;
      };

      await answer({ value: "دانشگاه علوم پزشکی تهران" });
      await answer({ value: "بررسی اثر داروی جدید بر فشار خون" });
      await answer({ value: "مقطعی (Cross-sectional)" });
      await answer({ value: "دکتر مریم کریمی" });
      await answer({ skip: true });
      await answer({ skip: true });
      await answer({ skip: true });
      expect(draft.step).toBe("price_offer");

      const selectUpdateId = nextUpdate();
      const locked = await postPrivate(
        "intake",
        {
          update_id: selectUpdateId,
          action: "select-offer",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          option: "standard",
        },
        `${selectUpdateId}:select-offer`,
      );
      expect(locked.status).toBe(200);
      expect(locked.body.outcome).toBe("quote_locked");
      const quote = locked.body.quote as DraftView["quote"];
      expect(quote?.deposit_amount).toBe(DEPOSIT);
      expect(quote?.final_payment_amount).toBe(DEPOSIT);
      return { draft, quote };
    };

    const callbackUpdate = (data: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        callback_query: {
          id: `callback-${updateId}`,
          from: { id: ACTOR, is_bot: false, first_name: "Customer" },
          message: {
            message_id: updateId,
            chat: { id: ACTOR, type: "private" },
            date: 1_700_000_000 + updateId,
          },
          chat_instance: "private-chat",
          data,
        },
      };
    };

    const holdsSnapshot = async () =>
      (
        await database.query<HoldRow>(
          "select h.grant_id, g.source, h.amount, h.status from wallet_holds h join wallet_grants g on g.id = h.grant_id where h.customer_id = $1 order by h.grant_id",
          [customerId],
        )
      ).rows.map((row) => ({
        grant_id: row.grant_id,
        source: row.source,
        amount: Number(row.amount),
        status: row.status,
      }));

    const spendsSnapshot = async () =>
      (
        await database.query<SpendRow>(
          "select ws.grant_id, wg.source, ws.amount from wallet_spends ws join wallet_grants wg on wg.id = ws.grant_id where ws.customer_id = $1 order by ws.grant_id",
          [customerId],
        )
      ).rows.map((row) => ({
        grant_id: row.grant_id,
        source: row.source,
        amount: Number(row.amount),
      }));

    const orderSnapshot = async () =>
      (
        await database.query<OrderRow>(
          "select o.id, o.status, o.quote, (select json_agg(json_build_object('id', i.id, 'kind', i.kind, 'status', i.status, 'amount', i.amount) order by i.id) from installment_payments i where i.order_id = o.id) as installments from orders o order by o.id",
        )
      ).rows;

    const counts = async () =>
      (
        await database.query<{
          orders: number;
          installments: number;
          spends: number;
          active_holds: number;
        }>(
          "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from wallet_spends where customer_id = $1) as spends, (select count(*)::int from wallet_holds where customer_id = $1 and status = 'active') as active_holds",
          [customerId],
        )
      ).rows[0];

    // (a) Commit the confirmed 350/50 mixed Deposit split at T1. It must hold
    // the exact 350 Stars of Wallet allocations, consume no spend yet, create
    // no Order, and invoice only the 50-Star XTR remainder.
    currentTime = NOW_MS + 30_000;
    const { draft, quote } = await startLockedDraft();
    const proposalResult = await postUpdate(
      callbackUpdate(`checkout:${draft.id}:${draft.version}:wallet`),
    );
    expect(proposalResult.status).toBe(200);
    const proposalCalls = proposalResult.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.status === 200 &&
        parseRecordBody(call.responseText).outcome === "checkout_proposed"
      );
    });
    expect(proposalCalls).toHaveLength(1);
    expect(parseRecordBody(proposalCalls[0].responseText).split).toMatchObject({
      spendable_stars: 350,
      wallet_amount: 350,
      xtr_amount: 50,
    });

    const commitResult = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version}:wallet:350:50`,
      ),
    );
    expect(commitResult.status).toBe(200);
    const commitCalls = commitResult.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0].status).toBe(200);
    expect(parseRecordBody(commitCalls[0].responseText).outcome).toBe(
      "invoice_issued",
    );

    const invoicesAfterMixedCommit = commitResult.telegram.filter(
      (call) => call.method === "sendInvoice",
    );
    expect(invoicesAfterMixedCommit).toHaveLength(1);
    expect(invoicesAfterMixedCommit[0].body).toMatchObject({
      currency: "XTR",
      provider_token: "",
      payload: expect.any(String),
    });
    expect(invoicesAfterMixedCommit[0].body.prices).toEqual([
      { label: expect.any(String), amount: 50 },
    ]);
    const payloadToken = String(invoicesAfterMixedCommit[0].body.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    expect(await holdsSnapshot()).toEqual([
      { grant_id: giftGrantId, source: "gift_code", amount: 120, status: "active" },
      {
        grant_id: referralGrantId,
        source: "referral_reward",
        amount: 80,
        status: "active",
      },
      { grant_id: topUpGrantId, source: "top_up", amount: 150, status: "active" },
    ]);
    expect(await spendsSnapshot()).toEqual([]);
    expect(await counts()).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
      active_holds: 3,
    });

    // Held Wallet Credit is no longer spendable: a competing maximum-Wallet
    // checkout proposal sees zero spendable credit and cannot reuse the held
    // allocations, and a stale commitment does not create another invoice.
    expect(await readWallet()).toBe(0);
    const competingProposal = await postUpdate(
      callbackUpdate(`checkout:${draft.id}:${draft.version}:wallet`),
    );
    expect(competingProposal.status).toBe(200);
    const competingProposalCalls = competingProposal.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.status === 200 &&
        parseRecordBody(call.responseText).outcome === "checkout_proposed"
      );
    });
    expect(competingProposalCalls).toHaveLength(1);
    expect(
      parseRecordBody(competingProposalCalls[0].responseText).split,
    ).toMatchObject({ spendable_stars: 0, wallet_amount: 0, xtr_amount: 400 });

    const competingCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version}:wallet:350:50`,
      ),
    );
    expect(competingCommit.status).toBe(200);
    const competingCommitCalls = competingCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(competingCommitCalls).toHaveLength(1);
    expect(competingCommitCalls[0].status).toBe(200);
    expect(parseRecordBody(competingCommitCalls[0].responseText)).toMatchObject({
      outcome: "checkout_split_changed",
      split: { spendable_stars: 0, wallet_amount: 0, xtr_amount: 400 },
    });
    expect(
      competingCommit.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    expect(await counts()).toEqual({
      orders: 0,
      installments: 0,
      spends: 0,
      active_holds: 3,
    });
    expect(await holdsSnapshot()).toEqual([
      { grant_id: giftGrantId, source: "gift_code", amount: 120, status: "active" },
      {
        grant_id: referralGrantId,
        source: "referral_reward",
        amount: 80,
        status: "active",
      },
      { grant_id: topUpGrantId, source: "top_up", amount: 150, status: "active" },
    ]);

    // (b) Approve the 50-Star XTR remainder at pre-checkout, then deliver the
    // native successful_payment for only that remainder. Settlement commits
    // the held allocations as spends and atomically creates the Order with
    // its locked Quote and two Installment Payments.
    const preCheckoutUpdateId = nextUpdate();
    const preCheckout = await postUpdate({
      update_id: preCheckoutUpdateId,
      pre_checkout_query: {
        id: "pcq-s03-t03-mixed-hold-1",
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        currency: "XTR",
        total_amount: 50,
        invoice_payload: payloadToken,
        chat_instance: "private-chat",
      },
    });
    expect(preCheckout.status).toBe(200);
    const answers = preCheckout.telegram
      .filter((call) => call.method === "answerPreCheckoutQuery")
      .map((call) => call.body);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-s03-t03-mixed-hold-1",
      ok: true,
    });

    const chargeId = "tg-charge-s03-t03-mixed-hold-settle-0001";
    const successUpdateId = nextUpdate();
    const successUpdate = {
      update_id: successUpdateId,
      message: {
        message_id: successUpdateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_767_258_400,
        successful_payment: {
          currency: "XTR",
          total_amount: 50,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    };
    const successResult = await postUpdate(successUpdate);
    expect(successResult.status).toBe(200);
    const eventCalls = successResult.drf.filter(
      (call) => new URL(call.url).pathname === "/private/v1/payments/events",
    );
    expect(eventCalls).toHaveLength(1);
    expect(eventCalls[0].status).toBe(200);
    const settled = parseRecordBody(eventCalls[0].responseText);
    expect(settled.outcome).toBe("settled");
    const settledOrder = settled.order as OrderRow | undefined;
    expect(settledOrder).toBeDefined();
    expect(settledOrder?.status).toBe("awaiting_manager_acceptance");
    expect(parseJson(settledOrder?.quote)).toEqual(quote);

    expect(await counts()).toEqual({
      orders: 1,
      installments: 2,
      spends: 3,
      active_holds: 0,
    });
    expect(await spendsSnapshot()).toEqual([
      { grant_id: giftGrantId, source: "gift_code", amount: 120 },
      { grant_id: referralGrantId, source: "referral_reward", amount: 80 },
      { grant_id: topUpGrantId, source: "top_up", amount: 150 },
    ]);
    expect(await readWallet()).toBe(0);

    const afterSettlementOrders = await orderSnapshot();
    expect(afterSettlementOrders).toHaveLength(1);
    expect(afterSettlementOrders[0]?.status).toBe("awaiting_manager_acceptance");
    expect(parseJson(afterSettlementOrders[0]?.quote)).toEqual(quote);
    const installments = afterSettlementOrders[0]?.installments ?? [];
    expect(installments.find((item) => item.kind === "deposit")).toMatchObject({
      status: "settled",
      amount: DEPOSIT,
    });
    expect(
      installments.find((item) => item.kind === "final_payment"),
    ).toMatchObject({ status: "outstanding", amount: DEPOSIT });

    // Replaying the same Telegram update and a delayed duplicate event for
    // the same charge ID neither double-commits nor double-spends.
    const replayed = await postUpdate(successUpdate);
    expect(replayed.status).toBe(200);
    const replayEventCalls = replayed.drf.filter(
      (call) => new URL(call.url).pathname === "/private/v1/payments/events",
    );
    expect(replayEventCalls).toHaveLength(1);
    expect(replayEventCalls[0].status).toBe(200);
    expect(
      ["settled", "duplicate"],
    ).toContain(parseRecordBody(replayEventCalls[0].responseText).outcome);

    const delayedUpdateId = nextUpdate();
    const delayed = await postUpdate({
      update_id: delayedUpdateId,
      message: {
        message_id: delayedUpdateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_767_258_410,
        successful_payment: {
          currency: "XTR",
          total_amount: 50,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    });
    expect(delayed.status).toBe(200);
    const delayedEventCalls = delayed.drf.filter(
      (call) => new URL(call.url).pathname === "/private/v1/payments/events",
    );
    expect(delayedEventCalls).toHaveLength(1);
    expect(delayedEventCalls[0].status).toBe(200);
    expect(parseRecordBody(delayedEventCalls[0].responseText).outcome).toBe(
      "duplicate",
    );

    expect(await counts()).toEqual({
      orders: 1,
      installments: 2,
      spends: 3,
      active_holds: 0,
    });
    expect(await spendsSnapshot()).toEqual([
      { grant_id: giftGrantId, source: "gift_code", amount: 120 },
      { grant_id: referralGrantId, source: "referral_reward", amount: 80 },
      { grant_id: topUpGrantId, source: "top_up", amount: 150 },
    ]);
    expect(await readWallet()).toBe(0);
    expect(await orderSnapshot()).toEqual(afterSettlementOrders);

    // (c) Seed fresh credit for a second mixed Deposit attempt, then invalidate
    // the draft through discard-intake. The released hold becomes spendable
    // again and no Order is created for the invalidated attempt.
    const releaseGrantId = "grant-s03-t03-hold-release-1";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 250, $3)",
      [releaseGrantId, customerId, new Date(currentTime).toISOString()],
    );
    expect(await readWallet()).toBe(250);

    const second = await startLockedDraft();
    const secondProposal = await postUpdate(
      callbackUpdate(
        `checkout:${second.draft.id}:${second.draft.version}:wallet`,
      ),
    );
    expect(secondProposal.status).toBe(200);
    const secondProposalCalls = secondProposal.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.status === 200 &&
        parseRecordBody(call.responseText).outcome === "checkout_proposed"
      );
    });
    expect(secondProposalCalls).toHaveLength(1);
    expect(
      parseRecordBody(secondProposalCalls[0].responseText).split,
    ).toMatchObject({ spendable_stars: 250, wallet_amount: 250, xtr_amount: 150 });

    const secondCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${second.draft.id}:${second.draft.version}:wallet:250:150`,
      ),
    );
    expect(secondCommit.status).toBe(200);
    const secondCommitCalls = secondCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(secondCommitCalls).toHaveLength(1);
    expect(secondCommitCalls[0].status).toBe(200);
    expect(parseRecordBody(secondCommitCalls[0].responseText).outcome).toBe(
      "invoice_issued",
    );
    expect(
      secondCommit.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(1);
    expect(await readWallet()).toBe(0);
    expect(await holdsSnapshot()).toEqual([
      {
        grant_id: releaseGrantId,
        source: "gift_code",
        amount: 250,
        status: "active",
      },
    ]);

    const discardUpdateId = nextUpdate();
    const discarded = await postPrivate(
      "intake",
      {
        update_id: discardUpdateId,
        action: "discard-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      },
      `${discardUpdateId}:discard-intake`,
    );
    expect(discarded.status).toBe(200);
    expect(discarded.body.outcome).toBe("draft_discarded");

    expect(await readWallet()).toBe(250);
    expect(
      (await holdsSnapshot()).filter((hold) => hold.status === "active"),
    ).toEqual([]);
    expect(await spendsSnapshot()).toEqual([
      { grant_id: giftGrantId, source: "gift_code", amount: 120 },
      { grant_id: referralGrantId, source: "referral_reward", amount: 80 },
      { grant_id: topUpGrantId, source: "top_up", amount: 150 },
    ]);
    expect(await counts()).toEqual({
      orders: 1,
      installments: 2,
      spends: 3,
      active_holds: 0,
    });
    expect(await orderSnapshot()).toEqual(afterSettlementOrders);
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(2);
  } finally {
    await database.close();
  }
}, 30_000);
