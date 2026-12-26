import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0404";
const PHONE_DIGITS = "989121230404";

type IdentityResponseBody = {
  outcome?: string;
  customer?: { id?: string };
  approval_token?: unknown;
};

test("approving a transfer invalidates other pending transfer tokens for the revoked incumbent association", async () => {
  const database = new PGlite();

  try {
    let clockMs = Date.parse("2026-12-25T10:00:00.000Z");
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(clockMs),
    });

    const postIdentity = async (
      path: "verify-contact" | "approve-transfer" | "authorize",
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
        body: JSON.parse(text) as IdentityResponseBody,
      };
    };

    const verifyContact = (
      updateId: number,
      actorId: number,
      idempotencyKey = `${updateId}:verify-contact`,
    ) =>
      postIdentity(
        "verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: PHONE },
        },
        idempotencyKey,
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

    const incumbentActorId = 855;
    const firstNewActorId = 856;
    const otherNewActorId = 857;

    const incumbent = await verifyContact(7701, incumbentActorId);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = incumbent.body.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);

    clockMs += 60_000;
    const firstPending = await verifyContact(7702, firstNewActorId);
    expect(firstPending.status).toBe(202);
    expect(firstPending.body.outcome).toBe("transfer_pending");
    const firstToken = String(firstPending.body.approval_token ?? "");
    expect(firstToken.length).toBeGreaterThan(0);

    clockMs += 60_000;
    const otherPending = await verifyContact(7703, otherNewActorId);
    expect(otherPending.status).toBe(202);
    expect(otherPending.body.outcome).toBe("transfer_pending");
    const staleToken = String(otherPending.body.approval_token ?? "");
    expect(staleToken.length).toBeGreaterThan(0);
    expect(staleToken).not.toBe(firstToken);

    // The incumbent approves one pending association, revoking its own
    // association and invalidating any other pending transfer for it.
    clockMs += 60_000;
    const firstApproval = await approveTransfer(
      7704,
      incumbentActorId,
      firstToken,
    );
    expect(firstApproval.status).toBe(200);
    expect(firstApproval.body.outcome).toBe("transfer_approved");

    const firstNew = await verifyContact(7705, firstNewActorId);
    expect(firstNew.status).toBe(200);
    expect(firstNew.body.outcome).toBe("customer_active");
    expect(firstNew.body.customer?.id).toBe(customerId);

    // The old incumbent becomes an unlinked account. It can request a new
    // transfer back, and the new incumbent approves that fresh association.
    clockMs += 60_000;
    const requestBack = await verifyContact(7706, incumbentActorId);
    expect(requestBack.status).toBe(202);
    expect(requestBack.body.outcome).toBe("transfer_pending");
    const backToken = String(requestBack.body.approval_token ?? "");
    expect(backToken.length).toBeGreaterThan(0);

    clockMs += 60_000;
    const backApproval = await approveTransfer(
      7707,
      firstNewActorId,
      backToken,
    );
    expect(backApproval.status).toBe(200);
    expect(backApproval.body.outcome).toBe("transfer_approved");

    const reLinked = await verifyContact(7708, incumbentActorId);
    expect(reLinked.status).toBe(200);
    expect(reLinked.body.outcome).toBe("customer_active");
    expect(reLinked.body.customer?.id).toBe(customerId);

    // The token issued before the first transfer was superseded atomically
    // with the revoked association and cannot be approved now that the
    // original Telegram actor is linked again.
    clockMs += 60_000;
    const staleApproval = await approveTransfer(
      7709,
      incumbentActorId,
      staleToken,
    );
    expect(staleApproval.status).toBe(404);
    expect(staleApproval.body.outcome).toBe("not_found");
    expect(staleApproval.text).not.toContain(PHONE_DIGITS);
    expect(staleApproval.text).not.toContain(customerId);
    expect(staleApproval.text).not.toContain(WORKLOAD_CREDENTIAL);

    const otherNew = await postIdentity(
      "authorize",
      {
        action: "authorize",
        actor: { telegram_id: otherNewActorId },
        chat: { id: otherNewActorId, type: "private" },
      },
    );
    expect(otherNew.status).toBe(200);
    expect(otherNew.body.outcome).toBe("verification_required");

    const incumbentAfter = await verifyContact(7710, incumbentActorId);
    expect(incumbentAfter.status).toBe(200);
    expect(incumbentAfter.body.outcome).toBe("customer_active");
    expect(incumbentAfter.body.customer?.id).toBe(customerId);
  } finally {
    await database.close();
  }
}, 30_000);
