import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0402";
const PHONE_DIGITS = "989121230402";

type DrfCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("only the incumbent linked private chat can approve a pending transfer, activating the new association and revoking the old one", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const drfCalls: DrfCall[] = [];

    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const requestBody = (await request.clone().json()) as Record<
            string,
            unknown
          >;
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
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

    const contactMessage = (
      updateId: number,
      actorId: number,
      phoneNumber: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1700000100,
        contact: {
          phone_number: phoneNumber,
          first_name: "Customer",
          user_id: actorId,
        },
      },
    });

    const approveTransfer = (
      updateId: number,
      actorId: number,
      chat: { id: number; type: string },
      approvalToken: string,
      idempotencyKey = `${updateId}:approve-transfer`,
    ) =>
      handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/approve-transfer",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": idempotencyKey,
            },
            body: JSON.stringify({
              update_id: updateId,
              action: "approve-transfer",
              actor: { telegram_id: actorId },
              chat,
              approval_token: approvalToken,
            }),
          },
        ),
      );

    const verifyContact = (
      updateId: number,
      actorId: number,
      phoneNumber: string,
    ) =>
      handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/verify-contact",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": `${updateId}:verify-contact`,
            },
            body: JSON.stringify({
              update_id: updateId,
              action: "verify-contact",
              actor: { telegram_id: actorId },
              chat: { id: actorId, type: "private" },
              contact: { user_id: actorId, phone_number: phoneNumber },
            }),
          },
        ),
      );

    const incumbentActorId = 655;
    const newActorId = 656;

    // The incumbent establishes the active association for the phone.
    const incumbentResponse = await postUpdate(
      contactMessage(7501, incumbentActorId, PHONE),
    );
    expect(incumbentResponse.status).toBe(200);
    expect(drfCalls).toHaveLength(1);
    expect(drfCalls[0].status).toBe(200);
    const incumbentBody = JSON.parse(drfCalls[0].responseText) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(incumbentBody.outcome).toBe("customer_active");
    const customerId = incumbentBody.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);

    // The new account opens a pending transfer and receives an opaque approval
    // token without Customer data or the incumbent's identity.
    const pendingResponse = await postUpdate(
      contactMessage(7502, newActorId, "0098 912 123 0402"),
    );
    expect(pendingResponse.status).toBe(200);
    expect(drfCalls).toHaveLength(2);
    expect(drfCalls[1].status).toBe(202);
    const pendingBody = JSON.parse(drfCalls[1].responseText) as {
      outcome?: string;
      approval_token?: unknown;
      customer?: unknown;
    };
    expect(pendingBody.outcome).toBe("transfer_pending");
    expect(pendingBody.customer).toBeUndefined();
    expect(typeof pendingBody.approval_token).toBe("string");
    const approvalToken = String(pendingBody.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);
    expect(approvalToken).not.toContain(PHONE_DIGITS);
    expect(approvalToken).not.toContain(customerId);
    expect(approvalToken).not.toContain(WORKLOAD_CREDENTIAL);

    // The new account cannot approve its own pending transfer.
    const wrongApprover = await approveTransfer(
      7503,
      newActorId,
      { id: newActorId, type: "private" },
      approvalToken,
    );
    expect(wrongApprover.status).toBe(403);
    expect(await wrongApprover.text()).not.toContain(customerId);

    // The incumbent actor outside its linked private chat cannot approve.
    const wrongChat = await approveTransfer(
      7504,
      incumbentActorId,
      { id: -1001234567890, type: "supergroup" },
      approvalToken,
    );
    expect(wrongChat.status).toBe(403);
    expect(await wrongChat.text()).not.toContain(customerId);

    // An approval token for a different pending association cannot approve.
    const wrongAssociation = await approveTransfer(
      7505,
      incumbentActorId,
      { id: incumbentActorId, type: "private" },
      "not-the-pending-approval-token",
    );
    expect(wrongAssociation.status).toBe(404);
    expect(await wrongAssociation.text()).not.toContain(customerId);

    // Rejected approvals leave the incumbent active and the new account pending.
    const incumbentBefore = await verifyContact(7506, incumbentActorId, PHONE);
    expect(incumbentBefore.status).toBe(200);
    const incumbentBeforeBody = (await incumbentBefore.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(incumbentBeforeBody.outcome).toBe("customer_active");
    expect(incumbentBeforeBody.customer?.id).toBe(customerId);

    const newBefore = await verifyContact(7507, newActorId, PHONE);
    expect(newBefore.status).toBe(202);
    const newBeforeBody = (await newBefore.json()) as {
      outcome?: string;
      customer?: unknown;
    };
    expect(newBeforeBody.outcome).toBe("transfer_pending");
    expect(newBeforeBody.customer).toBeUndefined();

    // The incumbent linked private chat approves the exact pending association.
    const approval = await approveTransfer(
      7508,
      incumbentActorId,
      { id: incumbentActorId, type: "private" },
      approvalToken,
    );
    expect(approval.status).toBe(200);
    const approvalText = await approval.text();
    expect(approvalText).not.toContain(PHONE_DIGITS);
    expect(approvalText).not.toContain(WORKLOAD_CREDENTIAL);
    const approvalBody = JSON.parse(approvalText) as { outcome?: string };
    expect(approvalBody.outcome).toBe("transfer_approved");

    // Approval activates the new association for the same Customer.
    const newAfter = await verifyContact(7509, newActorId, PHONE);
    expect(newAfter.status).toBe(200);
    const newAfterBody = (await newAfter.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(newAfterBody.outcome).toBe("customer_active");
    expect(newAfterBody.customer?.id).toBe(customerId);

    // Approval revokes the old association: the incumbent no longer has active
    // access and is treated as an unlinked account sharing the phone.
    const oldAfter = await verifyContact(7510, incumbentActorId, PHONE);
    expect(oldAfter.status).toBe(202);
    const oldAfterBody = (await oldAfter.json()) as {
      outcome?: string;
      customer?: unknown;
    };
    expect(oldAfterBody.outcome).toBe("transfer_pending");
    expect(oldAfterBody.customer).toBeUndefined();

    // Identical mutation replay returns the recorded outcome without a second
    // transfer.
    const replay = await approveTransfer(
      7508,
      incumbentActorId,
      { id: incumbentActorId, type: "private" },
      approvalToken,
    );
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { outcome?: string };
    expect(replayBody.outcome).toBe("transfer_approved");

    const newAfterReplay = await verifyContact(7511, newActorId, PHONE);
    expect(newAfterReplay.status).toBe(200);
    const newAfterReplayBody = (await newAfterReplay.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(newAfterReplayBody.outcome).toBe("customer_active");
    expect(newAfterReplayBody.customer?.id).toBe(customerId);
  } finally {
    await database.close();
  }
}, 30_000);
