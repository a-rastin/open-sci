import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0403";
const PHONE_DIGITS = "989121230403";

type IdentityResponseBody = {
  outcome?: string;
  customer?: { id?: string };
  approval_token?: unknown;
};

test("replaying the contact verification that opened a pending transfer returns the same opaque approval token without opening a second transfer", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const postIdentity = async (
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
        text,
        body: JSON.parse(text) as IdentityResponseBody,
      };
    };

    const verifyContact = (updateId: number, actorId: number) => ({
      body: {
        update_id: updateId,
        action: "verify-contact",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
        contact: { user_id: actorId, phone_number: PHONE },
      },
      idempotencyKey: `${updateId}:verify-contact`,
    });

    const incumbentActorId = 755;
    const newActorId = 756;

    const incumbentRequest = verifyContact(7601, incumbentActorId);
    const incumbent = await postIdentity(
      "verify-contact",
      incumbentRequest.body,
      incumbentRequest.idempotencyKey,
    );
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = incumbent.body.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);

    const pendingRequest = verifyContact(7602, newActorId);
    const pending = await postIdentity(
      "verify-contact",
      pendingRequest.body,
      pendingRequest.idempotencyKey,
    );
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    expect(pending.body.customer).toBeUndefined();
    const approvalToken = String(pending.body.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);
    expect(approvalToken).not.toContain(PHONE_DIGITS);
    expect(approvalToken).not.toContain(customerId);
    expect(approvalToken).not.toContain(WORKLOAD_CREDENTIAL);

    // Telegram may redeliver the same update; the replay must return the
    // durable pending-transfer outcome including the same opaque token.
    const replay = await postIdentity(
      "verify-contact",
      pendingRequest.body,
      pendingRequest.idempotencyKey,
    );
    expect(replay.status).toBe(202);
    expect(replay.body.outcome).toBe("transfer_pending");
    expect(replay.body.customer).toBeUndefined();
    expect(replay.body.approval_token).toBe(approvalToken);
    expect(replay.text).not.toContain(PHONE_DIGITS);
    expect(replay.text).not.toContain(customerId);
    expect(replay.text).not.toContain(WORKLOAD_CREDENTIAL);

    // The replayed token approves the single pending association and moves
    // access from the incumbent to the new account.
    const approval = await postIdentity(
      "approve-transfer",
      {
        update_id: 7603,
        action: "approve-transfer",
        actor: { telegram_id: incumbentActorId },
        chat: { id: incumbentActorId, type: "private" },
        approval_token: approvalToken,
      },
      "7603:approve-transfer",
    );
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

    const newAccount = verifyContact(7604, newActorId);
    const newAccountResult = await postIdentity(
      "verify-contact",
      newAccount.body,
      newAccount.idempotencyKey,
    );
    expect(newAccountResult.status).toBe(200);
    expect(newAccountResult.body.outcome).toBe("customer_active");
    expect(newAccountResult.body.customer?.id).toBe(customerId);

    const oldAccount = verifyContact(7605, incumbentActorId);
    const oldAccountResult = await postIdentity(
      "verify-contact",
      oldAccount.body,
      oldAccount.idempotencyKey,
    );
    expect(oldAccountResult.status).toBe(202);
    expect(oldAccountResult.body.outcome).toBe("transfer_pending");
    expect(oldAccountResult.body.customer).toBeUndefined();
  } finally {
    await database.close();
  }
}, 30_000);
