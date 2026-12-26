import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PRIVATE_URL =
  "https://django.internal/private/v1/customer-identity/verify-contact";

type VerifyContactInput = {
  update_id: number;
  action: "verify-contact";
  actor: { telegram_id: number };
  chat: { id: number; type: "private" };
  contact: { user_id: number; phone_number: string };
  customer_id?: string;
};

type VerifyResponse = {
  status: number;
  text: string;
  body: {
    outcome?: unknown;
    customer?: { id?: unknown };
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("private DRF ingress is isolated to the workload credential, derives Customer from actor context, applies per-actor limits with stable 429 outcomes, and keeps sensitive values out of routine logs", async () => {
  const database = new PGlite();

  try {
    const routineLogs: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        routineLogs.push(JSON.stringify(args));
      });
    }

    const managerDashboard = createManagerDashboard({
      managers: [
        {
          name: "manager-private-ingress",
          password: "correct horse battery staple",
          totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
          permissions: ["customer-access-recovery"],
        },
      ],
      now: () => new Date(59_000),
    });

    const managerSignIn = await managerDashboard(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-private-ingress",
          password: "correct horse battery staple",
          totp: "287082",
        }),
      }),
    );
    expect(managerSignIn.status).toBe(204);
    const managerCookies = managerSignIn.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0]);
    const managerSessionCookie =
      managerCookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    expect(managerSessionCookie).not.toBe("");

    let clockMs = 1_700_000_000_000;
    const ingressLimit = { limit: 3, windowMs: 60_000 };
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      ingressLimit,
      now: () => new Date(clockMs),
    });

    let nextUpdateId = 9_100;
    const ownContact = (
      actorId: number,
      phoneNumber: string,
      extra: Partial<VerifyContactInput> = {},
    ): VerifyContactInput => ({
      update_id: nextUpdateId++,
      action: "verify-contact",
      actor: { telegram_id: actorId },
      chat: { id: actorId, type: "private" },
      contact: { user_id: actorId, phone_number: phoneNumber },
      ...extra,
    });

    const invokePrivate = async (
      input: VerifyContactInput,
      headers: Record<string, string> = {},
    ): Promise<VerifyResponse> => {
      const response = await handlePrivateRequest(
        new Request(PRIVATE_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...headers,
          },
          body: JSON.stringify(input),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        text,
        body: text ? (JSON.parse(text) as VerifyResponse["body"]) : {},
      };
    };

    const authedHeaders = (input: VerifyContactInput) => ({
      Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      "Idempotency-Key": `${input.update_id}:verify-contact`,
    });

    const firstActorId = 9_101;
    const firstPhone = "+989121290901";
    const firstPhoneDigits = "989121290901";
    const secondActorId = 9_102;
    const secondPhone = "+989121290902";
    const secondPhoneDigits = "989121290902";
    const thirdActorId = 9_103;

    const publicProbeInput = ownContact(firstActorId, firstPhone);

    // Absent credential, invalid credential, and a real Manager session cookie
    // cannot authorize the private route and receive no Customer or phone data.
    const unauthorizedAttempts: Array<{
      name: string;
      headers: Record<string, string>;
    }> = [
      { name: "absent credential", headers: {} },
      {
        name: "invalid Bearer credential",
        headers: {
          Authorization: "Bearer not-the-workload-credential",
          "Idempotency-Key": `${publicProbeInput.update_id}:verify-contact`,
        },
      },
      {
        name: "Manager session cookie",
        headers: {
          Cookie: managerSessionCookie,
          "Idempotency-Key": `${publicProbeInput.update_id}:verify-contact`,
        },
      },
    ];

    for (const attempt of unauthorizedAttempts) {
      const response = await invokePrivate(publicProbeInput, attempt.headers);
      expect([401, 403], attempt.name).toContain(response.status);
      expect(response.text, attempt.name).not.toContain(firstPhone);
      expect(response.text, attempt.name).not.toContain(firstPhoneDigits);
      expect(response.text, attempt.name).not.toContain(WORKLOAD_CREDENTIAL);
      expect(response.body.customer, attempt.name).toBeUndefined();
    }

    // Burst from one actor up to the configured ingress limit succeeds.
    let firstCustomerId = "";
    for (let attempt = 0; attempt < ingressLimit.limit; attempt += 1) {
      const input = ownContact(firstActorId, firstPhone);
      const response = await invokePrivate(input, authedHeaders(input));
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("customer_active");
      const customerId = String(response.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      if (firstCustomerId === "") {
        firstCustomerId = customerId;
      } else {
        expect(customerId).toBe(firstCustomerId);
      }
      expect(response.text).not.toContain(firstPhone);
      expect(response.text).not.toContain(firstPhoneDigits);
      expect(response.text).not.toContain(WORKLOAD_CREDENTIAL);
    }

    // Exceeding the limit returns 429 with a stable outcome code and no
    // Customer, phone, or credential data.
    const limitedInput = ownContact(firstActorId, firstPhone);
    const limitedResponse = await invokePrivate(
      limitedInput,
      authedHeaders(limitedInput),
    );
    expect(limitedResponse.status).toBe(429);
    expect(typeof limitedResponse.body.outcome).toBe("string");
    expect((limitedResponse.body.outcome as string).length).toBeGreaterThan(0);
    const stableLimitOutcome = limitedResponse.body.outcome;
    expect(limitedResponse.body.outcome).toBe("rate_limited");
    expect(limitedResponse.body.customer).toBeUndefined();
    expect(limitedResponse.text).not.toContain(firstPhone);
    expect(limitedResponse.text).not.toContain(firstPhoneDigits);
    expect(limitedResponse.text).not.toContain(WORKLOAD_CREDENTIAL);
    expect(limitedResponse.text).not.toContain(firstCustomerId);

    const secondLimitedInput = ownContact(firstActorId, firstPhone);
    const secondLimitedResponse = await invokePrivate(
      secondLimitedInput,
      authedHeaders(secondLimitedInput),
    );
    expect(secondLimitedResponse.status).toBe(429);
    expect(secondLimitedResponse.body.outcome).toBe(stableLimitOutcome);
    expect(secondLimitedResponse.text).not.toContain(firstCustomerId);

    // Another actor still succeeds in the same window. Supplying another
    // Customer's id in the body cannot redirect or authorize that Customer.
    const secondInput = ownContact(secondActorId, secondPhone, {
      customer_id: firstCustomerId,
    });
    const secondResponse = await invokePrivate(
      secondInput,
      authedHeaders(secondInput),
    );
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.body.outcome).toBe("customer_active");
    const secondCustomerId = String(secondResponse.body.customer?.id ?? "");
    expect(secondCustomerId.length).toBeGreaterThan(0);
    expect(secondCustomerId).not.toBe(firstCustomerId);
    expect(secondResponse.text).not.toContain(firstCustomerId);
    expect(secondResponse.text).not.toContain(firstPhone);
    expect(secondResponse.text).not.toContain(firstPhoneDigits);
    expect(secondResponse.text).not.toContain(secondPhoneDigits);
    expect(secondResponse.text).not.toContain(WORKLOAD_CREDENTIAL);

    // Supplying the first Customer's id with that Customer's phone cannot
    // attach or reveal their existing Customer.
    const claimInput = ownContact(thirdActorId, firstPhone, {
      customer_id: firstCustomerId,
    });
    const claimResponse = await invokePrivate(
      claimInput,
      authedHeaders(claimInput),
    );
    expect(claimResponse.status).toBe(202);
    expect(claimResponse.body.outcome).toBe("transfer_pending");
    expect(claimResponse.body.customer).toBeUndefined();
    expect(claimResponse.text).not.toContain(firstCustomerId);
    expect(claimResponse.text).not.toContain(firstPhone);
    expect(claimResponse.text).not.toContain(firstPhoneDigits);
    expect(claimResponse.text).not.toContain(WORKLOAD_CREDENTIAL);

    // Once the injected clock advances past the window, the limited actor can
    // succeed again.
    clockMs += ingressLimit.windowMs + 1;
    const afterWindowInput = ownContact(firstActorId, firstPhone);
    const afterWindowResponse = await invokePrivate(
      afterWindowInput,
      authedHeaders(afterWindowInput),
    );
    expect(afterWindowResponse.status).toBe(200);
    expect(afterWindowResponse.body.outcome).toBe("customer_active");
    expect(afterWindowResponse.body.customer?.id).toBe(firstCustomerId);
    expect(afterWindowResponse.text).not.toContain(firstPhone);
    expect(afterWindowResponse.text).not.toContain(firstPhoneDigits);
    expect(afterWindowResponse.text).not.toContain(WORKLOAD_CREDENTIAL);

    // Routine logs must not contain phone numbers, the workload credential, or
    // Customer identifiers.
    const allLogs = JSON.stringify(routineLogs);
    for (const forbidden of [
      firstPhone,
      firstPhoneDigits,
      secondPhone,
      secondPhoneDigits,
      WORKLOAD_CREDENTIAL,
      firstCustomerId,
      secondCustomerId,
    ]) {
      expect(allLogs).not.toContain(forbidden);
    }
  } finally {
    await database.close();
  }
}, 30_000);
