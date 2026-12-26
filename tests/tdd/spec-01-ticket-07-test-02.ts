import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0721";
const PHONE_DIGITS = "989121230721";
const PUBLIC_CHANNEL = "-1001234567890";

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

test("pre-checkout is a distinct synchronous path that approves only verified members with an active payer association and fails closed within ten seconds", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const telegramCalls: TelegramCall[] = [];
    let membershipMode: "member" | "left" | "throw" | "hang" = "member";

    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
        }

        const method = url.split("/").pop() ?? "";
        const bodyText = await request.clone().text();
        const body = (bodyText ? JSON.parse(bodyText) : {}) as Record<
          string,
          unknown
        >;
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          if (membershipMode === "throw") {
            throw new Error("controlled Telegram lookup failure");
          }
          if (membershipMode === "hang") {
            return new Promise<Response>((_, reject) => {
              const signal = request.signal;
              const onAbort = () => {
                reject(new Error("controlled Telegram timeout"));
              };
              if (signal.aborted) {
                onAbort();
              } else {
                signal.addEventListener("abort", onAbort, { once: true });
              }
            });
          }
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

        return new Response(
          JSON.stringify({ ok: true, result: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    );
    vi.stubGlobal("fetch", externalFetch);

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: PUBLIC_CHANNEL,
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
        | "approve-transfer"
        | "open-commerce-attempt",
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

    const incumbentActorId = 1757;
    const newActorId = 1758;

    const incumbent = await verifyContact(9501, incumbentActorId);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");

    const pending = await verifyContact(9502, newActorId);
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const approvalToken = String(pending.body.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);

    // The old account opens an unpaid attempt before the transfer revokes its
    // association and marks that attempt ineligible.
    const oldAttemptOpen = await openCommerceAttempt(9503, incumbentActorId);
    expect(oldAttemptOpen.status).toBe(200);
    const oldAttemptId = String(oldAttemptOpen.body.attempt?.id ?? "");
    expect(oldAttemptId.length).toBeGreaterThan(0);

    const approval = await approveTransfer(
      9504,
      incumbentActorId,
      approvalToken,
    );
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

    let nextUpdateId = 9510;

    const performPreCheckout = async (
      actorId: number,
      invoicePayload: string,
    ) => {
      const updateId = nextUpdateId++;
      const queryId = `pcq-${updateId}`;
      const start = telegramCalls.length;
      const startedAt = Date.now();
      const response = await postUpdate({
        update_id: updateId,
        pre_checkout_query: {
          id: queryId,
          from: { id: actorId, is_bot: false, first_name: "Customer" },
          currency: "XTR",
          total_amount: 400,
          invoice_payload: invoicePayload,
          chat_instance: "private-chat",
        },
      });
      const elapsedMs = Date.now() - startedAt;
      const text = await response.text();
      const calls = telegramCalls.slice(start);
      return {
        queryId,
        status: response.status,
        text,
        elapsedMs,
        answers: calls
          .filter((call) => call.method === "answerPreCheckoutQuery")
          .map((call) => call.body),
        membershipChecks: calls
          .filter((call) => call.method === "getChatMember")
          .map((call) => call.body),
        messages: calls
          .filter((call) => call.method === "sendMessage")
          .map((call) => call.body),
      };
    };

    const assertDeclinedWithoutLeak = (
      result: Awaited<ReturnType<typeof performPreCheckout>>,
      attemptId: string,
    ) => {
      expect(result.status).toBe(200);
      expect(result.answers).toHaveLength(1);
      expect(result.answers[0]).toMatchObject({
        pre_checkout_query_id: result.queryId,
        ok: false,
      });
      expect(result.elapsedMs).toBeLessThan(10_000);
      expect(result.messages).toHaveLength(0);
      const exposed = JSON.stringify({
        text: result.text,
        answers: result.answers,
        messages: result.messages,
      });
      expect(exposed).not.toContain(attemptId);
      expect(exposed).not.toContain(PHONE_DIGITS);
      expect(exposed).not.toContain(WORKLOAD_CREDENTIAL);
    };

    const assertApprovedWithoutLeak = (
      result: Awaited<ReturnType<typeof performPreCheckout>>,
      attemptId: string,
    ) => {
      expect(result.status).toBe(200);
      expect(result.answers).toHaveLength(1);
      expect(result.answers[0]).toMatchObject({
        pre_checkout_query_id: result.queryId,
        ok: true,
      });
      expect(result.elapsedMs).toBeLessThan(10_000);
      expect(result.messages).toHaveLength(0);
      const exposed = JSON.stringify({
        text: result.text,
        answers: result.answers,
        messages: result.messages,
      });
      expect(exposed).not.toContain(attemptId);
      expect(exposed).not.toContain(PHONE_DIGITS);
      expect(exposed).not.toContain(WORKLOAD_CREDENTIAL);
    };

    // A verified member with an active, eligible payer attempt is approved
    // synchronously through the authenticated private DRF interface.
    membershipMode = "member";
    const eligibleAttemptOpen = await openCommerceAttempt(9511, newActorId);
    expect(eligibleAttemptOpen.status).toBe(200);
    const eligibleAttemptId = String(
      eligibleAttemptOpen.body.attempt?.id ?? "",
    );
    expect(eligibleAttemptId.length).toBeGreaterThan(0);

    const eligible = await performPreCheckout(newActorId, eligibleAttemptId);
    assertApprovedWithoutLeak(eligible, eligibleAttemptId);
    expect(eligible.membershipChecks).toHaveLength(1);
    expect(eligible.membershipChecks[0]).toMatchObject({
      chat_id: PUBLIC_CHANNEL,
      user_id: newActorId,
    });

    // A nonmember is declined even with an otherwise eligible active attempt.
    membershipMode = "left";
    const nonMemberAttemptOpen = await openCommerceAttempt(9512, newActorId);
    const nonMemberAttemptId = String(
      nonMemberAttemptOpen.body.attempt?.id ?? "",
    );
    expect(nonMemberAttemptId.length).toBeGreaterThan(0);
    const nonMember = await performPreCheckout(
      newActorId,
      nonMemberAttemptId,
    );
    assertDeclinedWithoutLeak(nonMember, nonMemberAttemptId);
    expect(nonMember.membershipChecks).toHaveLength(1);

    // An unverifiable membership lookup fails closed.
    membershipMode = "throw";
    const lookupErrorAttemptOpen = await openCommerceAttempt(9513, newActorId);
    const lookupErrorAttemptId = String(
      lookupErrorAttemptOpen.body.attempt?.id ?? "",
    );
    expect(lookupErrorAttemptId.length).toBeGreaterThan(0);
    const lookupError = await performPreCheckout(
      newActorId,
      lookupErrorAttemptId,
    );
    assertDeclinedWithoutLeak(lookupError, lookupErrorAttemptId);

    // The synchronous path has a shorter internal timeout than Telegram's
    // ten-second response budget and declines when membership cannot be checked.
    membershipMode = "hang";
    const timeoutAttemptOpen = await openCommerceAttempt(9514, newActorId);
    const timeoutAttemptId = String(
      timeoutAttemptOpen.body.attempt?.id ?? "",
    );
    expect(timeoutAttemptId.length).toBeGreaterThan(0);
    const timedOut = await performPreCheckout(newActorId, timeoutAttemptId);
    assertDeclinedWithoutLeak(timedOut, timeoutAttemptId);

    // A revoked payer's association and the attempt it opened before the
    // transfer are stale, so pre-checkout is ineligible even with membership.
    membershipMode = "member";
    const stalePayer = await performPreCheckout(incumbentActorId, oldAttemptId);
    assertDeclinedWithoutLeak(stalePayer, oldAttemptId);

    // A currently active payer cannot reuse an attempt bound to the stale payer.
    const staleAttemptForActivePayer = await performPreCheckout(
      newActorId,
      oldAttemptId,
    );
    assertDeclinedWithoutLeak(staleAttemptForActivePayer, oldAttemptId);
  } finally {
    await database.close();
  }
}, 30_000);
