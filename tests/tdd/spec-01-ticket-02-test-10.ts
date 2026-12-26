import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PRIVATE_URL =
  "https://django.internal/private/v1/customer-identity/verify-contact";
const PHONE = "+989121290910";
const PHONE_DIGITS = "989121290910";
const SUPPLIED_CUSTOMER_ID = "supplied-customer-id-4c2e8b";

afterEach(() => {
  vi.restoreAllMocks();
});

test("private DRF verification returns stable 422 outcomes for malformed bodies and a stable 503 outcome when PostgreSQL is unavailable without leaking sensitive data", async () => {
  const database = new PGlite();
  let databaseClosed = false;

  try {
    const routineLogs: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        routineLogs.push(JSON.stringify(args));
      });
    }

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const forbiddenValues = [
      PHONE,
      PHONE_DIGITS,
      WORKLOAD_CREDENTIAL,
      SUPPLIED_CUSTOMER_ID,
    ];

    const assertSafe = (label: string, text: string) => {
      for (const value of forbiddenValues) {
        expect(text, label).not.toContain(value);
      }
    };

    // Malformed and non-JSON bodies are invalid input: 422 with a stable
    // machine outcome code and no echoed request data or Customer details.
    const malformedCases = [
      {
        name: "truncated JSON",
        contentType: "application/json",
        body: `{"update_id":9201,"action":"verify-contact","contact":{"phone_number":"${PHONE}"`,
      },
      {
        name: "non-JSON body",
        contentType: "text/plain",
        body: `not json ${PHONE} ${SUPPLIED_CUSTOMER_ID}`,
      },
    ];

    const malformedOutcomes: string[] = [];
    for (const malformed of malformedCases) {
      const response = await handlePrivateRequest(
        new Request(PRIVATE_URL, {
          method: "POST",
          headers: {
            "Content-Type": malformed.contentType,
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "9201:verify-contact",
          },
          body: malformed.body,
        }),
      );
      const text = await response.text();
      expect(response.status, malformed.name).toBe(422);
      const body = text
        ? (JSON.parse(text) as { outcome?: unknown; customer?: unknown })
        : {};
      expect(typeof body.outcome, malformed.name).toBe("string");
      expect((body.outcome as string).length, malformed.name).toBeGreaterThan(0);
      expect(body.customer, malformed.name).toBeUndefined();
      malformedOutcomes.push(body.outcome as string);
      assertSafe(`${malformed.name} response`, text);
    }
    expect(new Set(malformedOutcomes).size).toBe(1);

    // Once PostgreSQL is unavailable, an authenticated mutation must fail
    // closed with 503 and a stable outcome code instead of an unhandled error.
    await database.close();
    databaseClosed = true;

    const dependencyOutcomes: string[] = [];
    for (const updateId of [9210, 9211]) {
      const response = await handlePrivateRequest(
        new Request(PRIVATE_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": `${updateId}:verify-contact`,
          },
          body: JSON.stringify({
            update_id: updateId,
            action: "verify-contact",
            actor: { telegram_id: 9910 },
            chat: { id: 9910, type: "private" },
            contact: { user_id: 9910, phone_number: PHONE },
            customer_id: SUPPLIED_CUSTOMER_ID,
          }),
        }),
      );
      const text = await response.text();
      expect(response.status).toBe(503);
      const body = text
        ? (JSON.parse(text) as { outcome?: unknown; customer?: unknown })
        : {};
      expect(typeof body.outcome).toBe("string");
      expect((body.outcome as string).length).toBeGreaterThan(0);
      expect(body.customer).toBeUndefined();
      dependencyOutcomes.push(body.outcome as string);
      assertSafe("dependency failure response", text);
    }
    expect(new Set(dependencyOutcomes).size).toBe(1);

    assertSafe("routine logs", JSON.stringify(routineLogs));
  } finally {
    if (!databaseClosed) {
      await database.close();
    }
  }
}, 30_000);
