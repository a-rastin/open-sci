import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE_CONCURRENT = "+98 912 123 0414";
const PHONE_JUST_BEFORE = "+98 912 123 0415";
const PHONE_AT_EXPIRY = "+98 912 123 0416";
const FORBIDDEN_DIGITS = [
  "989121230414",
  "989121230415",
  "989121230416",
];

type IdentityResponseBody = {
  outcome?: string;
  customer?: { id?: string };
  approval_token?: unknown;
};

test("concurrent approvals with distinct idempotency keys commit one atomic transfer while a pending approval works just before expiry and is rejected exactly at fifteen minutes", async () => {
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
        body: (text ? JSON.parse(text) : {}) as IdentityResponseBody,
      };
    };

    const verifyContact = (updateId: number, actorId: number, phone: string) =>
      postIdentity(
        "verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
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

    const assertNoLeak = (text: string) => {
      expect(text).not.toContain(WORKLOAD_CREDENTIAL);
      for (const digits of FORBIDDEN_DIGITS) {
        expect(text).not.toContain(digits);
      }
    };

    // Concurrent approval of one pending association with distinct
    // idempotency keys must commit only one transfer.
    const concurrentIncumbentId = 1455;
    const concurrentNewId = 1456;

    const concurrentIncumbent = await verifyContact(
      8601,
      concurrentIncumbentId,
      PHONE_CONCURRENT,
    );
    expect(concurrentIncumbent.status).toBe(200);
    expect(concurrentIncumbent.body.outcome).toBe("customer_active");
    const concurrentCustomerId = String(
      concurrentIncumbent.body.customer?.id ?? "",
    );
    expect(concurrentCustomerId.length).toBeGreaterThan(0);

    const concurrentPending = await verifyContact(
      8602,
      concurrentNewId,
      PHONE_CONCURRENT,
    );
    expect(concurrentPending.status).toBe(202);
    expect(concurrentPending.body.outcome).toBe("transfer_pending");
    const concurrentToken = String(
      concurrentPending.body.approval_token ?? "",
    );
    expect(concurrentToken.length).toBeGreaterThan(0);

    const approvalRace = await Promise.all([
      approveTransfer(8603, concurrentIncumbentId, concurrentToken),
      approveTransfer(8604, concurrentIncumbentId, concurrentToken),
    ]);
    expect(approvalRace.map(({ status }) => status).sort()).toEqual([200, 403]);

    const winningApproval = approvalRace.find(
      ({ status }) => status === 200,
    );
    const losingApproval = approvalRace.find(({ status }) => status === 403);
    expect(winningApproval?.body.outcome).toBe("transfer_approved");
    expect(losingApproval?.body.outcome).toBe("forbidden");
    for (const response of approvalRace) {
      assertNoLeak(response.text);
      expect(response.text).not.toContain(concurrentCustomerId);
    }

    // The single committed transfer activates the new account and revokes the
    // incumbent; the winner replays its durable outcome without transferring
    // again.
    const concurrentNewAfter = await verifyContact(
      8605,
      concurrentNewId,
      PHONE_CONCURRENT,
    );
    expect(concurrentNewAfter.status).toBe(200);
    expect(concurrentNewAfter.body.outcome).toBe("customer_active");
    expect(concurrentNewAfter.body.customer?.id).toBe(concurrentCustomerId);

    const concurrentOldAfter = await verifyContact(
      8606,
      concurrentIncumbentId,
      PHONE_CONCURRENT,
    );
    expect(concurrentOldAfter.status).toBe(202);
    expect(concurrentOldAfter.body.outcome).toBe("transfer_pending");
    expect(concurrentOldAfter.body.customer).toBeUndefined();

    const replayWinningApproval = await postIdentity(
      "approve-transfer",
      {
        update_id: winningApproval === approvalRace[0] ? 8603 : 8604,
        action: "approve-transfer",
        actor: { telegram_id: concurrentIncumbentId },
        chat: { id: concurrentIncumbentId, type: "private" },
        approval_token: concurrentToken,
      },
      `${winningApproval === approvalRace[0] ? 8603 : 8604}:approve-transfer`,
    );
    expect(replayWinningApproval.status).toBe(200);
    expect(replayWinningApproval.body.outcome).toBe("transfer_approved");

    const concurrentNewAfterReplay = await verifyContact(
      8607,
      concurrentNewId,
      PHONE_CONCURRENT,
    );
    expect(concurrentNewAfterReplay.status).toBe(200);
    expect(concurrentNewAfterReplay.body.outcome).toBe("customer_active");
    expect(concurrentNewAfterReplay.body.customer?.id).toBe(
      concurrentCustomerId,
    );

    // Two approvals opened at the same instant: one is approved one millisecond
    // before expiry and the other exactly at the 15-minute expiry boundary.
    const justBeforeIncumbentId = 1465;
    const justBeforeNewId = 1466;
    const atExpiryIncumbentId = 1475;
    const atExpiryNewId = 1476;
    const openedAt = clockMs;

    const justBeforeIncumbent = await verifyContact(
      8611,
      justBeforeIncumbentId,
      PHONE_JUST_BEFORE,
    );
    expect(justBeforeIncumbent.status).toBe(200);
    const justBeforeCustomerId = String(
      justBeforeIncumbent.body.customer?.id ?? "",
    );
    expect(justBeforeCustomerId.length).toBeGreaterThan(0);

    const justBeforePending = await verifyContact(
      8612,
      justBeforeNewId,
      PHONE_JUST_BEFORE,
    );
    expect(justBeforePending.status).toBe(202);
    const justBeforeToken = String(
      justBeforePending.body.approval_token ?? "",
    );
    expect(justBeforeToken.length).toBeGreaterThan(0);

    const atExpiryIncumbent = await verifyContact(
      8613,
      atExpiryIncumbentId,
      PHONE_AT_EXPIRY,
    );
    expect(atExpiryIncumbent.status).toBe(200);
    const atExpiryCustomerId = String(
      atExpiryIncumbent.body.customer?.id ?? "",
    );
    expect(atExpiryCustomerId.length).toBeGreaterThan(0);

    const atExpiryPending = await verifyContact(
      8614,
      atExpiryNewId,
      PHONE_AT_EXPIRY,
    );
    expect(atExpiryPending.status).toBe(202);
    const atExpiryToken = String(atExpiryPending.body.approval_token ?? "");
    expect(atExpiryToken.length).toBeGreaterThan(0);

    clockMs = openedAt + 15 * 60 * 1000 - 1;
    const justBeforeApproval = await approveTransfer(
      8615,
      justBeforeIncumbentId,
      justBeforeToken,
    );
    expect(justBeforeApproval.status).toBe(200);
    expect(justBeforeApproval.body.outcome).toBe("transfer_approved");
    assertNoLeak(justBeforeApproval.text);
    expect(justBeforeApproval.text).not.toContain(justBeforeCustomerId);

    const justBeforeNewAfter = await verifyContact(
      8616,
      justBeforeNewId,
      PHONE_JUST_BEFORE,
    );
    expect(justBeforeNewAfter.status).toBe(200);
    expect(justBeforeNewAfter.body.outcome).toBe("customer_active");
    expect(justBeforeNewAfter.body.customer?.id).toBe(justBeforeCustomerId);
    assertNoLeak(justBeforeNewAfter.text);

    clockMs = openedAt + 15 * 60 * 1000;
    const atExpiryApproval = await approveTransfer(
      8617,
      atExpiryIncumbentId,
      atExpiryToken,
    );
    expect(atExpiryApproval.status).toBe(404);
    expect(atExpiryApproval.body.outcome).toBe("not_found");
    assertNoLeak(atExpiryApproval.text);
    expect(atExpiryApproval.text).not.toContain(atExpiryCustomerId);

    // A rejected at-expiry approval leaves access unchanged.
    const atExpiryIncumbentAfter = await verifyContact(
      8618,
      atExpiryIncumbentId,
      PHONE_AT_EXPIRY,
    );
    expect(atExpiryIncumbentAfter.status).toBe(200);
    expect(atExpiryIncumbentAfter.body.outcome).toBe("customer_active");
    expect(atExpiryIncumbentAfter.body.customer?.id).toBe(atExpiryCustomerId);
    assertNoLeak(atExpiryIncumbentAfter.text);

    const atExpiryNewAfter = await verifyContact(
      8619,
      atExpiryNewId,
      PHONE_AT_EXPIRY,
    );
    expect(atExpiryNewAfter.status).toBe(202);
    expect(atExpiryNewAfter.body.outcome).toBe("transfer_pending");
    expect(atExpiryNewAfter.body.customer).toBeUndefined();
    assertNoLeak(atExpiryNewAfter.text);
    expect(atExpiryNewAfter.text).not.toContain(atExpiryCustomerId);
  } finally {
    await database.close();
  }
}, 30_000);
