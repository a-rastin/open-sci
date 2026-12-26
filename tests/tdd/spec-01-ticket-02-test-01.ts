import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121234567";

test("private-chat own contact sharing establishes and returns the active Customer association through the authenticated private DRF interface", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const verifyContact = (updateId: number) =>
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
              actor: { telegram_id: 7001 },
              chat: { id: 7001, type: "private" },
              contact: { user_id: 7001, phone_number: PHONE },
            }),
          },
        ),
      );

    const firstResponse = await verifyContact(2001);
    expect(firstResponse.status).toBe(200);

    const firstText = await firstResponse.text();
    expect(firstText).not.toContain("989121234567");
    expect(firstText).not.toContain(WORKLOAD_CREDENTIAL);

    const firstBody = JSON.parse(firstText) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(firstBody.outcome).toBe("customer_active");
    expect(typeof firstBody.customer?.id).toBe("string");
    const customerId = firstBody.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);
    expect(customerId).not.toContain("989121234567");

    const secondResponse = await verifyContact(2002);
    expect(secondResponse.status).toBe(200);

    const secondBody = (await secondResponse.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(secondBody.outcome).toBe("customer_active");
    expect(secondBody.customer?.id).toBe(customerId);
  } finally {
    await database.close();
  }
});
