import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");

type IntakeResponse = {
  outcome?: string;
  draft?: {
    id?: string;
    customer_id?: string;
    service?: string;
    step?: string;
  };
  customer?: { id?: string };
};

test("competing start-intake requests for the same Customer converge on one live Order Draft instead of creating two", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(START_MS),
    });

    const postPrivate = async (
      path: string,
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
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        body: (text ? JSON.parse(text) : {}) as IntakeResponse,
      };
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 41000,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "41000:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");
    const customerId = String(verifyContact.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // Two competing callbacks from the same Customer race to start intake.
    const startBody = (updateId: number) => ({
      update_id: updateId,
      action: "start-intake",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      service: "thesis-proposal-writing",
    });
    const startResponses = await Promise.all([
      postPrivate("intake", startBody(41001), "41001:start-intake"),
      postPrivate("intake", startBody(41002), "41002:start-intake"),
    ]);

    for (const response of startResponses) {
      expect([200, 409]).toContain(response.status);
      if (response.status === 409) {
        expect(response.body.outcome).toBe("conflict");
        expect(response.body.draft).toBeUndefined();
      } else {
        expect(response.body.outcome).toBe("draft_started");
      }
    }

    // Concurrent starts must not report two distinct started drafts: the
    // Customer can only ever have one live Order Draft.
    const started = startResponses.filter(
      (response) => response.body.outcome === "draft_started",
    );
    expect(started.length).toBeGreaterThanOrEqual(1);
    const startedDraftIds = new Set(
      started.map((response) => String(response.body.draft?.id ?? "")),
    );
    expect(startedDraftIds.size).toBe(1);
    const liveDraftId = [...startedDraftIds][0];
    expect(liveDraftId.length).toBeGreaterThan(0);

    const read = await postPrivate("intake/read", {
      action: "read-intake",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
    });
    expect(read.status).toBe(200);
    expect(read.body.outcome).toBe("draft_read");
    expect(read.body.draft?.id).toBe(liveDraftId);
    expect(read.body.draft?.customer_id).toBe(customerId);

    const rows = await database.query<{ count: number | string }>(
      "select count(*)::int as count from order_drafts where customer_id = $1",
      [customerId],
    );
    expect(Number(rows.rows[0]?.count ?? 0)).toBe(1);
  } finally {
    await database.close();
  }
}, 30_000);
