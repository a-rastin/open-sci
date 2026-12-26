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

test("an authenticated native successful_payment for the issued Deposit invoice settles the confirmed intake into one Order awaiting Manager Acceptance with its locked Quote and two distinct Installment Payments without exposing raw payer or charge identifiers", async () => {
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

    // Approve the issued Deposit attempt with the recorded pre-checkout query.
    const preCheckout = await handleWebhook(
      new Request("https://shop.example/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 3001,
          pre_checkout_query: {
            id: "pcq-s03-t02-deposit-settlement",
            from: { id: ACTOR, is_bot: false, first_name: "Customer" },
            currency: "XTR",
            total_amount: 400,
            invoice_payload: payloadToken,
            chat_instance: "private-chat",
          },
        }),
      }),
    );
    expect(preCheckout.status).toBe(200);
    const answers = telegramCalls
      .filter((call) => call.method === "answerPreCheckoutQuery")
      .map((call) => call.body);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-s03-t02-deposit-settlement",
      ok: true,
    });

    // A native successful payment for the issued Deposit invoice settles the
    // live confirmed intake atomically into one Order and two installments.
    membershipMode = "left";
    const chargeId = "tg-charge-s03-t02-deposit-0001";
    const providerChargeId = "";
    const drfStart = drfCalls.length;
    const successResponse = await handleWebhook(
      new Request("https://shop.example/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 4001,
          message: {
            message_id: 4001,
            from: { id: ACTOR, is_bot: false, first_name: "Customer" },
            chat: { id: ACTOR, type: "private" },
            date: 1_767_258_400,
            successful_payment: {
              currency: "XTR",
              total_amount: 400,
              invoice_payload: payloadToken,
              telegram_payment_charge_id: chargeId,
              provider_payment_charge_id: providerChargeId,
            },
          },
        }),
      }),
    );
    expect(successResponse.status).toBe(200);
    const successText = await successResponse.text();

    const eventCalls = drfCalls
      .slice(drfStart)
      .filter((call) => call.url.endsWith("/private/v1/payments/events"));
    expect(eventCalls).toHaveLength(1);
    const eventCall = eventCalls[0];
    expect(eventCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(eventCall.body).toMatchObject({
      action: "ingest-payment-event",
      kind: "successful_payment",
    });
    expect(
      eventCall.status,
      "native successful_payment must settle through durable ingestion",
    ).toBe(200);

    const settled = parseBody(eventCall.responseText) as PaymentEventBody;
    expect(settled.outcome).toBe("settled");
    const order = settled.order;
    expect(order, "settled Order result").toBeDefined();
    expect(typeof order?.id).toBe("string");
    expect(String(order?.id ?? "").length).toBeGreaterThan(0);
    expect(order?.status).toBe("awaiting_manager_acceptance");
    expect(order?.quote).toMatchObject({
      service: "research-project-proposal-writing",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const installments = order?.installments ?? [];
    expect(installments).toHaveLength(2);
    const deposit = installments.find((item) => item.kind === "deposit");
    const finalPayment = installments.find(
      (item) => item.kind === "final_payment",
    );
    expect(deposit, "settled Deposit Installment Payment").toBeDefined();
    expect(finalPayment, "outstanding Final Payment Installment").toBeDefined();
    expect(deposit?.status).toBe("settled");
    expect(deposit?.amount).toBe(400);
    expect(finalPayment?.status).toBe("outstanding");
    expect(finalPayment?.amount).toBe(400);
    expect(typeof deposit?.id).toBe("string");
    expect(String(deposit?.id ?? "").length).toBeGreaterThan(0);
    expect(typeof finalPayment?.id).toBe("string");
    expect(String(finalPayment?.id ?? "").length).toBeGreaterThan(0);
    expect(deposit?.id).not.toBe(finalPayment?.id);

    // Neither the webhook acknowledgement nor the exposed settlement result
    // may contain raw payer, charge, intake, or credential identifiers.
    for (const exposed of [successText, eventCall.responseText]) {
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
