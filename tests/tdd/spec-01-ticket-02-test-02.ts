import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";

type VerifyContactInput = {
  update_id: number;
  action: "verify-contact";
  actor: { telegram_id: number; username?: string };
  chat: { id: number; type: string };
  contact?: { user_id?: number; phone_number?: string };
  forwarded?: boolean;
  forward_origin?: Record<string, unknown>;
  text?: string;
  username?: string;
  phone_number?: string;
  intake?: Record<string, unknown>;
};

test("rejects group, forwarded, mismatched, typed, username, and intake-name evidence without creating an association or exposing Customer data", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    let nextUpdateId = 3000;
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

    const rejectedAttempts: Array<{ name: string; input: VerifyContactInput; phone: string }> = [
      {
        name: "group submission",
        phone: "+989121110101",
        input: {
          update_id: nextUpdateId++,
          action: "verify-contact",
          actor: { telegram_id: 8101 },
          chat: { id: -1001234567890, type: "supergroup" },
          contact: { user_id: 8101, phone_number: "+989121110101" },
        },
      },
      {
        name: "forwarded contact",
        phone: "+989121110102",
        input: {
          update_id: nextUpdateId++,
          action: "verify-contact",
          actor: { telegram_id: 8102 },
          chat: { id: 8102, type: "private" },
          contact: { user_id: 8102, phone_number: "+989121110102" },
          forwarded: true,
          forward_origin: {
            type: "user",
            date: 1710000000,
            sender_user: { id: 8102, is_bot: false, first_name: "Forwarded" },
          },
        },
      },
      {
        name: "mismatched contact.user_id",
        phone: "+989121110103",
        input: {
          update_id: nextUpdateId++,
          action: "verify-contact",
          actor: { telegram_id: 8103 },
          chat: { id: 8103, type: "private" },
          contact: { user_id: 8199, phone_number: "+989121110103" },
        },
      },
      {
        name: "typed number",
        phone: "+989121110104",
        input: {
          update_id: nextUpdateId++,
          action: "verify-contact",
          actor: { telegram_id: 8104 },
          chat: { id: 8104, type: "private" },
          text: "+989121110104",
        },
      },
      {
        name: "username",
        phone: "+989121110105",
        input: {
          update_id: nextUpdateId++,
          action: "verify-contact",
          actor: { telegram_id: 8105, username: "customer_8105" },
          chat: { id: 8105, type: "private" },
          username: "customer_8105",
          phone_number: "+989121110105",
        },
      },
      {
        name: "intake names",
        phone: "+989121110106",
        input: {
          update_id: nextUpdateId++,
          action: "verify-contact",
          actor: { telegram_id: 8106 },
          chat: { id: 8106, type: "private" },
          intake: {
            first_name: "Sara",
            last_name: "Ahmadi",
            full_name: "Sara Ahmadi",
            phone_number: "+989121110106",
          },
        },
      },
    ];

    for (const attempt of rejectedAttempts) {
      const response = await verifyContact(attempt.input);
      expect(response.status, attempt.name).toBe(422);

      const responseText = await response.text();
      expect(responseText, attempt.name).not.toContain(attempt.phone);
      expect(responseText, attempt.name).not.toContain(attempt.phone.slice(1));

      const responseBody = JSON.parse(responseText) as {
        outcome?: unknown;
        customer?: unknown;
      };
      expect(responseBody.outcome, attempt.name).toBe("invalid_contact");
      expect(responseBody.customer, attempt.name).toBeUndefined();

      const freshActorId = attempt.input.actor.telegram_id + 5000;
      const followUpResponse = await verifyContact({
        update_id: nextUpdateId++,
        action: "verify-contact",
        actor: { telegram_id: freshActorId },
        chat: { id: freshActorId, type: "private" },
        contact: { user_id: freshActorId, phone_number: attempt.phone },
      });
      expect(followUpResponse.status, `${attempt.name} follow-up`).toBe(200);

      const followUpBody = (await followUpResponse.json()) as {
        outcome?: unknown;
        customer?: { id?: unknown };
      };
      expect(followUpBody.outcome, `${attempt.name} follow-up`).toBe("customer_active");
      expect(typeof followUpBody.customer?.id, `${attempt.name} follow-up`).toBe("string");
    }
  } finally {
    await database.close();
  }
});
