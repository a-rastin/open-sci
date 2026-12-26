import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const PHONE_DIGITS = "989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555;

type DraftView = {
  id: string;
  service?: string;
  version: number;
  step: string;
  answers?: Record<string, unknown>;
  offer?: {
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: {
    total?: number;
    delivery_days?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

type ResponseBody = {
  outcome?: string;
  draft?: DraftView;
  quote?: Record<string, unknown>;
  invoice?: {
    title?: unknown;
    description?: unknown;
    payload?: unknown;
    provider_token?: unknown;
    currency?: unknown;
    prices?: Array<{ label?: unknown; amount?: unknown }>;
  };
  [key: string]: unknown;
};

const parseBody = (text: string): ResponseBody =>
  text ? (JSON.parse(text) as ResponseBody) : {};

test("a Customer with a live Order Draft and locked Quote sees the exact XTR Deposit and requests one native invoice with one price line, an empty provider token, and an opaque payer-bound correlation token reusing the active attempt", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey: string,
    ) => {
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
        text,
        body: parseBody(text),
      };
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 1001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "1001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startIntake = await postPrivate(
      "intake",
      {
        update_id: 1002,
        action: "start-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        service: "research-project-proposal-writing",
      },
      "1002:start-intake",
    );
    expect(startIntake.status).toBe(200);
    expect(startIntake.body.outcome).toBe("draft_started");
    expect(startIntake.body.draft).toBeDefined();

    let nextUpdateId = 1003;
    const answer = async (
      draft: DraftView,
      input: { value?: string; skip?: boolean },
    ): Promise<DraftView> => {
      const updateId = nextUpdateId;
      nextUpdateId += 1;
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          field: draft.step,
          ...input,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    let draft = startIntake.body.draft as DraftView;
    const university = "دانشگاه علوم پزشکی تهران";
    const title = "بررسی اثر داروی جدید بر فشار خون";
    draft = await answer(draft, { value: university });
    draft = await answer(draft, { value: title });
    draft = await answer(draft, { value: "مقطعی (Cross-sectional)" });
    draft = await answer(draft, { value: "دکتر مریم کریمی" });
    draft = await answer(draft, { skip: true });
    draft = await answer(draft, { skip: true });
    draft = await answer(draft, { skip: true });
    expect(draft.step).toBe("price_offer");
    expect(draft.offer?.alternatives).toEqual({
      standard: { total: 800, delivery_days: 7 },
      rush: { total: 950, delivery_days: 3 },
    });
    expect(draft.quote ?? null).toBeNull();

    const selectUpdateId = nextUpdateId;
    nextUpdateId += 1;
    const locked = await postPrivate(
      "intake",
      {
        update_id: selectUpdateId,
        action: "select-offer",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      },
      `${selectUpdateId}:select-offer`,
    );
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("quote_locked");
    expect(locked.body.quote).toMatchObject({
      draft_id: draft.id,
      draft_version: draft.version,
      service: "research-project-proposal-writing",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const startSettlement = (
      updateId: number,
      input: { draftId: string; version: number; funding: string },
    ) =>
      postPrivate(
        "payments/start-settlement",
        {
          update_id: updateId,
          action: "start-settlement",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: input.draftId,
          version: input.version,
          funding: input.funding,
        },
        `${updateId}:start-settlement`,
      );

    // Starting settlement for the locked Deposit returns native XTR invoice
    // instructions for exactly the 400-Star Deposit, not the 800-Star total.
    const first = await startSettlement(2001, {
      draftId: draft.id,
      version: draft.version,
      funding: "xtr",
    });
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("invoice_issued");
    const invoice = first.body.invoice;
    expect(invoice).toBeDefined();
    expect(typeof invoice?.title).toBe("string");
    expect(String(invoice?.title ?? "").length).toBeGreaterThan(0);
    expect(typeof invoice?.description).toBe("string");
    expect(String(invoice?.description ?? "").length).toBeGreaterThan(0);
    expect(invoice?.currency).toBe("XTR");
    expect(invoice?.provider_token).toBe("");
    expect(invoice?.prices).toHaveLength(1);
    expect(typeof invoice?.prices?.[0]?.label).toBe("string");
    expect(String(invoice?.prices?.[0]?.label ?? "").length).toBeGreaterThan(0);
    expect(invoice?.prices?.[0]?.amount).toBe(400);
    const payload = invoice?.payload;
    expect(typeof payload).toBe("string");
    const token = String(payload ?? "");
    expect(token.length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(token).byteLength).toBeLessThanOrEqual(128);
    expect(token).not.toContain(PHONE_DIGITS);
    expect(token).not.toContain(draft.id);
    expect(token).not.toContain(university);
    expect(token).not.toContain(title);
    expect(first.text).not.toContain(PHONE_DIGITS);
    expect(first.text).not.toContain(WORKLOAD_CREDENTIAL);
    expect(first.text).not.toContain(university);
    expect(first.text).not.toContain(title);
    // The invoice title may name the service, but must not leak the Customer's
    // intake or phone data.
    expect(JSON.stringify(invoice)).not.toContain(PHONE_DIGITS);
    expect(JSON.stringify(invoice)).not.toContain(university);
    expect(JSON.stringify(invoice)).not.toContain(title);

    // A second start request for the same charge subject keeps the same single
    // active attempt and current invoice instructions rather than issuing a
    // second correlation token.
    const second = await startSettlement(2002, {
      draftId: draft.id,
      version: draft.version,
      funding: "xtr",
    });
    expect(second.status).toBe(200);
    expect(second.body.outcome).toBe("invoice_issued");
    expect(second.body.invoice?.currency).toBe("XTR");
    expect(second.body.invoice?.provider_token).toBe("");
    expect(second.body.invoice?.prices).toEqual(invoice?.prices);
    expect(second.body.invoice?.payload).toBe(token);
  } finally {
    await database.close();
  }
}, 30_000);
