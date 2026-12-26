import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";

test("bot mutations require an Idempotency-Key derived from update_id and action and reject missing, malformed, or mismatched keys without creating Customer state or blocking a valid retry", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const verifyContact = (
      updateId: number,
      actorId: number,
      phone: string,
      idempotencyKey: string | null,
    ) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey !== null) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      return handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/verify-contact",
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              update_id: updateId,
              action: "verify-contact",
              actor: { telegram_id: actorId },
              chat: { id: actorId, type: "private" },
              contact: { user_id: actorId, phone_number: phone },
            }),
          },
        ),
      );
    };

    const expectRejectedInvalid = async (response: Response, phone: string) => {
      expect(response.status).toBe(422);
      const text = await response.text();
      expect(text).not.toContain(phone);
      expect(text).not.toContain(phone.replace(/\D/g, ""));
      expect(text).not.toContain(WORKLOAD_CREDENTIAL);
    };

    const expectActiveCustomer = async (response: Response) => {
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        outcome?: string;
        customer?: { id?: string };
      };
      expect(body.outcome).toBe("customer_active");
      expect(typeof body.customer?.id).toBe("string");
      expect((body.customer?.id ?? "").length).toBeGreaterThan(0);
      return body.customer?.id ?? "";
    };

    // Missing key is rejected and creates no Customer or association: another
    // account can later claim the same phone and create its Customer.
    await expectRejectedInvalid(
      await verifyContact(2101, 7101, "+989121270701", null),
      "+989121270701",
    );
    await expectActiveCustomer(
      await verifyContact(2102, 7102, "+989121270701", "2102:verify-contact"),
    );

    // A rejected missing key is not recorded in a way that blocks the later
    // valid retry with the derived key.
    await expectRejectedInvalid(
      await verifyContact(2103, 7103, "+989121270703", null),
      "+989121270703",
    );
    await expectActiveCustomer(
      await verifyContact(2103, 7103, "+989121270703", "2103:verify-contact"),
    );

    // Malformed keys are rejected and create no Customer.
    await expectRejectedInvalid(
      await verifyContact(2201, 7201, "+989121270704", "not-a-valid-key"),
      "+989121270704",
    );
    await expectActiveCustomer(
      await verifyContact(2202, 7202, "+989121270704", "2202:verify-contact"),
    );

    // A malformed key missing the action does not block the valid retry.
    await expectRejectedInvalid(
      await verifyContact(2203, 7203, "+989121270705", "2203"),
      "+989121270705",
    );
    await expectActiveCustomer(
      await verifyContact(2203, 7203, "+989121270705", "2203:verify-contact"),
    );

    // A key with a different update ID is rejected and creates no Customer.
    await expectRejectedInvalid(
      await verifyContact(2301, 7301, "+989121270706", "2399:verify-contact"),
      "+989121270706",
    );
    await expectActiveCustomer(
      await verifyContact(2302, 7302, "+989121270706", "2302:verify-contact"),
    );

    // A mismatched update-ID key does not block the valid retry.
    await expectRejectedInvalid(
      await verifyContact(2303, 7303, "+989121270707", "2399:verify-contact"),
      "+989121270707",
    );
    await expectActiveCustomer(
      await verifyContact(2303, 7303, "+989121270707", "2303:verify-contact"),
    );

    // A key with a different action is rejected and creates no Customer.
    await expectRejectedInvalid(
      await verifyContact(2401, 7401, "+989121270708", "2401:other-action"),
      "+989121270708",
    );
    await expectActiveCustomer(
      await verifyContact(2402, 7402, "+989121270708", "2402:verify-contact"),
    );

    // A mismatched action key does not block the valid retry.
    await expectRejectedInvalid(
      await verifyContact(2403, 7403, "+989121270709", "2403:other-action"),
      "+989121270709",
    );
    await expectActiveCustomer(
      await verifyContact(2403, 7403, "+989121270709", "2403:verify-contact"),
    );

    // A correctly derived key proceeds.
    await expectActiveCustomer(
      await verifyContact(2501, 7501, "+989121270710", "2501:verify-contact"),
    );
  } finally {
    await database.close();
  }
});
