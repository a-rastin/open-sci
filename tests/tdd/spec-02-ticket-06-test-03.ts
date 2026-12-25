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

type DraftView = {
  id?: string;
  service?: string;
  version?: number;
  step?: string;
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

test("thesis editing accepts comments with both caption text and a PDF attachment in one Telegram message and retains both before advancing", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      botToken: "test-bot-token",
    });

    const telegramCalls: TelegramCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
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
              file_path: `documents/${String(body.file_id)}.pdf`,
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
      return { status: response.status, body: parseBody(text) as IntakeResponse };
    };

    const readDraft = async (): Promise<DraftView> => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      return result.body.draft as DraftView;
    };

    const postUpdate = async (update: Record<string, unknown>) => {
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
        messages: telegramCalls
          .slice(telegramStart)
          .filter((call) => call.method === "sendMessage")
          .map((call) => call.body),
      };
    };

    const callbackUpdate = (updateId: number, data: string) => ({
      update_id: updateId,
      callback_query: {
        id: `callback-${updateId}`,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        message: {
          message_id: updateId,
          chat: { id: 555, type: "private" },
          date: 1_700_000_000 + updateId,
        },
        chat_instance: "private-chat",
        data,
      },
    });

    const documentUpdate = (
      updateId: number,
      fileId: string,
      fileName: string,
      caption?: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_000 + updateId,
        document: {
          file_id: fileId,
          file_unique_id: `unique-${fileId}`,
          file_name: fileName,
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
        ...(caption !== undefined ? { caption } : {}),
      },
    });

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 76201,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "76201:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(76202, "service:thesis-editing"),
    );
    expect(
      startStep.messages.some((message) =>
        String(message.text ?? "").includes("فایل پایان‌نامه خود را بارگذاری کنید"),
      ),
    ).toBe(true);
    const started = await readDraft();
    expect(started.service).toBe("thesis-editing");
    expect(started.step).toBe("source_document");

    const sourceStep = await postUpdate(
      documentUpdate(76203, "thesis-source-file-id", "thesis.pdf"),
    );
    expect(
      sourceStep.messages.some((message) =>
        String(message.text ?? "").includes(
          "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
        ),
      ),
    ).toBe(true);

    const captionText = "لطفاً چکیده، جدول‌ها و نتیجه‌گیری را بازبینی کنید.";
    const commentsStep = await postUpdate(
      documentUpdate(
        76204,
        "thesis-comments-file-id",
        "comments.pdf",
        captionText,
      ),
    );
    const extraDetailsPrompt = commentsStep.messages.find((message) =>
      String(message.text ?? "").includes("توضیحات اضافه خود را وارد کنید"),
    );
    expect(extraDetailsPrompt).toBeDefined();
    expect(
      inlineButtons(extraDetailsPrompt!).some(
        (button) => button.callback_data === "intake:skip:extra_details",
      ),
    ).toBe(true);

    const saved = await readDraft();
    expect(saved).toMatchObject({ step: "extra_details", version: 3 });
    const { comments, source_document } = saved.answers ?? {};
    expect(comments).toMatchObject({
      content_type: "application/pdf",
      staged_id: expect.any(String),
      text: captionText,
    });
    expect(JSON.stringify(comments)).toContain(captionText);
    expect(
      (comments as { staged_id?: string }).staged_id,
    ).not.toBe((source_document as { staged_id?: string }).staged_id);
    expect(JSON.stringify(saved)).not.toMatch(
      /api\.telegram\.org|\/file\/bot|documents\/thesis-comments-file-id\.pdf/i,
    );
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await database.close();
  }
}, 30_000);
