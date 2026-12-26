import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230850";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_850;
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
  service?: string;
  version: number;
  step: string;
  offer?: {
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: {
    total?: number;
    delivery_days?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const assertDisplayedSplit = (
  text: string,
  expected: { wallet: number; xtr: number },
) => {
  expect(text).toMatch(/\p{Script=Arabic}/u);
  expect(text).toMatch(
    new RegExp(`(?:کیف پول|کیف‌پول|اعتبار)[^\\d\\n]*(?<!\\d)${expected.wallet}(?!\\d)`),
  );
  expect(text).toMatch(
    new RegExp(`(?:ستاره|تلگرام|XTR)[^\\d\\n]*(?<!\\d)${expected.xtr}(?!\\d)`),
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("when spendable Wallet Credit changes after a maximum-Wallet Deposit split proposal, committing the stale split creates no invoice, hold, Order, Installment Payment, or Wallet spend, returns and displays the refreshed split in the Persian bot for confirmation, and confirming the refreshed split is accepted", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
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
        update_id: 109_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "109001:verify-contact",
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

    // Start with controlled Wallet Credit below the Deposit so the proposed
    // maximum-Wallet split is mixed: 150 from Wallet and 250 from XTR.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 150, $3)",
      ["grant-s03-t03-refresh-1", customerId, new Date(NOW_MS).toISOString()],
    );
    expect(await readWallet()).toBe(150);

    let nextUpdateId = 109_100;
    const nextUpdate = () => nextUpdateId++;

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

    const startIntakeUpdateId = nextUpdate();
    const startIntake = await postPrivate(
      "intake",
      {
        update_id: startIntakeUpdateId,
        action: "start-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        service: "research-project-proposal-writing",
      },
      `${startIntakeUpdateId}:start-intake`,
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
    const quote = locked.body.quote as {
      deposit_amount?: number;
      final_payment_amount?: number;
      total?: number;
    };
    expect(quote.deposit_amount).toBe(DEPOSIT);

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

    // Propose maximum Wallet Credit at the current 150-Star spendable balance.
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
    expect(parseRecordBody(proposalCalls[0].responseText).split).toEqual({
      draft_id: draft.id,
      funding: "wallet",
      amount_due: DEPOSIT,
      spendable_stars: 150,
      wallet_amount: 150,
      xtr_amount: 250,
    });
    const proposalMessages = proposalResult.telegram.filter(
      (call) => call.method === "sendMessage",
    );
    expect(proposalMessages).toHaveLength(1);
    assertDisplayedSplit(String(proposalMessages[0].body.text ?? ""), {
      wallet: 150,
      xtr: 250,
    });

    // Before the Customer commits the proposal, redeem a controlled Gift Code
    // so spendable Wallet Credit rises from 150 Stars to the 400-Star Deposit.
    const giftCode = "refresh-split-gift-code";
    await database.query(
      "insert into gift_codes (code, amount, created_at) values ($1, 250, $2)",
      [giftCode, new Date(NOW_MS + 1_000).toISOString()],
    );
    const redeemUpdateId = nextUpdate();
    const redeemed = await postPrivate(
      "wallet",
      {
        update_id: redeemUpdateId,
        action: "redeem-gift-code",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        code: giftCode,
      },
      `${redeemUpdateId}:redeem-gift-code`,
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.outcome).toBe("gift_code_redeemed");
    expect(redeemed.body.credited_stars).toBe(250);
    expect(await readWallet()).toBe(400);

    // Attempting to commit the old 150/250 split must not invoice, hold, or
    // spend against it. The same checkout interface returns the newly
    // computed full-Wallet 400/0 split, and the Persian bot displays it for
    // confirmation.
    const staleCommitResult = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version}:wallet:150:250`,
      ),
    );
    expect(staleCommitResult.status).toBe(200);
    const staleCommitCalls = staleCommitResult.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(staleCommitCalls).toHaveLength(1);
    const staleCommitCall = staleCommitCalls[0];
    expect(staleCommitCall.method).toBe("POST");
    expect(staleCommitCall.authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(staleCommitCall.body).toMatchObject({
      action: "commit-checkout",
      actor: { telegram_id: ACTOR },
      chat: { id: ACTOR, type: "private" },
      draft_id: draft.id,
      version: draft.version,
      funding: "wallet",
      expected_split: {
        wallet_amount: 150,
        xtr_amount: 250,
      },
    });
    expect(staleCommitCall.status).toBe(200);
    const staleCommitBody = parseRecordBody(staleCommitCall.responseText);
    expect(staleCommitBody.outcome).toBe("checkout_split_changed");
    expect(staleCommitBody.split).toEqual({
      draft_id: draft.id,
      funding: "wallet",
      amount_due: DEPOSIT,
      spendable_stars: 400,
      wallet_amount: 400,
      xtr_amount: 0,
    });

    const staleCommitMessages = staleCommitResult.telegram.filter(
      (call) => call.method === "sendMessage",
    );
    expect(staleCommitMessages).toHaveLength(1);
    expect(staleCommitMessages[0].body.chat_id).toBe(ACTOR);
    assertDisplayedSplit(String(staleCommitMessages[0].body.text ?? ""), {
      wallet: 400,
      xtr: 0,
    });
    expect(
      staleCommitResult.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);

    // No invoice, hold, Order, Installment Payment, or Wallet spend exists
    // after the stale commitment attempt.
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    const counts = await database.query<{
      orders: number;
      installments: number;
      attempts: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from settlement_attempts) as attempts",
    );
    expect(counts.rows[0]).toEqual({
      orders: 0,
      installments: 0,
      attempts: 0,
    });
    expect(await readWallet()).toBe(400);

    // Confirming the refreshed 400/0 split is accepted through the same bot
    // and private DRF checkout interface.
    const refreshedCommitResult = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version}:wallet:400:0`,
      ),
    );
    expect(refreshedCommitResult.status).toBe(200);
    const refreshedCommitCalls = refreshedCommitResult.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(refreshedCommitCalls).toHaveLength(1);
    expect(refreshedCommitCalls[0].body).toMatchObject({
      action: "commit-checkout",
      actor: { telegram_id: ACTOR },
      chat: { id: ACTOR, type: "private" },
      draft_id: draft.id,
      version: draft.version,
      funding: "wallet",
      expected_split: {
        wallet_amount: 400,
        xtr_amount: 0,
      },
    });
    expect(refreshedCommitCalls[0].status).toBe(200);
    expect(parseRecordBody(refreshedCommitCalls[0].responseText).outcome).toBe(
      "checkout_committed",
    );
  } finally {
    await database.close();
  }
}, 30_000);
