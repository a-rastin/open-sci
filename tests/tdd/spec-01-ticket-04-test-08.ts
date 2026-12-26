import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0413";
const PHONE_DIGITS = "989121230413";

type IdentityResponseBody = {
  outcome?: string;
  customer?: { id?: string };
  approval_token?: unknown;
  attempt?: {
    id?: unknown;
    status?: unknown;
    customer_id?: unknown;
    payer_telegram_id?: unknown;
    destination_chat_id?: unknown;
  };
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

test("approval invalidates the revoked association's callbacks and unpaid attempts while binding new commerce attempts to the new access and preserving in-flight payer and destination evidence", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const telegramCalls: TelegramCall[] = [];
    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
        }

        const method = url.split("/").pop() ?? "";
        const body = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          return new Response(
            JSON.stringify({
              ok: true,
              result: { status: "member", user: { id: body.user_id } },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 1 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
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

    const postUpdate = (update: Record<string, unknown>) =>
      handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );

    const postPrivate = async (
      path:
        | "verify-contact"
        | "authorize"
        | "approve-transfer"
        | "open-commerce-attempt"
        | "read-commerce-attempt",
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
        new Request(
          `https://django.internal/private/v1/customer-identity/${path}`,
          {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          },
        ),
      );
      const text = await response.text();
      return {
        status: response.status,
        text,
        body: text ? (JSON.parse(text) as IdentityResponseBody) : {},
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

    const authorize = (actorId: number) =>
      postPrivate("authorize", {
        action: "authorize",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });

    const openCommerceAttempt = (updateId: number, actorId: number) =>
      postPrivate(
        "open-commerce-attempt",
        {
          update_id: updateId,
          action: "open-commerce-attempt",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
        },
        `${updateId}:open-commerce-attempt`,
      );

    const readCommerceAttempt = (attemptId: string) =>
      postPrivate("read-commerce-attempt", {
        action: "read-commerce-attempt",
        attempt_id: attemptId,
      });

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

    const callbackUpdate = (updateId: number, actorId: number, data: string) => ({
      update_id: updateId,
      callback_query: {
        id: `callback-${data}-${updateId}`,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        message: {
          message_id: updateId,
          chat: { id: actorId, type: "private" },
          date: 1_700_000_100,
        },
        chat_instance: "private-chat",
        data,
      },
    });

    const performCallback = async (updateId: number, actorId: number, data: string) => {
      const start = telegramCalls.length;
      const response = await postUpdate(callbackUpdate(updateId, actorId, data));
      expect(response.status).toBe(200);
      return telegramCalls
        .slice(start)
        .filter((call) => call.method === "sendMessage")
        .map((call) => call.body);
    };

    const incumbentActorId = 1355;
    const newActorId = 1356;

    const incumbent = await verifyContact(8501, incumbentActorId);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = String(incumbent.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const pending = await verifyContact(8502, newActorId);
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const approvalToken = String(pending.body.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);

    // The incumbent's unpaid commerce attempt binds to its current access and
    // records its payer and destination evidence before any transfer.
    const oldAttemptOpen = await openCommerceAttempt(8503, incumbentActorId);
    expect(oldAttemptOpen.status).toBe(200);
    expect(oldAttemptOpen.body.outcome).toBe("attempt_open");
    const oldAttemptId = String(oldAttemptOpen.body.attempt?.id ?? "");
    expect(oldAttemptId.length).toBeGreaterThan(0);
    expect(oldAttemptOpen.body.attempt).toMatchObject({
      status: "unpaid",
      customer_id: customerId,
      payer_telegram_id: incumbentActorId,
      destination_chat_id: incumbentActorId,
    });
    expect(oldAttemptOpen.text).not.toContain(PHONE_DIGITS);
    expect(oldAttemptOpen.text).not.toContain(WORKLOAD_CREDENTIAL);

    const oldAttemptBefore = await readCommerceAttempt(oldAttemptId);
    expect(oldAttemptBefore.status).toBe(200);
    expect(oldAttemptBefore.body.attempt).toMatchObject({
      id: oldAttemptId,
      status: "unpaid",
      customer_id: customerId,
      payer_telegram_id: incumbentActorId,
      destination_chat_id: incumbentActorId,
    });

    const incumbentCallbackBefore = await performCallback(
      8504,
      incumbentActorId,
      "wallet",
    );
    expect(incumbentCallbackBefore.some((body) => String(body.text).includes("کیف پول"))).toBe(
      true,
    );

    const approval = await approveTransfer(
      8505,
      incumbentActorId,
      approvalToken,
    );
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

    // The old unpaid attempt becomes ineligible on approval, but its original
    // payer and destination evidence stay attached to the in-flight effect
    // rather than being reinterpreted for the new Telegram account.
    const oldAttemptAfter = await readCommerceAttempt(oldAttemptId);
    expect(oldAttemptAfter.status).toBe(200);
    expect(oldAttemptAfter.body.attempt).toMatchObject({
      id: oldAttemptId,
      status: "ineligible",
      customer_id: customerId,
      payer_telegram_id: incumbentActorId,
      destination_chat_id: incumbentActorId,
    });
    expect(oldAttemptAfter.body.attempt?.payer_telegram_id).not.toBe(newActorId);
    expect(oldAttemptAfter.body.attempt?.destination_chat_id).not.toBe(newActorId);

    // Old actor requests and a stale callback cannot authorize a shop action
    // after the transfer commits.
    const oldAuthorize = await authorize(incumbentActorId);
    expect(oldAuthorize.status).toBe(200);
    expect(oldAuthorize.body.outcome).toBe("verification_required");

    const oldAttemptAfterTransfer = await openCommerceAttempt(8506, incumbentActorId);
    expect(oldAttemptAfterTransfer.status).toBe(403);
    expect(oldAttemptAfterTransfer.body.outcome).toBe("forbidden");

    const staleCallback = await performCallback(8507, incumbentActorId, "wallet");
    expect(staleCallback.length).toBeGreaterThan(0);
    for (const body of staleCallback) {
      expect(body.chat_id).toBe(incumbentActorId);
      expect(String(body.text)).toMatch(/\p{Script=Arabic}/u);
      expect(JSON.stringify(body)).not.toMatch(/کیف پول|موجودی/);
    }

    // The new association authorizes the Customer and later commerce attempts
    // bind to it, with fresh payer and destination evidence.
    const newAuthorize = await authorize(newActorId);
    expect(newAuthorize.status).toBe(200);
    expect(newAuthorize.body.outcome).toBe("customer_active");

    const newAttemptOpen = await openCommerceAttempt(8508, newActorId);
    expect(newAttemptOpen.status).toBe(200);
    expect(newAttemptOpen.body.outcome).toBe("attempt_open");
    const newAttemptId = String(newAttemptOpen.body.attempt?.id ?? "");
    expect(newAttemptId.length).toBeGreaterThan(0);
    expect(newAttemptId).not.toBe(oldAttemptId);
    expect(newAttemptOpen.body.attempt).toMatchObject({
      status: "unpaid",
      customer_id: customerId,
      payer_telegram_id: newActorId,
      destination_chat_id: newActorId,
    });

    const newCallback = await performCallback(8509, newActorId, "wallet");
    expect(newCallback.length).toBeGreaterThan(0);
    for (const body of newCallback) {
      expect(body.chat_id).toBe(newActorId);
    }
    expect(newCallback.some((body) => String(body.text).includes("کیف پول"))).toBe(true);
  } finally {
    await database.close();
  }
}, 30_000);
