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

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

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

// A valid uncompressed SPSS SAV dictionary: one numeric variable followed by
// a standard type 7 subtype 20 character-encoding extension record ("UTF-8"),
// a dictionary terminator, and one 8-byte case.
const buildUtf8Sav = (): Uint8Array => {
  const encoding = encoder.encode("UTF-8");
  const bytes = new Uint8Array(176 + 32 + 16 + encoding.length + 8 + 8);
  const view = new DataView(bytes.buffer);
  bytes.set([0x24, 0x46, 0x4c, 0x32], 0);
  view.setInt32(64, 2, true);
  view.setInt32(68, 8, true);
  view.setInt32(72, 0, true);
  let offset = 176;
  view.setInt32(offset, 2, true);
  view.setInt32(offset + 4, 0, true);
  view.setInt32(offset + 8, 0, true);
  view.setInt32(offset + 12, 0, true);
  bytes.set(encoder.encode("score"), offset + 24);
  offset += 32;
  view.setInt32(offset, 7, true);
  view.setInt32(offset + 4, 20, true);
  view.setInt32(offset + 8, 1, true);
  view.setInt32(offset + 12, encoding.length, true);
  bytes.set(encoding, offset + 16);
  offset += 16 + encoding.length;
  view.setInt32(offset, 999, true);
  view.setInt32(offset + 4, 0, true);
  offset += 8;
  view.setFloat64(offset, 42, true);
  return bytes;
};

const VALID_UTF8_SAV_BYTES = buildUtf8Sav();
const VALID_UTF8_SAV_BYTE_LENGTH = VALID_UTF8_SAV_BYTES.byteLength;

test("thesis writing accepts a valid UTF-8 study-data SAV with a character-encoding extension record, reaches the Price Offer, and locks the Masters Quote", async () => {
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
          if (body.file_id === "valid-utf8-sav-id") {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: "valid-utf8-sav-unique",
                file_size: VALID_UTF8_SAV_BYTE_LENGTH,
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
          return new Response(VALID_UTF8_SAV_BYTES, {
            status: 200,
            headers: { "Content-Type": SAV_MIME },
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const post = async (body: Record<string, unknown>, idempotencyKey?: string) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request("https://django.internal/private/v1/intake", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        body: text ? (JSON.parse(text) as IntakeResponse) : {},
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
            "Idempotency-Key": "91001:verify-contact",
          },
          body: JSON.stringify({
            update_id: 91001,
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

    const started = await post(
      {
        update_id: 91002,
        action: "start-intake",
        actor,
        chat,
        service: "thesis-writing",
      },
      "91002:start-intake",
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
        `${updateId}:answer-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      return result.body.draft as DraftView;
    };

    expect((await answer(91003, 1, "university", "دانشگاه شهید بهشتی")).step).toBe(
      "degree",
    );
    expect((await answer(91004, 2, "degree", "کارشناسی ارشد")).step).toBe("major");
    expect((await answer(91005, 3, "major", "روان‌شناسی بالینی")).step).toBe(
      "proposal",
    );

    const afterProposal = await answer(91006, 4, "proposal", undefined, {
      file_id: "thesis-proposal-file-id",
      file_unique_id: "thesis-proposal-unique",
      file_name: "proposal.pdf",
      mime_type: "application/pdf",
      file_size: PDF_BYTE_LENGTH,
    });
    expect(afterProposal.step).toBe("findings_chapter");

    expect(
      (await answer(91007, 5, "findings_chapter", "no")).step,
    ).toBe("study_data_available");
    expect(
      (await answer(91008, 6, "study_data_available", "yes")).step,
    ).toBe("study_data_file");

    const stagedBefore = await database.query<{ count: string | number }>(
      "select count(*)::int as count from staged_files",
    );
    expect(Number(stagedBefore.rows[0]?.count ?? 0)).toBe(1);

    // A valid UTF-8 SAV with a standard character-encoding extension record
    // must be accepted, advance to the Price Offer, and stage the file.
    const afterSav = await answer(91009, 7, "study_data_file", undefined, {
      file_id: "valid-utf8-sav-id",
      file_unique_id: "valid-utf8-sav-unique",
      file_name: "study-data.sav",
      mime_type: SAV_MIME,
      file_size: VALID_UTF8_SAV_BYTE_LENGTH,
    });
    expect(afterSav.step).toBe("price_offer");
    expect(afterSav.answers?.study_data_file).toBeTruthy();
    expect(afterSav.answers?.findings_chapter).toBe("no");
    expect(afterSav.answers?.study_data_available).toBe("yes");
    expect(afterSav.answers?.synthetic_data).toBeUndefined();
    expect(afterSav.offer).toMatchObject({
      degree: "کارشناسی ارشد",
      alternatives: {
        standard: { total: 2500, delivery_days: 21 },
        rush: { total: 3300, delivery_days: 7 },
      },
    });

    const stagedAfter = await database.query<{ count: string | number }>(
      "select count(*)::int as count from staged_files",
    );
    expect(Number(stagedAfter.rows[0]?.count ?? 0)).toBe(2);

    const selected = await post(
      {
        update_id: 91010,
        action: "select-offer",
        actor,
        chat,
        draft_id: draftId,
        version: afterSav.version,
        option: "standard",
      },
      "91010:select-offer",
    );
    expect(selected.status).toBe(200);
    expect(selected.body.outcome).toBe("quote_locked");
    expect(selected.body.quote).toMatchObject({
      draft_id: draftId,
      service: "thesis-writing",
      option: "standard",
      total: 2500,
      delivery_days: 21,
      deposit_amount: 1250,
      final_payment_amount: 1250,
    });

    const read = await handlePrivateRequest(
      new Request("https://django.internal/private/v1/intake/read", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
        },
        body: JSON.stringify({
          action: "read-intake",
          actor,
          chat,
        }),
      }),
    );
    const readBody = (await read.json()) as IntakeResponse;
    expect(read.status).toBe(200);
    expect(readBody.outcome).toBe("draft_read");
    expect(readBody.draft?.answers?.study_data_file).toBeTruthy();
    expect(readBody.draft?.quote).toMatchObject({
      total: 2500,
      delivery_days: 21,
      deposit_amount: 1250,
      final_payment_amount: 1250,
    });
  } finally {
    await database.close();
  }
}, 30_000);
