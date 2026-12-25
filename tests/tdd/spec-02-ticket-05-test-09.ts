import { PGlite } from "@electric-sql/pglite";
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

// Build a minimal valid DOCX ZIP container independently of production code
// so the fixture does not share the validator's parser.
const buildZip = (entries: Array<{ name: string; data: Uint8Array }>): Uint8Array => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const payload = Buffer.from(entry.data);
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(payload.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(payload.byteLength, 24);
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

const DOCX_BYTES = buildZip([
  {
    name: "[Content_Types].xml",
    data: encoder.encode(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
  },
  {
    name: "word/document.xml",
    data: encoder.encode(
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
    ),
  },
]);
const DOCX_BYTE_LENGTH = DOCX_BYTES.byteLength;

test("article writing accepts a valid DOCX source upload through private DRF and controlled Telegram staging, advances to optional extra details skipping to Standard/Rush offers, locks a Quote, and never archives the unconfirmed file or deletes the Customer message", async () => {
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
          return new Response(DOCX_BYTES, {
            status: 200,
            headers: {
              "Content-Type": DOCX_MIME,
              "Content-Length": String(DOCX_BYTE_LENGTH),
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
              file_unique_id: "docx-source-unique",
              file_size: DOCX_BYTE_LENGTH,
              file_path: "documents/article-source.docx",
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

    const answerCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "answer-intake",
      );

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 97001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "97001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(97002, 555, "service:article-writing"),
    );
    const startCalls = startStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "start-intake",
    );
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].status).toBe(200);
    const startBody = JSON.parse(startCalls[0].responseText) as IntakeResponse;
    expect(startBody.outcome).toBe("draft_started");
    expect(startBody.draft?.service).toBe("article-writing");
    expect(startBody.draft?.version).toBe(1);
    expect(startBody.draft?.step).toBe("source_document");
    const draftId = String(startBody.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(
      findPrompt(startStep.messages, "فایل پایان‌نامه خود را بارگذاری کنید"),
    ).toBeDefined();

    // A valid DOCX source document is downloaded through the controlled
    // Telegram outcomes, validated into restricted staging, and accepted to
    // advance to optional extra details without archiving or deleting it.
    const documentStep = await postUpdate({
      update_id: 97003,
      message: {
        message_id: 97003,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_003,
        document: {
          file_id: "docx-source-file-id",
          file_unique_id: "docx-source-unique",
          file_name: "thesis.docx",
          mime_type: DOCX_MIME,
          file_size: DOCX_BYTE_LENGTH,
        },
      },
    });
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "getFile" &&
          call.body.file_id === "docx-source-file-id",
      ),
    ).toBe(true);
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "downloadFile" &&
          call.url.endsWith("/documents/article-source.docx"),
      ),
    ).toBe(true);
    const uploadAnswer = answerCalls(documentStep.drf);
    expect(uploadAnswer).toHaveLength(1);
    expect(uploadAnswer[0].status).toBe(200);
    const uploadBody = JSON.parse(
      uploadAnswer[0].responseText,
    ) as IntakeResponse;
    expect(uploadBody.outcome).toBe("answer_accepted");
    expect(uploadBody.draft?.version).toBe(2);
    expect(uploadBody.draft?.step).toBe("extra_details");

    const uploadedDraft = await readDraft(555);
    expect(uploadedDraft.id).toBe(draftId);
    expect(uploadedDraft.version).toBe(2);
    expect(uploadedDraft.step).toBe("extra_details");
    expect(uploadedDraft.answers?.source_document).toBeTruthy();
    expect(JSON.stringify(uploadedDraft)).not.toMatch(
      /api.telegram.org|\/file\/bot|documents\/article-source\.docx/i,
    );

    const stagedRows = await database.query<{
      draft_id: string;
      content_type: string;
      byte_length: number | string;
      bytes: Uint8Array | null;
    }>(
      "select draft_id, content_type, byte_length, bytes from staged_files where draft_id = $1",
      [draftId],
    );
    expect(stagedRows.rows).toHaveLength(1);
    expect(stagedRows.rows[0]?.draft_id).toBe(draftId);
    expect(stagedRows.rows[0]?.content_type).toBe(DOCX_MIME);
    expect(Number(stagedRows.rows[0]?.byte_length)).toBe(DOCX_BYTE_LENGTH);
    expect(Array.from(stagedRows.rows[0]?.bytes ?? []).slice(0, 4)).toEqual([
      0x50, 0x4b, 0x03, 0x04,
    ]);

    const extraDetailsPrompt = findPrompt(
      documentStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(extraDetailsPrompt).toBeDefined();
    const skipExtraDetails = inlineButtons(extraDetailsPrompt!).find(
      (button) => button.callback_data === "intake:skip:extra_details",
    );
    expect(skipExtraDetails?.callback_data).toBe("intake:skip:extra_details");
    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);

    // Skipping optional extra details produces the Standard/Rush Price Offer.
    const skippedStep = await postUpdate(
      callbackUpdate(97004, 555, "intake:skip:extra_details"),
    );
    const skipCalls = answerCalls(skippedStep.drf);
    expect(skipCalls).toHaveLength(1);
    expect(skipCalls[0].status).toBe(200);
    const skipBody = JSON.parse(skipCalls[0].responseText) as IntakeResponse;
    expect(skipBody.outcome).toBe("answer_accepted");
    expect(skipBody.draft?.version).toBe(3);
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
    expect(standardButton?.callback_data).toBe(`offer:${draftId}:3:standard`);

    // Selecting the Standard offer locks the Quote without archiving or
    // deleting the original Customer upload.
    const selectedStep = await postUpdate(
      callbackUpdate(97005, 555, String(standardButton?.callback_data)),
    );
    const selectCalls = selectedStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "select-offer",
    );
    expect(selectCalls).toHaveLength(1);
    expect(selectCalls[0].status).toBe(200);
    const selectBody = JSON.parse(
      selectCalls[0].responseText,
    ) as IntakeResponse;
    expect(selectBody.outcome).toBe("quote_locked");
    expect(selectBody.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 3,
      service: "article-writing",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });
    const lockedDraft = await readDraft(555);
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 3,
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const stagedAfterLock = await database.query<{
      count: number | string;
    }>("select count(*)::int as count from staged_files where draft_id = $1", [
      draftId,
    ]);
    expect(Number(stagedAfterLock.rows[0]?.count ?? 0)).toBe(1);
    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);
  } finally {
    await database.close();
  }
}, 30_000);
