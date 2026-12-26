import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";

type VerifyResponse = {
  status: number;
  text: string;
  body: {
    outcome?: unknown;
    customer?: { id?: unknown };
  };
};

test("concurrent contact verification enforces one Customer per phone and one active association per Telegram user with stable conflict outcomes and no Customer data leakage", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const verifyContact = async (
      updateId: number,
      actorId: number,
      phoneNumber: string,
      idempotencyKey = `${updateId}:verify-contact`,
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
            body: JSON.stringify({
              update_id: updateId,
              action: "verify-contact",
              actor: { telegram_id: actorId },
              chat: { id: actorId, type: "private" },
              contact: { user_id: actorId, phone_number: phoneNumber },
            }),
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

    // Two competing accounts submit the same number in different valid forms.
    const sharedPhoneDigits = "989121240401";
    const phoneRace = await Promise.all([
      verifyContact(5001, 9101, "+98 912 124 0401"),
      verifyContact(5002, 9102, "0098 912 124 0401"),
    ]);

    expect(phoneRace.map(({ status }) => status).sort()).toEqual([200, 202]);
    const phoneWinner = phoneRace.find(({ status }) => status === 200);
    const phoneLoser = phoneRace.find(({ status }) => status === 202);
    expect(phoneWinner).toBeDefined();
    expect(phoneLoser).toBeDefined();

    expect(phoneWinner?.body.outcome).toBe("customer_active");
    expect(typeof phoneWinner?.body.customer?.id).toBe("string");
    const sharedPhoneCustomerId = String(phoneWinner?.body.customer?.id ?? "");
    expect(sharedPhoneCustomerId.length).toBeGreaterThan(0);

    expect(phoneLoser?.body.outcome).toBe("transfer_pending");
    expect(phoneLoser?.body.customer).toBeUndefined();

    for (const response of phoneRace) {
      expect(response.text).not.toContain(sharedPhoneDigits);
      expect(response.text).not.toContain(WORKLOAD_CREDENTIAL);
      if (response.status === 202) {
        expect(response.text).not.toContain(sharedPhoneCustomerId);
      }
    }

    const phoneWinnerActorId = phoneRace[0].status === 200 ? 9101 : 9102;
    const phoneLoserActorId = phoneRace[0].status === 200 ? 9102 : 9101;

    const winnerFollowUp = await verifyContact(
      5011,
      phoneWinnerActorId,
      "+989121240401",
    );
    expect(winnerFollowUp.status).toBe(200);
    expect(winnerFollowUp.body.outcome).toBe("customer_active");
    expect(winnerFollowUp.body.customer?.id).toBe(sharedPhoneCustomerId);

    const loserFollowUp = await verifyContact(
      5012,
      phoneLoserActorId,
      "+989121240401",
    );
    expect(loserFollowUp.status).toBe(202);
    expect(loserFollowUp.body.outcome).toBe("transfer_pending");
    expect(loserFollowUp.body.customer).toBeUndefined();
    expect(loserFollowUp.text).not.toContain(sharedPhoneCustomerId);

    // One Telegram actor submits two different numbers concurrently.
    const actorRace = await Promise.all([
      verifyContact(5013, 9201, "+989121240402"),
      verifyContact(5014, 9201, "+989121240403"),
    ]);

    for (const response of actorRace) {
      expect([200, 409]).toContain(response.status);
      expect(response.text).not.toContain(WORKLOAD_CREDENTIAL);
    }
    const actorActive = actorRace.filter(({ status }) => status === 200);
    expect(actorActive.length).toBeGreaterThan(0);
    for (const response of actorActive) {
      expect(response.body.outcome).toBe("customer_active");
      expect(typeof response.body.customer?.id).toBe("string");
      expect(response.text).not.toContain("989121240402");
      expect(response.text).not.toContain("989121240403");
    }
    const activeCustomerIds = new Set(
      actorActive.map(({ body }) => String(body.customer?.id ?? "")),
    );
    expect(activeCustomerIds.size).toBe(1);
    const actorCustomerId = [...activeCustomerIds][0];
    expect(actorCustomerId.length).toBeGreaterThan(0);

    const actorFollowUp = await verifyContact(5015, 9201, "+989121240402");
    expect(actorFollowUp.status).toBe(200);
    expect(actorFollowUp.body.outcome).toBe("customer_active");
    expect(actorFollowUp.body.customer?.id).toBe(actorCustomerId);

    const phoneClaimResults = await Promise.all([
      verifyContact(5016, 9202, "+989121240402"),
      verifyContact(5017, 9203, "+989121240403"),
    ]);
    expect(phoneClaimResults.map(({ status }) => status).sort()).toEqual([
      200, 202,
    ]);
    const claimedOnExistingCustomer = phoneClaimResults.find(
      ({ status }) => status === 202,
    );
    expect(claimedOnExistingCustomer?.body.outcome).toBe("transfer_pending");
    expect(claimedOnExistingCustomer?.body.customer).toBeUndefined();
    expect(claimedOnExistingCustomer?.text).not.toContain(actorCustomerId);
    const newlyClaimed = phoneClaimResults.find(({ status }) => status === 200);
    expect(newlyClaimed?.body.outcome).toBe("customer_active");
    expect(typeof newlyClaimed?.body.customer?.id).toBe("string");
    expect(newlyClaimed?.body.customer?.id).not.toBe(actorCustomerId);

    // Concurrent reuse of one update/action idempotency key with different input.
    const idempotencyRace = await Promise.all([
      verifyContact(5020, 9301, "+989121240404"),
      verifyContact(5020, 9302, "+989121240405", "5020:verify-contact"),
    ]);

    expect(idempotencyRace.map(({ status }) => status).sort()).toEqual([
      200, 409,
    ]);
    const idempotencyWinner = idempotencyRace.find(
      ({ status }) => status === 200,
    );
    const idempotencyLoser = idempotencyRace.find(
      ({ status }) => status === 409,
    );
    expect(idempotencyWinner?.body.outcome).toBe("customer_active");
    expect(typeof idempotencyWinner?.body.customer?.id).toBe("string");
    const idempotencyCustomerId = String(
      idempotencyWinner?.body.customer?.id ?? "",
    );
    expect(idempotencyWinner?.text).not.toContain("989121240404");
    expect(idempotencyWinner?.text).not.toContain("989121240405");

    expect(idempotencyLoser?.body.outcome).toBe("conflict");
    expect(idempotencyLoser?.body.customer).toBeUndefined();
    expect(idempotencyLoser?.text).not.toContain(idempotencyCustomerId);
    expect(idempotencyLoser?.text).not.toContain("989121240404");
    expect(idempotencyLoser?.text).not.toContain("989121240405");

    const idempotencyWinnerActorId = idempotencyRace[0].status === 200 ? 9301 : 9302;
    const idempotencyLoserActorId = idempotencyRace[0].status === 200 ? 9302 : 9301;
    const idempotencyWinnerPhone =
      idempotencyWinnerActorId === 9301 ? "+989121240404" : "+989121240405";
    const idempotencyLoserPhone =
      idempotencyLoserActorId === 9301 ? "+989121240404" : "+989121240405";

    const idempotencyWinnerFollowUp = await verifyContact(
      5021,
      idempotencyWinnerActorId,
      idempotencyWinnerPhone,
    );
    expect(idempotencyWinnerFollowUp.status).toBe(200);
    expect(idempotencyWinnerFollowUp.body.customer?.id).toBe(
      idempotencyCustomerId,
    );

    const idempotencyLoserFollowUp = await verifyContact(
      5022,
      idempotencyLoserActorId,
      idempotencyLoserPhone,
    );
    expect(idempotencyLoserFollowUp.status).toBe(200);
    expect(idempotencyLoserFollowUp.body.outcome).toBe("customer_active");
    expect(typeof idempotencyLoserFollowUp.body.customer?.id).toBe("string");
    expect(idempotencyLoserFollowUp.body.customer?.id).not.toBe(
      idempotencyCustomerId,
    );
  } finally {
    await database.close();
  }
}, 30_000);
