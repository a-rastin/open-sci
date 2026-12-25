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
  answers?: Record<string, unknown>;
  offer?: {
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

const expectSamePrompt = (
  messages: Record<string, unknown>[],
  original: Record<string, unknown>,
) => {
  const repeated = messages.find(
    (message) => String(message.text ?? "") === String(original.text ?? ""),
  );
  expect(repeated).toBeDefined();
  expect(repeated?.chat_id).toBe(original.chat_id);
  expect(JSON.stringify(repeated?.reply_markup ?? null)).toBe(
    JSON.stringify(original.reply_markup ?? null),
  );
};

test("on the research-project proposal path an extra-details document or photo is rejected in Persian while the unchanged draft re-renders the extra-details prompt with its skip button, then skipping reaches Standard 800/7 and Rush 950/3 without a Degree adjustment, and selecting Rush locks a 950 Quote split 475/475 with delivery 3 days and creates no Order or Installment Payment", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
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
          const requestBody = parseBody(await request.clone().text());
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

        const method = url.split("/").pop() ?? "";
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

    const readDraft = async (): Promise<DraftView> => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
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

    const answerCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "answer-intake",
      );

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 73001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "73001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startStep = await postUpdate(
      callbackUpdate(73002, 555, "service:research-project-proposal-writing"),
    );
    const startCall = startStep.drf.find(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "start-intake",
    );
    expect(startCall?.status).toBe(200);
    const startBody = JSON.parse(startCall!.responseText) as IntakeResponse;
    expect(startBody.outcome).toBe("draft_started");
    const draftId = String(startBody.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(findPrompt(startStep.messages, "نام دانشگاه محل انجام مطالعه")).toBeDefined();

    const universityStep = await postUpdate(
      messageUpdate(73003, 555, "دانشگاه علوم پزشکی تهران"),
    );
    const titlePrompt = findPrompt(
      universityStep.messages,
      "عنوان طرح تحقیقاتی را وارد کنید",
    );
    expect(titlePrompt).toBeDefined();

    const titleStep = await postUpdate(
      messageUpdate(73004, 555, "بررسی اثر داروی جدید بر فشار خون"),
    );
    const studyTypePrompt = findPrompt(
      titleStep.messages,
      "نوع مطالعه خود را انتخاب کنید",
    );
    expect(studyTypePrompt).toBeDefined();
    const studyTypeButton = inlineButtons(studyTypePrompt!).find(
      (button) => button.text === "مقطعی (Cross-sectional)",
    );
    expect(studyTypeButton?.callback_data).toBeTruthy();

    const studyTypeStep = await postUpdate(
      callbackUpdate(73005, 555, String(studyTypeButton?.callback_data)),
    );
    expect(
      findPrompt(
        studyTypeStep.messages,
        "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
      ),
    ).toBeDefined();

    const leadResearcherStep = await postUpdate(
      messageUpdate(73006, 555, "دکتر مریم کریمی"),
    );
    const otherResearchersPrompt = findPrompt(
      leadResearcherStep.messages,
      "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
    );
    expect(otherResearchersPrompt).toBeDefined();
    const otherResearchersSkip = inlineButtons(otherResearchersPrompt!).find(
      (button) => String(button.callback_data ?? "").includes("skip"),
    );
    expect(otherResearchersSkip?.callback_data).toBe(
      "intake:skip:other_researchers",
    );

    const otherResearchersStep = await postUpdate(
      callbackUpdate(
        73007,
        555,
        String(otherResearchersSkip?.callback_data),
      ),
    );
    const otherResearchersAnswer = answerCalls(otherResearchersStep.drf);
    expect(otherResearchersAnswer).toHaveLength(1);
    expect(otherResearchersAnswer[0].status).toBe(200);
    const extraDetailsPrompt = findPrompt(
      otherResearchersStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(extraDetailsPrompt).toBeDefined();
    const extraDetailsSkip = inlineButtons(extraDetailsPrompt!).find(
      (button) => String(button.callback_data ?? "").includes("skip"),
    );
    expect(extraDetailsSkip?.callback_data).toBe("intake:skip:extra_details");

    const beforeAttachment = await readDraft();
    expect(beforeAttachment.id).toBe(draftId);
    expect(beforeAttachment.version).toBe(6);
    expect(beforeAttachment.step).toBe("extra_details");
    expect(
      Object.prototype.hasOwnProperty.call(
        beforeAttachment.answers ?? {},
        "extra_details",
      ),
    ).toBe(false);

    // A document attachment at extra details is rejected in Persian, leaves
    // the draft at the same step and version, and renders the extra-details
    // prompt with its explicit skip button again.
    const documentStep = await postUpdate({
      update_id: 73008,
      message: {
        message_id: 73008,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_008,
        document: {
          file_id: "document-file-id",
          file_unique_id: "document-unique-id",
          file_name: "extra-details.pdf",
          mime_type: "application/pdf",
          file_size: 1024,
        },
        caption: "توضیحات اضافه به صورت فایل",
      },
    });
    expect(documentStep.messages.length).toBeGreaterThan(0);
    for (const message of documentStep.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    expect(answerCalls(documentStep.drf)).toHaveLength(0);
    expectSamePrompt(documentStep.messages, extraDetailsPrompt!);
    const rejectedDocumentSkip = inlineButtons(
      findPrompt(documentStep.messages, "توضیحات اضافه خود را وارد کنید")!,
    ).find((button) => String(button.callback_data ?? "").includes("skip"));
    expect(rejectedDocumentSkip?.callback_data).toBe(
      "intake:skip:extra_details",
    );
    const afterDocument = await readDraft();
    expect(afterDocument.id).toBe(draftId);
    expect(afterDocument.version).toBe(6);
    expect(afterDocument.step).toBe("extra_details");
    expect(
      Object.prototype.hasOwnProperty.call(
        afterDocument.answers ?? {},
        "extra_details",
      ),
    ).toBe(false);

    // A photo attachment is rejected the same way with the same prompt
    // re-rendered and no draft change.
    const photoStep = await postUpdate({
      update_id: 73009,
      message: {
        message_id: 73009,
        from: { id: 555, is_bot: false, first_name: "Customer" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_009,
        photo: [
          {
            file_id: "photo-file-id",
            file_unique_id: "photo-unique-id",
            width: 90,
            height: 90,
          },
        ],
        caption: "عکس توضیحات",
      },
    });
    expect(photoStep.messages.length).toBeGreaterThan(0);
    for (const message of photoStep.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    expect(answerCalls(photoStep.drf)).toHaveLength(0);
    expectSamePrompt(photoStep.messages, extraDetailsPrompt!);
    const afterPhoto = await readDraft();
    expect(afterPhoto.version).toBe(6);
    expect(afterPhoto.step).toBe("extra_details");

    // The explicit skip advances to the Price Offer with Standard and Rush
    // terms and no Degree adjustment.
    const skippedStep = await postUpdate(
      callbackUpdate(73010, 555, String(extraDetailsSkip?.callback_data)),
    );
    const skipCalls = answerCalls(skippedStep.drf);
    expect(skipCalls).toHaveLength(1);
    const skipCall = skipCalls[0];
    expect(skipCall.idempotencyKey).toBe("73010:answer-intake");
    expect(skipCall.body).toMatchObject({
      update_id: 73010,
      action: "answer-intake",
      draft_id: draftId,
      version: 6,
      field: "extra_details",
      skip: true,
    });
    expect(skipCall.status).toBe(200);
    const skipBody = JSON.parse(skipCall.responseText) as IntakeResponse;
    expect(skipBody.outcome).toBe("answer_accepted");
    expect(skipBody.draft?.version).toBe(7);
    expect(skipBody.draft?.step).toBe("price_offer");
    expect(skipBody.draft?.offer?.alternatives).toMatchObject({
      standard: { total: 800, delivery_days: 7 },
      rush: { total: 950, delivery_days: 3 },
    });
    expect(skipBody.draft?.answers).toEqual({
      university: "دانشگاه علوم پزشکی تهران",
      title: "بررسی اثر داروی جدید بر فشار خون",
      study_type: "مقطعی (Cross-sectional)",
      lead_researcher: "دکتر مریم کریمی",
      other_researchers: null,
      extra_details: null,
    });
    expect(skipBody.draft?.answers).not.toHaveProperty("degree");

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
    expect(
      offerButtons.some((button) =>
        String(button.text ?? "").includes("استاندارد"),
      ),
    ).toBe(true);
    const rushButton = offerButtons.find((button) =>
      String(button.text ?? "").includes("عجله دارم"),
    );
    expect(rushButton?.callback_data).toBe(`offer:${draftId}:7:rush`);

    // Selecting the current Rush alternative locks the Quote through the
    // shared offer behavior.
    const rushSelection = await postUpdate(
      callbackUpdate(73011, 555, String(rushButton?.callback_data)),
    );
    const selectCalls = rushSelection.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "select-offer",
    );
    expect(selectCalls).toHaveLength(1);
    const selectCall = selectCalls[0];
    expect(selectCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(selectCall.idempotencyKey).toBe("73011:select-offer");
    expect(selectCall.body).toMatchObject({
      update_id: 73011,
      action: "select-offer",
      draft_id: draftId,
      version: 7,
      option: "rush",
    });
    expect(selectCall.status).toBe(200);
    const selectBody = JSON.parse(selectCall.responseText) as IntakeResponse;
    expect(selectBody.outcome).toBe("quote_locked");
    expect(selectBody.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 7,
      service: "research-project-proposal-writing",
      option: "rush",
      total: 950,
      delivery_days: 3,
      deposit_amount: 475,
      final_payment_amount: 475,
    });
    expect(selectBody.quote?.deposit_amount).toBe(475);
    expect(selectBody.quote?.final_payment_amount).toBe(475);
    expect(
      Number(selectBody.quote?.deposit_amount) +
        Number(selectBody.quote?.final_payment_amount),
    ).toBe(950);

    expect(rushSelection.messages.length).toBeGreaterThan(0);
    for (const message of rushSelection.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }

    const lockedDraft = await readDraft();
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 7,
      option: "rush",
      total: 950,
      delivery_days: 3,
      deposit_amount: 475,
      final_payment_amount: 475,
    });

    // Locking a Quote alone creates no Order, Installment Payment, or payment
    // attempt records.
    const commerceAttempts = await database.query<{ count: string | number }>(
      "select count(*)::int as count from commerce_attempts",
    );
    expect(Number(commerceAttempts.rows[0]?.count ?? 0)).toBe(0);
    const orderPaymentTables = await database.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and (table_name ilike '%order%' or table_name ilike '%installment%' or table_name ilike '%payment%')",
    );
    for (const { table_name } of orderPaymentTables.rows) {
      if (table_name === "order_drafts") {
        continue;
      }
      const rows = await database.query<{ count: string | number }>(
        `select count(*)::int as count from "${table_name.replace(/"/g, '""')}"`,
      );
      expect(Number(rows.rows[0]?.count ?? 0), table_name).toBe(0);
    }
  } finally {
    await database.close();
  }
}, 30_000);
