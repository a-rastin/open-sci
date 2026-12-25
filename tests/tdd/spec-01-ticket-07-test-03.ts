import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+98 912 123 0722";
const PHONE_DIGITS = "989121230722";
const RECEIPT_CHARGE = "charge-t07-destination-0001";
const ARCHIVE_REFERENCE = "private-archive-ref-t07-0001";

type PrivateResponseBody = {
  outcome?: string;
  customer?: { id?: string };
  approval_token?: unknown;
  destination_chat_id?: unknown;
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
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("private destination resolution sends receipts and paid Deliverables to the current active linked private chat, observes a transfer before dispatch, reports a missing destination unavailable, and keeps original evidence and references private", async () => {
  const database = new PGlite();

  try {
    const routineLogs: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        routineLogs.push(JSON.stringify(args));
      });
    }

    const telegramCalls: TelegramCall[] = [];
    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const method = request.url.split("/").pop() ?? "";
        telegramCalls.push({ url: request.url, method });
        return Response.json(
          {
            ok: true,
            result: {
              status: "left",
              user: { id: 0, is_bot: false, first_name: "Customer" },
            },
          },
          { status: 200 },
        );
      },
    );
    vi.stubGlobal("fetch", externalFetch);

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const postPrivate = async (
      path:
        | "verify-contact"
        | "approve-transfer"
        | "open-commerce-attempt"
        | "read-commerce-attempt"
        | "resolve-destination",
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
        body: text ? (JSON.parse(text) as PrivateResponseBody) : {},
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

    const readCommerceAttempt = (attemptId: string) =>
      postPrivate("read-commerce-attempt", {
        action: "read-commerce-attempt",
        attempt_id: attemptId,
      });

    const resolveDestination = (body: Record<string, unknown>) =>
      postPrivate("resolve-destination", {
        action: "resolve-destination",
        ...body,
      });

    const forbiddenValues = [
      WORKLOAD_CREDENTIAL,
      PHONE,
      PHONE_DIGITS,
      RECEIPT_CHARGE,
      ARCHIVE_REFERENCE,
    ];
    const assertSafe = (label: string, text: string) => {
      for (const value of forbiddenValues) {
        expect(text, label).not.toContain(value);
      }
    };

    const incumbentActorId = 1657;
    const newActorId = 1658;

    const incumbent = await verifyContact(9601, incumbentActorId);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = String(incumbent.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // Receipts and paid Deliverables both resolve to the active linked
    // private chat without consulting membership.
    const receiptBefore = await resolveDestination({
      customer_id: customerId,
      kind: "receipt",
      charge_id: RECEIPT_CHARGE,
    });
    expect(receiptBefore.status).toBe(200);
    expect(receiptBefore.body.outcome).toBe("destination_resolved");
    expect(receiptBefore.body.destination_chat_id).toBe(incumbentActorId);
    assertSafe("receipt resolution response", receiptBefore.text);

    const deliverableBefore = await resolveDestination({
      customer_id: customerId,
      kind: "deliverable",
      archive_ref: ARCHIVE_REFERENCE,
    });
    expect(deliverableBefore.status).toBe(200);
    expect(deliverableBefore.body.outcome).toBe("destination_resolved");
    expect(deliverableBefore.body.destination_chat_id).toBe(incumbentActorId);
    assertSafe("deliverable resolution response", deliverableBefore.text);

    expect(
      telegramCalls.filter((call) => call.method === "getChatMember"),
    ).toHaveLength(0);

    // An in-flight commerce effect records its original evidence before the
    // transfer.
    const inFlightAttempt = await openCommerceAttempt(9602, incumbentActorId);
    expect(inFlightAttempt.status).toBe(200);
    expect(inFlightAttempt.body.outcome).toBe("attempt_open");
    const attemptId = String(inFlightAttempt.body.attempt?.id ?? "");
    expect(attemptId.length).toBeGreaterThan(0);

    // Move the Customer's access to a new Telegram account.
    const pending = await verifyContact(9603, newActorId);
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const approvalToken = String(pending.body.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);

    const approval = await approveTransfer(
      9604,
      incumbentActorId,
      approvalToken,
    );
    expect(approval.status).toBe(200);
    expect(approval.body.outcome).toBe("transfer_approved");

    // Re-resolving before dispatch observes the transfer for both receipts and
    // paid Deliverables.
    const receiptAfter = await resolveDestination({
      customer_id: customerId,
      kind: "receipt",
      charge_id: RECEIPT_CHARGE,
    });
    expect(receiptAfter.status).toBe(200);
    expect(receiptAfter.body.outcome).toBe("destination_resolved");
    expect(receiptAfter.body.destination_chat_id).toBe(newActorId);
    assertSafe("post-transfer receipt resolution response", receiptAfter.text);

    const deliverableAfter = await resolveDestination({
      customer_id: customerId,
      kind: "deliverable",
      archive_ref: ARCHIVE_REFERENCE,
    });
    expect(deliverableAfter.status).toBe(200);
    expect(deliverableAfter.body.outcome).toBe("destination_resolved");
    expect(deliverableAfter.body.destination_chat_id).toBe(newActorId);
    assertSafe(
      "post-transfer deliverable resolution response",
      deliverableAfter.text,
    );

    // The in-flight effect keeps its original payer and destination evidence
    // even though re-resolution now sees the new active chat.
    const inFlightEvidence = await readCommerceAttempt(attemptId);
    expect(inFlightEvidence.status).toBe(200);
    expect(inFlightEvidence.body.attempt).toMatchObject({
      id: attemptId,
      status: "ineligible",
      customer_id: customerId,
      payer_telegram_id: incumbentActorId,
      destination_chat_id: incumbentActorId,
    });

    // With no active linked private chat, resolution reports unavailable
    // rather than falling back to the previously revoked chat.
    await database.query(
      "update customer_associations set active = false where telegram_id = $1",
      [newActorId],
    );

    const missingReceipt = await resolveDestination({
      customer_id: customerId,
      kind: "receipt",
      charge_id: RECEIPT_CHARGE,
    });
    expect(missingReceipt.status).toBe(200);
    expect(missingReceipt.body.outcome).toBe("destination_unavailable");
    expect(missingReceipt.body.destination_chat_id).toBeUndefined();
    expect(missingReceipt.text).not.toContain(String(incumbentActorId));
    expect(missingReceipt.text).not.toContain(String(newActorId));
    assertSafe("missing destination receipt response", missingReceipt.text);

    const missingDeliverable = await resolveDestination({
      customer_id: customerId,
      kind: "deliverable",
      archive_ref: ARCHIVE_REFERENCE,
    });
    expect(missingDeliverable.status).toBe(200);
    expect(missingDeliverable.body.outcome).toBe("destination_unavailable");
    expect(missingDeliverable.body.destination_chat_id).toBeUndefined();
    expect(missingDeliverable.text).not.toContain(String(incumbentActorId));
    expect(missingDeliverable.text).not.toContain(String(newActorId));
    assertSafe(
      "missing destination deliverable response",
      missingDeliverable.text,
    );

    // Resolution made no Telegram membership or delivery call.
    expect(
      telegramCalls.filter((call) => call.method === "getChatMember"),
    ).toHaveLength(0);
    expect(telegramCalls).toHaveLength(0);

    assertSafe("routine logs", routineLogs.join("\n"));
  } finally {
    await database.close();
  }
}, 30_000);
