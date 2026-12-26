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

test("duplicate Telegram payment charge IDs across distinct authenticated updates apply once, leave one Order and its two Installment Payments intact, and acknowledge the duplicate idempotently", async () => {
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

    let nextIntakeUpdateId = 1001;
    const postIntake = async (
      action: string,
      fields: Record<string, unknown>,
    ) => {
      const updateId = nextIntakeUpdateId++;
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
    nextIntakeUpdateId = 1002;

    const createLockedDraft = async () => {
      const startIntake = await postIntake("start-intake", {
        service: "research-project-proposal-writing",
      });
      expect(startIntake.status).toBe(200);
      expect(startIntake.body.outcome).toBe("draft_started");
      let draft = startIntake.body.draft as DraftView;

      const answer = async (input: { value?: string; skip?: boolean }) => {
        const result = await postIntake("answer-intake", {
          draft_id: draft.id,
          version: draft.version,
          field: draft.step,
          ...input,
        });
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
      expect(draft.offer?.alternatives?.standard).toEqual({
        total: 800,
        delivery_days: 7,
      });

      const locked = await postIntake("select-offer", {
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      });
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
      return draft;
    };

    const startSettlement = async (
      updateId: number,
      draft: DraftView,
    ): Promise<{ invoicePayload: string }> => {
      const result = await postPrivate(
        "payments/start-settlement",
        {
          update_id: updateId,
          action: "start-settlement",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          funding: "xtr",
        },
        `${updateId}:start-settlement`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("invoice_issued");
      expect(result.body.invoice?.prices?.[0]?.amount).toBe(400);
      const invoicePayload = String(result.body.invoice?.payload ?? "");
      expect(invoicePayload.length).toBeGreaterThan(0);
      return { invoicePayload };
    };

    const approveCheckout = async (input: {
      updateId: number;
      queryId: string;
      payload: string;
    }) => {
      const telegramStart = telegramCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify({
            update_id: input.updateId,
            pre_checkout_query: {
              id: input.queryId,
              from: { id: ACTOR, is_bot: false, first_name: "Customer" },
              currency: "XTR",
              total_amount: 400,
              invoice_payload: input.payload,
              chat_instance: "private-chat",
            },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const answers = telegramCalls
        .slice(telegramStart)
        .filter((call) => call.method === "answerPreCheckoutQuery")
        .map((call) => call.body);
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({
        pre_checkout_query_id: input.queryId,
        ok: true,
      });
    };

    const sendSuccessfulPayment = async (input: {
      updateId: number;
      chargeId: string;
      payload: string;
    }) => {
      const drfStart = drfCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify({
            update_id: input.updateId,
            message: {
              message_id: input.updateId,
              from: { id: ACTOR, is_bot: false, first_name: "Customer" },
              chat: { id: ACTOR, type: "private" },
              date: 1_767_258_400,
              successful_payment: {
                currency: "XTR",
                total_amount: 400,
                invoice_payload: input.payload,
                telegram_payment_charge_id: input.chargeId,
                provider_payment_charge_id: "",
              },
            },
          }),
        }),
      );
      const text = await response.text();
      const events = drfCalls
        .slice(drfStart)
        .filter((call) => call.url.endsWith("/private/v1/payments/events"));
      return { response, text, events };
    };

    const chargeId = "tg-charge-s03-t02-duplicate-0001";

    const firstDraft = await createLockedDraft();
    const firstInvoice = await startSettlement(2001, firstDraft);
    await approveCheckout({
      updateId: 3001,
      queryId: "pcq-s03-t02-duplicate-attempt-1",
      payload: firstInvoice.invoicePayload,
    });

    membershipMode = "left";
    const firstSuccess = await sendSuccessfulPayment({
      updateId: 4001,
      chargeId,
      payload: firstInvoice.invoicePayload,
    });
    expect(firstSuccess.response.status).toBe(200);
    expect(firstSuccess.events).toHaveLength(1);
    const firstEvent = firstSuccess.events[0];
    expect(firstEvent.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(firstEvent.body).toMatchObject({
      action: "ingest-payment-event",
      kind: "successful_payment",
    });
    expect(firstEvent.status).toBe(200);
    const settled = parseRecordBody(
      firstEvent.responseText,
    ) as PaymentEventBody;
    expect(settled.outcome).toBe("settled");
    const order = settled.order;
    expect(order?.status).toBe("awaiting_manager_acceptance");
    expect(typeof order?.id).toBe("string");
    const orderId = String(order?.id ?? "");
    const installments = order?.installments ?? [];
    expect(installments).toHaveLength(2);
    const deposit = installments.find((item) => item.kind === "deposit");
    const finalPayment = installments.find(
      (item) => item.kind === "final_payment",
    );
    expect(deposit).toMatchObject({ status: "settled", amount: 400 });
    expect(finalPayment).toMatchObject({
      status: "outstanding",
      amount: 400,
    });
    const depositId = String(deposit?.id ?? "");
    const finalPaymentId = String(finalPayment?.id ?? "");

    // A second live Draft gets its own active invoice attempt, so a different
    // distinct update carrying the same charge ID could otherwise settle it.
    membershipMode = "member";
    const secondDraft = await createLockedDraft();
    const secondInvoice = await startSettlement(2002, secondDraft);
    expect(secondInvoice.invoicePayload).not.toBe(
      firstInvoice.invoicePayload,
    );
    await approveCheckout({
      updateId: 3002,
      queryId: "pcq-s03-t02-duplicate-attempt-2",
      payload: secondInvoice.invoicePayload,
    });

    // A distinct authenticated update reuses the Telegram charge ID against
    // the second live attempt. It must be acknowledged idempotently without
    // applying the charge a second time.
    membershipMode = "left";
    const duplicate = await sendSuccessfulPayment({
      updateId: 4002,
      chargeId,
      payload: secondInvoice.invoicePayload,
    });
    expect(duplicate.response.status).toBe(200);
    expect(duplicate.events).toHaveLength(1);
    const duplicateEvent = duplicate.events[0];
    expect(duplicateEvent.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(duplicateEvent.body).toMatchObject({
      action: "ingest-payment-event",
      kind: "successful_payment",
    });
    expect(duplicateEvent.status).toBe(200);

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

    // The second Draft and its active attempt remain live and unchanged; no
    // Order or settlement was created for it from the duplicate charge.
    const stillActive = await postPrivate(
      "payments/start-settlement",
      {
        update_id: 2003,
        action: "start-settlement",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: secondDraft.id,
        version: secondDraft.version,
        funding: "xtr",
      },
      "2003:start-settlement",
    );
    expect(stillActive.status).toBe(200);
    expect(stillActive.body.outcome).toBe("invoice_issued");
    expect(stillActive.body.invoice?.payload).toBe(
      secondInvoice.invoicePayload,
    );

    for (const exposed of [
      duplicate.text,
      duplicateEvent.responseText,
      firstSuccess.text,
      firstEvent.responseText,
    ]) {
      expect(exposed).not.toContain(chargeId);
      expect(exposed).not.toContain(firstInvoice.invoicePayload);
      expect(exposed).not.toContain(secondInvoice.invoicePayload);
      expect(exposed).not.toContain(PHONE_DIGITS);
      expect(exposed).not.toContain(WORKLOAD_CREDENTIAL);
      expect(exposed).not.toContain(String(ACTOR));
    }

    // The duplicate outcome is reported distinctly from the first settlement
    // while preserving the single applied Order.
    const duplicateResult = parseRecordBody(
      duplicateEvent.responseText,
    ) as PaymentEventBody;
    expect(duplicateResult.outcome).toBe("duplicate");
    if (duplicateResult.order !== undefined) {
      expect(duplicateResult.order.id).toBe(orderId);
      expect(duplicateResult.order.installments?.map((item) => item.id)).toEqual(
        [depositId, finalPaymentId],
      );
    }
  } finally {
    await database.close();
  }
}, 30_000);
