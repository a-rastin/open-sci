import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");

const DEGREE_LABELS = [
  "دکتری فوق تخصصی بالینی",
  "دکتری تخصصی بالینی",
  "دکتری حرفه‌ای",
  "PhD",
  "کارشناسی ارشد",
];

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
    degree?: string;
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

test("thesis writing with a findings chapter collects university, an independent-priced Degree, a free-text Major, and a proposal PDF, then requires a valid findings chapter PDF, bypasses study-data and Synthetic Data questions, and locks the Degree's Standard Quote at 3000/21 split 1500/1500", async () => {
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
            body.file_id === "thesis-findings-file-id"
              ? "documents/findings-chapter.pdf"
              : "documents/proposal.pdf";
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: `${String(body.file_id)}-unique`,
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

    const acceptedAnswers = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "answer-intake" &&
          call.status === 200,
      );

    const allMessages: Record<string, unknown>[] = [];
    const allAcceptedAnswers: DrfCall[] = [];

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

    // Selecting thesis writing starts its own Order Draft on the university
    // prompt and renders the thesis wording, not the research-project wording.
    const startStep = await postUpdate(
      callbackUpdate(79002, 555, "service:thesis-writing"),
    );
    allMessages.push(...startStep.messages);

    const startCalls = startStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "start-intake",
    );
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].body).toMatchObject({
      action: "start-intake",
      service: "thesis-writing",
    });
    expect(startCalls[0].status).toBe(200);
    const startBody = JSON.parse(startCalls[0].responseText) as IntakeResponse;
    expect(startBody.outcome).toBe("draft_started");
    expect(startBody.draft?.service).toBe("thesis-writing");
    const draftId = String(startBody.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    const universityReply = findPrompt(
      startStep.messages,
      "نام دانشگاه محل تحصیل خود را وارد کنید",
    );
    expect(universityReply).toBeDefined();
    expect(universityReply?.chat_id).toBe(555);

    // The university answer opens the five Degree choices in requirements
    // order; Major remains free text after the Degree is selected.
    const universityStep = await postUpdate(
      messageUpdate(79003, 555, "دانشگاه علوم پزشکی تهران"),
    );
    allMessages.push(...universityStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(universityStep.drf));

    const degreeReply = findPrompt(
      universityStep.messages,
      "مقطع تحصیلی خود را انتخاب کنید",
    );
    expect(degreeReply).toBeDefined();
    const degreeButtons = inlineButtons(degreeReply!);
    expect(degreeButtons.map((button) => button.text)).toEqual(DEGREE_LABELS);
    const chosenDegree = degreeButtons.find(
      (button) => button.text === "دکتری تخصصی بالینی",
    );
    expect(chosenDegree?.callback_data).toBeTruthy();

    const degreeStep = await postUpdate(
      callbackUpdate(79004, 555, String(chosenDegree?.callback_data)),
    );
    allMessages.push(...degreeStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(degreeStep.drf));

    const majorReply = findPrompt(
      degreeStep.messages,
      "نام رشته تحصیلی خود را وارد کنید",
    );
    expect(majorReply).toBeDefined();
    expect(majorReply?.chat_id).toBe(555);

    const majorStep = await postUpdate(
      messageUpdate(79005, 555, "مدیریت خدمات بهداشتی"),
    );
    allMessages.push(...majorStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(majorStep.drf));

    const proposalReply = findPrompt(
      majorStep.messages,
      "فایل پروپوزال خود را بارگذاری کنید",
    );
    expect(proposalReply).toBeDefined();
    expect(proposalReply?.chat_id).toBe(555);

    // The proposal PDF is downloaded through the controlled Telegram outcome,
    // validated, and accepted before the findings-chapter question is asked.
    const proposalStep = await postUpdate(
      documentUpdate(79006, 555, {
        file_id: "thesis-proposal-file-id",
        file_unique_id: "thesis-proposal-unique",
        file_name: "proposal.pdf",
        mime_type: "application/pdf",
        file_size: PDF_BYTE_LENGTH,
      }),
    );
    allMessages.push(...proposalStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(proposalStep.drf));
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "getFile" &&
          call.body.file_id === "thesis-proposal-file-id",
      ),
    ).toBe(true);
    const findingsQuestion = findPrompt(
      proposalStep.messages,
      "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟",
    );
    expect(findingsQuestion).toBeDefined();
    const findingsButtons = inlineButtons(findingsQuestion!);
    expect(findingsButtons.map((button) => button.text)).toEqual([
      "بله",
      "خیر",
    ]);
    const findingsYes = findingsButtons.find((button) => button.text === "بله");
    expect(findingsYes?.callback_data).toBeTruthy();

    // Choosing "yes" requires the findings chapter file and bypasses the
    // study-data and Synthetic Data questions.
    const findingsAnswerStep = await postUpdate(
      callbackUpdate(79007, 555, String(findingsYes?.callback_data)),
    );
    allMessages.push(...findingsAnswerStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(findingsAnswerStep.drf));
    const findingsFileReply = findPrompt(
      findingsAnswerStep.messages,
      "فایل فصل یافته‌ها را ارسال کنید",
    );
    expect(findingsFileReply).toBeDefined();
    expect(findingsFileReply?.chat_id).toBe(555);

    const findingsFileStep = await postUpdate(
      documentUpdate(79008, 555, {
        file_id: "thesis-findings-file-id",
        file_unique_id: "thesis-findings-unique",
        file_name: "findings.pdf",
        mime_type: "application/pdf",
        file_size: PDF_BYTE_LENGTH,
      }),
    );
    allMessages.push(...findingsFileStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(findingsFileStep.drf));
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "getFile" &&
          call.body.file_id === "thesis-findings-file-id",
      ),
    ).toBe(true);

    // Both accepted PDFs are staged; unconfirmed uploads are never copied to
    // the private archive or deleted from Telegram.
    const stagedRows = await database.query<{ count: string | number }>(
      "select count(*)::int as count from staged_files",
    );
    expect(Number(stagedRows.rows[0]?.count ?? 0)).toBe(2);
    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);

    // The chosen Degree's own Base Price (3000) and thesis delivery settings
    // (21 standard / 7 rush with an 800 rush surcharge) reach the Price Offer.
    const offeredDraft = await readDraft(555);
    expect(offeredDraft.id).toBe(draftId);
    expect(offeredDraft.service).toBe("thesis-writing");
    expect(offeredDraft.step).toBe("price_offer");
    expect(offeredDraft.offer).toMatchObject({
      degree: "دکتری تخصصی بالینی",
      alternatives: {
        standard: { total: 3000, delivery_days: 21 },
        rush: { total: 3800, delivery_days: 7 },
      },
    });
    const offerText = normalizeDigits(
      findingsFileStep.messages
        .map((message) => String(message.text ?? ""))
        .join("\n"),
    );
    expect(offerText).toMatch(/\p{Script=Arabic}/u);
    for (const number of [3000, 21, 3800, 7]) {
      expect(offerText, String(number)).toMatch(new RegExp(`\\b${number}\\b`));
    }
    const offerButtons = findingsFileStep.messages.flatMap((message) =>
      inlineButtons(message),
    );
    const standardButton = offerButtons.find((button) =>
      String(button.text ?? "").includes("استاندارد"),
    );
    expect(standardButton?.callback_data).toBe(`offer:${draftId}:${offeredDraft.version}:standard`);

    const selectedStep = await postUpdate(
      callbackUpdate(79009, 555, String(standardButton?.callback_data)),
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
      service: "thesis-writing",
      option: "standard",
      total: 3000,
      delivery_days: 21,
      deposit_amount: 1500,
      final_payment_amount: 1500,
    });
    expect(selectedStep.messages.length).toBeGreaterThan(0);
    for (const message of selectedStep.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    const lockedDraft = await readDraft(555);
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      service: "thesis-writing",
      option: "standard",
      total: 3000,
      delivery_days: 21,
      deposit_amount: 1500,
      final_payment_amount: 1500,
    });

    // With a findings chapter supplied, neither study data nor Synthetic Data
    // is prompted or recorded as the findings source.
    for (const message of allMessages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
      expect(String(message.text)).not.toContain(
        "آیا داده‌های مطالعه شما آماده می‌باشد؟",
      );
      expect(String(message.text)).not.toContain(
        "تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟",
      );
    }
    for (const call of allAcceptedAnswers) {
      expect(call.body.field).not.toBe("study_data");
      expect(call.body.field).not.toBe("synthetic_data");
    }
  } finally {
    await database.close();
  }
}, 30_000);
