import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NORMALIZED_PHONE_DIGITS = "989121230303";

type VerifyContactInput = {
  update_id: number;
  action: "verify-contact";
  actor: { telegram_id: number };
  chat: { id: number; type: string };
  contact: { user_id: number; phone_number: string };
};

test("normalizes phones to E.164, accepts an unambiguous Telegram +-less form, and keeps one Customer per normalized phone without disclosing Customer data", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    let nextUpdateId = 4000;
    const verifyContact = (input: VerifyContactInput) =>
      handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/verify-contact",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": `${input.update_id}:verify-contact`,
            },
            body: JSON.stringify(input),
          },
        ),
      );

    const ownContact = (
      telegramId: number,
      phoneNumber: string,
    ): VerifyContactInput => ({
      update_id: nextUpdateId++,
      action: "verify-contact",
      actor: { telegram_id: telegramId },
      chat: { id: telegramId, type: "private" },
      contact: { user_id: telegramId, phone_number: phoneNumber },
    });

    const firstResponse = await verifyContact(
      ownContact(7101, NORMALIZED_PHONE_DIGITS),
    );
    expect(firstResponse.status).toBe(200);

    const firstText = await firstResponse.text();
    expect(firstText).not.toContain(NORMALIZED_PHONE_DIGITS);
    expect(firstText).not.toContain(WORKLOAD_CREDENTIAL);

    const firstBody = JSON.parse(firstText) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(firstBody.outcome).toBe("customer_active");
    const customerId = firstBody.customer?.id ?? "";
    expect(customerId.length).toBeGreaterThan(0);
    expect(customerId).not.toContain(NORMALIZED_PHONE_DIGITS);

    const competingResponse = await verifyContact(
      ownContact(7102, "+98 912 123 0303"),
    );
    expect(competingResponse.status).toBe(202);

    const competingText = await competingResponse.text();
    expect(competingText).not.toContain(NORMALIZED_PHONE_DIGITS);
    expect(competingText).not.toContain(customerId);

    const competingBody = JSON.parse(competingText) as {
      outcome?: string;
      customer?: unknown;
    };
    expect(competingBody.outcome).toBe("transfer_pending");
    expect(competingBody.customer).toBeUndefined();

    const internationalPrefixResponse = await verifyContact(
      ownContact(7103, "0098 912 123 0303"),
    );
    expect(internationalPrefixResponse.status).toBe(202);
    const internationalPrefixBody = (await internationalPrefixResponse.json()) as {
      outcome?: string;
      customer?: unknown;
    };
    expect(internationalPrefixBody.outcome).toBe("transfer_pending");
    expect(internationalPrefixBody.customer).toBeUndefined();

    const recognizedAgain = await verifyContact(
      ownContact(7101, "+98 912 123 0303"),
    );
    expect(recognizedAgain.status).toBe(200);
    const recognizedAgainBody = (await recognizedAgain.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(recognizedAgainBody.outcome).toBe("customer_active");
    expect(recognizedAgainBody.customer?.id).toBe(customerId);

    const competingOwnResponse = await verifyContact(
      ownContact(7102, "+98 912 123 0304"),
    );
    expect(competingOwnResponse.status).toBe(200);
    const competingOwnBody = (await competingOwnResponse.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(competingOwnBody.outcome).toBe("customer_active");
    expect(typeof competingOwnBody.customer?.id).toBe("string");
    expect(competingOwnBody.customer?.id).not.toBe(customerId);

    const rejectedAttempts: Array<{
      name: string;
      actorId: number;
      phone: string;
    }> = [
      {
        name: "ambiguous local trunk form",
        actorId: 7201,
        phone: "09121230305",
      },
      {
        name: "ambiguous national form without country code",
        actorId: 7202,
        phone: "9121230306",
      },
      {
        name: "unparseable form",
        actorId: 7203,
        phone: "98912abc0307",
      },
    ];

    for (const attempt of rejectedAttempts) {
      const response = await verifyContact(
        ownContact(attempt.actorId, attempt.phone),
      );
      expect(response.status, attempt.name).toBe(422);

      const responseText = await response.text();
      const digits = attempt.phone.replace(/\D/g, "");
      expect(responseText, attempt.name).not.toContain(attempt.phone);
      expect(responseText, attempt.name).not.toContain(digits);

      const responseBody = JSON.parse(responseText) as {
        outcome?: unknown;
        customer?: unknown;
      };
      expect(responseBody.outcome, attempt.name).toBe("invalid_contact");
      expect(responseBody.customer, attempt.name).toBeUndefined();
    }
  } finally {
    await database.close();
  }
});
