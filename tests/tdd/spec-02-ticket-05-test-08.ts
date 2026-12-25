import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");
const HOUR_MS = 3_600_000;

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  idempotencyKey: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

type DraftView = {
  id?: string;
  customer_id?: string;
  service?: string;
  version?: number;
  step?: string;
  started_at?: string;
  expires_at?: string;
  answers?: Record<string, unknown>;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  customer?: { id?: string };
};

type DueWorkItem = {
  id?: string;
  kind?: string;
  draft_id?: string;
  customer_id?: string;
  [key: string]: unknown;
};

type SweepResponse = {
  outcome?: string;
  due_work?: DueWorkItem[];
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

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

const retainsFileOrIntake = (item: DueWorkItem): boolean => {
  const serialized = JSON.stringify(item);
  return (
    serialized.includes("source_document") ||
    serialized.includes("staged_id") ||
    serialized.includes("PDF") ||
    Object.prototype.hasOwnProperty.call(item, "answers") ||
    Object.prototype.hasOwnProperty.call(item, "bytes")
  );
};

test("sweeping abandoned staging files removes a staged source orphaned by a stale transition, schedules durable cleanup without the queue, keeps a later retry usable, and never deletes the Customer's original Telegram message", async () => {
  const database = new PGlite();

  try {
    let enqueueAttempts = 0;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(START_MS),
      botToken: "test-bot-token",
      enqueueWork: () => {
        enqueueAttempts += 1;
        throw new Error("queue unavailable");
      },
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const contentType = request.headers.get("content-type") ?? "";
          const rawText = await request.clone().text();
          const requestBody = contentType.includes("application/json")
            ? parseBody(rawText)
            : { raw_length: rawText.length };
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            authorization: request.headers.get("authorization"),
            idempotencyKey: request.headers.get("idempotency-key"),
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
        }

        const urlObject = new URL(url);
        const method = urlObject.pathname.split("/").pop() ?? "";
        if (urlObject.pathname.includes("/file/bot")) {
          telegramCalls.push({ url, method: "downloadFile", body: {} });
          return new Response(PDF_CONTENT, {
            status: 200,
            headers: {
              "Content-Type": "application/pdf",
              "Content-Length": String(PDF_BYTE_LENGTH),
            },
          });
        }

        const body = parseBody(await request.clone().text());
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: { id: body.user_id, is_bot: false, first_name: "Customer" },
            },
          });
        }
        if (method === "getFile") {
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: `unique-${String(body.file_id)}`,
              file_size: PDF_BYTE_LENGTH,
              file_path: "documents/article-source.pdf",
            },
          });
        }
        return Response.json({
          ok: true,
          result: { message_id: telegramCalls.length },
        });
      }),
    );

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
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

    const postUpdate = async (update: Record<string, unknown>) => {
      const drfStart = drfCalls.length;
      const telegramStart = telegramCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );
      expect(response.status).toBe(200);
      return {
        drf: drfCalls.slice(drfStart),
        messages: telegramCalls
          .slice(telegramStart)
          .filter((call) => call.method === "sendMessage")
          .map((call) => call.body),
      };
    };

    const callbackUpdate = (updateId: number, actorId: number, data: string) => ({
      update_id: updateId,
      callback_query: {
        id: `callback-${updateId}`,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        message: {
          message_id: updateId,
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
        },
        chat_instance: "private-chat",
        data,
      },
    });

    const messageUpdate = (updateId: number, actorId: number, text: string) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        text,
      },
    });

    const documentUpdate = (
      updateId: number,
      actorId: number,
      fileId: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        document: {
          file_id: fileId,
          file_unique_id: `unique-${fileId}`,
          file_name: "thesis.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
      },
    });

    const actor = { telegram_id: 555 };
    const chat = { id: 555, type: "private" };

    const readDraft = async () => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor,
        chat,
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      return result.body.draft as DraftView;
    };

    const stagedRowsForDraft = async (draftId: string) => {
      const rows = await database.query<{
        id: string;
        content_type: string;
        byte_length: number | string;
        stored_bytes: number | string;
      }>(
        "select id, content_type, byte_length, octet_length(bytes)::int as stored_bytes from staged_files where draft_id = $1 order by id",
        [draftId],
      );
      return rows.rows;
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 96001,
        action: "verify-contact",
        actor,
        chat,
        contact: { user_id: 555, phone_number: PHONE },
      },
      "96001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");
    const customerId = String(verifyContact.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // First draft: stage a real source upload, then discard it while the queue
    // is unavailable so durable cleanup must survive queue interruption.
    const startFirst = await postUpdate(
      callbackUpdate(96002, 555, "service:article-writing"),
    );
    expect(
      startFirst.messages.some((message) =>
        String(message.text ?? "").includes("فایل پایان‌نامه خود را بارگذاری کنید"),
      ),
    ).toBe(true);
    const firstDraft = await readDraft();
    const firstDraftId = String(firstDraft.id ?? "");
    expect(firstDraftId.length).toBeGreaterThan(0);
    expect(firstDraft.step).toBe("source_document");

    await postUpdate(documentUpdate(96003, 555, "discarded-source-file-id"));
    const firstStaged = await readDraft();
    expect(firstStaged.id).toBe(firstDraftId);
    expect(firstStaged.version).toBe(2);
    expect(firstStaged.step).toBe("extra_details");
    expect(await stagedRowsForDraft(firstDraftId)).toHaveLength(1);

    const discardStep = await postUpdate(messageUpdate(96004, 555, "/price"));
    const discardCalls = discardStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "discard-intake",
    );
    expect(discardCalls).toHaveLength(1);
    expect(discardCalls[0]?.status).toBe(200);
    expect(enqueueAttempts).toBeGreaterThan(0);
    expect(await stagedRowsForDraft(firstDraftId)).toHaveLength(0);

    // Second draft: model a failed or stale transition that leaves a staged
    // source file row behind while the draft never recorded the answer.
    const startSecond = await postUpdate(
      callbackUpdate(96005, 555, "service:article-writing"),
    );
    expect(
      startSecond.messages.some((message) =>
        String(message.text ?? "").includes("فایل پایان‌نامه خود را بارگذاری کنید"),
      ),
    ).toBe(true);
    const secondDraft = await readDraft();
    const secondDraftId = String(secondDraft.id ?? "");
    expect(secondDraftId.length).toBeGreaterThan(0);
    expect(secondDraftId).not.toBe(firstDraftId);
    expect(secondDraft.version).toBe(1);
    expect(secondDraft.step).toBe("source_document");
    expect(secondDraft.answers?.source_document).toBeFalsy();

    const orphanStagedId = "orphaned-staged-source";
    await database.query(
      "insert into staged_files (id, draft_id, customer_id, content_type, byte_length, bytes, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
      [
        orphanStagedId,
        secondDraftId,
        customerId,
        "application/pdf",
        PDF_BYTE_LENGTH,
        encoder.encode(PDF_CONTENT),
        new Date(START_MS - HOUR_MS),
      ],
    );
    const orphanBeforeSweep = await stagedRowsForDraft(secondDraftId);
    expect(orphanBeforeSweep).toHaveLength(1);
    expect(orphanBeforeSweep[0]?.id).toBe(orphanStagedId);

    const beforeSweepDraft = await readDraft();
    expect(beforeSweepDraft.id).toBe(secondDraftId);
    expect(beforeSweepDraft.version).toBe(1);
    expect(beforeSweepDraft.step).toBe("source_document");
    expect(beforeSweepDraft.answers?.source_document).toBeFalsy();

    // The periodic/private work sweep must discover the abandoned staged file,
    // revoke/remove it, and durably schedule cleanup in the same transaction
    // even though the queue remains unavailable.
    const firstSweep = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(firstSweep.status).toBe(200);
    expect(firstSweep.body.outcome).toBe("due_work_swept");
    const firstDueWork = firstSweep.body.due_work ?? [];
    const discardedCleanup = firstDueWork.find(
      (item) => item.draft_id === firstDraftId,
    );
    expect(discardedCleanup).toBeDefined();
    expect(String(discardedCleanup?.kind)).toMatch(/cleanup/i);
    expect(retainsFileOrIntake(discardedCleanup ?? {})).toBe(false);

    const orphanCleanup = firstDueWork.find(
      (item) => item.draft_id === secondDraftId,
    );
    expect(orphanCleanup).toBeDefined();
    expect(orphanCleanup?.id).toBeTruthy();
    expect(orphanCleanup?.customer_id).toBe(customerId);
    expect(String(orphanCleanup?.kind)).toMatch(/cleanup/i);
    expect(retainsFileOrIntake(orphanCleanup ?? {})).toBe(false);

    // The orphaned file is not usable: its staged row is gone and the draft
    // still has no source-document answer referencing it.
    expect(await stagedRowsForDraft(secondDraftId)).toHaveLength(0);
    const afterSweepDraft = await readDraft();
    expect(afterSweepDraft.id).toBe(secondDraftId);
    expect(afterSweepDraft.version).toBe(1);
    expect(afterSweepDraft.step).toBe("source_document");
    expect(afterSweepDraft.answers?.source_document).toBeFalsy();

    // Repeated sweeps keep the durable cleanup work pending without the queue
    // and never restore the removed staging bytes.
    const secondSweep = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(secondSweep.status).toBe(200);
    expect(secondSweep.body.outcome).toBe("due_work_swept");
    const secondDueWork = secondSweep.body.due_work ?? [];
    expect(secondDueWork.some((item) => item.id === orphanCleanup?.id)).toBe(
      true,
    );
    expect(secondDueWork.some((item) => item.id === discardedCleanup?.id)).toBe(
      true,
    );
    expect(await stagedRowsForDraft(secondDraftId)).toHaveLength(0);

    // A later retry on the same live draft still accepts a valid source upload
    // without the queue, and subsequent sweeps keep that referenced file.
    const retryUpload = await postUpdate(
      documentUpdate(96007, 555, "retried-source-file-id"),
    );
    expect(
      retryUpload.messages.some((message) =>
        String(message.text ?? "").includes("توضیحات اضافه خود را وارد کنید"),
      ),
    ).toBe(true);
    const retriedDraft = await readDraft();
    expect(retriedDraft.id).toBe(secondDraftId);
    expect(retriedDraft.version).toBe(2);
    expect(retriedDraft.step).toBe("extra_details");
    expect(retriedDraft.answers?.source_document).toBeTruthy();
    const retriedRows = await stagedRowsForDraft(secondDraftId);
    expect(retriedRows).toHaveLength(1);
    expect(retriedRows[0]?.content_type).toBe("application/pdf");
    expect(Number(retriedRows[0]?.byte_length)).toBe(PDF_BYTE_LENGTH);
    expect(Number(retriedRows[0]?.stored_bytes)).toBe(PDF_BYTE_LENGTH);

    const thirdSweep = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(thirdSweep.status).toBe(200);
    expect(
      (thirdSweep.body.due_work ?? []).some(
        (item) => item.id === orphanCleanup?.id,
      ),
    ).toBe(true);
    expect(await stagedRowsForDraft(secondDraftId)).toHaveLength(1);

    // Cleanup and sweeps never delete the Customer's original Telegram message.
    expect(telegramCalls.some((call) => call.method === "deleteMessage")).toBe(
      false,
    );
  } finally {
    await database.close();
  }
}, 30_000);
