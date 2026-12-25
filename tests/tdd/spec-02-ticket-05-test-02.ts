import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const OVERSIZE_CHUNK_BYTES = 1024 * 1024;
const OVERSIZE_TOTAL_BYTES = 26 * 1024 * 1024;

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

type InlineButton = {
  text?: string;
  callback_data?: string;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const inlineButtons = (reply: Record<string, unknown>): InlineButton[] => {
  const markup = reply.reply_markup as
    | { inline_keyboard?: InlineButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
};

const findPrompt = (
  messages: Record<string, unknown>[],
  expected: string,
): Record<string, unknown> | undefined =>
  messages.find((message) => String(message.text ?? "").includes(expected));

const buildMinimalPdf = (): string => {
  const parts: string[] = [];
  let offset = 0;
  const encoder = new TextEncoder();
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
const PDF_BYTE_LENGTH = new TextEncoder().encode(PDF_CONTENT).byteLength;

const buildOversizedPdfStream = (): ReadableStream<Uint8Array> => {
  const prefix = new TextEncoder().encode("%PDF-1.4\n");
  const suffix = new TextEncoder().encode("\n%%EOF\n");
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= OVERSIZE_TOTAL_BYTES) {
        controller.close();
        return;
      }
      const size = Math.min(
        OVERSIZE_CHUNK_BYTES,
        OVERSIZE_TOTAL_BYTES - offset,
      );
      const chunk = new Uint8Array(size);
      chunk.fill(0x20);
      if (offset === 0) {
        chunk.set(prefix, 0);
      }
      if (offset + size === OVERSIZE_TOTAL_BYTES) {
        chunk.set(suffix, size - suffix.length);
      }
      offset += size;
      controller.enqueue(chunk);
    },
  });
};

test("article writing rejects an oversized source whose Telegram metadata declares a smaller length, stops reading near the 20 MB cap, keeps the source-document step active without staging it, and accepts a later valid PDF", async () => {
  const database = new PGlite();

  try {
    const drfOptions = {
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      botToken: "test-bot-token",
    };
    const handlePrivateRequest = createPrivateDrfHandler(drfOptions);

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];
    let oversizedBytesPulled = 0;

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
          if (url.endsWith("/documents/oversized-source.pdf")) {
            const stream = buildOversizedPdfStream().pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                  oversizedBytesPulled += chunk.byteLength;
                  controller.enqueue(chunk);
                },
              }),
            );
            return new Response(stream, {
              status: 200,
              headers: { "Content-Type": "application/pdf" },
            });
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
          const oversized = body.file_id === "oversized-source-file-id";
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: oversized
                ? "oversized-source-unique"
                : "article-source-unique",
              file_size: oversized ? 1024 : PDF_BYTE_LENGTH,
              file_path: oversized
                ? "documents/oversized-source.pdf"
                : "documents/article-source.pdf",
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

    const postPrivate = async (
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
        body: parseBody(text) as IntakeResponse,
      };
    };

    const readDraft = async (actorId: number): Promise<DraftView> => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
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
      file: {
        file_id: string;
        file_unique_id: string;
        file_name: string;
        mime_type: string;
        file_size: number;
      },
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        document: file,
      },
    });

    const stageRowCount = async (): Promise<number> => {
      const rows = await database.query<{ count: string | number }>(
        "select count(*)::int as count from staged_files",
      );
      return Number(rows.rows[0]?.count ?? 0);
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 76001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "76001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(76002, 555, "service:article-writing"),
    );
    expect(
      findPrompt(startStep.messages, "فایل پایان‌نامه خود را بارگذاری کنید"),
    ).toBeDefined();
    const initialDraft = await readDraft(555);
    const draftId = String(initialDraft.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(initialDraft.version).toBe(1);
    expect(initialDraft.step).toBe("source_document");

    // Telegram metadata declares a small file (1024 bytes), but the actual
    // downloaded body exceeds the 20 MB cap, so the upload must be rejected
    // without reading the unbounded download past the cap.
    const rejectedStep = await postUpdate(
      documentUpdate(76003, 555, {
        file_id: "oversized-source-file-id",
        file_unique_id: "oversized-source-unique",
        file_name: "thesis.pdf",
        mime_type: "application/pdf",
        file_size: 1024,
      }),
    );
    const getFileCall = telegramCalls.find(
      (call) =>
        call.method === "getFile" &&
        call.body.file_id === "oversized-source-file-id",
    );
    expect(getFileCall).toBeDefined();
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "downloadFile" &&
          call.url.endsWith("/documents/oversized-source.pdf"),
      ),
    ).toBe(true);
    expect(oversizedBytesPulled).toBeLessThanOrEqual(
      MAX_SOURCE_BYTES + 2 * OVERSIZE_CHUNK_BYTES,
    );
    const rejectedAnswer = rejectedStep.drf.find(
      (call) => call.body.action === "answer-intake",
    );
    expect(rejectedAnswer?.status).toBe(422);
    expect(JSON.parse(rejectedAnswer?.responseText ?? "{}").outcome).toBe(
      "invalid_answer",
    );
    expect(
      rejectedStep.messages.some((message) =>
        String(message.text ?? "").includes("فایل ارسالی نامعتبر است"),
      ),
    ).toBe(true);
    const retryPrompt = findPrompt(
      rejectedStep.messages,
      "فایل پایان‌نامه خود را بارگذاری کنید",
    );
    expect(retryPrompt).toBeDefined();
    expect(retryPrompt?.chat_id).toBe(555);
    expect(
      inlineButtons(retryPrompt!).some((button) =>
        String(button.callback_data ?? "").includes("skip"),
      ),
    ).toBe(false);

    const rejectedDraft = await readDraft(555);
    expect(rejectedDraft.id).toBe(draftId);
    expect(rejectedDraft.version).toBe(1);
    expect(rejectedDraft.step).toBe("source_document");
    expect(rejectedDraft.answers?.source_document).toBeFalsy();
    expect(await stageRowCount()).toBe(0);
    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);

    // Retrying on the still-active source-document step with a valid PDF
    // advances the draft and stages that accepted file.
    const acceptedStep = await postUpdate(
      documentUpdate(76004, 555, {
        file_id: "valid-source-file-id",
        file_unique_id: "article-source-unique",
        file_name: "thesis.pdf",
        mime_type: "application/pdf",
        file_size: PDF_BYTE_LENGTH,
      }),
    );
    const extraDetailsPrompt = findPrompt(
      acceptedStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(extraDetailsPrompt).toBeDefined();
    const acceptedDraft = await readDraft(555);
    expect(acceptedDraft.id).toBe(draftId);
    expect(acceptedDraft.version).toBe(2);
    expect(acceptedDraft.step).toBe("extra_details");
    expect(acceptedDraft.answers?.source_document).toBeTruthy();
    expect(await stageRowCount()).toBe(1);
  } finally {
    await database.close();
  }
}, 30_000);