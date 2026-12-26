import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555;

type DraftView = {
  id: string;
  service?: string;
  version: number;
  step: string;
  answers?: Record<string, unknown>;
  offer?: {
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: unknown;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
};

type InlineButton = {
  text?: string;
  callback_data?: string;
};

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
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

test("the optional Persian Gift Code prompt appears before pricing on the five eligible services and not on thesis writing, and skipping it preserves the Standard and Rush Price Offer", async () => {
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

        if (url.includes("/file/bottest-bot-token/")) {
          return new Response(PDF_CONTENT, {
            status: 200,
            headers: { "Content-Type": "application/pdf" },
          });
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
        if (method === "getFile") {
          const fileId = String(body.file_id ?? "source");
          return Response.json({
            ok: true,
            result: {
              file_id: fileId,
              file_unique_id: `${fileId}-unique`,
              file_size: PDF_BYTE_LENGTH,
              file_path: `documents/${fileId}.pdf`,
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

    const messageUpdate = (updateId: number, text: string) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: ACTOR, type: "private" },
        date: 1_700_000_000 + updateId,
        text,
      },
    });

    const callbackUpdate = (updateId: number, data: string) => ({
      update_id: updateId,
      callback_query: {
        id: `callback-${updateId}`,
        from: { id: ACTOR, is_bot: false, first_name: "Customer" },
        message: {
          message_id: updateId,
          chat: { id: ACTOR, type: "private" },
          date: 1_700_000_000 + updateId,
        },
        chat_instance: "private-chat",
        data,
      },
    });

    const readDraft = async (): Promise<DraftView> => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 80001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "80001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    // The research-project proposal path renders the Persian Gift Code prompt
    // before any Price Offer, only after the optional extra-details skip.
    const startStep = await postUpdate(
      callbackUpdate(81002, "service:research-project-proposal-writing"),
    );
    expect(
      findPrompt(startStep.messages, "نام دانشگاه محل انجام مطالعه را وارد کنید"),
    ).toBeDefined();

    const universityStep = await postUpdate(
      messageUpdate(81003, "دانشگاه علوم پزشکی تهران"),
    );
    expect(
      findPrompt(universityStep.messages, "عنوان طرح تحقیقاتی را وارد کنید"),
    ).toBeDefined();

    const titleStep = await postUpdate(
      messageUpdate(81004, "بررسی اثر داروی جدید بر فشار خون"),
    );
    const studyTypeReply = findPrompt(
      titleStep.messages,
      "نوع مطالعه خود را انتخاب کنید",
    );
    expect(studyTypeReply).toBeDefined();
    const studyTypeButton = inlineButtons(studyTypeReply!).find(
      (button) => button.text === "مقطعی (Cross-sectional)",
    );
    expect(studyTypeButton?.callback_data).toBeTruthy();

    const studyTypeStep = await postUpdate(
      callbackUpdate(81005, String(studyTypeButton?.callback_data)),
    );
    expect(
      findPrompt(
        studyTypeStep.messages,
        "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
      ),
    ).toBeDefined();

    const leadResearcherStep = await postUpdate(
      messageUpdate(81006, "دکتر مریم کریمی"),
    );
    const otherResearchersReply = findPrompt(
      leadResearcherStep.messages,
      "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
    );
    expect(otherResearchersReply).toBeDefined();
    const otherResearchersSkip = inlineButtons(otherResearchersReply!).find(
      (button) => String(button.callback_data ?? "").includes("skip"),
    );
    expect(otherResearchersSkip?.callback_data).toBeTruthy();

    const otherResearchersStep = await postUpdate(
      callbackUpdate(81007, String(otherResearchersSkip?.callback_data)),
    );
    const extraDetailsReply = findPrompt(
      otherResearchersStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(extraDetailsReply).toBeDefined();
    const extraDetailsSkip = inlineButtons(extraDetailsReply!).find((button) =>
      String(button.callback_data ?? "").includes("skip"),
    );
    expect(extraDetailsSkip?.callback_data).toBeTruthy();

    const extraDetailsStep = await postUpdate(
      callbackUpdate(81008, String(extraDetailsSkip?.callback_data)),
    );
    const giftCodeReply = findPrompt(extraDetailsStep.messages, "کد هدیه");
    expect(giftCodeReply).toBeDefined();
    expect(giftCodeReply?.chat_id).toBe(ACTOR);
    expect(String(giftCodeReply?.text)).toMatch(/\p{Script=Arabic}/u);
    const giftCodeSkip = inlineButtons(giftCodeReply!).find((button) =>
      String(button.callback_data ?? "").includes("skip"),
    );
    expect(giftCodeSkip?.callback_data).toBeTruthy();

    const draftAtGiftCode = await readDraft();
    expect(draftAtGiftCode.step).toBe("gift_code");
    expect(draftAtGiftCode.offer ?? null).toBeNull();

    const giftCodeStep = await postUpdate(
      callbackUpdate(81009, String(giftCodeSkip?.callback_data)),
    );
    const priceOfferMessage = findPrompt(giftCodeStep.messages, "پیشنهاد قیمت");
    expect(priceOfferMessage).toBeDefined();
    const offerCallbacks = inlineButtons(priceOfferMessage!).map((button) =>
      String(button.callback_data ?? ""),
    );
    expect(
      offerCallbacks.some(
        (callback) =>
          callback.startsWith("offer:") && callback.endsWith(":standard"),
      ),
    ).toBe(true);
    expect(
      offerCallbacks.some(
        (callback) => callback.startsWith("offer:") && callback.endsWith(":rush"),
      ),
    ).toBe(true);

    const draftAtPriceOffer = await readDraft();
    expect(draftAtPriceOffer.step).toBe("price_offer");
    expect(draftAtPriceOffer.offer?.alternatives).toEqual({
      standard: { total: 800, delivery_days: 7 },
      rush: { total: 950, delivery_days: 3 },
    });
    expect(draftAtPriceOffer.quote ?? null).toBeNull();

    let nextUpdateId = 82000;
    const nextKey = (action: string) => {
      const updateId = nextUpdateId;
      nextUpdateId += 1;
      return { updateId, key: `${updateId}:${action}` };
    };

    const discardDraft = async () => {
      const { updateId, key } = nextKey("discard-intake");
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "discard-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
        },
        key,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_discarded");
    };

    const startService = async (service: string): Promise<DraftView> => {
      const { updateId, key } = nextKey("start-intake");
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "start-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          service,
        },
        key,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_started");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const answer = async (
      draft: DraftView,
      input: { value?: string; skip?: boolean; file?: Record<string, unknown> },
    ): Promise<DraftView> => {
      const { updateId, key } = nextKey("answer-intake");
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          field: draft.step,
          ...input,
        },
        key,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const pdfFile = () => {
      const fileId = `pdf-${nextUpdateId}`;
      return {
        file: {
          file_id: fileId,
          file_unique_id: `${fileId}-unique`,
          file_name: "source.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
      };
    };

    const stepAnswer = async (
      draft: DraftView,
      expectedStep: string,
      input: { value?: string; skip?: boolean; file?: Record<string, unknown> },
    ) => {
      expect(draft.step).toBe(expectedStep);
      return answer(draft, input);
    };

    const expectOffer = (draft: DraftView, standardTotal: number, rushTotal: number, standardDays: number, rushDays: number) => {
      expect(draft.step).toBe("price_offer");
      expect(draft.offer?.alternatives).toEqual({
        standard: { total: standardTotal, delivery_days: standardDays },
        rush: { total: rushTotal, delivery_days: rushDays },
      });
      expect(draft.quote ?? null).toBeNull();
    };

    await discardDraft();

    // Thesis proposal writing offers the Gift Code step before pricing and
    // skipping it preserves its PhD Price Offer.
    let draft = await startService("thesis-proposal-writing");
    draft = await stepAnswer(draft, "university", {
      value: "دانشگاه تهران",
    });
    draft = await stepAnswer(draft, "degree", { value: "PhD" });
    draft = await stepAnswer(draft, "major", { value: "مهندسی کامپیوتر" });
    draft = await stepAnswer(draft, "title", { value: "عنوان پروپوزال" });
    draft = await stepAnswer(draft, "study_type", {
      value: "مقطعی (Cross-sectional)",
    });
    draft = await stepAnswer(draft, "student", { value: "علی رضایی" });
    draft = await stepAnswer(draft, "supervisor", { value: "دکتر استاد" });
    draft = await stepAnswer(draft, "advisor", { skip: true });
    draft = await stepAnswer(draft, "extra_details", { skip: true });
    expect(draft.step).toBe("gift_code");
    expect(draft.offer ?? null).toBeNull();
    draft = await stepAnswer(draft, "gift_code", { skip: true });
    expectOffer(draft, 800, 950, 7, 3);
    await discardDraft();

    // Proposal editing offers the Gift Code step after comments/extra details.
    draft = await startService("proposal-editing");
    draft = await stepAnswer(draft, "source_document", pdfFile());
    draft = await stepAnswer(draft, "comments", { value: "اصلاحات لازم" });
    draft = await stepAnswer(draft, "extra_details", { skip: true });
    expect(draft.step).toBe("gift_code");
    draft = await stepAnswer(draft, "gift_code", { skip: true });
    expectOffer(draft, 800, 950, 7, 3);
    await discardDraft();

    // Thesis editing offers the same Gift Code step before pricing.
    draft = await startService("thesis-editing");
    draft = await stepAnswer(draft, "source_document", pdfFile());
    draft = await stepAnswer(draft, "comments", { value: "اصلاحات پایان‌نامه" });
    draft = await stepAnswer(draft, "extra_details", { skip: true });
    expect(draft.step).toBe("gift_code");
    draft = await stepAnswer(draft, "gift_code", { skip: true });
    expectOffer(draft, 800, 950, 7, 3);
    await discardDraft();

    // Article writing offers the Gift Code step after its source and extra
    // details.
    draft = await startService("article-writing");
    draft = await stepAnswer(draft, "source_document", pdfFile());
    draft = await stepAnswer(draft, "extra_details", { skip: true });
    expect(draft.step).toBe("gift_code");
    draft = await stepAnswer(draft, "gift_code", { skip: true });
    expectOffer(draft, 800, 950, 7, 3);
    await discardDraft();

    // Thesis writing goes directly from its findings source to the Price Offer
    // without a Gift Code prompt.
    draft = await startService("thesis-writing");
    draft = await stepAnswer(draft, "university", {
      value: "دانشگاه تهران",
    });
    draft = await stepAnswer(draft, "degree", { value: "PhD" });
    draft = await stepAnswer(draft, "major", { value: "مهندسی کامپیوتر" });
    draft = await stepAnswer(draft, "proposal", pdfFile());
    draft = await stepAnswer(draft, "findings_chapter", { value: "no" });
    draft = await stepAnswer(draft, "study_data_available", { value: "no" });
    expect(draft.step).toBe("synthetic_data");
    draft = await stepAnswer(draft, "synthetic_data", { value: "yes" });
    expectOffer(draft, 2800, 3600, 21, 7);
    expect(draft.answers).not.toHaveProperty("gift_code");
  } finally {
    await database.close();
  }
}, 30_000);
