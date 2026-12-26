import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const SECOND_PHONE = "+989121260603";

const encoder = new TextEncoder();

const buildMinimalPdf = (): string => {
  const parts: string[] = [];
  let offset = 0;
  const push = (chunk: string) => {
    parts.push(chunk);
    offset += encoder.encode(chunk).byteLength;
  };
  push("%PDF-1.4\n");
  const objectOffsets: number[] = [];
  const addObject = (body: string) => {
    objectOffsets.push(offset);
    push(`${objectOffsets.length} 0 obj\n${body}\nendobj\n`);
  };
  addObject("<< /Type /Catalog /Pages 2 0 R >>");
  addObject("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObject("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>");
  const xrefOffset = offset;
  push(`xref\n0 ${objectOffsets.length + 1}\n`);
  push("0000000000 65535 f \n");
  for (const objectOffset of objectOffsets) {
    push(`${String(objectOffset).padStart(10, "0")} 00000 n \n`);
  }
  push(
    `trailer\n<< /Size ${objectOffsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );
  return parts.join("");
};

const pdf = buildMinimalPdf();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type DraftView = {
  id?: string;
  service?: string;
  version?: number;
  step?: string;
  answers?: Record<string, unknown>;
  offer?: {
    service?: string;
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: {
    service?: string;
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
  quote?: NonNullable<DraftView["quote"]>;
};

test("thesis editing locks Standard 800/7 and Rush 950/3 Quotes from its own effective terms rather than thesis writing's settings", async () => {
  const database = new PGlite();
  try {
    const handle = createPrivateDrfHandler({
      database,
      workloadCredential: WORKLOAD_CREDENTIAL,
      botToken: "test-bot-token",
      now: () => new Date("2026-01-01T09:00:00Z"),
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/getFile")) {
        const { file_id } = (await request.json()) as { file_id: string };
        return Response.json({
          ok: true,
          result: { file_id, file_path: `documents/${file_id}.pdf`, file_size: pdf.length },
        });
      }
      expect(request.url).toMatch(/\/file\/bottest-bot-token\/documents\/[^/]+\.pdf$/);
      return new Response(pdf, { headers: { "Content-Type": "application/pdf" } });
    });

    const post = async (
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
      const response = await handle(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return { status: response.status, body: (text ? JSON.parse(text) : {}) as IntakeResponse };
    };

    const driveToOffer = async (telegramId: number, startUpdateId: number, phone: string) => {
      const base = { actor: { telegram_id: telegramId }, chat: { id: telegramId, type: "private" } };
      const verified = await post(
        "customer-identity/verify-contact",
        {
          ...base,
          update_id: startUpdateId,
          action: "verify-contact",
          contact: { user_id: telegramId, phone_number: phone },
        },
        `${startUpdateId}:verify-contact`,
      );
      expect(verified.status).toBe(200);
      expect(verified.body.outcome).toBe("customer_active");

      const started = await post(
        "intake",
        { ...base, update_id: startUpdateId + 1, action: "start-intake", service: "thesis-editing" },
        `${startUpdateId + 1}:start-intake`,
      );
      expect(started.status).toBe(200);
      expect(started.body.outcome).toBe("draft_started");
      const draft = started.body.draft as DraftView;
      expect(draft.service).toBe("thesis-editing");
      expect(draft.step).toBe("source_document");

      const source = await post(
        "intake",
        {
          ...base,
          update_id: startUpdateId + 2,
          action: "answer-intake",
          draft_id: draft.id,
          version: draft.version,
          field: "source_document",
          file: { file_id: `thesis-source-${telegramId}`, file_name: "thesis.pdf" },
        },
        `${startUpdateId + 2}:answer-intake`,
      );
      expect(source.status).toBe(200);
      expect(source.body.outcome).toBe("answer_accepted");
      expect(source.body.draft?.step).toBe("comments");

      const comments = await post(
        "intake",
        {
          ...base,
          update_id: startUpdateId + 3,
          action: "answer-intake",
          draft_id: draft.id,
          version: source.body.draft?.version,
          field: "comments",
          value: "لطفاً فصل‌های دوم و سوم را بازبینی کنید.",
        },
        `${startUpdateId + 3}:answer-intake`,
      );
      expect(comments.status).toBe(200);
      expect(comments.body.outcome).toBe("answer_accepted");
      expect(comments.body.draft?.step).toBe("extra_details");

      const skipped = await post(
        "intake",
        {
          ...base,
          update_id: startUpdateId + 4,
          action: "answer-intake",
          draft_id: draft.id,
          version: comments.body.draft?.version,
          field: "extra_details",
          skip: true,
        },
        `${startUpdateId + 4}:answer-intake`,
      );
      expect(skipped.status).toBe(200);
      expect(skipped.body.outcome).toBe("answer_accepted");
      expect(skipped.body.draft?.step).toBe("price_offer");
      return {
        base,
        draft: draft as DraftView,
        offerVersion: skipped.body.draft?.version,
        offer: skipped.body.draft?.offer,
        nextUpdateId: startUpdateId + 5,
      };
    };

    // Thesis writing's seeded terms are 21/7-day Standard/Rush with a 800-Star
    // surcharge on Degree prices; thesis editing must still offer its own
    // unaffected 800/7 Standard and 950/3 Rush terms.
    const rushFlow = await driveToOffer(555, 76401, PHONE);
    expect(rushFlow.offer).toMatchObject({
      service: "thesis-editing",
      alternatives: {
        standard: { total: 800, delivery_days: 7 },
        rush: { total: 950, delivery_days: 3 },
      },
    });

    const rushSelected = await post(
      "intake",
      {
        ...rushFlow.base,
        update_id: rushFlow.nextUpdateId,
        action: "select-offer",
        draft_id: rushFlow.draft.id,
        version: rushFlow.offerVersion,
        option: "rush",
      },
      `${rushFlow.nextUpdateId}:select-offer`,
    );
    expect(rushSelected.status).toBe(200);
    expect(rushSelected.body.outcome).toBe("quote_locked");
    expect(rushSelected.body.quote).toMatchObject({
      service: "thesis-editing",
      option: "rush",
      total: 950,
      delivery_days: 3,
      deposit_amount: 475,
      final_payment_amount: 475,
    });

    // A second Customer locks the Standard option from the same own terms.
    const standardFlow = await driveToOffer(556, 76501, SECOND_PHONE);
    expect(standardFlow.offer).toMatchObject({
      service: "thesis-editing",
      alternatives: {
        standard: { total: 800, delivery_days: 7 },
        rush: { total: 950, delivery_days: 3 },
      },
    });

    const standardSelected = await post(
      "intake",
      {
        ...standardFlow.base,
        update_id: standardFlow.nextUpdateId,
        action: "select-offer",
        draft_id: standardFlow.draft.id,
        version: standardFlow.offerVersion,
        option: "standard",
      },
      `${standardFlow.nextUpdateId}:select-offer`,
    );
    expect(standardSelected.status).toBe(200);
    expect(standardSelected.body.outcome).toBe("quote_locked");
    expect(standardSelected.body.quote).toMatchObject({
      service: "thesis-editing",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const locked = await post("intake/read", {
      action: "read-intake",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
    });
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("draft_read");
    expect(locked.body.draft?.quote).toMatchObject({
      service: "thesis-editing",
      option: "rush",
      total: 950,
      delivery_days: 3,
      deposit_amount: 475,
      final_payment_amount: 475,
    });
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await database.close();
  }
}, 30_000);
