import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");

type DraftView = {
  id?: string;
  service?: string;
  version?: number;
  step?: string;
  answers?: Record<string, unknown>;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("thesis writing rejects a Degree that is not one of the five listed choices without advancing the draft", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const post = async (path: string, body: Record<string, unknown>, idempotencyKey: string) => {
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        body: (text ? JSON.parse(text) : {}) as IntakeResponse,
      };
    };

    const actor = { telegram_id: 555 };
    const chat = { id: 555, type: "private" };

    const verifyContact = await post(
      "customer-identity/verify-contact",
      {
        update_id: 87001,
        action: "verify-contact",
        actor,
        chat,
        contact: { user_id: 555, phone_number: PHONE },
      },
      "87001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const started = await post(
      "intake",
      {
        update_id: 87002,
        action: "start-intake",
        actor,
        chat,
        service: "thesis-writing",
      },
      "87002:start-intake",
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    const draft = started.body.draft as DraftView;
    expect(draft.id).toBeTruthy();
    expect(draft.step).toBe("university");

    const university = await post(
      "intake",
      {
        update_id: 87003,
        action: "answer-intake",
        actor,
        chat,
        draft_id: draft.id,
        version: draft.version,
        field: "university",
        value: "دانشگاه علوم پزشکی تهران",
      },
      "87003:answer-intake",
    );
    expect(university.status).toBe(200);
    expect(university.body.outcome).toBe("answer_accepted");
    expect(university.body.draft?.step).toBe("degree");
    const atDegree = university.body.draft as DraftView;

    // A prototype-property key is not one of the five listed Degree choices.
    const rejected = await post(
      "intake",
      {
        update_id: 87004,
        action: "answer-intake",
        actor,
        chat,
        draft_id: atDegree.id,
        version: atDegree.version,
        field: "degree",
        value: "toString",
      },
      "87004:answer-intake",
    );
    expect(rejected.status).toBe(422);
    expect(rejected.body.outcome).toBe("invalid_answer");

    const read = await post(
      "intake/read",
      { action: "read-intake", actor, chat },
      "unused",
    );
    expect(read.status).toBe(200);
    expect(read.body.outcome).toBe("draft_read");
    expect(read.body.draft).toMatchObject({
      id: atDegree.id,
      service: "thesis-writing",
      version: atDegree.version,
      step: "degree",
    });
    expect(read.body.draft?.answers?.degree).toBeUndefined();
  } finally {
    await database.close();
  }
}, 30_000);
