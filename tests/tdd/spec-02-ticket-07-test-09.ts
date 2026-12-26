import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const SAV_MIME = "application/x-spss-sav";

type DraftView = {
  id?: string;
  service?: string;
  version?: number;
  step?: string;
  answers?: Record<string, unknown>;
  offer?: {
    degree?: string;
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: {
    draft_id?: string;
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

const PDF_CONTENT = buildMinimalPdf();
const PDF_BYTE_LENGTH = encoder.encode(PDF_CONTENT).byteLength;

// A valid uncompressed SPSS SAV with one numeric variable, a standard
// document record (type 6), a dictionary terminator, and one 8-byte case.
const buildDocumentRecordSav = (): Uint8Array => {
  const documentLine = "Study data documentation".padEnd(80, " ");
  const bytes = new Uint8Array(176 + 32 + 8 + 80 + 8 + 8);
  const view = new DataView(bytes.buffer);
  bytes.set([0x24, 0x46, 0x4c, 0x32], 0);
  view.setInt32(64, 2, true);
  view.setInt32(68, 8, true);
  view.setInt32(72, 0, true);
  view.setInt32(80, 1, true);
  let offset = 176;
  view.setInt32(offset, 2, true);
  view.setInt32(offset + 4, 0, true);
  view.setInt32(offset + 8, 0, true);
  view.setInt32(offset + 12, 0, true);
  bytes.set(encoder.encode("score"), offset + 24);
  offset += 32;
  view.setInt32(offset, 6, true);
  view.setInt32(offset + 4, 1, true);
  bytes.set(encoder.encode(documentLine), offset + 8);
  offset += 8 + 80;
  view.setInt32(offset, 999, true);
  view.setInt32(offset + 4, 0, true);
  offset += 8;
  view.setFloat64(offset, 42, true);
  return bytes;
};

const DOCUMENT_RECORD_SAV = buildDocumentRecordSav();
const DOCUMENT_RECORD_SAV_BYTE_LENGTH = DOCUMENT_RECORD_SAV.byteLength;

test("thesis writing accepts a valid study-data SAV containing a standard document record, reaches the Price Offer, and locks the PhD Quote", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      botToken: "test-bot-token",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;
        if (url.endsWith("/getFile")) {
          const body = (await request.json()) as { file_id?: string };
          if (body.file_id === "thesis-proposal-file-id") {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: "thesis-proposal-unique",
                file_size: PDF_BYTE_LENGTH,
                file_path: "documents/proposal.pdf",
              },
            });
          }
          if (body.file_id === "document-record-sav-id") {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: "document-record-sav-unique",
                file_size: DOCUMENT_RECORD_SAV_BYTE_LENGTH,
                file_path: "documents/study-data.sav",
              },
            });
          }
          return Response.json({ ok: false });
        }
        if (url.endsWith("/documents/proposal.pdf")) {
          return new Response(PDF_CONTENT, {
            status: 200,
            headers: { "Content-Type": "application/pdf" },
          });
        }
        if (url.endsWith("/documents/study-data.sav")) {
          return new Response(DOCUMENT_RECORD_SAV, {
            status: 200,
            headers: { "Content-Type": SAV_MIME },
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const post = async (
      body: Record<string, unknown>,
      idempotencyKey: string,
    ) => {
      const response = await handlePrivateRequest(
        new Request("https://django.internal/private/v1/intake", {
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

    const verify = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "93001:verify-contact",
          },
          body: JSON.stringify({
            update_id: 93001,
            action: "verify-contact",
            actor: { telegram_id: 555 },
            chat: { id: 555, type: "private" },
            contact: { user_id: 555, phone_number: PHONE },
          }),
        },
      ),
    );
    expect(verify.status).toBe(200);

    const actor = { telegram_id: 555 };
    const chat = { id: 555, type: "private" };
    const idempotencyKey = (updateId: number, action: string) =>
      `${updateId}:${action}`;

    const started = await post(
      {
        update_id: 93002,
        action: "start-intake",
        actor,
        chat,
        service: "thesis-writing",
      },
      idempotencyKey(93002, "start-intake"),
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    const draftId = String(started.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);

    const answer = async (
      updateId: number,
      version: number,
      field: string,
      value?: string,
      file?: Record<string, unknown>,
    ) => {
      const result = await post(
        {
          update_id: updateId,
          action: "answer-intake",
          actor,
          chat,
          draft_id: draftId,
          version,
          field,
          ...(value !== undefined ? { value } : {}),
          ...(file ? { file } : {}),
        },
        idempotencyKey(updateId, "answer-intake"),
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      return result.body.draft as DraftView;
    };

    expect(
      (await answer(93003, 1, "university", "دانشگاه علوم پزشکی تهران")).step,
    ).toBe("degree");
    expect((await answer(93004, 2, "degree", "PhD")).step).toBe("major");
    expect((await answer(93005, 3, "major", "انفورماتیک پزشکی")).step).toBe(
      "proposal",
    );
    expect(
      (
        await answer(93006, 4, "proposal", undefined, {
          file_id: "thesis-proposal-file-id",
          file_unique_id: "thesis-proposal-unique",
          file_name: "proposal.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        })
      ).step,
    ).toBe("findings_chapter");
    expect((await answer(93007, 5, "findings_chapter", "no")).step).toBe(
      "study_data_available",
    );
    expect(
      (await answer(93008, 6, "study_data_available", "yes")).step,
    ).toBe("study_data_file");

    const afterSav = await answer(93009, 7, "study_data_file", undefined, {
      file_id: "document-record-sav-id",
      file_unique_id: "document-record-sav-unique",
      file_name: "study-data.sav",
      mime_type: SAV_MIME,
      file_size: DOCUMENT_RECORD_SAV_BYTE_LENGTH,
    });
    expect(afterSav.step).toBe("price_offer");
    expect(afterSav.answers?.study_data_file).toMatchObject({
      content_type: SAV_MIME,
      byte_length: DOCUMENT_RECORD_SAV_BYTE_LENGTH,
    });
    expect(afterSav.offer).toMatchObject({
      degree: "PhD",
      alternatives: {
        standard: { total: 2800, delivery_days: 21 },
        rush: { total: 3600, delivery_days: 7 },
      },
    });

    const stagedRows = await database.query<{ count: string | number }>(
      "select count(*)::int as count from staged_files",
    );
    expect(Number(stagedRows.rows[0]?.count ?? 0)).toBe(2);

    const selected = await post(
      {
        update_id: 93010,
        action: "select-offer",
        actor,
        chat,
        draft_id: draftId,
        version: 8,
        option: "standard",
      },
      idempotencyKey(93010, "select-offer"),
    );
    expect(selected.status).toBe(200);
    expect(selected.body.outcome).toBe("quote_locked");
    expect(selected.body.quote).toMatchObject({
      draft_id: draftId,
      service: "thesis-writing",
      option: "standard",
      total: 2800,
      delivery_days: 21,
      deposit_amount: 1400,
      final_payment_amount: 1400,
    });
  } finally {
    await database.close();
  }
}, 30_000);
