import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");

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

const buildPdf = (encrypted: boolean): string => {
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
  if (encrypted) {
    addObject(
      "<< /Filter /Standard /V 2 /R 3 /Length 128 /O <00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff> /U <ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100> /P -4 >>",
    );
  }
  const xrefOffset = offset;
  push(`xref\n0 ${objectOffsets.length + 1}\n`);
  push("0000000000 65535 f \n");
  for (const objectOffset of objectOffsets) {
    push(`${String(objectOffset).padStart(10, "0")} 00000 n \n`);
  }
  const encryptRef = encrypted ? " /Encrypt 4 0 R" : "";
  push(
    `trailer\n<< /Size ${objectOffsets.length + 1} /Root 1 0 R${encryptRef} >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );
  return parts.join("");
};

const PDF_CONTENT = buildPdf(false);
const PDF_BYTE_LENGTH = new TextEncoder().encode(PDF_CONTENT).byteLength;

// A structurally valid PDF whose trailer references an encryption dictionary,
// so opening it requires a password and the upload must be rejected.
const ENCRYPTED_PDF_CONTENT = buildPdf(true);
const ENCRYPTED_PDF_BYTE_LENGTH = new TextEncoder().encode(
  ENCRYPTED_PDF_CONTENT,
).byteLength;

// A ZIP local-file-header signature followed by corrupt bytes, not a readable
// OOXML package and therefore not a valid DOCX even though its type labels say
// otherwise.
const MALFORMED_DOCX_BYTES = new Uint8Array([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0xff, 0xff, 0xff,
  0xff, 0xff, 0xff, 0xff, 0xff,
]);
const MALFORMED_DOCX_BYTE_LENGTH = MALFORMED_DOCX_BYTES.byteLength;

test("article writing rejects an encrypted PDF and a malformed DOCX source upload, keeps the source-document step active without retaining a staged file, and accepts a later valid PDF", async () => {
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
          if (url.endsWith("/documents/encrypted-source.pdf")) {
            return new Response(ENCRYPTED_PDF_CONTENT, {
              status: 200,
              headers: {
                "Content-Type": "application/pdf",
                "Content-Length": String(ENCRYPTED_PDF_BYTE_LENGTH),
              },
            });
          }
          if (url.endsWith("/documents/malformed-source.docx")) {
            return new Response(MALFORMED_DOCX_BYTES, {
              status: 200,
              headers: {
                "Content-Type":
                  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "Content-Length": String(MALFORMED_DOCX_BYTE_LENGTH),
              },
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
          if (body.file_id === "encrypted-source-file-id") {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: "encrypted-source-unique",
                file_size: ENCRYPTED_PDF_BYTE_LENGTH,
                file_path: "documents/encrypted-source.pdf",
              },
            });
          }
          if (body.file_id === "malformed-docx-file-id") {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: "malformed-docx-unique",
                file_size: MALFORMED_DOCX_BYTE_LENGTH,
                file_path: "documents/malformed-source.docx",
              },
            });
          }
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: "article-source-unique",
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
        update_id: 78001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "78001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(78002, 555, "service:article-writing"),
    );
    expect(
      findPrompt(startStep.messages, "فایل پایان‌نامه خود را بارگذاری کنید"),
    ).toBeDefined();
    const initialDraft = await readDraft(555);
    const draftId = String(initialDraft.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(initialDraft.version).toBe(1);
    expect(initialDraft.step).toBe("source_document");

    // An encrypted PDF has a valid PDF structure but requires a password, so
    // content validation must reject it and keep the source-document step.
    const encryptedStep = await postUpdate(
      documentUpdate(78003, 555, {
        file_id: "encrypted-source-file-id",
        file_unique_id: "encrypted-source-unique",
        file_name: "thesis.pdf",
        mime_type: "application/pdf",
        file_size: ENCRYPTED_PDF_BYTE_LENGTH,
      }),
    );
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "downloadFile" &&
          call.url.endsWith("/documents/encrypted-source.pdf"),
      ),
    ).toBe(true);
    const encryptedAnswer = encryptedStep.drf.find(
      (call) => call.body.action === "answer-intake",
    );
    expect(encryptedAnswer?.status).toBe(422);
    expect(JSON.parse(encryptedAnswer?.responseText ?? "{}").outcome).toBe(
      "invalid_answer",
    );
    expect(
      encryptedStep.messages.some((message) =>
        String(message.text ?? "").includes("فایل ارسالی نامعتبر است"),
      ),
    ).toBe(true);
    expect(
      findPrompt(encryptedStep.messages, "فایل پایان‌نامه خود را بارگذاری کنید"),
    ).toBeDefined();

    const afterEncryptedDraft = await readDraft(555);
    expect(afterEncryptedDraft.id).toBe(draftId);
    expect(afterEncryptedDraft.version).toBe(1);
    expect(afterEncryptedDraft.step).toBe("source_document");
    expect(afterEncryptedDraft.answers?.source_document).toBeFalsy();
    expect(await stageRowCount()).toBe(0);

    // A DOCX-labeled upload whose bytes are not a readable OOXML package must
    // also be rejected without advancing or staging anything.
    const malformedStep = await postUpdate(
      documentUpdate(78004, 555, {
        file_id: "malformed-docx-file-id",
        file_unique_id: "malformed-docx-unique",
        file_name: "thesis.docx",
        mime_type:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        file_size: MALFORMED_DOCX_BYTE_LENGTH,
      }),
    );
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "downloadFile" &&
          call.url.endsWith("/documents/malformed-source.docx"),
      ),
    ).toBe(true);
    const malformedAnswer = malformedStep.drf.find(
      (call) => call.body.action === "answer-intake",
    );
    expect(malformedAnswer?.status).toBe(422);
    expect(JSON.parse(malformedAnswer?.responseText ?? "{}").outcome).toBe(
      "invalid_answer",
    );
    expect(
      malformedStep.messages.some((message) =>
        String(message.text ?? "").includes("فایل ارسالی نامعتبر است"),
      ),
    ).toBe(true);
    const retryPrompt = findPrompt(
      malformedStep.messages,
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
      documentUpdate(78005, 555, {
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
