import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230910";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_910;
const DEPOSIT = 400;
const TOP_UP_AMOUNT = 500;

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

type InlineButton = {
  text?: unknown;
  callback_data?: unknown;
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

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const parseJson = (value: unknown): unknown =>
  typeof value === "string" ? JSON.parse(value) : value;

const inlineButtons = (call: TelegramCall): InlineButton[] => {
  const markup = call.body.reply_markup as
    | { inline_keyboard?: unknown }
    | undefined;
  if (!markup || !Array.isArray(markup.inline_keyboard)) {
    return [];
  }
  return markup.inline_keyboard.flatMap((row) =>
    Array.isArray(row) ? (row as InlineButton[]) : [],
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Customer tops up Wallet Credit through the Persian Telegram bot, replays grant no extra credit, and the Quote Deposit settles entirely from that Top-Up-funded Wallet Credit through the Persian checkout flow with one confirmed Order and no Deposit invoice or double spend on replay", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
      topUpLimits: { min: 10, max: 20_000 },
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

    let nextUpdateId = 121_001;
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

    const sendMessages = (result: {
      telegram: TelegramCall[];
    }): TelegramCall[] =>
      result.telegram.filter((call) => call.method === "sendMessage");

    const messageButtons = (result: {
      telegram: TelegramCall[];
    }): InlineButton[] =>
      sendMessages(result).flatMap((call) => inlineButtons(call));

    const textMessageUpdate = (text: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: ACTOR, is_bot: false, first_name: "Customer" },
          chat: { id: ACTOR, type: "private" },
          date: 1_700_000_000 + updateId,
          text,
        },
      };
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

    // Verify the Customer through the real bot contact flow.
    const verifyUpdateId = nextUpdate();
    const verified = await postUpdate({
      update_id: verifyUpdateId,
      message: {
        message_id: verifyUpdateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_700_000_000 + verifyUpdateId,
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
    });
    expect(verified.status).toBe(200);
    expect(
      sendMessages(verified).some((call) =>
        String(call.body.text ?? "").includes("شماره تماس شما با موفقیت تأیید شد"),
      ),
    ).toBe(true);

    const customerRows = await database.query<{ id: string }>(
      "select id from customers where phone = $1",
      [PHONE],
    );
    const customerId = customerRows.rows[0]?.id;
    expect(customerId).toBeTruthy();
    if (!customerId) {
      throw new Error("verified Customer fixture is missing");
    }

    // Open the Persian Wallet and tap افزایش موجودی.
    const walletOpened = await postUpdate(textMessageUpdate("/wallet"));
    expect(walletOpened.status).toBe(200);
    expect(
      sendMessages(walletOpened).some((call) => {
        const text = String(call.body.text ?? "");
        return (
          text.includes("کیف پول") &&
          text.includes("موجودی قابل استفاده: 0 ستاره")
        );
      }),
    ).toBe(true);
    const topUpButton = messageButtons(walletOpened).find(
      (button) => button.text === "افزایش موجودی",
    );
    expect(topUpButton).toBeDefined();
    expect(topUpButton?.callback_data).toBe("wallet:topup");

    const topUpPrompt = await postUpdate(
      callbackUpdate(String(topUpButton?.callback_data)),
    );
    expect(topUpPrompt.status).toBe(200);
    expect(
      sendMessages(topUpPrompt).some((call) =>
        String(call.body.text ?? "").includes("مبلغ افزایش موجودی"),
      ),
    ).toBe(true);

    // Submit a valid Top-Up amount and receive the XTR-only Wallet Top-Up
    // invoice through Telegram sendInvoice.
    const topUpSubmitted = await postUpdate(textMessageUpdate("500"));
    expect(topUpSubmitted.status).toBe(200);
    const topUpInvoices = topUpSubmitted.telegram.filter(
      (call) => call.method === "sendInvoice",
    );
    expect(topUpInvoices).toHaveLength(1);
    expect(topUpInvoices[0].body).toMatchObject({
      chat_id: ACTOR,
      currency: "XTR",
      provider_token: "",
      prices: [{ label: expect.any(String), amount: TOP_UP_AMOUNT }],
    });
    const topUpPayload = String(topUpInvoices[0].body.payload ?? "");
    expect(topUpPayload.length).toBeGreaterThan(0);

    // Answer the controlled pre-checkout query and ingest the controlled
    // successful_payment update for the Top-Up invoice.
    const preCheckoutId = "pcq-s03-t03-e2e-topup-0001";
    const preCheckout = await postUpdate({
      update_id: nextUpdate(),
      pre_checkout_query: {
        id: preCheckoutId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        currency: "XTR",
        total_amount: TOP_UP_AMOUNT,
        invoice_payload: topUpPayload,
        chat_instance: "private-chat",
      },
    });
    expect(preCheckout.status).toBe(200);
    const preCheckoutAnswers = preCheckout.telegram.filter(
      (call) => call.method === "answerPreCheckoutQuery",
    );
    expect(preCheckoutAnswers).toHaveLength(1);
    expect(preCheckoutAnswers[0].body).toMatchObject({
      pre_checkout_query_id: preCheckoutId,
      ok: true,
    });

    const topUpChargeId = "tg-charge-s03-t03-e2e-topup-0001";
    const topUpSettledUpdateId = nextUpdate();
    const topUpSettledUpdate = {
      update_id: topUpSettledUpdateId,
      message: {
        message_id: topUpSettledUpdateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_767_258_400,
        successful_payment: {
          currency: "XTR",
          total_amount: TOP_UP_AMOUNT,
          invoice_payload: topUpPayload,
          telegram_payment_charge_id: topUpChargeId,
          provider_payment_charge_id: "",
        },
      },
    };
    const topUpSettled = await postUpdate(topUpSettledUpdate);
    expect(topUpSettled.status).toBe(200);
    const topUpEvents = topUpSettled.drf.filter(
      (call) => new URL(call.url).pathname === "/private/v1/payments/events",
    );
    expect(topUpEvents).toHaveLength(1);
    expect(topUpEvents[0].status).toBe(200);
    expect(parseRecordBody(topUpEvents[0].responseText).outcome).toBe("settled");

    // Equal Top-Up Wallet Credit appears in both private DRF and the Persian
    // Wallet screen, and the Top-Up creates no Order or Installment Payment.
    expect(await readWallet()).toBe(TOP_UP_AMOUNT);
    const walletAfterTopUp = await postUpdate(textMessageUpdate("/wallet"));
    expect(
      sendMessages(walletAfterTopUp).some((call) =>
        String(call.body.text ?? "").includes(
          `موجودی قابل استفاده: ${TOP_UP_AMOUNT} ستاره`,
        ),
      ),
    ).toBe(true);

    const topUpGrants = await database.query<{
      id: string;
      source: string;
      amount: number;
    }>(
      "select id, source, amount from wallet_grants where customer_id = $1 order by id",
      [customerId],
    );
    expect(
      topUpGrants.rows.map((row) => ({
        source: row.source,
        amount: Number(row.amount),
      })),
    ).toEqual([{ source: "top_up", amount: TOP_UP_AMOUNT }]);
    const topUpGrantId = topUpGrants.rows[0]?.id;
    expect(topUpGrantId).toBeTruthy();

    const noOrderAfterTopUp = await database.query<{
      orders: number;
      installments: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments",
    );
    expect(noOrderAfterTopUp.rows[0]).toEqual({ orders: 0, installments: 0 });

    // Replaying the identical update and a delayed duplicate event carrying
    // the same Telegram charge ID grant no additional Top-Up credit.
    const replayedTopUp = await postUpdate(topUpSettledUpdate);
    expect(replayedTopUp.status).toBe(200);
    expect(await readWallet()).toBe(TOP_UP_AMOUNT);

    const delayedTopUpUpdateId = nextUpdate();
    const delayedTopUp = await postUpdate({
      update_id: delayedTopUpUpdateId,
      message: {
        message_id: delayedTopUpUpdateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_767_258_410,
        successful_payment: {
          currency: "XTR",
          total_amount: TOP_UP_AMOUNT,
          invoice_payload: topUpPayload,
          telegram_payment_charge_id: topUpChargeId,
          provider_payment_charge_id: "",
        },
      },
    });
    expect(delayedTopUp.status).toBe(200);
    expect(await readWallet()).toBe(TOP_UP_AMOUNT);

    // Start intake through the Persian shop menu and answer each bot prompt
    // to lock the standard Quote.
    currentTime = NOW_MS + 30_000;
    const shop = await postUpdate(textMessageUpdate("/purchase"));
    expect(shop.status).toBe(200);
    const serviceButton = messageButtons(shop).find(
      (button) =>
        button.callback_data === "service:research-project-proposal-writing",
    );
    expect(serviceButton).toBeDefined();

    const intakeStarted = await postUpdate(
      callbackUpdate(String(serviceButton?.callback_data)),
    );
    expect(intakeStarted.status).toBe(200);
    expect(
      sendMessages(intakeStarted).some((call) =>
        String(call.body.text ?? "").includes("دانشگاه محل انجام مطالعه"),
      ),
    ).toBe(true);

    const titlePrompt = await postUpdate(
      textMessageUpdate("دانشگاه علوم پزشکی تهران"),
    );
    expect(
      sendMessages(titlePrompt).some((call) =>
        String(call.body.text ?? "").includes("عنوان طرح تحقیقاتی"),
      ),
    ).toBe(true);

    const studyTypePrompt = await postUpdate(
      textMessageUpdate("بررسی اثر داروی جدید بر فشار خون"),
    );
    const studyTypeButton = messageButtons(studyTypePrompt).find((button) =>
      String(button.callback_data ?? "").startsWith("intake:option:study_type:"),
    );
    expect(studyTypeButton).toBeDefined();

    const leadResearcherPrompt = await postUpdate(
      callbackUpdate(String(studyTypeButton?.callback_data)),
    );
    expect(
      sendMessages(leadResearcherPrompt).some((call) =>
        String(call.body.text ?? "").includes("پژوهشگر اصلی"),
      ),
    ).toBe(true);

    const otherResearchersPrompt = await postUpdate(
      textMessageUpdate("دکتر مریم کریمی"),
    );
    const skipOtherButton = messageButtons(otherResearchersPrompt).find(
      (button) => button.callback_data === "intake:skip:other_researchers",
    );
    expect(skipOtherButton).toBeDefined();

    const extraDetailsPrompt = await postUpdate(
      callbackUpdate(String(skipOtherButton?.callback_data)),
    );
    const skipExtraButton = messageButtons(extraDetailsPrompt).find(
      (button) => button.callback_data === "intake:skip:extra_details",
    );
    expect(skipExtraButton).toBeDefined();

    const giftCodePrompt = await postUpdate(
      callbackUpdate(String(skipExtraButton?.callback_data)),
    );
    const skipGiftButton = messageButtons(giftCodePrompt).find(
      (button) => button.callback_data === "intake:skip:gift_code",
    );
    expect(skipGiftButton).toBeDefined();

    const priceOffer = await postUpdate(
      callbackUpdate(String(skipGiftButton?.callback_data)),
    );
    const standardOfferButton = messageButtons(priceOffer).find((button) =>
      String(button.callback_data ?? "").endsWith(":standard"),
    );
    expect(standardOfferButton).toBeDefined();
    const offerParts = String(standardOfferButton?.callback_data ?? "").split(
      ":",
    );
    const draftId = offerParts[1];
    const draftVersion = offerParts[2];
    expect(draftId).toBeTruthy();
    expect(Number.isSafeInteger(Number(draftVersion))).toBe(true);

    const quoteLocked = await postUpdate(
      callbackUpdate(String(standardOfferButton?.callback_data)),
    );
    expect(quoteLocked.status).toBe(200);
    const quoteText = sendMessages(quoteLocked)
      .map((call) => String(call.body.text ?? ""))
      .join("\n");
    expect(quoteText).toContain(`پیش‌پرداخت: ${DEPOSIT}`);
    expect(quoteText).toContain(`پرداخت نهایی: ${DEPOSIT}`);

    // Choose maximum Wallet Credit through the Persian checkout flow and
    // observe the exact 400/0 split, capped at the 400-Star Deposit.
    const proposalUpdate = callbackUpdate(
      `checkout:${draftId}:${draftVersion}:wallet`,
    );
    const proposal = await postUpdate(proposalUpdate);
    expect(proposal.status).toBe(200);
    const proposalText = sendMessages(proposal)
      .map((call) => String(call.body.text ?? ""))
      .join("\n");
    expect(proposalText).toContain(`سهم کیف پول: ${DEPOSIT} ستاره`);
    expect(proposalText).toContain("سهم پرداخت تلگرام: 0 ستاره");
    expect(
      proposal.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    const proposalCalls = proposal.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.status === 200 &&
        parseRecordBody(call.responseText).outcome === "checkout_proposed"
      );
    });
    expect(proposalCalls).toHaveLength(1);
    expect(parseRecordBody(proposalCalls[0].responseText).split).toEqual({
      draft_id: draftId,
      funding: "wallet",
      amount_due: DEPOSIT,
      spendable_stars: TOP_UP_AMOUNT,
      wallet_amount: DEPOSIT,
      xtr_amount: 0,
    });
    expect(await readWallet()).toBe(TOP_UP_AMOUNT);

    // Confirm the split so the Deposit settles entirely from the Top-Up-funded
    // Wallet Credit without any Telegram invoice or Deposit settlement charge.
    const commitUpdate = callbackUpdate(
      `checkout-commit:${draftId}:${draftVersion}:wallet:${DEPOSIT}:0`,
    );
    const committed = await postUpdate(commitUpdate);
    expect(committed.status).toBe(200);
    const commitCalls = committed.drf.filter((call) => {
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
      committed.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(1);
    expect(await readWallet()).toBe(TOP_UP_AMOUNT - DEPOSIT);

    const walletAfterDeposit = await postUpdate(textMessageUpdate("/wallet"));
    expect(
      sendMessages(walletAfterDeposit).some((call) =>
        String(call.body.text ?? "").includes(
          `موجودی قابل استفاده: ${TOP_UP_AMOUNT - DEPOSIT} ستاره`,
        ),
      ),
    ).toBe(true);

    const orderSnapshot = async () =>
      (
        await database.query<OrderRow>(
          "select o.id, o.status, o.quote, (select json_agg(json_build_object('id', i.id, 'kind', i.kind, 'status', i.status, 'amount', i.amount) order by i.id) from installment_payments i where i.order_id = o.id) as installments from orders o order by o.id",
        )
      ).rows;

    const spendsSnapshot = async () =>
      (
        await database.query<{
          grant_id: string;
          source: string;
          amount: number;
        }>(
          "select ws.grant_id, wg.source, ws.amount from wallet_spends ws join wallet_grants wg on wg.id = ws.grant_id where ws.customer_id = $1 order by ws.grant_id",
          [customerId],
        )
      ).rows.map((row) => ({
        grant_id: row.grant_id,
        source: row.source,
        amount: Number(row.amount),
      }));

    const counts = async () =>
      (
        await database.query<{
          orders: number;
          installments: number;
          spent: number;
          active_holds: number;
          deposit_attempts: number;
          archive_work: number;
        }>(
          "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select coalesce(sum(amount), 0)::int from wallet_spends where customer_id = $1) as spent, (select count(*)::int from wallet_holds where customer_id = $1 and status = 'active') as active_holds, (select count(*)::int from settlement_attempts where subject like 'deposit:%') as deposit_attempts, (select count(*)::int from work_items where draft_id = $2 and kind = 'order_archive') as archive_work",
          [customerId, draftId],
        )
      ).rows[0];

    const expectedCounts = {
      orders: 1,
      installments: 2,
      spent: DEPOSIT,
      active_holds: 0,
      deposit_attempts: 0,
      archive_work: 1,
    };
    expect(await counts()).toEqual(expectedCounts);
    expect(await spendsSnapshot()).toEqual([
      { grant_id: topUpGrantId, source: "top_up", amount: DEPOSIT },
    ]);

    const confirmedOrders = await orderSnapshot();
    expect(confirmedOrders).toHaveLength(1);
    expect(confirmedOrders[0]?.status).toBe("awaiting_manager_acceptance");
    expect(parseJson(confirmedOrders[0]?.quote)).toMatchObject({
      total: 800,
      deposit_amount: DEPOSIT,
      final_payment_amount: DEPOSIT,
    });
    const installments = confirmedOrders[0]?.installments ?? [];
    expect(
      installments.find((item) => item.kind === "deposit"),
    ).toMatchObject({ status: "settled", amount: DEPOSIT });
    expect(
      installments.find((item) => item.kind === "final_payment"),
    ).toMatchObject({ status: "outstanding", amount: DEPOSIT });

    // Replaying the exact commit update and a fresh duplicate commit can
    // neither double-spend Wallet Credit nor create a second Order, and a
    // later delayed replay of the Top-Up charge cannot re-credit the Wallet.
    const replayedCommit = await postUpdate(commitUpdate);
    expect(replayedCommit.status).toBe(200);
    const replayCommitCalls = replayedCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(replayCommitCalls).toHaveLength(1);
    expect(replayCommitCalls[0].status).toBe(200);
    expect(parseRecordBody(replayCommitCalls[0].responseText).outcome).toBe(
      "checkout_committed",
    );
    expect(
      replayedCommit.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    expect(await counts()).toEqual(expectedCounts);
    expect(await spendsSnapshot()).toEqual([
      { grant_id: topUpGrantId, source: "top_up", amount: DEPOSIT },
    ]);
    expect(await orderSnapshot()).toEqual(confirmedOrders);
    expect(await readWallet()).toBe(TOP_UP_AMOUNT - DEPOSIT);

    const duplicateCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draftId}:${draftVersion}:wallet:${DEPOSIT}:0`,
      ),
    );
    expect(duplicateCommit.status).toBe(200);
    const duplicateCommitCalls = duplicateCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(duplicateCommitCalls).toHaveLength(1);
    expect([404, 409]).toContain(duplicateCommitCalls[0].status);
    expect(
      duplicateCommit.telegram.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    expect(await counts()).toEqual(expectedCounts);
    expect(await orderSnapshot()).toEqual(confirmedOrders);

    const lateTopUpUpdateId = nextUpdate();
    const lateTopUpReplay = await postUpdate({
      update_id: lateTopUpUpdateId,
      message: {
        message_id: lateTopUpUpdateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_767_258_420,
        successful_payment: {
          currency: "XTR",
          total_amount: TOP_UP_AMOUNT,
          invoice_payload: topUpPayload,
          telegram_payment_charge_id: topUpChargeId,
          provider_payment_charge_id: "",
        },
      },
    });
    expect(lateTopUpReplay.status).toBe(200);
    expect(await readWallet()).toBe(TOP_UP_AMOUNT - DEPOSIT);
    expect(await counts()).toEqual(expectedCounts);
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(1);

    // The real Persian quote-locked flow must present actionable funding
    // choices, and the proposed split must present a confirmation action,
    // instead of requiring the Customer to know raw callback data.
    const lockChoiceButtons = messageButtons(quoteLocked).filter((button) =>
      String(button.callback_data ?? "").startsWith(
        `checkout:${draftId}:${draftVersion}:`,
      ),
    );
    expect(
      lockChoiceButtons
        .map((button) => String(button.callback_data))
        .sort(),
    ).toEqual(
      [
        `checkout:${draftId}:${draftVersion}:wallet`,
        `checkout:${draftId}:${draftVersion}:xtr`,
      ].sort(),
    );
    const confirmButtons = messageButtons(proposal).filter((button) =>
      String(button.callback_data ?? "").startsWith(
        `checkout-commit:${draftId}:${draftVersion}:wallet:`,
      ),
    );
    expect(confirmButtons.length).toBeGreaterThan(0);
  } finally {
    await database.close();
  }
}, 30_000);
