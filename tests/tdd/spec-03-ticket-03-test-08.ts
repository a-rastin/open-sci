import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230880";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_880;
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
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

type GrantRow = {
  id: string;
  source: string;
  amount: number;
  created_at: string;
};

type SpendRow = {
  grant_id: string;
  amount: number;
  source: string;
};

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Wallet-funded Deposit spends Gift Code and Referral Reward credit before Top-Up credit, oldest first and stable grant ID for timestamp ties, consuming only part of total Wallet Credit and recording the exact source-aware spend allocations, then the remaining 350 Stars become a mixed split whose Wallet portion is held and only the 50-Star XTR remainder is invoiced", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
      topUpLimits: { min: 10, max: 10_000 },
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
        update_id: 111_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "111001:verify-contact",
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

    let nextUpdateId = 111_100;
    const nextUpdate = () => nextUpdateId++;

    // At T0, settle a 300-Star Wallet Top-Up through the shared settlement
    // interface. Its Top-Up grant is the oldest grant in the Wallet.
    currentTime = NOW_MS;
    const topUpUpdateId = nextUpdate();
    const topUp = await postPrivate(
      "wallet",
      {
        update_id: topUpUpdateId,
        action: "start-topup",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        amount: 300,
      },
      `${topUpUpdateId}:start-topup`,
    );
    expect(topUp.status).toBe(200);
    expect(topUp.body.outcome).toBe("invoice_issued");
    const topUpPayload = String(
      (topUp.body.invoice as { payload?: unknown } | undefined)?.payload ?? "",
    );
    expect(topUpPayload.length).toBeGreaterThan(0);

    const topUpSettleUpdateId = nextUpdate();
    const topUpSettled = await postPrivate(
      "payments/events",
      {
        update_id: topUpSettleUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: 300,
          invoice_payload: topUpPayload,
          telegram_payment_charge_id: "tg-charge-s03-t03-order-topup-0001",
          provider_payment_charge_id: "",
        },
      },
      `${topUpSettleUpdateId}:successful_payment`,
    );
    expect(topUpSettled.status).toBe(200);
    expect(topUpSettled.body.outcome).toBe("settled");
    expect(await readWallet()).toBe(300);

    // At T1, redeem a 50-Star Gift Code. Its Gift Code grant is newer than the
    // Top-Up grant but belongs to the promoted source group.
    currentTime = NOW_MS + 10_000;
    await database.query(
      "insert into gift_codes (code, amount, created_at) values ($1, 50, $2)",
      ["WALLET-ORDER-50", new Date(NOW_MS).toISOString()],
    );
    const redeemUpdateId = nextUpdate();
    const redeemed = await postPrivate(
      "wallet",
      {
        update_id: redeemUpdateId,
        action: "redeem-gift-code",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        code: "WALLET-ORDER-50",
      },
      `${redeemUpdateId}:redeem-gift-code`,
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.outcome).toBe("gift_code_redeemed");
    expect(redeemed.body.credited_stars).toBe(50);
    expect(await readWallet()).toBe(350);

    const giftGrantRows = await database.query<GrantRow>(
      "select id, source, amount, created_at from wallet_grants where customer_id = $1 and source = 'gift_code'",
      [customerId],
    );
    expect(giftGrantRows.rows).toHaveLength(1);
    const giftGrantId = giftGrantRows.rows[0]?.id;
    expect(giftGrantId).toBeTruthy();

    // At T2, controlled Referral Reward credit provides two grants with the
    // exact same created_at timestamp. They are inserted out of ID order so
    // only the stable grant ID tie-break can choose the allocation order.
    const tieTimestamp = new Date(NOW_MS + 20_000).toISOString();
    currentTime = NOW_MS + 20_000;
    const referralLaterId = "grant-s03-t03-order-referral-2";
    const referralEarlierId = "grant-s03-t03-order-referral-1";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', 200, $3)",
      [referralLaterId, customerId, tieTimestamp],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', 200, $3)",
      [referralEarlierId, customerId, tieTimestamp],
    );
    expect(await readWallet()).toBe(750);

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
      return draft;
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

    // Commit a full-Wallet 400-Star Deposit against 750 Stars of total credit.
    currentTime = NOW_MS + 30_000;
    const draft = await startLockedDraft();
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
      wallet_amount: DEPOSIT,
      xtr_amount: 0,
      spendable_stars: 750,
    });

    const commitResult = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version}:wallet:${DEPOSIT}:0`,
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
      "checkout_committed",
    );
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);

    // Ordering: Gift Code (oldest promoted grant), then Referral Reward in
    // ascending stable-ID order for the equal-timestamp tie, exhausting the
    // first referral grant and taking only 150 of the second. The older
    // 300-Star Top-Up grant is untouched. 400 of 750 Stars are consumed and
    // 350 remain spendable.
    const spends = await database.query<SpendRow>(
      "select ws.grant_id, ws.amount, wg.source from wallet_spends ws join wallet_grants wg on wg.id = ws.grant_id where ws.customer_id = $1 order by wg.source, ws.grant_id",
      [customerId],
    );
    expect(
      spends.rows.map((row) => ({
        grant_id: row.grant_id,
        source: row.source,
        amount: Number(row.amount),
      })),
    ).toEqual(
      [
        { grant_id: giftGrantId, source: "gift_code", amount: 50 },
        { grant_id: referralEarlierId, source: "referral_reward", amount: 200 },
        { grant_id: referralLaterId, source: "referral_reward", amount: 150 },
      ].sort((left, right) =>
        left.source === right.source
          ? left.grant_id.localeCompare(right.grant_id)
          : left.source.localeCompare(right.source),
      ),
    );
    expect(await readWallet()).toBe(350);

    const topUpGrants = await database.query<GrantRow>(
      "select id, source, amount, created_at from wallet_grants where customer_id = $1 and source = 'top_up'",
      [customerId],
    );
    expect(topUpGrants.rows).toHaveLength(1);
    expect(
      spends.rows.filter((row) => row.grant_id === topUpGrants.rows[0]?.id),
    ).toHaveLength(0);

    // The remaining 350 Stars are less than the next 400-Star Deposit, so the
    // Customer's next maximum-Wallet split is mixed: 350 Wallet and 50 XTR.
    // Committing that confirmed split must hold the 350 Stars of Wallet Credit
    // without consuming the grants yet, keep the Order unconfirmed, and invoice
    // only the 50-Star XTR remainder.
    currentTime = NOW_MS + 40_000;
    const secondDraft = await startLockedDraft();
    const secondProposal = await postUpdate(
      callbackUpdate(
        `checkout:${secondDraft.id}:${secondDraft.version}:wallet`,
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
    expect(parseRecordBody(secondProposalCalls[0].responseText).split).toMatchObject({
      spendable_stars: 350,
      wallet_amount: 350,
      xtr_amount: 50,
    });

    const secondCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${secondDraft.id}:${secondDraft.version}:wallet:350:50`,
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

    const invoicesAfterSecondCommit = secondCommit.telegram.filter(
      (call) => call.method === "sendInvoice",
    );
    expect(invoicesAfterSecondCommit).toHaveLength(1);
    expect(invoicesAfterSecondCommit[0].body).toMatchObject({
      currency: "XTR",
      provider_token: "",
      payload: expect.any(String),
    });
    expect(invoicesAfterSecondCommit[0].body.prices).toEqual([
      { label: expect.any(String), amount: 50 },
    ]);
    expect(await readWallet()).toBe(0);

    const orderCountAfterSecondCommit = await database.query<{ count: number }>(
      "select count(*)::int as count from orders",
    );
    expect(Number(orderCountAfterSecondCommit.rows[0]?.count)).toBe(1);
    const spendsAfterSecondCommit = await database.query<{ count: number }>(
      "select count(*)::int as count from wallet_spends where customer_id = $1",
      [customerId],
    );
    expect(Number(spendsAfterSecondCommit.rows[0]?.count)).toBe(3);
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(1);
  } finally {
    await database.close();
  }
}, 30_000);
