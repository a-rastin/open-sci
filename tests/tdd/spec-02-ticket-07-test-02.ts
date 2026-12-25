import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const MAX_SOURCE_FILE_BYTES = 20 * 1024 * 1024;
const DECLARED_OVERSIZE_BYTES = MAX_SOURCE_FILE_BYTES + 1;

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
const VALID_CSV_CONTENT =
  "participant_id,age,score\n1,34,88\n2,41,92\n";
const VALID_CSV_BYTE_LENGTH = encoder.encode(VALID_CSV_CONTENT).byteLength;
const MALFORMED_CSV_CONTENT =
  "\u0000\u0001\u0002not a valid CSV study data file\u0003";
const MALFORMED_CSV_BYTE_LENGTH = encoder.encode(
  MALFORMED_CSV_CONTENT,
).byteLength;

type StudyFile = {
  file_id: string;
  file_unique_id: string;
  file_name: string;
  mime_type: string;
  file_size: number;
};

test("thesis writing without a findings chapter rejects disallowed, spoofed, oversized, and malformed study-data uploads without advancing, then accepts a valid CSV study data file, does not ask for Synthetic Data, and locks the PhD Standard Quote at 2800/21 split 1400/1400", async () => {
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

    const filePayloads: Record<
      string,
      { body: string; path: string; declaredSize: number }
    > = {
      "thesis-proposal-file-id": {
        body: PDF_CONTENT,
        path: "documents/proposal.pdf",
        declaredSize: PDF_BYTE_LENGTH,
      },
      "study-data-pdf-file-id": {
        body: PDF_CONTENT,
        path: "documents/study-data.pdf",
        declaredSize: PDF_BYTE_LENGTH,
      },
      "study-data-spoofed-id": {
        body: PDF_CONTENT,
        path: "documents/spoofed-study-data.csv",
        declaredSize: PDF_BYTE_LENGTH,
      },
      "study-data-malformed-id": {
        body: MALFORMED_CSV_CONTENT,
        path: "documents/malformed-study-data.csv",
        declaredSize: MALFORMED_CSV_BYTE_LENGTH,
      },
      "study-data-oversized-id": {
        body: VALID_CSV_CONTENT,
        path: "documents/oversized-study-data.csv",
        declaredSize: DECLARED_OVERSIZE_BYTES,
      },
      "study-data-valid-id": {
        body: VALID_CSV_CONTENT,
        path: "documents/valid-study-data.csv",
        declaredSize: VALID_CSV_BYTE_LENGTH,
      },
    };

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
          const entry = Object.values(filePayloads).find((file) =>
            url.endsWith(`/${file.path}`),
          );
          const body = entry?.body ?? PDF_CONTENT;
          const byteLength = encoder.encode(body).byteLength;
          return new Response(body, {
            status: 200,
            headers: {
              "Content-Type": entry?.path.endsWith(".csv")
                ? "text/csv"
                : "application/pdf",
              "Content-Length": String(byteLength),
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
          const fileId = String(body.file_id ?? "");
          const payload = filePayloads[fileId];
          if (!payload) {
            return Response.json({
              ok: true,
              result: {
                file_id: body.file_id,
                file_unique_id: `${fileId}-unique`,
                file_size: PDF_BYTE_LENGTH,
                file_path: "documents/proposal.pdf",
              },
            });
          }
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: `${fileId}-unique`,
              file_size: payload.declaredSize,
              file_path: payload.path,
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
      file: StudyFile,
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

    const stageRowCount = async (): Promise<number> => {
      const rows = await database.query<{ count: string | number }>(
        "select count(*)::int as count from staged_files",
      );
      return Number(rows.rows[0]?.count ?? 0);
    };

    const allMessages: Record<string, unknown>[] = [];
    const allAcceptedAnswers: DrfCall[] = [];

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 80001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "80001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(80002, 555, "service:thesis-writing"),
    );
    allMessages.push(...startStep.messages);
    const startCalls = startStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "start-intake",
    );
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].status).toBe(200);
    const startBody = JSON.parse(startCalls[0].responseText) as IntakeResponse;
    expect(startBody.outcome).toBe("draft_started");
    const draftId = String(startBody.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(
      findPrompt(startStep.messages, "نام دانشگاه محل تحصیل خود را وارد کنید"),
    ).toBeDefined();

    const universityStep = await postUpdate(
      messageUpdate(80003, 555, "دانشگاه شهید بهشتی"),
    );
    allMessages.push(...universityStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(universityStep.drf));

    const degreeReply = findPrompt(
      universityStep.messages,
      "مقطع تحصیلی خود را انتخاب کنید",
    );
    expect(degreeReply).toBeDefined();
    const chosenDegree = inlineButtons(degreeReply!).find(
      (button) => button.text === "PhD",
    );
    expect(chosenDegree?.callback_data).toBeTruthy();

    const degreeStep = await postUpdate(
      callbackUpdate(80004, 555, String(chosenDegree?.callback_data)),
    );
    allMessages.push(...degreeStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(degreeStep.drf));

    const majorStep = await postUpdate(
      messageUpdate(80005, 555, "انفورماتیک پزشکی"),
    );
    allMessages.push(...majorStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(majorStep.drf));
    expect(
      findPrompt(majorStep.messages, "فایل پروپوزال خود را بارگذاری کنید"),
    ).toBeDefined();

    const proposalStep = await postUpdate(
      documentUpdate(80006, 555, {
        file_id: "thesis-proposal-file-id",
        file_unique_id: "thesis-proposal-unique",
        file_name: "proposal.pdf",
        mime_type: "application/pdf",
        file_size: PDF_BYTE_LENGTH,
      }),
    );
    allMessages.push(...proposalStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(proposalStep.drf));
    expect(await stageRowCount()).toBe(1);

    const findingsQuestion = findPrompt(
      proposalStep.messages,
      "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟",
    );
    expect(findingsQuestion).toBeDefined();
    const findingsNo = inlineButtons(findingsQuestion!).find(
      (button) => button.text === "خیر",
    );
    expect(findingsNo?.callback_data).toBeTruthy();

    // Answering "no" to the findings chapter asks whether study data is ready.
    const findingsNoStep = await postUpdate(
      callbackUpdate(80007, 555, String(findingsNo?.callback_data)),
    );
    allMessages.push(...findingsNoStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(findingsNoStep.drf));
    const studyDataQuestion = findPrompt(
      findingsNoStep.messages,
      "آیا داده‌های مطالعه شما آماده می‌باشد؟",
    );
    expect(studyDataQuestion).toBeDefined();
    const studyDataButtons = inlineButtons(studyDataQuestion!);
    expect(studyDataButtons.map((button) => button.text)).toEqual([
      "بله",
      "خیر",
    ]);
    const studyDataYes = studyDataButtons.find(
      (button) => button.text === "بله",
    );
    expect(studyDataYes?.callback_data).toBeTruthy();

    // Answering "yes" asks for the study-data file and must accept CSV/XLSX/
    // SAV, not the proposal/chapter PDF format.
    const studyDataYesStep = await postUpdate(
      callbackUpdate(80008, 555, String(studyDataYes?.callback_data)),
    );
    allMessages.push(...studyDataYesStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(studyDataYesStep.drf));
    const studyDataFilePrompt = findPrompt(
      studyDataYesStep.messages,
      "داده‌های مطالعه را ارسال کنید.",
    );
    expect(studyDataFilePrompt).toBeDefined();
    expect(studyDataFilePrompt?.chat_id).toBe(555);

    const expectRejectedStudyData = async (
      updateId: number,
      file: StudyFile,
    ) => {
      const before = await readDraft(555);
      expect(before.step).toBe("study_data_file");
      const step = await postUpdate(documentUpdate(updateId, 555, file));
      allMessages.push(...step.messages);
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
        "داده‌های مطالعه را ارسال کنید.",
      );
      expect(retryPrompt).toBeDefined();
      expect(retryPrompt?.chat_id).toBe(555);
      expect(
        inlineButtons(retryPrompt!).some((button) =>
          String(button.callback_data ?? "").includes("skip"),
        ),
      ).toBe(false);
      const after = await readDraft(555);
      expect(after.id).toBe(draftId);
      expect(after.version).toBe(before.version);
      expect(after.step).toBe("study_data_file");
      expect(after.answers?.study_data_file).toBeFalsy();
      expect(await stageRowCount()).toBe(1);
    };

    // A valid PDF is disallowed as study data even at this step.
    await expectRejectedStudyData(80009, {
      file_id: "study-data-pdf-file-id",
      file_unique_id: "study-data-pdf-unique",
      file_name: "study-data.pdf",
      mime_type: "application/pdf",
      file_size: PDF_BYTE_LENGTH,
    });

    // A .csv name and text/csv MIME carrying PDF bytes is spoofed.
    await expectRejectedStudyData(80010, {
      file_id: "study-data-spoofed-id",
      file_unique_id: "study-data-spoofed-unique",
      file_name: "study-data.csv",
      mime_type: "text/csv",
      file_size: PDF_BYTE_LENGTH,
    });

    // Small CSV body whose Telegram getFile declaration exceeds 20 MB.
    await expectRejectedStudyData(80011, {
      file_id: "study-data-oversized-id",
      file_unique_id: "study-data-oversized-unique",
      file_name: "study-data.csv",
      mime_type: "text/csv",
      file_size: VALID_CSV_BYTE_LENGTH,
    });

    // Binary/NUL content labeled as CSV is malformed study data.
    await expectRejectedStudyData(80012, {
      file_id: "study-data-malformed-id",
      file_unique_id: "study-data-malformed-unique",
      file_name: "study-data.csv",
      mime_type: "text/csv",
      file_size: MALFORMED_CSV_BYTE_LENGTH,
    });

    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);

    const validStudyDataStep = await postUpdate(
      documentUpdate(80013, 555, {
        file_id: "study-data-valid-id",
        file_unique_id: "study-data-valid-unique",
        file_name: "study-data.csv",
        mime_type: "text/csv",
        file_size: VALID_CSV_BYTE_LENGTH,
      }),
    );
    allMessages.push(...validStudyDataStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(validStudyDataStep.drf));
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "getFile" && call.body.file_id === "study-data-valid-id",
      ),
    ).toBe(true);
    expect(
      telegramCalls.some(
        (call) =>
          call.method === "downloadFile" &&
          call.url.endsWith("/documents/valid-study-data.csv"),
      ),
    ).toBe(true);

    const offeredDraft = await readDraft(555);
    expect(offeredDraft.id).toBe(draftId);
    expect(offeredDraft.service).toBe("thesis-writing");
    expect(offeredDraft.step).toBe("price_offer");
    expect(offeredDraft.answers?.study_data_file).toBeTruthy();
    expect(offeredDraft.answers?.findings_chapter).toBe("no");
    expect(offeredDraft.answers?.study_data_available).toBe("yes");
    expect(offeredDraft.answers?.synthetic_data).toBeUndefined();
    expect(await stageRowCount()).toBe(2);

    expect(offeredDraft.offer).toMatchObject({
      degree: "PhD",
      alternatives: {
        standard: { total: 2800, delivery_days: 21 },
        rush: { total: 3600, delivery_days: 7 },
      },
    });
    const offerText = normalizeDigits(
      validStudyDataStep.messages
        .map((message) => String(message.text ?? ""))
        .join("\n"),
    );
    expect(offerText).toMatch(/\p{Script=Arabic}/u);
    for (const number of [2800, 21, 3600, 7]) {
      expect(offerText, String(number)).toMatch(new RegExp(`\\b${number}\\b`));
    }
    const offerButtons = validStudyDataStep.messages.flatMap((message) =>
      inlineButtons(message),
    );
    const standardButton = offerButtons.find((button) =>
      String(button.text ?? "").includes("استاندارد"),
    );
    expect(standardButton?.callback_data).toBe(
      `offer:${draftId}:${offeredDraft.version}:standard`,
    );

    const selectedStep = await postUpdate(
      callbackUpdate(80014, 555, String(standardButton?.callback_data)),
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
      total: 2800,
      delivery_days: 21,
      deposit_amount: 1400,
      final_payment_amount: 1400,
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
      total: 2800,
      delivery_days: 21,
      deposit_amount: 1400,
      final_payment_amount: 1400,
    });

    // Supplying study data bypasses Synthetic Data entirely.
    for (const message of allMessages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
      expect(String(message.text)).not.toContain(
        "تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟",
      );
    }
    for (const call of allAcceptedAnswers) {
      expect(call.body.field).not.toBe("synthetic_data");
    }
  } finally {
    await database.close();
  }
}, 30_000);
