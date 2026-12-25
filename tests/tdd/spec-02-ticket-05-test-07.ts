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
};

type SweepResponse = {
  outcome?: string;
  due_work?: Array<{ id?: string; kind?: string; draft_id?: string }>;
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

test("article writing rejects a source upload whose draft expires while Telegram downloads the file, leaves the stale draft unadvanced with no usable staged file, and accepts a clean retry on a fresh draft", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = START_MS;
    let expiryTriggeredDuringDownload = false;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
      botToken: "test-bot-token",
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
          // Controlled Telegram file outcome seam: the draft deadline elapses
          // while the source bytes are being downloaded/staged.
          if (url.endsWith("/documents/stale-source.pdf")) {
            currentTimeMs = START_MS + HOUR_MS;
            expiryTriggeredDuringDownload = true;
          }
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
          const filePath =
            body.file_id === "stale-source-file-id"
              ? "documents/stale-source.pdf"
              : "documents/retry-source.pdf";
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: `unique-${String(body.file_id)}`,
              file_size: PDF_BYTE_LENGTH,
              file_path: filePath,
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

    const answerCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "answer-intake",
      );

    const readDraft = async () => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
      });
      return result;
    };

    const stagedCountForDraft = async (draftId: string) => {
      const rows = await database.query<{ count: number | string }>(
        "select count(*)::int as count from staged_files where draft_id = $1",
        [draftId],
      );
      return Number(rows.rows[0]?.count ?? 0);
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 93001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "93001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(93002, 555, "service:article-writing"),
    );
    expect(
      startStep.messages.some((message) =>
        String(message.text ?? "").includes("فایل پایان‌نامه خود را بارگذاری کنید"),
      ),
    ).toBe(true);
    const initial = await readDraft();
    expect(initial.status).toBe(200);
    expect(initial.body.draft?.version).toBe(1);
    expect(initial.body.draft?.step).toBe("source_document");
    const draftId = String(initial.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);

    const staleUpload = await postUpdate(
      documentUpdate(93003, 555, "stale-source-file-id"),
    );
    expect(expiryTriggeredDuringDownload).toBe(true);
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "downloadFile" &&
          call.url.endsWith("/documents/stale-source.pdf"),
      ),
    ).toBe(true);

    const staleAnswer = answerCalls(staleUpload.drf);
    expect(staleAnswer).toHaveLength(1);
    expect(staleAnswer[0]?.status).toBe(409);
    expect(JSON.parse(staleAnswer[0]?.responseText ?? "{}").outcome).toBe(
      "draft_expired",
    );
    expect(
      staleUpload.messages.some((message) =>
        String(message.text ?? "").includes("توضیحات اضافه خود را وارد کنید"),
      ),
    ).toBe(false);

    const rejectedRead = await readDraft();
    expect(rejectedRead.status).toBe(409);
    expect(rejectedRead.body.outcome).toBe("draft_expired");
    expect(rejectedRead.body.draft).toBeUndefined();

    // The stale upload must not advance the expired draft's step or version,
    // and no usable staged file may remain for it.
    const draftRows = await database.query<{
      version: number | string;
      step: string;
      answers: unknown;
    }>(
      "select version, step, answers from order_drafts where id = $1",
      [draftId],
    );
    expect(draftRows.rows).toHaveLength(1);
    expect(Number(draftRows.rows[0]?.version)).toBe(1);
    expect(draftRows.rows[0]?.step).toBe("source_document");
    expect(JSON.stringify(draftRows.rows[0]?.answers ?? {})).not.toContain(
      "source_document",
    );
    expect(await stagedCountForDraft(draftId)).toBe(0);

    // Expiry sweep removes the stale draft and durably records cleanup work,
    // still leaving no staged source file behind.
    const sweep = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweep.status).toBe(200);
    expect(sweep.body.outcome).toBe("due_work_swept");
    expect(
      (sweep.body.due_work ?? []).some((item) => item.draft_id === draftId),
    ).toBe(true);
    expect(await stagedCountForDraft(draftId)).toBe(0);

    // A clean retry on a fresh draft succeeds and stages its own source file.
    const restartStep = await postUpdate(
      callbackUpdate(93004, 555, "service:article-writing"),
    );
    expect(
      restartStep.messages.some((message) =>
        String(message.text ?? "").includes("فایل پایان‌نامه خود را بارگذاری کنید"),
      ),
    ).toBe(true);
    const fresh = await readDraft();
    expect(fresh.status).toBe(200);
    expect(fresh.body.draft?.version).toBe(1);
    expect(fresh.body.draft?.step).toBe("source_document");
    const freshDraftId = String(fresh.body.draft?.id ?? "");
    expect(freshDraftId.length).toBeGreaterThan(0);
    expect(freshDraftId).not.toBe(draftId);

    const retryUpload = await postUpdate(
      documentUpdate(93005, 555, "retry-source-file-id"),
    );
    const retryAnswer = answerCalls(retryUpload.drf);
    expect(retryAnswer).toHaveLength(1);
    expect(retryAnswer[0]?.status).toBe(200);
    const retryBody = JSON.parse(
      retryAnswer[0]?.responseText ?? "{}",
    ) as IntakeResponse;
    expect(retryBody.outcome).toBe("answer_accepted");
    expect(retryBody.draft?.version).toBe(2);
    expect(retryBody.draft?.step).toBe("extra_details");
    expect(
      retryUpload.messages.some((message) =>
        String(message.text ?? "").includes("توضیحات اضافه خود را وارد کنید"),
      ),
    ).toBe(true);

    const freshRead = await readDraft();
    expect(freshRead.status).toBe(200);
    expect(freshRead.body.draft?.id).toBe(freshDraftId);
    expect(freshRead.body.draft?.version).toBe(2);
    expect(freshRead.body.draft?.step).toBe("extra_details");
    expect(freshRead.body.draft?.answers?.source_document).toBeTruthy();
    expect(await stagedCountForDraft(freshDraftId)).toBe(1);
    expect(await stagedCountForDraft(draftId)).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
