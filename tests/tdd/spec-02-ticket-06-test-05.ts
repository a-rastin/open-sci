import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");
const HOUR_MS = 3_600_000;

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
};

type CleanupWorkItem = {
  id?: string;
  kind?: string;
  draft_id?: string;
  customer_id?: string;
  [key: string]: unknown;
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

test("replacing an expired editing draft revokes its staged source and file-only comment files and records detached cleanup work", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = START_MS;
    const handle = createPrivateDrfHandler({
      database,
      workloadCredential: WORKLOAD_CREDENTIAL,
      botToken: "test-bot-token",
      now: () => new Date(currentTimeMs),
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        if (request.url.endsWith("/getFile")) {
          const { file_id } = (await request.json()) as { file_id: string };
          return Response.json({
            ok: true,
            result: {
              file_id,
              file_path: `documents/${file_id}.pdf`,
              file_size: PDF_BYTE_LENGTH,
            },
          });
        }
        expect(request.url).toMatch(
          /\/file\/bottest-bot-token\/documents\/[^/]+\.pdf$/,
        );
        return new Response(PDF_CONTENT, {
          status: 200,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Length": String(PDF_BYTE_LENGTH),
          },
        });
      }),
    );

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
        update_id: 76701,
        action: "verify-contact",
        actor,
        chat,
        contact: { user_id: 555, phone_number: PHONE },
      },
      "76701:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const started = await post(
      "intake",
      {
        update_id: 76702,
        action: "start-intake",
        actor,
        chat,
        service: "proposal-editing",
      },
      "76702:start-intake",
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    const oldDraft = started.body.draft as DraftView;
    expect(oldDraft.id).toBeTruthy();
    expect(oldDraft.step).toBe("source_document");

    const source = await post(
      "intake",
      {
        update_id: 76703,
        action: "answer-intake",
        actor,
        chat,
        draft_id: oldDraft.id,
        version: oldDraft.version,
        field: "source_document",
        file: { file_id: "editing-source", file_name: "proposal.pdf" },
      },
      "76703:answer-intake",
    );
    expect(source.status).toBe(200);
    expect(source.body.outcome).toBe("answer_accepted");
    expect(source.body.draft?.step).toBe("comments");

    const fileOnlyComment = await post(
      "intake",
      {
        update_id: 76704,
        action: "answer-intake",
        actor,
        chat,
        draft_id: oldDraft.id,
        version: source.body.draft?.version,
        field: "comments",
        file: { file_id: "editing-comments", file_name: "comments.pdf" },
      },
      "76704:answer-intake",
    );
    expect(fileOnlyComment.status).toBe(200);
    expect(fileOnlyComment.body.outcome).toBe("answer_accepted");
    expect(fileOnlyComment.body.draft?.step).toBe("extra_details");

    const stagedBeforeExpiry = await database.query<{ count: number }>(
      "select count(*)::int as count from staged_files where draft_id = $1",
      [oldDraft.id],
    );
    expect(Number(stagedBeforeExpiry.rows[0]?.count)).toBe(2);

    // At the exact one-hour cutoff the editing draft is already expired, so a
    // fresh start replaces it even before the periodic sweep runs.
    currentTimeMs = START_MS + HOUR_MS;
    const replaced = await post(
      "intake",
      {
        update_id: 76705,
        action: "start-intake",
        actor,
        chat,
        service: "proposal-editing",
      },
      "76705:start-intake",
    );
    expect(replaced.status).toBe(200);
    expect(replaced.body.outcome).toBe("draft_started");
    expect(replaced.body.draft?.id).not.toBe(oldDraft.id);

    const stagedAfterReplacement = await database.query<{ count: number }>(
      "select count(*)::int as count from staged_files where draft_id = $1",
      [oldDraft.id],
    );
    expect(Number(stagedAfterReplacement.rows[0]?.count)).toBe(0);

    const cleanupRows = await database.query<CleanupWorkItem>(
      "select id, kind, draft_id, customer_id from work_items where draft_id = $1",
      [oldDraft.id],
    );
    expect(cleanupRows.rows.length).toBeGreaterThan(0);
    const cleanup = cleanupRows.rows[0];
    expect(String(cleanup.kind)).toMatch(/cleanup/i);
    expect(cleanup.id).toBeTruthy();
    expect(cleanup.customer_id).toBeTruthy();
    expect(JSON.stringify(cleanup)).not.toMatch(/staged_id|PDF|bytes|answers/i);
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await database.close();
  }
}, 30_000);
