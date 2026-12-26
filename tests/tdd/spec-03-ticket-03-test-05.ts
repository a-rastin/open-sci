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
  // The checkout display names both parts of the proposed split with their
  // exact whole-Star amounts, including an explicit zero portion.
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

test("Persian Quote checkout proposes the exact Deposit split for XTR alone or the maximum spendable Wallet Credit capped at the amount due, shows each split before commitment, creates no Order or Installment Payment, and leaves spendable credit unheld until commitment", async () => {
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
        update_id: 108_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "108001:verify-contact",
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

    // Controlled Wallet Credit is prepared directly as append-only grants so
    // this test focuses on the checkout split proposal rather than issuance or
    // redemption.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 150, $3)",
      ["grant-s03-t03-split-1", customerId, new Date(NOW_MS).toISOString()],
    );
    expect(await readWallet()).toBe(150);

    let nextUpdateId = 108_100;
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
    expect(draft.version).toBeGreaterThan(0);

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

    const proposeChoice = async (
      funding: "xtr" | "wallet",
      expected: {
        spendable: number;
        wallet: number;
        xtr: number;
      },
    ) => {
      const result = await postUpdate(
        callbackUpdate(`checkout:${draft.id}:${draft.version}:${funding}`),
      );
      expect(result.status).toBe(200);

      const proposalCalls = result.drf.filter((call) => {
        const pathname = new URL(call.url).pathname;
        return (
          pathname === "/private/v1/payments/checkout" &&
          call.status === 200 &&
          parseRecordBody(call.responseText).outcome === "checkout_proposed"
        );
      });
      expect(proposalCalls).toHaveLength(1);
      const proposalCall = proposalCalls[0];
      expect(proposalCall.method).toBe("POST");
      expect(proposalCall.authorization).toBe(
        `Bearer ${WORKLOAD_CREDENTIAL}`,
      );
      expect(typeof proposalCall.body.update_id).toBe("number");
      expect(proposalCall.body).toMatchObject({
        action: "propose-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding,
      });
      const proposalBody = parseRecordBody(proposalCall.responseText);
      expect(proposalBody.split).toEqual({
        draft_id: draft.id,
        funding,
        amount_due: DEPOSIT,
        spendable_stars: expected.spendable,
        wallet_amount: expected.wallet,
        xtr_amount: expected.xtr,
      });

      const messages = result.telegram.filter(
        (call) => call.method === "sendMessage",
      );
      expect(messages).toHaveLength(1);
      expect(messages[0].body.chat_id).toBe(ACTOR);
      assertDisplayedSplit(String(messages[0].body.text ?? ""), expected);
      expect(
        result.telegram.filter((call) => call.method === "sendInvoice"),
      ).toHaveLength(0);
    };

    // XTR alone proposes the full Deposit in Telegram Stars with zero Wallet
    // Credit, while maximum Wallet Credit applies all 150 Stars of spendable
    // credit and leaves a 250-Star XTR remainder.
    await proposeChoice("xtr", {
      spendable: 150,
      wallet: 0,
      xtr: DEPOSIT,
    });
    await proposeChoice("wallet", {
      spendable: 150,
      wallet: 150,
      xtr: 250,
    });

    // More controlled credit takes spendable balance to 650 Stars, above the
    // 400-Star Deposit. Maximum Wallet Credit is capped at the amount due:
    // 400 Stars from Wallet and zero remaining XTR, with no Wallet-only
    // settlement or invoice created yet.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 500, $3)",
      [
        "grant-s03-t03-split-2",
        customerId,
        new Date(NOW_MS + 1_000).toISOString(),
      ],
    );
    expect(await readWallet()).toBe(650);
    await proposeChoice("wallet", {
      spendable: 650,
      wallet: DEPOSIT,
      xtr: 0,
    });
    await proposeChoice("xtr", {
      spendable: 650,
      wallet: 0,
      xtr: DEPOSIT,
    });

    // A proposal displays and proposes a split only; before commitment there
    // is no Order, Installment Payment, settlement attempt, Telegram invoice,
    // or Wallet consumption.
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
    expect(await readWallet()).toBe(650);
  } finally {
    await database.close();
  }
}, 30_000);
