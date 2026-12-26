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
  offer?: unknown;
  quote?: unknown;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  quote?: unknown;
  customer?: { id?: string };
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

// A header-only SPSS SAV file with plausible layout, case-size, and
// compression fields but no variable dictionary or dictionary termination
// record is still malformed and must not be accepted as study data.
const MALFORMED_SAV_BYTES = new Uint8Array(176);
MALFORMED_SAV_BYTES.set([0x24, 0x46, 0x4c, 0x32]);
const MALFORMED_SAV_VIEW = new DataView(
  MALFORMED_SAV_BYTES.buffer,
  MALFORMED_SAV_BYTES.byteOffset,
  MALFORMED_SAV_BYTES.byteLength,
);
MALFORMED_SAV_VIEW.setInt32(64, 2, true);
MALFORMED_SAV_VIEW.setInt32(68, 1, true);
MALFORMED_SAV_VIEW.setInt32(72, 0, true);
const MALFORMED_SAV_BYTE_LENGTH = MALFORMED_SAV_BYTES.byteLength;

test("thesis writing rejects a header-only study-data SAV without a variable dictionary without advancing the draft or staging the file", async () => {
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
          if (body.file_id === "malformed-sav-file-id") {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: "malformed-sav-unique",
                file_size: MALFORMED_SAV_BYTE_LENGTH,
                file_path: "documents/malformed-study-data.sav",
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
        if (url.endsWith("/documents/malformed-study-data.sav")) {
          return new Response(MALFORMED_SAV_BYTES, {
            status: 200,
            headers: { "Content-Type": "application/x-spss-sav" },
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
            "Idempotency-Key": "84001:verify-contact",
          },
          body: JSON.stringify({
            update_id: 84001,
            action: "verify-contact",
            actor: { telegram_id: 555 },
            chat: { id: 555, type: "private" },
            contact: { user_id: 555, phone_number: PHONE },
          }),
        },
      ),
    );
    expect(verify.status).toBe(200);

    const started = await post(
      {
        update_id: 84002,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-writing",
      },
      "84002:start-intake",
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    const draftId = String(started.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);

    const answer = async (
      updateId: number,
      version: number,
      field: string,
      value: string,
    ) => {
      const result = await post(
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: 555 },
          chat: { id: 555, type: "private" },
          draft_id: draftId,
          version,
          field,
          value,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      return result.body.draft as DraftView;
    };

    const afterUniversity = await answer(
      84003,
      1,
      "university",
      "دانشگاه علوم پزشکی تهران",
    );
    expect(afterUniversity.step).toBe("degree");
    const afterDegree = await answer(
      84004,
      2,
      "degree",
      "دکتری حرفه‌ای",
    );
    expect(afterDegree.step).toBe("major");
    const afterMajor = await answer(84005, 3, "major", "اپیدمیولوژی");
    expect(afterMajor.step).toBe("proposal");

    const proposal = await post(
      {
        update_id: 84006,
        action: "answer-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        draft_id: draftId,
        version: 4,
        field: "proposal",
        file: {
          file_id: "thesis-proposal-file-id",
          file_unique_id: "thesis-proposal-unique",
          file_name: "proposal.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
      },
      "84006:answer-intake",
    );
    expect(proposal.status).toBe(200);
    expect(proposal.body.draft?.step).toBe("findings_chapter");

    const afterFindings = await answer(
      84007,
      5,
      "findings_chapter",
      "no",
    );
    expect(afterFindings.step).toBe("study_data_available");
    const afterStudyDataAvailable = await answer(
      84008,
      6,
      "study_data_available",
      "yes",
    );
    expect(afterStudyDataAvailable.step).toBe("study_data_file");
    expect(afterStudyDataAvailable.version).toBe(7);

    const stagedBefore = await database.query<{ count: string | number }>(
      "select count(*)::int as count from staged_files",
    );
    expect(Number(stagedBefore.rows[0]?.count ?? 0)).toBe(1);

    const rejected = await post(
      {
        update_id: 84009,
        action: "answer-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        draft_id: draftId,
        version: 7,
        field: "study_data_file",
        file: {
          file_id: "malformed-sav-file-id",
          file_unique_id: "malformed-sav-unique",
          file_name: "study-data.sav",
          mime_type: "application/x-spss-sav",
          file_size: MALFORMED_SAV_BYTE_LENGTH,
        },
      },
      "84009:answer-intake",
    );
    expect(rejected.status).toBe(422);
    expect(rejected.body.outcome).toBe("invalid_answer");

    const stagedAfter = await database.query<{ count: string | number }>(
      "select count(*)::int as count from staged_files",
    );
    expect(Number(stagedAfter.rows[0]?.count ?? 0)).toBe(1);

    const read = await handlePrivateRequest(
      new Request("https://django.internal/private/v1/intake/read", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
        },
        body: JSON.stringify({
          action: "read-intake",
          actor: { telegram_id: 555 },
          chat: { id: 555, type: "private" },
        }),
      }),
    );
    const readBody = (await read.json()) as IntakeResponse;
    expect(read.status).toBe(200);
    expect(readBody.outcome).toBe("draft_read");
    expect(readBody.draft).toMatchObject({
      id: draftId,
      service: "thesis-writing",
      version: 7,
      step: "study_data_file",
    });
    expect(readBody.draft?.answers?.study_data_file).toBeUndefined();
    expect(readBody.draft?.offer).toBeUndefined();
    expect(readBody.draft?.quote).toBeUndefined();
  } finally {
    await database.close();
  }
}, 30_000);
