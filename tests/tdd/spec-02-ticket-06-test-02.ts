import { PGlite } from "@electric-sql/pglite";
import { expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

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

test("thesis editing retains both the Customer's text and attached PDF in the Order Draft when advancing past comments", async () => {
  const database = new PGlite();
  try {
    const workloadCredential = "bot-workload-credential-7f3a9c";
    const handle = createPrivateDrfHandler({
      database,
      workloadCredential,
      botToken: "test-bot-token",
      now: () => new Date("2026-01-01T09:00:00Z"),
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/getFile")) {
        const { file_id } = await request.json();
        return Response.json({
          ok: true,
          result: { file_id, file_path: `documents/${file_id}.pdf`, file_size: pdf.length },
        });
      }
      expect(request.url).toMatch(/\/file\/bottest-bot-token\/documents\/(thesis|comments)\.pdf$/);
      return new Response(pdf, { headers: { "Content-Type": "application/pdf" } });
    });

    const post = async (update_id: number, action: string, data = {}) => {
      const path = action === "verify-contact" ? "customer-identity/verify-contact"
        : action === "read-intake" ? "intake/read" : "intake";
      const response = await handle(new Request(`https://django.internal/private/v1/${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${workloadCredential}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `${update_id}:${action}`,
        },
        body: JSON.stringify({
          update_id, action,
          actor: { telegram_id: 555 },
          chat: { id: 555, type: "private" },
          ...data,
        }),
      }));
      const body = await response.json();
      expect(response.status, `${action}: ${body.outcome}`).toBe(200);
      return body.draft;
    };

    await post(76101, "verify-contact", {
      contact: { user_id: 555, phone_number: "+989121260602" },
    });
    const draft = await post(76102, "start-intake", { service: "thesis-editing" });
    const source = await post(76103, "answer-intake", {
      draft_id: draft.id,
      version: draft.version,
      field: "source_document",
      file: { file_id: "thesis", file_name: "thesis.pdf" },
    });
    expect(source.step).toBe("comments");

    const text = "لطفاً جدول‌های فصل چهارم را هم بازبینی کنید.";
    await post(76104, "answer-intake", {
      draft_id: draft.id,
      version: source.version,
      field: "comments",
      value: text,
      file: { file_id: "comments", file_name: "comments.pdf" },
    });

    const saved = await post(76105, "read-intake");
    expect(saved).toMatchObject({ id: draft.id, step: "extra_details" });
    const { comments, source_document } = saved.answers;
    expect(comments).toMatchObject({
      content_type: "application/pdf",
      staged_id: expect.any(String),
    });
    expect(comments.staged_id).not.toBe(source_document.staged_id);
    expect(JSON.stringify(comments)).toContain(text);
  } finally {
    vi.unstubAllGlobals();
    await database.close();
  }
});
