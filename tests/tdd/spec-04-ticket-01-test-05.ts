import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const REFERRER_A_PHONE = "+989121240451";
const REFERRER_B_PHONE = "+989121240452";
const INVITEE_PHONE = "+989121240453";
const REFERRER_A_ACTOR = 556_451_001;
const REFERRER_B_ACTOR = 556_451_002;
const INVITEE_ACTOR = 556_451_003;
const NEW_INVITEE_ACTOR = 556_451_004;
const DEPOSIT = 400;

type TelegramCall = {
  method: string;
  body: Record<string, any>;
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
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a stale Deposit confirmation after transfer cannot create an Order, verification applies the deferred Invitation Link candidate to the new active association, and replaying the confirmed XTR Deposit cannot change the frozen attribution", async () => {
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
      const telegramStart = telegramCalls.length;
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
      return {
        drf: drfCalls.slice(drfStart),
        telegram: telegramCalls.slice(telegramStart),
      };
    };

    let nextUpdateId = 454_100;
    const nextUpdate = () => nextUpdateId++;

    const verifyContact = async (actorId: number, phoneNumber: string) => {
      const updateId = nextUpdate();
      return postPrivate(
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
    };

    const startUpdate = (actorId: number, payload?: string) => {
      const updateId = nextUpdate();
      return {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
          text: payload === undefined ? "/start" : `/start ${payload}`,
          entities: [{ offset: 0, length: 6, type: "bot_command" }],
        },
      };
    };

    const callbackUpdate = (actorId: number, data: string) => {
      const updateId = nextUpdate();
      return {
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
      };
    };

    const startLockedDraft = async (actorId: number) => {
      const startUpdateId = nextUpdate();
      const started = await postPrivate(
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
      return draft;
    };

    const issueXtrDepositInvoice = async (
      actorId: number,
      draft: DraftView,
    ) => {
      const proposal = await postUpdate(
        callbackUpdate(actorId, `checkout:${draft.id}:${draft.version}:xtr`),
      );
      const proposalCall = proposal.drf.find(
        (call) =>
          new URL(call.url).pathname === "/private/v1/payments/checkout" &&
          parseBody(call.bodyText).outcome === "checkout_proposed",
      );
      expect(proposalCall).toBeDefined();
      expect(parseBody(proposalCall?.bodyText ?? "").split).toMatchObject({
        wallet_amount: 0,
        xtr_amount: DEPOSIT,
      });

      const commit = await postUpdate(
        callbackUpdate(
          actorId,
          `checkout-commit:${draft.id}:${draft.version}:xtr:0:${DEPOSIT}`,
        ),
      );
      const commitCall = commit.drf.find(
        (call) =>
          new URL(call.url).pathname === "/private/v1/payments/checkout" &&
          parseBody(call.bodyText).outcome === "invoice_issued",
      );
      expect(commitCall).toBeDefined();
      const invoiceCall = commit.telegram.find(
        (call) => call.method === "sendInvoice",
      );
      const payload = String(invoiceCall?.body.payload ?? "");
      expect(payload.length).toBeGreaterThan(0);

      const preCheckout = await postUpdate({
        update_id: nextUpdate(),
        pre_checkout_query: {
          id: `pcq-s04-t01-${payload}`,
          from: { id: actorId },
          currency: "XTR",
          total_amount: DEPOSIT,
          invoice_payload: payload,
        },
      });
      expect(
        preCheckout.telegram.some(
          (call) =>
            call.method === "answerPreCheckoutQuery" &&
            call.body.pre_checkout_query_id === `pcq-s04-t01-${payload}` &&
            call.body.ok === true,
        ),
      ).toBe(true);
      return payload;
    };

    const payDeposit = async (
      actorId: number,
      payload: string,
      chargeId: string,
    ) => {
      const updateId = nextUpdate();
      const paymentUpdate = {
        update_id: updateId,
        message: {
          message_id: updateId,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
          successful_payment: {
            currency: "XTR",
            total_amount: DEPOSIT,
            invoice_payload: payload,
            telegram_payment_charge_id: chargeId,
            provider_payment_charge_id: "",
          },
        },
      };
      const result = await postUpdate(paymentUpdate);
      const eventCall = result.drf.find(
        (call) => new URL(call.url).pathname === "/private/v1/payments/events",
      );
      expect(eventCall).toBeDefined();
      return parseBody(eventCall?.bodyText ?? "");
    };

    const readFrozenReferrer = async (orderId: string) => {
      const rows = await database.query<Record<string, unknown>>(
        "select referrer_customer_id from orders where id = $1",
        [orderId],
      );
      expect(rows.rows).toHaveLength(1);
      return rows.rows[0]?.referrer_customer_id;
    };

    const referrerACustomerId = String(
      (await verifyContact(REFERRER_A_ACTOR, REFERRER_A_PHONE)).body.customer
        ?.id ?? "",
    );
    const referrerBCustomerId = String(
      (await verifyContact(REFERRER_B_ACTOR, REFERRER_B_PHONE)).body.customer
        ?.id ?? "",
    );
    expect(referrerACustomerId.length).toBeGreaterThan(0);
    expect(referrerBCustomerId.length).toBeGreaterThan(0);

    // The invitee's incumbent Telegram account opens a live XTR Deposit
    // attempt and receives pre-checkout approval.
    const incumbentVerification = await verifyContact(
      INVITEE_ACTOR,
      INVITEE_PHONE,
    );
    expect(incumbentVerification.status).toBe(200);
    const inviteeCustomerId = String(
      incumbentVerification.body.customer?.id ?? "",
    );
    expect(inviteeCustomerId.length).toBeGreaterThan(0);
    const staleDraft = await startLockedDraft(INVITEE_ACTOR);
    const stalePayload = await issueXtrDepositInvoice(
      INVITEE_ACTOR,
      staleDraft,
    );

    // A new Telegram account opens Referrer A's Invitation Link before it has
    // verified access. The candidate is deferred and cannot count yet.
    const openedLink = await postUpdate(
      startUpdate(NEW_INVITEE_ACTOR, `ref_${REFERRER_A_ACTOR}`),
    );
    const captureCall = openedLink.drf.find(
      (call) =>
        new URL(call.url).pathname === "/private/v1/referrals" &&
        call.body.action === "capture-referral",
    );
    expect(parseBody(captureCall?.bodyText ?? "").outcome).toBe(
      "referral_recorded",
    );
    const beforeVerification = await postPrivate("referrals", {
      action: "read-referral-stats",
      actor: { telegram_id: REFERRER_A_ACTOR },
      chat: { id: REFERRER_A_ACTOR, type: "private" },
    });
    expect(beforeVerification.body.stats).toMatchObject({
      invited_customers: 0,
    });

    // Verifying the existing Customer's phone requires the incumbent's
    // approval. The deferred candidate must be applied once the new active
    // association is verified.
    const pendingTransfer = await verifyContact(
      NEW_INVITEE_ACTOR,
      INVITEE_PHONE,
    );
    expect(pendingTransfer.status).toBe(202);
    expect(pendingTransfer.body.outcome).toBe("transfer_pending");
    const approvalUpdateId = nextUpdate();
    const approved = await postPrivate(
      "customer-identity/approve-transfer",
      {
        update_id: approvalUpdateId,
        action: "approve-transfer",
        actor: { telegram_id: INVITEE_ACTOR },
        chat: { id: INVITEE_ACTOR, type: "private" },
        approval_token: String(pendingTransfer.body.approval_token ?? ""),
      },
      `${approvalUpdateId}:approve-transfer`,
    );
    expect(approved.status).toBe(200);
    expect(approved.body.outcome).toBe("transfer_approved");

    // The old payer's late successful payment is stale: it is compensated
    // without creating an Order or assigning attribution.
    const stalePayment = await payDeposit(
      INVITEE_ACTOR,
      stalePayload,
      "tg-charge-s04-t01-stale-deposit-0001",
    );
    expect(stalePayment.outcome).not.toBe("settled");
    expect(stalePayment.outcome).toBe("compensation_recorded");
    const replayedStale = await payDeposit(
      INVITEE_ACTOR,
      stalePayload,
      "tg-charge-s04-t01-stale-deposit-0001",
    );
    expect(replayedStale.outcome).toBe("duplicate");
    const ordersAfterStale = await database.query("select id from orders");
    expect(ordersAfterStale.rows).toHaveLength(0);

    // Leaving the old draft clears it so the newly active Telegram account can
    // build its own Order Draft.
    const clearUpdateId = nextUpdate();
    const cleared = await postPrivate(
      "intake",
      {
        update_id: clearUpdateId,
        action: "discard-intake",
        actor: { telegram_id: NEW_INVITEE_ACTOR },
        chat: { id: NEW_INVITEE_ACTOR, type: "private" },
      },
      `${clearUpdateId}:discard-intake`,
    );
    expect(cleared.status).toBe(200);
    expect(cleared.body.outcome).toBe("draft_discarded");

    // The new active association confirms its first Deposit by XTR. The latest
    // valid Invitation Link candidate recorded for the Customer before this
    // confirmation must be frozen on the Order.
    const verifiedDraft = await startLockedDraft(NEW_INVITEE_ACTOR);
    const verifiedPayload = await issueXtrDepositInvoice(
      NEW_INVITEE_ACTOR,
      verifiedDraft,
    );
    const settled = await payDeposit(
      NEW_INVITEE_ACTOR,
      verifiedPayload,
      "tg-charge-s04-t01-verified-deposit-0001",
    );
    expect(settled.outcome).toBe("settled");
    const orderId = String(settled.order?.id ?? "");
    expect(orderId.length).toBeGreaterThan(0);
    expect(await readFrozenReferrer(orderId)).toBe(referrerACustomerId);

    // A later valid link changes only future Orders, and replaying the
    // confirmed Deposit payment cannot create a second Order or change the
    // first Order's frozen attribution.
    const laterLink = await postUpdate(
      startUpdate(NEW_INVITEE_ACTOR, `ref_${REFERRER_B_ACTOR}`),
    );
    const laterCapture = laterLink.drf.find(
      (call) =>
        new URL(call.url).pathname === "/private/v1/referrals" &&
        call.body.action === "capture-referral",
    );
    expect(parseBody(laterCapture?.bodyText ?? "").outcome).toBe(
      "referral_recorded",
    );
    const replay = await payDeposit(
      NEW_INVITEE_ACTOR,
      verifiedPayload,
      "tg-charge-s04-t01-verified-deposit-0001",
    );
    expect(replay.outcome).toBe("duplicate");
    const finalOrders = await database.query<{ id: string }>(
      "select id from orders",
    );
    expect(finalOrders.rows).toHaveLength(1);
    expect(finalOrders.rows[0]?.id).toBe(orderId);
    expect(await readFrozenReferrer(orderId)).toBe(referrerACustomerId);
  } finally {
    await database.close();
  }
}, 30_000);
