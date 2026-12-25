import { PGlite } from "@electric-sql/pglite";
import { deflateRawSync } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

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

type ZipEntry = {
  name: string;
  data: Uint8Array;
  method?: number;
  declaredUncompressedSize?: number;
};

// Build a minimal ZIP container independently of production code so the
// fixture isolates package-entry validation rather than sharing its parser.
const buildZip = (entries: ZipEntry[]): Uint8Array => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 0;
    const nameBytes = Buffer.from(entry.name, "utf8");
    const payload =
      method === 8 ? deflateRawSync(entry.data) : Buffer.from(entry.data);
    const uncompressedSize =
      entry.declaredUncompressedSize ?? entry.data.byteLength;
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    localParts.push(local, payload);
    centralParts.push(central);
    offset += local.byteLength + payload.byteLength;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, centralDirectory, eocd]));
};

const encoder = new TextEncoder();
const CONTENT_TYPES_XML = encoder.encode(
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
);
const DOCUMENT_XML = encoder.encode(
  '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
);

// A DOCX package whose extra entry attempts to escape the package directory.
const TRAVERSAL_DOCX_BYTES = buildZip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
  { name: "word/document.xml", data: DOCUMENT_XML },
  { name: "../escaped.xml", data: encoder.encode("<escaped/>") },
]);

const ABSOLUTE_DOCX_BYTES = buildZip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
  { name: "word/document.xml", data: DOCUMENT_XML },
  { name: "/tmp/escaped.xml", data: encoder.encode("<escaped/>") },
]);

// A small ZIP entry that expands past the decompressed size bound. Its
// declared uncompressed size deliberately lies so the package must be
// rejected by bounding actual expansion rather than trusting the header.
const BOMB_EXPANDED_BYTES = 81 * 1024 * 1024;
const BOMB_DOCX_BYTES = buildZip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
  { name: "word/document.xml", data: DOCUMENT_XML },
  {
    name: "word/bomb.xml",
    data: new Uint8Array(BOMB_EXPANDED_BYTES),
    method: 8,
    declaredUncompressedSize: 1024,
  },
]);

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

test("article writing rejects DOCX source uploads with path-traversal or absolute entry names and with a highly compressed zip-bomb entry exceeding the expanded size bound, keeps the source-document step active without retaining staged files, and accepts a later valid PDF", async () => {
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

    const downloadedFiles: Array<{ path: string; bytes: Uint8Array }> = [
      {
        path: "/documents/traversal-source.docx",
        bytes: TRAVERSAL_DOCX_BYTES,
      },
      {
        path: "/documents/absolute-source.docx",
        bytes: ABSOLUTE_DOCX_BYTES,
      },
      {
        path: "/documents/bomb-source.docx",
        bytes: BOMB_DOCX_BYTES,
      },
    ];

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
          for (const file of downloadedFiles) {
            if (url.endsWith(file.path)) {
              return new Response(file.bytes, {
                status: 200,
                headers: {
                  "Content-Type": DOCX_MIME,
                  "Content-Length": String(file.bytes.byteLength),
                },
              });
            }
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
          const files: Record<
            string,
            { unique: string; size: number; path: string }
          > = {
            "traversal-docx-file-id": {
              unique: "traversal-docx-unique",
              size: TRAVERSAL_DOCX_BYTES.byteLength,
              path: "documents/traversal-source.docx",
            },
            "absolute-docx-file-id": {
              unique: "absolute-docx-unique",
              size: ABSOLUTE_DOCX_BYTES.byteLength,
              path: "documents/absolute-source.docx",
            },
            "bomb-docx-file-id": {
              unique: "bomb-docx-unique",
              size: BOMB_DOCX_BYTES.byteLength,
              path: "documents/bomb-source.docx",
            },
          };
          const file = files[String(body.file_id ?? "")];
          if (file) {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: file.unique,
                file_size: file.size,
                file_path: file.path,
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
        update_id: 79001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "79001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(79002, 555, "service:article-writing"),
    );
    expect(
      findPrompt(startStep.messages, "فایل پایان‌نامه خود را بارگذاری کنید"),
    ).toBeDefined();
    const initialDraft = await readDraft(555);
    const draftId = String(initialDraft.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(initialDraft.version).toBe(1);
    expect(initialDraft.step).toBe("source_document");
    expect(await stageRowCount()).toBe(0);

    const expectRejectedDocx = async (
      updateId: number,
      file: {
        file_id: string;
        file_unique_id: string;
        file_name: string;
        pathSuffix: string;
        size: number;
      },
    ) => {
      const step = await postUpdate(
        documentUpdate(updateId, 555, {
          file_id: file.file_id,
          file_unique_id: file.file_unique_id,
          file_name: file.file_name,
          mime_type: DOCX_MIME,
          file_size: file.size,
        }),
      );
      expect(
        telegramCalls.some(
          (call) =>
            call.method === "getFile" && call.body.file_id === file.file_id,
        ),
      ).toBe(true);
      expect(
        telegramCalls.some(
          (call) =>
            call.method === "downloadFile" &&
            call.url.endsWith(file.pathSuffix),
        ),
      ).toBe(true);
      const rejectedAnswer = step.drf.find(
        (call) => call.body.action === "answer-intake",
      );
      expect(rejectedAnswer?.status).toBe(422);
      expect(JSON.parse(rejectedAnswer?.responseText ?? "{}").outcome).toBe(
        "invalid_answer",
      );
      expect(
        step.messages.some((message) =>
          String(message.text ?? "").includes("فایل ارسالی نامعتبر است"),
        ),
      ).toBe(true);
      const retryPrompt = findPrompt(
        step.messages,
        "فایل پایان‌نامه خود را بارگذاری کنید",
      );
      expect(retryPrompt).toBeDefined();
      expect(retryPrompt?.chat_id).toBe(555);
      expect(
        inlineButtons(retryPrompt!).some((button) =>
          String(button.callback_data ?? "").includes("skip"),
        ),
      ).toBe(false);

      const draft = await readDraft(555);
      expect(draft.id).toBe(draftId);
      expect(draft.version).toBe(1);
      expect(draft.step).toBe("source_document");
      expect(draft.answers?.source_document).toBeFalsy();
      expect(await stageRowCount()).toBe(0);
    };

    // A DOCX package with a path-traversal entry name is unsafe even though
    // its required OOXML parts are present, so it stays off staging.
    await expectRejectedDocx(79003, {
      file_id: "traversal-docx-file-id",
      file_unique_id: "traversal-docx-unique",
      file_name: "thesis.docx",
      pathSuffix: "/documents/traversal-source.docx",
      size: TRAVERSAL_DOCX_BYTES.byteLength,
    });

    // An absolute package entry name is likewise unsafe.
    await expectRejectedDocx(79004, {
      file_id: "absolute-docx-file-id",
      file_unique_id: "absolute-docx-unique",
      file_name: "thesis.docx",
      pathSuffix: "/documents/absolute-source.docx",
      size: ABSOLUTE_DOCX_BYTES.byteLength,
    });

    // A highly compressed entry that expands past the decompressed size bound
    // must be rejected even though its declared header size is small.
    await expectRejectedDocx(79005, {
      file_id: "bomb-docx-file-id",
      file_unique_id: "bomb-docx-unique",
      file_name: "thesis.docx",
      pathSuffix: "/documents/bomb-source.docx",
      size: BOMB_DOCX_BYTES.byteLength,
    });

    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);

    // Retrying on the still-active source-document step with a valid PDF
    // advances the draft and stages that accepted file.
    const acceptedStep = await postUpdate(
      documentUpdate(79006, 555, {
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
