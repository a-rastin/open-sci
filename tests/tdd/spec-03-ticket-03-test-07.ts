import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121230850";
const OTHER_PHONE = "+989121230851";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_850;
const OTHER_ACTOR = 555_123_851;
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
  quote?: {
    draft_id?: string;
    total?: number;
    delivery_days?: number;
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

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const parseJson = (value: unknown): unknown =>
  typeof value === "string" ? JSON.parse(value) : value;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("committing a confirmed full-Wallet Deposit split checks draft eligibility and settles through the locked Quote without any Telegram invoice or settlement attempt, consumes only the Wallet Credit needed, atomically confirms the Order with settled Deposit and outstanding Final Payment installments, and rejects stale, foreign, expired, fresh duplicate, or replayed commits without settling twice or creating another Order", async () => {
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

    const readWallet = async (actorId = ACTOR) => {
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

    const verifyContact = async (
      updateId: number,
      actorId: number,
      phone: string,
    ) => {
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
    };

    await verifyContact(110_001, ACTOR, PHONE);
    await verifyContact(110_002, OTHER_ACTOR, OTHER_PHONE);

    const customerRows = await database.query<{ id: string }>(
      "select id from customers where phone = $1",
      [PHONE],
    );
    const customerId = customerRows.rows[0]?.id;
    expect(customerId).toBeTruthy();
    if (!customerId) {
      throw new Error("verified Customer fixture is missing");
    }

    // A single controlled Gift Code grant of 500 Stars exceeds the 400-Star
    // Deposit, so maximum Wallet Credit covers it fully and only 400 Stars may
    // be consumed.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 500, $3)",
      ["grant-s03-t03-wallet-settle-1", customerId, new Date(NOW_MS).toISOString()],
    );
    expect(await readWallet()).toBe(500);

    let nextUpdateId = 110_100;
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

    const startLockedDraft = async (actorId: number, startUpdateId: number) => {
      const startIntake = await postPrivate(
        "intake",
        {
          update_id: startUpdateId,
          action: "start-intake",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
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
            actor: { telegram_id: actorId },
            chat: { id: actorId, type: "private" },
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
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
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

    const callbackUpdate = (
      data: string,
      actorId = ACTOR,
      updateId = nextUpdate(),
    ) => ({
      update_id: updateId,
      callback_query: {
        id: `callback-${updateId}`,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        message: {
          message_id: updateId,
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
        },
        chat_instance: "private-chat",
        data,
      },
    });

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
          attempts: number;
        }>(
          "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from settlement_attempts) as attempts",
        )
      ).rows[0];

    const { draft, quote } = await startLockedDraft(ACTOR, 110_200);

    // Propose the maximum-Wallet split: all 400 Stars of the Deposit from
    // Wallet Credit and zero XTR, with no invoice or attempt.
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
      spendable_stars: 500,
      wallet_amount: DEPOSIT,
      xtr_amount: 0,
    });

    // A stale draft version cannot settle or spend Wallet Credit.
    const staleVersionCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version + 1}:wallet:${DEPOSIT}:0`,
      ),
    );
    expect(staleVersionCommit.status).toBe(200);
    const staleVersionCalls = staleVersionCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(staleVersionCalls).toHaveLength(1);
    expect(staleVersionCalls[0].status).toBe(409);
    expect(parseRecordBody(staleVersionCalls[0].responseText).outcome).toBe(
      "stale_version",
    );
    expect(await counts()).toEqual({ orders: 0, installments: 0, attempts: 0 });
    expect(await readWallet()).toBe(500);

    // A different Customer cannot commit another Customer's draft.
    const foreignCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version}:wallet:${DEPOSIT}:0`,
        OTHER_ACTOR,
      ),
    );
    expect(foreignCommit.status).toBe(200);
    const foreignCalls = foreignCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(foreignCalls).toHaveLength(1);
    expect(foreignCalls[0].status).toBe(404);
    expect(parseRecordBody(foreignCalls[0].responseText).outcome).toBe(
      "not_found",
    );
    expect(await counts()).toEqual({ orders: 0, installments: 0, attempts: 0 });
    expect(await readWallet()).toBe(500);

    // Commit the confirmed 400/0 split through the Persian bot and private
    // DRF. The Deposit settles from Wallet Credit only: no Telegram invoice
    // is sent, no settlement attempt is recorded, and the Order with its
    // locked Quote and two Installment Payments is confirmed atomically.
    const commitUpdate = callbackUpdate(
      `checkout-commit:${draft.id}:${draft.version}:wallet:${DEPOSIT}:0`,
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
    expect(commitCalls[0].method).toBe("POST");
    expect(commitCalls[0].authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(commitCalls[0].body).toMatchObject({
      action: "commit-checkout",
      actor: { telegram_id: ACTOR },
      chat: { id: ACTOR, type: "private" },
      draft_id: draft.id,
      version: draft.version,
      funding: "wallet",
      expected_split: {
        wallet_amount: DEPOSIT,
        xtr_amount: 0,
      },
    });
    expect(commitCalls[0].status).toBe(200);
    expect(parseRecordBody(commitCalls[0].responseText).outcome).toBe(
      "checkout_committed",
    );
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
    expect(await counts()).toEqual({ orders: 1, installments: 2, attempts: 0 });

    const afterCommit = await orderSnapshot();
    expect(afterCommit).toHaveLength(1);
    expect(afterCommit[0]?.status).toBe("awaiting_manager_acceptance");
    expect(parseJson(afterCommit[0]?.quote)).toEqual(quote);
    const installments = afterCommit[0]?.installments ?? [];
    expect(
      installments.find((item) => item.kind === "deposit"),
    ).toMatchObject({ status: "settled", amount: DEPOSIT });
    expect(
      installments.find((item) => item.kind === "final_payment"),
    ).toMatchObject({ status: "outstanding", amount: DEPOSIT });
    expect(await readWallet()).toBe(100);

    // Replaying the exact same Telegram update returns the durable outcome
    // and neither settles again nor spends more credit.
    const replayed = await postUpdate(commitUpdate);
    expect(replayed.status).toBe(200);
    const replayCalls = replayed.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(replayCalls).toHaveLength(1);
    expect(replayCalls[0].status).toBe(200);
    expect(parseRecordBody(replayCalls[0].responseText).outcome).toBe(
      "checkout_committed",
    );
    expect(await counts()).toEqual({ orders: 1, installments: 2, attempts: 0 });
    expect(await orderSnapshot()).toEqual(afterCommit);
    expect(await readWallet()).toBe(100);

    // A fresh commit against the already-settled draft cannot create another
    // Order or spend more credit.
    const duplicateCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${draft.id}:${draft.version}:wallet:${DEPOSIT}:0`,
      ),
    );
    expect(duplicateCommit.status).toBe(200);
    const duplicateCalls = duplicateCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(duplicateCalls).toHaveLength(1);
    expect([404, 409]).toContain(duplicateCalls[0].status);
    expect(parseRecordBody(duplicateCalls[0].responseText).outcome).not.toBe(
      "checkout_committed",
    );
    expect(await counts()).toEqual({ orders: 1, installments: 2, attempts: 0 });
    expect(await orderSnapshot()).toEqual(afterCommit);
    expect(await readWallet()).toBe(100);

    // Prepare another fully Wallet-covered draft, then let it expire before
    // commitment. Expiry prevents settlement and leaves the Order history and
    // Wallet balance unchanged.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 300, $3)",
      [
        "grant-s03-t03-wallet-settle-2",
        customerId,
        new Date(currentTime).toISOString(),
      ],
    );
    expect(await readWallet()).toBe(400);
    const second = await startLockedDraft(ACTOR, 110_900);
    const secondProposal = await postUpdate(
      callbackUpdate(`checkout:${second.draft.id}:${second.draft.version}:wallet`),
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
    expect(parseRecordBody(secondProposalCalls[0].responseText).split).toMatchObject(
      {
        wallet_amount: DEPOSIT,
        xtr_amount: 0,
      },
    );

    currentTime = NOW_MS + 60 * 60 * 1000;
    const expiredCommit = await postUpdate(
      callbackUpdate(
        `checkout-commit:${second.draft.id}:${second.draft.version}:wallet:${DEPOSIT}:0`,
      ),
    );
    expect(expiredCommit.status).toBe(200);
    const expiredCalls = expiredCommit.drf.filter((call) => {
      const pathname = new URL(call.url).pathname;
      return (
        pathname === "/private/v1/payments/checkout" &&
        call.body.action === "commit-checkout"
      );
    });
    expect(expiredCalls).toHaveLength(1);
    expect(expiredCalls[0].status).toBe(409);
    expect(parseRecordBody(expiredCalls[0].responseText).outcome).toBe(
      "draft_expired",
    );
    expect(await counts()).toEqual({ orders: 1, installments: 2, attempts: 0 });
    expect(await orderSnapshot()).toEqual(afterCommit);
    expect(await readWallet()).toBe(400);
    expect(
      telegramCalls.filter((call) => call.method === "sendInvoice"),
    ).toHaveLength(0);
  } finally {
    await database.close();
  }
}, 30_000);
