import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";

type VerifyContactInput = {
  update_id: number;
  action: "verify-contact";
  actor: { telegram_id: number };
  chat: { id: number; type: "private" };
  contact: { user_id: number; phone_number: string };
};

type VerifyResponse = {
  status: number;
  text: string;
  body: {
    outcome?: unknown;
    customer?: { id?: unknown };
  };
};

test("identical idempotent replay of a bot mutation returns the durable outcome across handler instances without repeating the change, while key reuse with different input conflicts", async () => {
  const database = new PGlite();

  try {
    const createHandler = () =>
      createPrivateDrfHandler({
        workloadCredential: WORKLOAD_CREDENTIAL,
        database,
      });

    const firstHandler = createHandler();

    const verifyContact = async (
      handlePrivateRequest: ReturnType<typeof createHandler>,
      input: VerifyContactInput,
      idempotencyKey = `${input.update_id}:verify-contact`,
    ): Promise<VerifyResponse> => {
      const response = await handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/verify-contact",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": idempotencyKey,
            },
            body: JSON.stringify(input),
          },
        ),
      );

      const text = await response.text();
      return {
        status: response.status,
        text,
        body: JSON.parse(text) as VerifyResponse["body"],
      };
    };

    const ownContact = (
      updateId: number,
      actorId: number,
      phoneNumber: string,
    ): VerifyContactInput => ({
      update_id: updateId,
      action: "verify-contact",
      actor: { telegram_id: actorId },
      chat: { id: actorId, type: "private" },
      contact: { user_id: actorId, phone_number: phoneNumber },
    });

    const originalPhone = "+989121250501";
    const originalRequest = ownContact(6001, 7301, originalPhone);
    const original = await verifyContact(firstHandler, originalRequest);
    expect(original.status).toBe(200);
    expect(original.body.outcome).toBe("customer_active");
    const customerId = String(original.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);
    expect(original.text).not.toContain("989121250501");
    expect(original.text).not.toContain(WORKLOAD_CREDENTIAL);

    // Identical replay on the same handler returns the durable outcome.
    const sameHandlerReplay = await verifyContact(
      firstHandler,
      originalRequest,
    );
    expect(sameHandlerReplay.status).toBe(200);
    expect(sameHandlerReplay.body.outcome).toBe("customer_active");
    expect(sameHandlerReplay.body.customer?.id).toBe(customerId);
    expect(sameHandlerReplay.text).not.toContain("989121250501");
    expect(sameHandlerReplay.text).not.toContain(WORKLOAD_CREDENTIAL);

    // Identical replay across a fresh handler backed by the same real
    // PostgreSQL database returns the same durable outcome without repeating
    // the change.
    const freshHandler = createHandler();
    const durableReplay = await verifyContact(
      freshHandler,
      originalRequest,
    );
    expect(durableReplay.status).toBe(200);
    expect(durableReplay.body.outcome).toBe("customer_active");
    expect(durableReplay.body.customer?.id).toBe(customerId);
    expect(durableReplay.text).not.toContain("989121250501");
    expect(durableReplay.text).not.toContain(WORKLOAD_CREDENTIAL);

    // Reuse of the same update/action key with different input conflicts
    // across handlers and does not create an association for the different
    // input.
    const reusedKeyDifferentInput = ownContact(6001, 7302, "+989121250502");
    const conflictingReuse = await verifyContact(
      freshHandler,
      reusedKeyDifferentInput,
      "6001:verify-contact",
    );
    expect(conflictingReuse.status).toBe(409);
    expect(conflictingReuse.body.outcome).toBe("conflict");
    expect(conflictingReuse.body.customer).toBeUndefined();
    expect(conflictingReuse.text).not.toContain(customerId);
    expect(conflictingReuse.text).not.toContain("989121250501");
    expect(conflictingReuse.text).not.toContain("989121250502");
    expect(conflictingReuse.text).not.toContain(WORKLOAD_CREDENTIAL);

    const otherActorStillUnassociated = await verifyContact(
      createHandler(),
      ownContact(6002, 7302, "+989121250502"),
    );
    expect(otherActorStillUnassociated.status).toBe(200);
    expect(otherActorStillUnassociated.body.outcome).toBe("customer_active");
    const otherCustomerId = String(
      otherActorStillUnassociated.body.customer?.id ?? "",
    );
    expect(otherCustomerId.length).toBeGreaterThan(0);
    expect(otherCustomerId).not.toBe(customerId);

    // A durable transfer-pending outcome replays stably across a fresh handler.
    const conflictPhone = "+989121250503";
    const conflictFirst = await verifyContact(
      createHandler(),
      ownContact(6003, 7303, conflictPhone),
    );
    expect(conflictFirst.status).toBe(200);
    const conflictPhoneOwnerId = String(
      conflictFirst.body.customer?.id ?? "",
    );
    expect(conflictPhoneOwnerId.length).toBeGreaterThan(0);

    const conflictRequest = ownContact(6004, 7304, conflictPhone);
    const conflictOriginal = await verifyContact(
      createHandler(),
      conflictRequest,
    );
    expect(conflictOriginal.status).toBe(202);
    expect(conflictOriginal.body.outcome).toBe("transfer_pending");
    expect(conflictOriginal.body.customer).toBeUndefined();

    const conflictReplay = await verifyContact(
      createHandler(),
      conflictRequest,
    );
    expect(conflictReplay.status).toBe(202);
    expect(conflictReplay.body.outcome).toBe("transfer_pending");
    expect(conflictReplay.body.customer).toBeUndefined();
    expect(conflictReplay.text).not.toContain(conflictPhoneOwnerId);
    expect(conflictReplay.text).not.toContain("989121250503");
    expect(conflictReplay.text).not.toContain(WORKLOAD_CREDENTIAL);
  } finally {
    await database.close();
  }
}, 30_000);
