import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");
const HOUR_MS = 3_600_000;

type DraftView = {
  id?: string;
  customer_id?: string;
  service?: string;
  version?: number;
  step?: string;
  started_at?: string | number;
  expires_at?: string | number;
  answers?: Record<string, unknown>;
  offer?: unknown;
  quote?: {
    draft_id?: string;
    draft_version?: number;
    option?: string;
    total?: number;
    delivery_days?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  quote?: unknown;
  customer?: { id?: string };
};

type DueWorkItem = {
  id?: string;
  kind?: string;
  draft_id?: string;
  customer_id?: string;
  answers?: unknown;
  quote?: unknown;
};

type SweepResponse = {
  outcome?: string;
  due_work?: DueWorkItem[];
};

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const retainsIntakeOrQuote = (item: DueWorkItem): boolean => {
  const serialized = JSON.stringify(item);
  return (
    serialized.includes("سارا محمدی") ||
    serialized.includes("بررسی سازه‌های هوافضایی") ||
    serialized.includes("draft_version") ||
    serialized.includes("deposit_amount") ||
    Object.prototype.hasOwnProperty.call(item, "answers") ||
    Object.prototype.hasOwnProperty.call(item, "quote")
  );
};

test("discarding or expiring an Order Draft removes its intake and unconsumed Quote, while periodic sweep finds expired drafts after a queue failure and keeps only detached cleanup references", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = START_MS;
    const now = () => new Date(currentTimeMs);
    let enqueueAttempts = 0;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
      enqueueWork: () => {
        enqueueAttempts += 1;
        throw new Error("queue unavailable");
      },
    });

    const postPrivate = async <T = IntakeResponse>(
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
        body: parseBody(text) as T,
      };
    };

    const actor = { telegram_id: 555 };
    const chat = { id: 555, type: "private" };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 45100,
        action: "verify-contact",
        actor,
        chat,
        contact: { user_id: 555, phone_number: PHONE },
      },
      "45100:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");
    const customerId = String(verifyContact.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const draftRows = async () => {
      const result = await database.query<{ count: number | string }>(
        "select count(*)::int as count from order_drafts where customer_id = $1",
        [customerId],
      );
      return Number(result.rows[0]?.count ?? 0);
    };

    const readIntake = () =>
      postPrivate("intake/read", {
        action: "read-intake",
        actor,
        chat,
      });

    const startDraftWithLockedQuote = async (updateBase: number) => {
      const start = await postPrivate(
        "intake",
        {
          update_id: updateBase,
          action: "start-intake",
          actor,
          chat,
          service: "thesis-proposal-writing",
        },
        `${updateBase}:start-intake`,
      );
      expect(start.status).toBe(200);
      expect(start.body.outcome).toBe("draft_started");
      const draftId = String(start.body.draft?.id ?? "");
      expect(draftId.length).toBeGreaterThan(0);

      const answers: Array<[string, Record<string, unknown>]> = [
        ["university", { value: "دانشگاه علوم پزشکی تهران" }],
        ["degree", { value: "PhD" }],
        ["major", { value: "مهندسی هوافضا" }],
        ["title", { value: "بررسی سازه‌های هوافضایی" }],
        ["study_type", { value: "مقطعی (Cross-sectional)" }],
        ["student", { value: "سارا محمدی" }],
        ["supervisor", { value: "دکتر علی رضایی" }],
        ["advisor", { skip: true }],
        ["extra_details", { value: "توضیحات اضافه نمونه" }],
      ];

      let version = 1;
      let updateId = updateBase;
      for (const [field, payload] of answers) {
        updateId += 1;
        const answer = await postPrivate(
          "intake",
          {
            update_id: updateId,
            action: "answer-intake",
            actor,
            chat,
            draft_id: draftId,
            version,
            field,
            ...payload,
          },
          `${updateId}:answer-intake`,
        );
        expect(answer.status, field).toBe(200);
        expect(answer.body.outcome, field).toBe("answer_accepted");
        version += 1;
      }

      updateId += 1;
      const lock = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "select-offer",
          actor,
          chat,
          draft_id: draftId,
          version,
          option: "standard",
        },
        `${updateId}:select-offer`,
      );
      expect(lock.status).toBe(200);
      expect(lock.body.outcome).toBe("quote_locked");

      const read = await readIntake();
      expect(read.status).toBe(200);
      expect(read.body.draft?.id).toBe(draftId);
      expect(read.body.draft?.quote).toMatchObject({
        draft_id: draftId,
        draft_version: version,
        option: "standard",
        total: 800,
      });

      return { draftId, updateId };
    };

    // An explicit discard removes intake and its unconsumed Quote even when
    // publishing the cleanup work to the queue fails.
    const first = await startDraftWithLockedQuote(45101);
    const discard = await postPrivate(
      "intake",
      {
        update_id: 45120,
        action: "discard-intake",
        actor,
        chat,
      },
      "45120:discard-intake",
    );
    expect(discard.status).toBe(200);
    expect(discard.body.outcome).toBe("draft_discarded");

    const afterDiscardRead = await readIntake();
    expect(afterDiscardRead.status).toBe(404);
    expect(afterDiscardRead.body.outcome).toBe("not_found");
    expect(await draftRows()).toBe(0);

    const sweepAfterDiscard = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweepAfterDiscard.status).toBe(200);
    expect(sweepAfterDiscard.body.outcome).toBe("due_work_swept");
    const discardedWork = (sweepAfterDiscard.body.due_work ?? []).find(
      (item) => item.draft_id === first.draftId,
    );
    expect(discardedWork).toBeDefined();
    expect(discardedWork?.id).toBeTruthy();
    expect(discardedWork?.customer_id).toBe(customerId);
    expect(String(discardedWork?.kind)).toMatch(/cleanup/i);
    expect(retainsIntakeOrQuote(discardedWork ?? {})).toBe(false);
    expect(enqueueAttempts).toBeGreaterThan(0);

    // A failed queue leaves work unclaimed, so the next periodic sweep finds it.
    const sweepAfterDiscardAgain = await postPrivate<SweepResponse>(
      "work/sweep",
      { action: "sweep-due-work" },
    );
    expect(sweepAfterDiscardAgain.status).toBe(200);
    expect(
      (sweepAfterDiscardAgain.body.due_work ?? []).some(
        (item) => item.id === discardedWork?.id,
      ),
    ).toBe(true);

    // A second draft reaches its exact one-hour cutoff with a locked,
    // unconsumed Quote. Before any sweep cleanup runs it is already invalid:
    // neither read nor answer may expose or advance it.
    currentTimeMs = START_MS + 10 * 60 * 1000;
    const second = await startDraftWithLockedQuote(45201);
    expect(second.draftId).not.toBe(first.draftId);
    const secondExpiryMs = currentTimeMs + HOUR_MS;
    currentTimeMs = secondExpiryMs;

    const expiredRead = await readIntake();
    expect(expiredRead.status).toBe(409);
    expect(expiredRead.body.outcome).toBe("draft_expired");
    expect(expiredRead.body.draft).toBeUndefined();
    expect(expiredRead.body.quote).toBeUndefined();

    const expiredAnswer = await postPrivate(
      "intake",
      {
        update_id: 45220,
        action: "answer-intake",
        actor,
        chat,
        draft_id: second.draftId,
        version: 10,
        field: "extra_details",
        value: "پاسخ پس از انقضا",
      },
      "45220:answer-intake",
    );
    expect(expiredAnswer.status).toBe(409);
    expect(expiredAnswer.body.outcome).toBe("draft_expired");
    expect(expiredAnswer.body.draft).toBeUndefined();

    const beforeCleanup = await database.query<{
      version: number | string;
      step: string;
    }>("select version, step from order_drafts where id = $1", [second.draftId]);
    expect(beforeCleanup.rows).toHaveLength(1);
    expect(Number(beforeCleanup.rows[0].version)).toBe(10);
    expect(beforeCleanup.rows[0].step).toBe("price_offer");

    // Periodic sweep still finds the expired draft after the queue failure,
    // deletes its intake and Quote, and keeps only a detached cleanup reference.
    const sweepExpired = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweepExpired.status).toBe(200);
    expect(sweepExpired.body.outcome).toBe("due_work_swept");
    const expiredWork = (sweepExpired.body.due_work ?? []).find(
      (item) => item.draft_id === second.draftId,
    );
    expect(expiredWork).toBeDefined();
    expect(expiredWork?.id).toBeTruthy();
    expect(expiredWork?.customer_id).toBe(customerId);
    expect(String(expiredWork?.kind)).toMatch(/cleanup/i);
    expect(retainsIntakeOrQuote(expiredWork ?? {})).toBe(false);

    const afterSweepRead = await readIntake();
    expect(afterSweepRead.status).toBe(404);
    expect(afterSweepRead.body.outcome).toBe("not_found");
    expect(await draftRows()).toBe(0);

    const answerAfterSweep = await postPrivate(
      "intake",
      {
        update_id: 45221,
        action: "answer-intake",
        actor,
        chat,
        draft_id: second.draftId,
        version: 10,
        field: "extra_details",
        value: "پاسخ پس از پاک‌سازی",
      },
      "45221:answer-intake",
    );
    expect(answerAfterSweep.status).toBe(404);
    expect(answerAfterSweep.body.outcome).toBe("not_found");
  } finally {
    await database.close();
  }
}, 30_000);
