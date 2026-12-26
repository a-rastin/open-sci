import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0717";
const PHONE_DIGITS = "989121230717";

type DrfCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
};

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("authenticated Telegram successful-payment and refund events reach the private ingestion seam after a Customer transfers access and leaves the channel, while unauthenticated updates never reach it", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const postPrivate = async (
      path: "verify-contact" | "approve-transfer",
      body: Record<string, unknown>,
      idempotencyKey: string,
    ) => {
      const response = await handlePrivateRequest(
        new Request(
          `https://django.internal/private/v1/customer-identity/${path}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": idempotencyKey,
            },
            body: JSON.stringify(body),
          },
        ),
      );
      const text = await response.text();
      return {
        status: response.status,
        body: (text ? JSON.parse(text) : {}) as {
          outcome?: string;
          customer?: { id?: string };
          approval_token?: unknown;
        },
      };
    };

    const verifyContact = (updateId: number, actorId: number) =>
      postPrivate(
        "verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: PHONE },
        },
        `${updateId}:verify-contact`,
      );

    const approveTransfer = (
      updateId: number,
      actorId: number,
      approvalToken: string,
    ) =>
      postPrivate(
        "approve-transfer",
        {
          update_id: updateId,
          action: "approve-transfer",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          approval_token: approvalToken,
        },
        `${updateId}:approve-transfer`,
      );

    const incumbentActorId = 1857;
    const newActorId = 1858;

    // Establish the Customer, open a pending transfer, and commit the transfer
    // so the old Telegram account is no longer associated with the Customer.
    const incumbent = await verifyContact(8700, incumbentActorId);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = String(incumbent.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const pending = await verifyContact(8701, newActorId);
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const approvalToken = String(pending.body.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);

    const approval = await approveTransfer(8702, incumbentActorId, approvalToken);
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

    const ingestionCalls: DrfCall[] = [];
    const telegramCalls: TelegramCall[] = [];

    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;
        const bodyText =
          request.method === "POST" ? await request.clone().text() : "";

        if (url.startsWith("https://django.internal/")) {
          ingestionCalls.push({
            url,
            method: request.method,
            headers: Object.fromEntries(request.headers.entries()),
            bodyText,
          });
          return Response.json(
            { outcome: "payment_event_accepted" },
            { status: 200 },
          );
        }

        const method = url.split("/").pop() ?? "";
        const body = (bodyText ? JSON.parse(bodyText) : {}) as Record<
          string,
          unknown
        >;
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          // The Customer has left the public channel.
          return Response.json(
            {
              ok: true,
              result: {
                status: "left",
                user: { id: body.user_id, is_bot: false, first_name: "Customer" },
              },
            },
            { status: 200 },
          );
        }

        return Response.json(
          { ok: true, result: { message_id: 1 } },
          { status: 200 },
        );
      },
    );
    vi.stubGlobal("fetch", externalFetch);

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const postUpdate = (
      update: Record<string, unknown>,
      secret = "configured-webhook-secret",
    ) =>
      handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": secret,
          },
          body: JSON.stringify(update),
        }),
      );

    const successfulPaymentUpdate = (
      updateId: number,
      actorId: number,
      chargeId: string,
      invoicePayload: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_700 + updateId,
        successful_payment: {
          currency: "XTR",
          total_amount: 987,
          invoice_payload: invoicePayload,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    });

    const refundedPaymentUpdate = (
      updateId: number,
      actorId: number,
      chargeId: string,
      invoicePayload: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_700 + updateId,
        refunded_payment: {
          currency: "XTR",
          total_amount: 987,
          invoice_payload: invoicePayload,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    });

    // An unauthenticated update must never reach the ingestion seam.
    const unauthenticatedCharge = "charge-t07-unauth-0001";
    const unauthenticatedResponse = await postUpdate(
      successfulPaymentUpdate(
        8703,
        incumbentActorId,
        unauthenticatedCharge,
        "payload-t07-unauth-0001",
      ),
      "wrong-secret",
    );
    expect(unauthenticatedResponse.status).toBe(401);
    expect(ingestionCalls).toHaveLength(0);

    // A successful payment from the revoked old account still reaches the seam
    // after the transfer and after the Customer left the channel.
    const successCharge = "charge-t07-success-0002";
    const successPayload = "payload-t07-success-0002";
    const successResponse = await postUpdate(
      successfulPaymentUpdate(
        8704,
        incumbentActorId,
        successCharge,
        successPayload,
      ),
    );
    expect(successResponse.status).toBe(200);
    const successResponseText = await successResponse.text();
    expect(successResponseText).not.toContain(successCharge);
    expect(successResponseText).not.toContain(successPayload);
    expect(successResponseText).not.toContain(PHONE_DIGITS);
    expect(successResponseText).not.toContain(WORKLOAD_CREDENTIAL);

    expect(ingestionCalls).toHaveLength(1);
    const successCall = ingestionCalls[0];
    expect(successCall.method).toBe("POST");
    expect(successCall.headers.authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(successCall.headers["idempotency-key"]).toContain("8704");
    expect(successCall.bodyText).toContain("successful_payment");
    expect(successCall.bodyText).toContain(successCharge);
    expect(successCall.bodyText).toContain(successPayload);
    expect(successCall.bodyText).toContain("XTR");
    expect(successCall.bodyText).toContain("987");
    expect(successCall.bodyText).toContain(String(incumbentActorId));

    // A refund event from the same revoked old account also reaches the seam
    // without membership or current-association gating.
    const refundCharge = "charge-t07-refund-0003";
    const refundPayload = "payload-t07-refund-0003";
    const refundResponse = await postUpdate(
      refundedPaymentUpdate(
        8705,
        incumbentActorId,
        refundCharge,
        refundPayload,
      ),
    );
    expect(refundResponse.status).toBe(200);
    const refundResponseText = await refundResponse.text();
    expect(refundResponseText).not.toContain(refundCharge);
    expect(refundResponseText).not.toContain(refundPayload);
    expect(refundResponseText).not.toContain(PHONE_DIGITS);
    expect(refundResponseText).not.toContain(WORKLOAD_CREDENTIAL);

    expect(ingestionCalls).toHaveLength(2);
    const refundCall = ingestionCalls[1];
    expect(refundCall.method).toBe("POST");
    expect(refundCall.headers.authorization).toBe(
      `Bearer ${WORKLOAD_CREDENTIAL}`,
    );
    expect(refundCall.headers["idempotency-key"]).toContain("8705");
    expect(refundCall.bodyText).toContain("refunded_payment");
    expect(refundCall.bodyText).toContain(refundCharge);
    expect(refundCall.bodyText).toContain(refundPayload);
    expect(refundCall.bodyText).toContain("XTR");
    expect(refundCall.bodyText).toContain("987");
    expect(refundCall.bodyText).toContain(String(incumbentActorId));

    // Payment and refund event routing does not consult channel membership.
    expect(
      telegramCalls.filter((call) => call.method === "getChatMember"),
    ).toHaveLength(0);
  } finally {
    await database.close();
  }
}, 30_000);
