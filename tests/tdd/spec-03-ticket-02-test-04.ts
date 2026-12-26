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
const INCUMBENT_ACTOR = 555_123_456;
const NEW_ACTOR = 555_123_457;

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

const parseRecordBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("authenticated native Telegram success and refund event ingestion returns retryable failure when PostgreSQL cannot record the event and refund ingestion works without membership or current-association gates", async () => {
  const database = new PGlite();
  let databaseClosed = false;

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const drfCalls: DrfCall[] = [];
    const telegramCalls: TelegramCall[] = [];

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
                status: "left",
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
        body: parseRecordBody(text) as {
          outcome?: string;
          customer?: { id?: string };
          approval_token?: unknown;
        },
      };
    };

    // Establish a Customer on the incumbent Telegram account, then transfer
    // access to a new account so the incumbent has no active association.
    const incumbent = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 1001,
        action: "verify-contact",
        actor: { telegram_id: INCUMBENT_ACTOR },
        chat: { id: INCUMBENT_ACTOR, type: "private" },
        contact: {
          user_id: INCUMBENT_ACTOR,
          phone_number: PHONE,
        },
      },
      "1001:verify-contact",
    );
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");

    const pending = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 1002,
        action: "verify-contact",
        actor: { telegram_id: NEW_ACTOR },
        chat: { id: NEW_ACTOR, type: "private" },
        contact: { user_id: NEW_ACTOR, phone_number: PHONE },
      },
      "1002:verify-contact",
    );
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");

    const approval = await postPrivate(
      "customer-identity/approve-transfer",
      {
        update_id: 1003,
        action: "approve-transfer",
        actor: { telegram_id: INCUMBENT_ACTOR },
        chat: { id: INCUMBENT_ACTOR, type: "private" },
        approval_token: String(pending.body.approval_token ?? ""),
      },
      "1003:approve-transfer",
    );
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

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

    const paymentUpdate = (
      kind: "successful_payment" | "refunded_payment",
      updateId: number,
      actorId: number,
      chargeId: string,
      payload: string,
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
          invoice_payload: payload,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    });

    // A refund event from the revoked account still reaches and completes at
    // the private ingestion seam without membership or association gating.
    const refundChargeId = "tg-charge-s03-t02-refund-0001";
    const refundPayload = "payload-s03-t02-refund-0001";
    const drfStart = drfCalls.length;
    const telegramStart = telegramCalls.length;
    const refundResponse = await postUpdate(
      paymentUpdate(
        "refunded_payment",
        4001,
        INCUMBENT_ACTOR,
        refundChargeId,
        refundPayload,
      ),
    );
    expect(refundResponse.status).toBe(200);
    const refundEvents = drfCalls
      .slice(drfStart)
      .filter((call) => call.url.endsWith("/private/v1/payments/events"));
    expect(refundEvents).toHaveLength(1);
    const refundEvent = refundEvents[0];
    expect(refundEvent.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(refundEvent.body).toMatchObject({
      action: "ingest-payment-event",
      kind: "refunded_payment",
    });
    expect(refundEvent.status).toBe(200);
    expect(parseRecordBody(refundEvent.responseText).outcome).toBe(
      "refund_recorded",
    );
    expect(
      telegramCalls
        .slice(telegramStart)
        .filter((call) => call.method === "getChatMember"),
    ).toHaveLength(0);

    // PostgreSQL can no longer record events: authenticated native payment
    // updates must fail retryably instead of being acknowledged as received.
    await database.close();
    databaseClosed = true;

    const successRetry = await postUpdate(
      paymentUpdate(
        "successful_payment",
        4002,
        INCUMBENT_ACTOR,
        "tg-charge-s03-t02-success-0002",
        "payload-s03-t02-success-0002",
      ),
    );
    expect(successRetry.status).toBeGreaterThanOrEqual(500);
    expect(successRetry.status).toBeLessThan(600);

    const refundRetry = await postUpdate(
      paymentUpdate(
        "refunded_payment",
        4003,
        INCUMBENT_ACTOR,
        "tg-charge-s03-t02-refund-0003",
        "payload-s03-t02-refund-0003",
      ),
    );
    expect(refundRetry.status).toBeGreaterThanOrEqual(500);
    expect(refundRetry.status).toBeLessThan(600);
  } finally {
    if (!databaseClosed) {
      await database.close();
    }
  }
}, 30_000);
