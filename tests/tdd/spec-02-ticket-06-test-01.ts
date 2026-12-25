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
  offer?: {
    draft_id?: string;
    draft_version?: number;
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: {
    draft_id?: string;
    draft_version?: number;
    service?: string;
    option?: string;
    total?: number;
    delivery_days?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
    catalog_version?: number;
  } | null;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  quote?: NonNullable<DraftView["quote"]>;
  customer?: { id?: string };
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

const normalizeDigits = (text: string): string =>
  text
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[,٬،]/g, "");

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
const INVALID_COMMENT_CONTENT = "not a valid pdf or docx attachment";
const INVALID_COMMENT_BYTE_LENGTH = encoder.encode(
  INVALID_COMMENT_CONTENT,
).byteLength;

test("proposal editing stages a PDF source, rejects an invalid comments attachment without advancing, accepts a non-empty text comment, skips optional extra details, and locks a Standard 800-Star Quote split 400/400", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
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
          if (urlObject.pathname.includes("invalid-comments.pdf")) {
            return new Response(INVALID_COMMENT_CONTENT, {
              status: 200,
              headers: {
                "Content-Type": "application/pdf",
                "Content-Length": String(INVALID_COMMENT_BYTE_LENGTH),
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
          const isInvalidComment =
            body.file_id === "invalid-proposal-comments-file-id";
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: `unique-${String(body.file_id)}`,
              file_size: isInvalidComment
                ? INVALID_COMMENT_BYTE_LENGTH
                : PDF_BYTE_LENGTH,
              file_path: isInvalidComment
                ? "documents/invalid-comments.pdf"
                : "documents/proposal-source.pdf",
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

    const callbackUpdate = (
      updateId: number,
      actorId: number,
      data: string,
    ) => ({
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

    const messageUpdate = (
      updateId: number,
      actorId: number,
      text: string,
    ) => ({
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
      fileName: string,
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
          file_name: fileName,
          mime_type: "application/pdf",
          file_size:
            fileId === "invalid-proposal-comments-file-id"
              ? INVALID_COMMENT_BYTE_LENGTH
              : PDF_BYTE_LENGTH,
        },
      },
    });

    const answerCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "answer-intake",
      );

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

    // Selecting proposal editing starts a Customer-owned draft on the
    // required proposal source-document step with its Persian prompt.
    const startStep = await postUpdate(
      callbackUpdate(76002, 555, "service:proposal-editing"),
    );
    const startCalls = startStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "start-intake",
    );
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].body).toMatchObject({
      action: "start-intake",
      service: "proposal-editing",
    });
    expect(startCalls[0].status).toBe(200);
    const startBody = JSON.parse(startCalls[0].responseText) as IntakeResponse;
    expect(startBody.outcome).toBe("draft_started");
    expect(startBody.draft?.service).toBe("proposal-editing");
    expect(startBody.draft?.version).toBe(1);
    expect(startBody.draft?.step).toBe("source_document");
    const draftId = String(startBody.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    const sourcePrompt = findPrompt(
      startStep.messages,
      "فایل پروپوزال خود را بارگذاری کنید",
    );
    expect(sourcePrompt).toBeDefined();
    expect(sourcePrompt?.chat_id).toBe(555);
    expect(
      inlineButtons(sourcePrompt!).some((button) =>
        String(button.callback_data ?? "").includes("skip"),
      ),
    ).toBe(false);

    // A valid PDF proposal source advances to the comments prompt.
    const sourceStep = await postUpdate(
      documentUpdate(
        76003,
        555,
        "proposal-source-file-id",
        "proposal.pdf",
      ),
    );
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "getFile" &&
          call.body.file_id === "proposal-source-file-id",
      ),
    ).toBe(true);
    const afterSource = await readDraft(555);
    expect(afterSource.id).toBe(draftId);
    expect(afterSource.version).toBe(2);
    expect(afterSource.step).toBe("comments");
    expect(afterSource.answers?.source_document).toBeTruthy();
    expect(JSON.stringify(afterSource)).not.toMatch(
      /api\.telegram\.org|\/file\/bot|documents\/proposal-source\.pdf/i,
    );
    const commentsPrompt = findPrompt(
      sourceStep.messages,
      "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
    );
    expect(commentsPrompt).toBeDefined();
    expect(commentsPrompt?.chat_id).toBe(555);
    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);

    // An invalid comments attachment is rejected in Persian without
    // satisfying the comments step or advancing the draft.
    const invalidCommentStep = await postUpdate(
      documentUpdate(
        76004,
        555,
        "invalid-proposal-comments-file-id",
        "comments.pdf",
      ),
    );
    expect(
      invalidCommentStep.messages.some((message) =>
        String(message.text ?? "").includes("فایل ارسالی نامعتبر است"),
      ),
    ).toBe(true);
    const repeatedCommentsPrompt = findPrompt(
      invalidCommentStep.messages,
      "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
    );
    expect(repeatedCommentsPrompt).toBeDefined();
    const afterInvalidComment = await readDraft(555);
    expect(afterInvalidComment.id).toBe(draftId);
    expect(afterInvalidComment.version).toBe(2);
    expect(afterInvalidComment.step).toBe("comments");
    expect(afterInvalidComment.answers?.comments).toBeFalsy();
    const stagedAfterInvalid = await database.query<{ count: number }>(
      "select count(*)::int as count from staged_files where draft_id = $1",
      [draftId],
    );
    expect(Number(stagedAfterInvalid.rows[0]?.count)).toBe(1);

    // A non-empty text comment alone satisfies the comments step and
    // advances to optional extra details.
    const commentText = "لطفاً چکیده و نتیجه‌گیری را ویرایش کنید.";
    const commentStep = await postUpdate(
      messageUpdate(76005, 555, commentText),
    );
    const commentCalls = answerCalls(commentStep.drf);
    expect(commentCalls).toHaveLength(1);
    expect(commentCalls[0].body).toMatchObject({
      update_id: 76005,
      action: "answer-intake",
      draft_id: draftId,
      version: 2,
      field: "comments",
      value: commentText,
    });
    expect(commentCalls[0].status).toBe(200);
    const commentBody = JSON.parse(
      commentCalls[0].responseText,
    ) as IntakeResponse;
    expect(commentBody.outcome).toBe("answer_accepted");
    expect(commentBody.draft?.version).toBe(3);
    expect(commentBody.draft?.step).toBe("extra_details");
    const afterComment = await readDraft(555);
    expect(afterComment.id).toBe(draftId);
    expect(afterComment.version).toBe(3);
    expect(afterComment.step).toBe("extra_details");
    expect(afterComment.answers?.comments).toBeTruthy();
    expect(JSON.stringify(afterComment.answers?.comments)).toContain(
      commentText,
    );
    const extraDetailsPrompt = findPrompt(
      commentStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(extraDetailsPrompt).toBeDefined();
    const skipExtraDetails = inlineButtons(extraDetailsPrompt!).find(
      (button) => button.callback_data === "intake:skip:extra_details",
    );
    expect(skipExtraDetails?.callback_data).toBe("intake:skip:extra_details");

    // Skipping optional extra details presents proposal editing's own
    // Standard 800/7 and Rush 950/3 terms.
    const skippedStep = await postUpdate(
      callbackUpdate(76006, 555, "intake:skip:extra_details"),
    );
    const skipCalls = answerCalls(skippedStep.drf);
    expect(skipCalls).toHaveLength(1);
    expect(skipCalls[0].body).toMatchObject({
      update_id: 76006,
      action: "answer-intake",
      draft_id: draftId,
      version: 3,
      field: "extra_details",
      skip: true,
    });
    expect(skipCalls[0].status).toBe(200);
    const skipBody = JSON.parse(skipCalls[0].responseText) as IntakeResponse;
    expect(skipBody.outcome).toBe("answer_accepted");
    expect(skipBody.draft?.version).toBe(4);
    expect(skipBody.draft?.step).toBe("price_offer");
    expect(skipBody.draft?.offer?.alternatives).toMatchObject({
      standard: { total: 800, delivery_days: 7 },
      rush: { total: 950, delivery_days: 3 },
    });
    const offerText = normalizeDigits(
      skippedStep.messages
        .map((message) => String(message.text ?? ""))
        .join("\n"),
    );
    expect(offerText).toMatch(/\p{Script=Arabic}/u);
    for (const number of [800, 7, 950, 3]) {
      expect(offerText, String(number)).toMatch(new RegExp(`\\b${number}\\b`));
    }
    const offerButtons = skippedStep.messages.flatMap((message) =>
      inlineButtons(message),
    );
    const standardButton = offerButtons.find((button) =>
      String(button.text ?? "").includes("استاندارد"),
    );
    expect(standardButton?.callback_data).toBe(
      `offer:${draftId}:4:standard`,
    );

    // Selecting the current Standard offer locks the immutable Quote split
    // 400/400 without creating an Order or payment attempt.
    const selectedStep = await postUpdate(
      callbackUpdate(76007, 555, String(standardButton?.callback_data)),
    );
    const selectCalls = selectedStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "select-offer",
    );
    expect(selectCalls).toHaveLength(1);
    expect(selectCalls[0].status).toBe(200);
    const selectBody = JSON.parse(selectCalls[0].responseText) as IntakeResponse;
    expect(selectBody.outcome).toBe("quote_locked");
    expect(selectBody.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 4,
      service: "proposal-editing",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });
    expect(selectedStep.messages.length).toBeGreaterThan(0);
    for (const message of selectedStep.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    const lockedDraft = await readDraft(555);
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 4,
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });
    const paymentAttempts = await database.query<{ count: number }>(
      "select count(*)::int as count from commerce_attempts",
    );
    expect(Number(paymentAttempts.rows[0]?.count)).toBe(0);
    expect(
      telegramCalls.some((call) => call.method === "deleteMessage"),
    ).toBe(false);
  } finally {
    await database.close();
  }
}, 30_000);
