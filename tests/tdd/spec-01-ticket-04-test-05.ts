import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE_A = "+98 912 123 0405";
const PHONE_B = "+98 912 123 0406";
const PHONE_A_DIGITS = "989121230405";
const PHONE_B_DIGITS = "989121230406";

type IdentityResponseBody = {
  outcome?: string;
  customer?: { id?: string };
  approval_token?: unknown;
};

test("a stale pending transfer cannot reassign a new account that is already linked to another Customer", async () => {
  const database = new PGlite();

  try {
    let clockMs = Date.parse("2026-12-25T10:00:00.000Z");
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(clockMs),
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

    const verifyContact = (
      updateId: number,
      actorId: number,
      phoneNumber: string,
    ) =>
      postIdentity(
        "verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phoneNumber },
        },
        `${updateId}:verify-contact`,
      );

    const approveTransfer = (
      updateId: number,
      actorId: number,
      approvalToken: string,
    ) =>
      postIdentity(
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

    const firstIncumbentActorId = 955;
    const secondIncumbentActorId = 956;
    const newActorId = 957;

    const firstCustomer = await verifyContact(
      7801,
      firstIncumbentActorId,
      PHONE_A,
    );
    expect(firstCustomer.status).toBe(200);
    expect(firstCustomer.body.outcome).toBe("customer_active");
    const firstCustomerId = firstCustomer.body.customer?.id ?? "";
    expect(firstCustomerId.length).toBeGreaterThan(0);

    const secondCustomer = await verifyContact(
      7802,
      secondIncumbentActorId,
      PHONE_B,
    );
    expect(secondCustomer.status).toBe(200);
    expect(secondCustomer.body.outcome).toBe("customer_active");
    const secondCustomerId = secondCustomer.body.customer?.id ?? "";
    expect(secondCustomerId.length).toBeGreaterThan(0);
    expect(secondCustomerId).not.toBe(firstCustomerId);

    // While unlinked, the new account opens a pending transfer for each
    // Customer's phone.
    clockMs += 60_000;
    const firstPending = await verifyContact(7803, newActorId, PHONE_A);
    expect(firstPending.status).toBe(202);
    expect(firstPending.body.outcome).toBe("transfer_pending");
    const firstToken = String(firstPending.body.approval_token ?? "");
    expect(firstToken.length).toBeGreaterThan(0);

    clockMs += 60_000;
    const secondPending = await verifyContact(7804, newActorId, PHONE_B);
    expect(secondPending.status).toBe(202);
    expect(secondPending.body.outcome).toBe("transfer_pending");
    const secondToken = String(secondPending.body.approval_token ?? "");
    expect(secondToken.length).toBeGreaterThan(0);
    expect(secondToken).not.toBe(firstToken);

    // The first Customer approves, making the new account active for that
    // Customer. The other pending transfer was opened against an unlinked
    // account and can no longer commit to a different Customer.
    clockMs += 60_000;
    const firstApproval = await approveTransfer(
      7805,
      firstIncumbentActorId,
      firstToken,
    );
    expect(firstApproval.status).toBe(200);
    expect(firstApproval.body.outcome).toBe("transfer_approved");

    clockMs += 60_000;
    const staleApproval = await approveTransfer(
      7806,
      secondIncumbentActorId,
      secondToken,
    );
    expect(staleApproval.status).toBe(409);
    expect(staleApproval.body.outcome).toBe("conflict");
    for (const forbidden of [
      PHONE_A,
      PHONE_B,
      PHONE_A_DIGITS,
      PHONE_B_DIGITS,
      firstCustomerId,
      secondCustomerId,
      WORKLOAD_CREDENTIAL,
    ]) {
      expect(staleApproval.text).not.toContain(forbidden);
    }

    // The second Customer keeps its incumbent, and the new account keeps the
    // association granted by the first approval.
    clockMs += 60_000;
    const secondIncumbentAfter = await verifyContact(
      7807,
      secondIncumbentActorId,
      PHONE_B,
    );
    expect(secondIncumbentAfter.status).toBe(200);
    expect(secondIncumbentAfter.body.outcome).toBe("customer_active");
    expect(secondIncumbentAfter.body.customer?.id).toBe(secondCustomerId);

    clockMs += 60_000;
    const newAccountAfter = await verifyContact(7808, newActorId, PHONE_A);
    expect(newAccountAfter.status).toBe(200);
    expect(newAccountAfter.body.outcome).toBe("customer_active");
    expect(newAccountAfter.body.customer?.id).toBe(firstCustomerId);
  } finally {
    await database.close();
  }
}, 30_000);
