import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const PHONE_DIGITS = "989121260602";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555_123_456;
const NEW_ACTOR = 555_123_457;

type DraftView = {
  id: string;
  version: number;
  step: string;
  offer?: {
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: { deposit_amount?: number } | null;
};

type ResponseBody = {
  outcome?: string;
  draft?: DraftView;
  quote?: Record<string, unknown>;
  invoice?: {
    currency?: unknown;
    provider_token?: unknown;
    payload?: unknown;
    prices?: Array<{ amount?: unknown }>;
  };
  [key: string]: unknown;
};

type InstallmentView = {
  id?: unknown;
  kind?: unknown;
  status?: unknown;
  amount?: unknown;
};

type OrderView = {
  id?: unknown;
  status?: unknown;
  quote?: Record<string, unknown>;
  installments?: InstallmentView[];
};

type PaymentEventBody = {
  outcome?: unknown;
  order?: OrderView;
};

type TelegramCall = {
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

const parseBody = (text: string): ResponseBody =>
  text ? (JSON.parse(text) as ResponseBody) : {};

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("an authenticated native refunded_payment arriving after the same Telegram charge ID settled records a durable refund outcome without applying the charge twice, changing the Order or installments, or gating on membership or the current association", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];
    let membershipMode: "member" | "left" = "member";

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
        telegramCalls.push({ method, body });

        if (method === "getChatMember") {
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                status: membershipMode === "member" ? "member" : "left",
                user: {
                  id: body.user_id,
                  is_bot: false,
                  first_name: "Customer",
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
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
      idempotencyKey: string,
    ) => {
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        text,
        body: parseBody(text),
      };
    };

    const postUpdate = (update: Record<string, unknown>) =>
      handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify(update),
        }),
      );

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 1001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "1001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startIntake = await postPrivate(
      "intake",
      {
        update_id: 1002,
        action: "start-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        service: "research-project-proposal-writing",
      },
      "1002:start-intake",
    );
    expect(startIntake.status).toBe(200);
    expect(startIntake.body.outcome).toBe("draft_started");
    let draft = startIntake.body.draft as DraftView;

    let nextUpdateId = 1003;
    const answer = async (
      current: DraftView,
      input: { value?: string; skip?: boolean },
    ): Promise<DraftView> => {
      const updateId = nextUpdateId++;
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: current.id,
          version: current.version,
          field: current.step,
          ...input,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      return result.body.draft as DraftView;
    };

    draft = await answer(draft, { value: "دانشگاه علوم پزشکی تهران" });
    draft = await answer(draft, { value: "بررسی اثر داروی جدید بر فشار خون" });
    draft = await answer(draft, { value: "مقطعی (Cross-sectional)" });
    draft = await answer(draft, { value: "دکتر مریم کریمی" });
    draft = await answer(draft, { skip: true });
    draft = await answer(draft, { skip: true });
    draft = await answer(draft, { skip: true });
    expect(draft.step).toBe("price_offer");
    expect(draft.offer?.alternatives?.standard).toEqual({
      total: 800,
      delivery_days: 7,
    });

    const selectUpdateId = nextUpdateId++;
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
    expect(locked.body.quote).toMatchObject({
      service: "research-project-proposal-writing",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const startSettlement = await postPrivate(
      "payments/start-settlement",
      {
        update_id: 2001,
        action: "start-settlement",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "xtr",
      },
      "2001:start-settlement",
    );
    expect(startSettlement.status).toBe(200);
    expect(startSettlement.body.outcome).toBe("invoice_issued");
    expect(startSettlement.body.invoice?.prices?.[0]?.amount).toBe(400);
    const payloadToken = String(startSettlement.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    // Approve the issued Deposit attempt, then settle it while the payer is no
    // longer in the channel.
    const preCheckout = await postUpdate({
      update_id: 3001,
      pre_checkout_query: {
        id: "pcq-s03-t02-refund-after-success",
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        currency: "XTR",
        total_amount: 400,
        invoice_payload: payloadToken,
        chat_instance: "private-chat",
      },
    });
    expect(preCheckout.status).toBe(200);
    const answers = telegramCalls
      .filter((call) => call.method === "answerPreCheckoutQuery")
      .map((call) => call.body);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-s03-t02-refund-after-success",
      ok: true,
    });

    const chargeId = "tg-charge-s03-t02-refund-after-success-0001";
    const paymentUpdate = (
      kind: "successful_payment" | "refunded_payment",
      updateId: number,
      actorId: number,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_767_258_400,
        [kind]: {
          currency: "XTR",
          total_amount: 400,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    });

    membershipMode = "left";
    const successDrfStart = drfCalls.length;
    const successResponse = await postUpdate(
      paymentUpdate("successful_payment", 4001, ACTOR),
    );
    expect(successResponse.status).toBe(200);
    const successEvents = drfCalls
      .slice(successDrfStart)
      .filter((call) => call.url.endsWith("/private/v1/payments/events"));
    expect(successEvents).toHaveLength(1);
    expect(successEvents[0].status).toBe(200);
    const settled = parseRecordBody(
      successEvents[0].responseText,
    ) as PaymentEventBody;
    expect(settled.outcome).toBe("settled");
    const order = settled.order;
    expect(order?.status).toBe("awaiting_manager_acceptance");
    expect(typeof order?.id).toBe("string");
    expect(order?.installments).toHaveLength(2);
    const orderId = String(order?.id ?? "");
    const installments = order?.installments ?? [];
    expect(
      installments.find((item) => item.kind === "deposit"),
    ).toMatchObject({ status: "settled", amount: 400 });
    expect(
      installments.find((item) => item.kind === "final_payment"),
    ).toMatchObject({ status: "outstanding", amount: 400 });

    // Transfer the Customer to a new Telegram account so the original payer
    // has no current association when the refund event arrives.
    const pending = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 5001,
        action: "verify-contact",
        actor: { telegram_id: NEW_ACTOR },
        chat: { id: NEW_ACTOR, type: "private" },
        contact: { user_id: NEW_ACTOR, phone_number: PHONE },
      },
      "5001:verify-contact",
    );
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const approval = await postPrivate(
      "customer-identity/approve-transfer",
      {
        update_id: 5002,
        action: "approve-transfer",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        approval_token: String(pending.body.approval_token ?? ""),
      },
      "5002:approve-transfer",
    );
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

    const orderSnapshot = async () =>
      (
        await database.query<{
          id: string;
          status: string;
          quote: unknown;
          installments: unknown;
        }>(
          "select o.id, o.status, o.quote, (select json_agg(json_build_object('id', i.id, 'kind', i.kind, 'status', i.status, 'amount', i.amount) order by i.id) from installment_payments i where i.order_id = o.id) as installments from orders o order by o.id",
        )
      ).rows;
    const beforeRefund = await orderSnapshot();
    expect(beforeRefund).toHaveLength(1);
    expect(beforeRefund[0]?.id).toBe(orderId);
    expect(beforeRefund[0]?.status).toBe("awaiting_manager_acceptance");

    // The refund event from the revoked account and after leaving the channel
    // must be ingested and recorded as a refund without gating or re-applying
    // the charge.
    const refundDrfStart = drfCalls.length;
    const telegramStart = telegramCalls.length;
    const refundResponse = await postUpdate(
      paymentUpdate("refunded_payment", 4002, ACTOR),
    );
    expect(refundResponse.status).toBe(200);
    const refundText = await refundResponse.text();

    expect(
      telegramCalls
        .slice(telegramStart)
        .filter((call) => call.method === "getChatMember"),
    ).toHaveLength(0);

    const refundEvents = drfCalls
      .slice(refundDrfStart)
      .filter((call) => call.url.endsWith("/private/v1/payments/events"));
    expect(refundEvents).toHaveLength(1);
    const refundEvent = refundEvents[0];
    expect(refundEvent.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(refundEvent.body).toMatchObject({
      action: "ingest-payment-event",
      kind: "refunded_payment",
    });
    expect(refundEvent.status).toBe(200);
    const refundResult = parseRecordBody(
      refundEvent.responseText,
    ) as PaymentEventBody;
    expect(refundResult.outcome).toBe("refund_recorded");

    // The refund outcome is durable on the recorded charge, and the settled
    // Order and its installments are untouched.
    const events = await database.query<{ kind: string; outcome: string }>(
      "select kind, outcome from payment_events where telegram_charge_id = $1",
      [chargeId],
    );
    expect(events.rows).toEqual([expect.objectContaining({ outcome: "refund_recorded" })]);
    const counts = await database.query<{
      orders: number;
      installments: number;
      charges: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments, (select count(*)::int from payment_events) as charges",
    );
    expect(counts.rows[0]).toEqual({
      orders: 1,
      installments: 2,
      charges: 1,
    });
    expect(await orderSnapshot()).toEqual(beforeRefund);

    for (const exposed of [refundText, refundEvent.responseText]) {
      expect(exposed).not.toContain(chargeId);
      expect(exposed).not.toContain(payloadToken);
      expect(exposed).not.toContain(PHONE_DIGITS);
      expect(exposed).not.toContain(WORKLOAD_CREDENTIAL);
      expect(exposed).not.toContain(String(ACTOR));
    }
  } finally {
    await database.close();
  }
}, 30_000);
