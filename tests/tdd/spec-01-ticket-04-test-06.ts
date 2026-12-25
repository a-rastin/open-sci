import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE_A = "+98 912 123 0406";
const PHONE_B = "+98 912 123 0407";
const PHONE_A_DIGITS = "989121230406";
const PHONE_B_DIGITS = "989121230407";

type IdentityResponseBody = {
  outcome?: string;
  customer?: { id?: string };
  approval_token?: unknown;
};

test("an account whose association was revoked by transfer can verify a different phone as a new Customer", async () => {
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

    const incumbentActorId = 1055;
    const newActorId = 1056;

    const incumbent = await verifyContact(8101, incumbentActorId, PHONE_A);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = incumbent.body.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);

    const pending = await verifyContact(8102, newActorId, PHONE_A);
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const approvalToken = String(pending.body.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);

    const approval = await approveTransfer(
      8103,
      incumbentActorId,
      approvalToken,
    );
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

    // The new actor owns the transferred association.
    const transferred = await verifyContact(8104, newActorId, PHONE_A);
    expect(transferred.status).toBe(200);
    expect(transferred.body.outcome).toBe("customer_active");
    expect(transferred.body.customer?.id).toBe(customerId);

    // Revocation leaves the old actor unlinked rather than permanently
    // blocked, so verifying a different unowned phone creates a new Customer.
    const oldActorNewPhone = await verifyContact(
      8105,
      incumbentActorId,
      PHONE_B,
    );
    expect(oldActorNewPhone.status).toBe(200);
    expect(oldActorNewPhone.body.outcome).toBe("customer_active");
    const newCustomerId = oldActorNewPhone.body.customer?.id ?? "";
    expect(newCustomerId.length).toBeGreaterThan(0);
    expect(newCustomerId).not.toBe(customerId);
    expect(oldActorNewPhone.text).not.toContain(PHONE_B_DIGITS);
    expect(oldActorNewPhone.text).not.toContain(WORKLOAD_CREDENTIAL);

    // The transferred Customer keeps its active association unaffected.
    const transferredAfter = await verifyContact(8106, newActorId, PHONE_A);
    expect(transferredAfter.status).toBe(200);
    expect(transferredAfter.body.outcome).toBe("customer_active");
    expect(transferredAfter.body.customer?.id).toBe(customerId);
    expect(transferredAfter.text).not.toContain(PHONE_A_DIGITS);
  } finally {
    await database.close();
  }
}, 30_000);
