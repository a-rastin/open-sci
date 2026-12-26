import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const REFERRER_A_PHONE = "+989121240441";
const REFERRER_B_PHONE = "+989121240442";
const INVITEE_PHONE = "+989121240443";
const REFERRER_A_ACTOR = 556_441_001;
const REFERRER_B_ACTOR = 556_441_002;
const INVITEE_ACTOR = 556_441_003;
const DEPOSIT = 400;

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  body: Record<string, any>;
  status: number;
  bodyText: string;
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

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Wallet-only Deposit confirmation freezes the latest valid Invitation Link on the Order, and a later link changes attribution only for future Orders", async () => {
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
        if (request.url.startsWith("https://django.internal/")) {
          const body = parseBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const bodyText = await response.clone().text();
          drfCalls.push({
            url: request.url,
            body,
            status: response.status,
            bodyText,
          });
          return response;
        }

        const body = parseBody(await request.clone().text());
        const method = request.url.split("/").pop() ?? "";
        telegramCalls.push({ method, body });
        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: { id: body.user_id, is_bot: false, first_name: "Customer" },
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
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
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
      return { status: response.status, body: parseBody(text), text };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
      const drfStart = drfCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );
      expect(response.status).toBe(200);
      return { drf: drfCalls.slice(drfStart) };
    };

    let nextUpdateId = 444_100;
    const nextUpdate = () => nextUpdateId++;

    const verifyContact = async (actorId: number, phoneNumber: string) => {
      const updateId = nextUpdate();
      const result = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phoneNumber },
        },
        `${updateId}:verify-contact`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("customer_active");
      return String(result.body.customer.id);
    };

    const startUpdate = (actorId: number, payload: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
          text: `/start ${payload}`,
          entities: [{ offset: 0, length: 6, type: "bot_command" }],
        },
      };
    };

    const callbackUpdate = (data: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        callback_query: {
          id: `callback-${updateId}`,
          from: { id: INVITEE_ACTOR, is_bot: false, first_name: "Customer" },
          message: {
            message_id: updateId,
            chat: { id: INVITEE_ACTOR, type: "private" },
            date: 1_700_000_000 + updateId,
          },
          chat_instance: "private-chat",
          data,
        },
      };
    };

    const referrerACustomerId = await verifyContact(
      REFERRER_A_ACTOR,
      REFERRER_A_PHONE,
    );
    const referrerBCustomerId = await verifyContact(
      REFERRER_B_ACTOR,
      REFERRER_B_PHONE,
    );
    const inviteeCustomerId = await verifyContact(
      INVITEE_ACTOR,
      INVITEE_PHONE,
    );

    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 5000, $3)",
      [
        "grant-s04-t01-wallet",
        inviteeCustomerId,
        new Date(NOW_MS).toISOString(),
      ],
    );

    const startLockedDraft = async () => {
      const startUpdateId = nextUpdate();
      const started = await postPrivate(
        "intake",
        {
          update_id: startUpdateId,
          action: "start-intake",
          actor: { telegram_id: INVITEE_ACTOR },
          chat: { id: INVITEE_ACTOR, type: "private" },
          service: "research-project-proposal-writing",
        },
        `${startUpdateId}:start-intake`,
      );
      expect(started.status).toBe(200);
      expect(started.body.outcome).toBe("draft_started");
      let draft = started.body.draft as DraftView;

      const answer = async (input: { value?: string; skip?: boolean }) => {
        const updateId = nextUpdate();
        const result = await postPrivate(
          "intake",
          {
            update_id: updateId,
            action: "answer-intake",
            actor: { telegram_id: INVITEE_ACTOR },
            chat: { id: INVITEE_ACTOR, type: "private" },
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
          actor: { telegram_id: INVITEE_ACTOR },
          chat: { id: INVITEE_ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          option: "standard",
        },
        `${selectUpdateId}:select-offer`,
      );
      expect(locked.status).toBe(200);
      expect(locked.body.outcome).toBe("quote_locked");
      expect(locked.body.quote).toMatchObject({
        deposit_amount: DEPOSIT,
        final_payment_amount: DEPOSIT,
      });
      return draft;
    };

    const readOrderHistory = async () => {
      const result = await postPrivate("orders/history", {
        action: "read-order-history",
        actor: { telegram_id: INVITEE_ACTOR },
        chat: { id: INVITEE_ACTOR, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("order_history_read");
      return result.body.orders as Array<{ id: string; service: string }>;
    };

    const confirmWalletOnlyDeposit = async (draft: DraftView) => {
      const proposal = await postUpdate(
        callbackUpdate(`checkout:${draft.id}:${draft.version}:wallet`),
      );
      const proposalCall = proposal.drf.find(
        (call) =>
          new URL(call.url).pathname === "/private/v1/payments/checkout" &&
          parseBody(call.bodyText).outcome === "checkout_proposed",
      );
      expect(proposalCall).toBeDefined();
      expect(parseBody(proposalCall?.bodyText ?? "").split).toMatchObject({
        wallet_amount: DEPOSIT,
        xtr_amount: 0,
      });

      const commit = await postUpdate(
        callbackUpdate(
          `checkout-commit:${draft.id}:${draft.version}:wallet:${DEPOSIT}:0`,
        ),
      );
      const commitCall = commit.drf.find(
        (call) =>
          new URL(call.url).pathname === "/private/v1/payments/checkout" &&
          parseBody(call.bodyText).outcome === "checkout_committed",
      );
      expect(commitCall).toBeDefined();
    };

    const readFrozenReferrer = async (orderId: string) => {
      const rows = await database.query<Record<string, unknown>>(
        "select * from orders where id = $1",
        [orderId],
      );
      expect(rows.rows).toHaveLength(1);
      return rows.rows[0]?.referrer_customer_id;
    };

    // Referrer A's valid link is the latest valid candidate before the first
    // Deposit confirms; a later invalid link must not replace it.
    const firstLink = await postUpdate(
      startUpdate(INVITEE_ACTOR, `ref_${REFERRER_A_ACTOR}`),
    );
    const firstCapture = firstLink.drf.find(
      (call) =>
        new URL(call.url).pathname === "/private/v1/referrals" &&
        call.body.action === "capture-referral",
    );
    expect(parseBody(firstCapture?.bodyText ?? "").outcome).toBe(
      "referral_recorded",
    );
    await postUpdate(startUpdate(INVITEE_ACTOR, "ref_not-a-number"));

    const firstDraft = await startLockedDraft();
    await confirmWalletOnlyDeposit(firstDraft);
    const firstHistory = await readOrderHistory();
    expect(firstHistory).toHaveLength(1);
    const firstOrderId = firstHistory[0]!.id;

    // Confirmation freezes referral A on the first Order.
    expect(await readFrozenReferrer(firstOrderId)).toBe(referrerACustomerId);

    // A later valid link from Referrer B does not rewrite the first Order.
    const secondLink = await postUpdate(
      startUpdate(INVITEE_ACTOR, `ref_${REFERRER_B_ACTOR}`),
    );
    const secondCapture = secondLink.drf.find(
      (call) =>
        new URL(call.url).pathname === "/private/v1/referrals" &&
        call.body.action === "capture-referral",
    );
    expect(parseBody(secondCapture?.bodyText ?? "").outcome).toBe(
      "referral_recorded",
    );
    expect(await readFrozenReferrer(firstOrderId)).toBe(referrerACustomerId);

    // The next Wallet-only Deposit confirmation freezes the new candidate on
    // the future Order only.
    const secondDraft = await startLockedDraft();
    await confirmWalletOnlyDeposit(secondDraft);
    const secondHistory = await readOrderHistory();
    expect(secondHistory).toHaveLength(2);
    const secondOrderId = secondHistory.find(
      (order) => order.id !== firstOrderId,
    )?.id;
    expect(secondOrderId).toBeTruthy();
    expect(await readFrozenReferrer(firstOrderId)).toBe(referrerACustomerId);
    expect(await readFrozenReferrer(String(secondOrderId))).toBe(
      referrerBCustomerId,
    );
  } finally {
    await database.close();
  }
}, 30_000);
