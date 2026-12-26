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

test("thesis writing without a findings chapter or study data requires an affirmative Synthetic Data choice, advances only on yes, locks the Degree Quote, and preserves the simulated choice for Manager handoff", async () => {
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
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: `${String(body.file_id)}-unique`,
              file_size: PDF_BYTE_LENGTH,
              file_path: "documents/proposal.pdf",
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

    const documentUpdate = (updateId: number, actorId: number) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        document: {
          file_id: "thesis-proposal-file-id",
          file_unique_id: "thesis-proposal-unique",
          file_name: "proposal.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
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
        update_id: 92001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "92001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(92002, 555, "service:thesis-writing"),
    );
    allMessages.push(...startStep.messages);
    expect(
      findPrompt(
        startStep.messages,
        "نام دانشگاه محل تحصیل خود را وارد کنید",
      ),
    ).toBeDefined();
    const started = await readDraft(555);
    const draftId = String(started.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(started.step).toBe("university");

    const universityStep = await postUpdate(
      messageUpdate(92003, 555, "دانشگاه علوم پزشکی تهران"),
    );
    allMessages.push(...universityStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(universityStep.drf));
    const degreeReply = findPrompt(
      universityStep.messages,
      "مقطع تحصیلی خود را انتخاب کنید",
    );
    expect(degreeReply).toBeDefined();
    const chosenDegree = inlineButtons(degreeReply!).find(
      (button) => button.text === "دکتری تخصصی بالینی",
    );
    expect(chosenDegree?.callback_data).toBeTruthy();

    const degreeStep = await postUpdate(
      callbackUpdate(92004, 555, String(chosenDegree?.callback_data)),
    );
    allMessages.push(...degreeStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(degreeStep.drf));
    expect(
      findPrompt(degreeStep.messages, "نام رشته تحصیلی خود را وارد کنید"),
    ).toBeDefined();

    const majorStep = await postUpdate(
      messageUpdate(92005, 555, "مدیریت خدمات بهداشتی"),
    );
    allMessages.push(...majorStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(majorStep.drf));
    expect(
      findPrompt(majorStep.messages, "فایل پروپوزال خود را بارگذاری کنید"),
    ).toBeDefined();

    const proposalStep = await postUpdate(documentUpdate(92006, 555));
    allMessages.push(...proposalStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(proposalStep.drf));
    const findingsReply = findPrompt(
      proposalStep.messages,
      "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟",
    );
    expect(findingsReply).toBeDefined();
    const findingsNo = inlineButtons(findingsReply!).find(
      (button) => button.text === "خیر",
    );
    expect(findingsNo?.callback_data).toBeTruthy();

    const findingsStep = await postUpdate(
      callbackUpdate(92007, 555, String(findingsNo?.callback_data)),
    );
    allMessages.push(...findingsStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(findingsStep.drf));
    const studyDataReply = findPrompt(
      findingsStep.messages,
      "آیا داده‌های مطالعه شما آماده می‌باشد؟",
    );
    expect(studyDataReply).toBeDefined();
    const studyDataNo = inlineButtons(studyDataReply!).find(
      (button) => button.text === "خیر",
    );
    expect(studyDataNo?.callback_data).toBeTruthy();

    const studyDataStep = await postUpdate(
      callbackUpdate(92008, 555, String(studyDataNo?.callback_data)),
    );
    allMessages.push(...studyDataStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(studyDataStep.drf));
    const syntheticReply = findPrompt(
      studyDataStep.messages,
      "تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟",
    );
    expect(syntheticReply).toBeDefined();
    const syntheticButtons = inlineButtons(syntheticReply!);
    expect(syntheticButtons.map((button) => button.text)).toEqual(["بله"]);
    const syntheticYes = syntheticButtons[0];
    expect(syntheticYes?.callback_data).toBeTruthy();

    // A stale synthetic submission with an old version cannot change the
    // branch or advance the draft.
    const staleSynthetic = await postPrivate(
      "intake",
      {
        update_id: 92009,
        action: "answer-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        draft_id: draftId,
        version: 5,
        field: "synthetic_data",
        value: "no",
      },
      "92009:answer-intake",
    );
    expect(staleSynthetic.status).toBe(409);
    expect(staleSynthetic.body.outcome).toBe("stale_version");
    const beforeSynthetic = await readDraft(555);
    expect(beforeSynthetic.step).toBe("synthetic_data");
    expect(beforeSynthetic.version).toBe(7);
    expect(beforeSynthetic.answers?.synthetic_data).toBeUndefined();

    const syntheticStep = await postUpdate(
      callbackUpdate(92010, 555, String(syntheticYes?.callback_data)),
    );
    allMessages.push(...syntheticStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(syntheticStep.drf));
    const offeredDraft = await readDraft(555);
    expect(offeredDraft.step).toBe("price_offer");
    expect(offeredDraft.answers).toMatchObject({
      synthetic_data: "yes",
      findings_chapter: "no",
      study_data_available: "no",
    });
    expect(offeredDraft.answers?.findings_chapter_file).toBeUndefined();
    expect(offeredDraft.answers?.study_data_file).toBeUndefined();
    expect(offeredDraft.offer).toMatchObject({
      degree: "دکتری تخصصی بالینی",
      alternatives: {
        standard: { total: 3000, delivery_days: 21 },
        rush: { total: 3800, delivery_days: 7 },
      },
    });
    const stagedRows = await database.query<{ count: string | number }>(
      "select count(*)::int as count from staged_files",
    );
    expect(Number(stagedRows.rows[0]?.count ?? 0)).toBe(1);

    const offerText = normalizeDigits(
      syntheticStep.messages
        .map((message) => String(message.text ?? ""))
        .join("\n"),
    );
    expect(offerText).toMatch(/\p{Script=Arabic}/u);
    for (const number of [3000, 21, 3800, 7]) {
      expect(offerText, String(number)).toMatch(new RegExp(`\\b${number}\\b`));
    }
    const standardButton = syntheticStep.messages
      .flatMap((message) => inlineButtons(message))
      .find((button) => String(button.text ?? "").includes("استاندارد"));
    expect(standardButton?.callback_data).toBe(
      `offer:${draftId}:${offeredDraft.version}:standard`,
    );

    const selectedStep = await postUpdate(
      callbackUpdate(92011, 555, String(standardButton?.callback_data)),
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
    const lockedDraft = await readDraft(555);
    expect(lockedDraft.step).toBe("price_offer");
    expect(lockedDraft.answers).toMatchObject({
      synthetic_data: "yes",
      findings_chapter: "no",
      study_data_available: "no",
    });
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      service: "thesis-writing",
      option: "standard",
      total: 3000,
      delivery_days: 21,
      deposit_amount: 1500,
      final_payment_amount: 1500,
    });

    for (const message of allMessages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
      expect(String(message.text)).not.toContain(
        "فایل فصل یافته‌ها را ارسال کنید",
      );
      expect(String(message.text)).not.toContain(
        "داده‌های مطالعه را ارسال کنید",
      );
    }
    for (const call of allAcceptedAnswers) {
      expect(call.body.field).not.toBe("findings_chapter_file");
      expect(call.body.field).not.toBe("study_data_file");
    }
    expect(
      telegramCalls.some((call) =>
        ["sendDocument", "copyMessage", "deleteMessage"].includes(call.method),
      ),
    ).toBe(false);
  } finally {
    await database.close();
  }
}, 30_000);
