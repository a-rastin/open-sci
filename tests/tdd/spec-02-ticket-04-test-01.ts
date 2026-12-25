import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");

const STUDY_TYPES = [
  "مشاهده‌ای",
  "گزارش مورد (Case Report)",
  "مجموعه موارد (Case Series)",
  "مقطعی (Cross-sectional)",
  "مورد-شاهدی (Case-control)",
  "هم‌گروهی (Cohort)",
  "آزمایشگاهی و پیش‌بالینی",
  "مداخله‌ای",
  "مروری",
  "نوع مطالعه را نمی‌دانم",
];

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
  answers?: Record<string, unknown>;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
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

test("selecting research-project proposal writing prompts in Persian for the study-location university, research title, study type with all ten choices, lead researcher, optional other researchers, and optional extra details without asking for Degree or Major", async () => {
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

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 70001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "70001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const allMessages: Record<string, unknown>[] = [];
    const allAcceptedAnswers: DrfCall[] = [];

    // Selecting research-project proposal writing starts its own Order Draft
    // and opens with the study-location university prompt, not the thesis
    // "place of study" wording.
    const startStep = await postUpdate(
      callbackUpdate(70002, 555, "service:research-project-proposal-writing"),
    );
    allMessages.push(...startStep.messages);

    const startIntakeCalls = startStep.drf.filter(
      (call) => call.url === "https://django.internal/private/v1/intake",
    );
    expect(startIntakeCalls).toHaveLength(1);
    expect(startIntakeCalls[0].body).toMatchObject({
      action: "start-intake",
      service: "research-project-proposal-writing",
    });
    expect(startIntakeCalls[0].status).toBe(200);
    const startBody = JSON.parse(
      startIntakeCalls[0].responseText,
    ) as IntakeResponse;
    expect(startBody.outcome).toBe("draft_started");
    expect(startBody.draft?.service).toBe("research-project-proposal-writing");

    const universityReply = findPrompt(
      startStep.messages,
      "نام دانشگاه محل انجام مطالعه را وارد کنید",
    );
    expect(universityReply).toBeDefined();
    expect(universityReply?.chat_id).toBe(555);
    expect(String(universityReply?.text)).not.toContain("محل تحصیل");

    // The research-project path then prompts for the research title, not a
    // proposal title.
    const universityStep = await postUpdate(
      messageUpdate(70003, 555, "دانشگاه علوم پزشکی تهران"),
    );
    allMessages.push(...universityStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(universityStep.drf));

    const titleReply = findPrompt(
      universityStep.messages,
      "عنوان طرح تحقیقاتی را وارد کنید",
    );
    expect(titleReply).toBeDefined();
    expect(titleReply?.chat_id).toBe(555);

    // After the research title, all ten study-type choices render in order.
    const titleStep = await postUpdate(
      messageUpdate(70004, 555, "بررسی اثر داروی جدید بر فشار خون"),
    );
    allMessages.push(...titleStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(titleStep.drf));

    const studyTypeReply = findPrompt(
      titleStep.messages,
      "نوع مطالعه خود را انتخاب کنید",
    );
    expect(studyTypeReply).toBeDefined();
    const studyTypeButtons = inlineButtons(studyTypeReply!);
    expect(studyTypeButtons.map((button) => button.text)).toEqual(STUDY_TYPES);
    for (const button of studyTypeButtons) {
      expect(button.callback_data).toBeTruthy();
    }

    const crossSectional = studyTypeButtons.find(
      (button) => button.text === "مقطعی (Cross-sectional)",
    );
    expect(crossSectional?.callback_data).toBeTruthy();

    const studyTypeStep = await postUpdate(
      callbackUpdate(70005, 555, String(crossSectional?.callback_data)),
    );
    allMessages.push(...studyTypeStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(studyTypeStep.drf));

    const leadResearcherReply = findPrompt(
      studyTypeStep.messages,
      "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
    );
    expect(leadResearcherReply).toBeDefined();
    expect(leadResearcherReply?.chat_id).toBe(555);

    // The lead researcher is required; other researchers are optional and
    // explicitly skippable.
    const leadResearcherStep = await postUpdate(
      messageUpdate(70006, 555, "دکتر مریم کریمی"),
    );
    allMessages.push(...leadResearcherStep.messages);
    allAcceptedAnswers.push(...acceptedAnswers(leadResearcherStep.drf));

    const otherResearchersReply = findPrompt(
      leadResearcherStep.messages,
      "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
    );
    expect(otherResearchersReply).toBeDefined();
    const otherResearchersSkip = inlineButtons(otherResearchersReply!).find(
      (button) => String(button.callback_data ?? "").includes("skip"),
    );
    expect(otherResearchersSkip?.callback_data).toBeTruthy();

    // Skipping other researchers advances to the optional extra-details
    // prompt, which is also explicitly skippable.
    const otherResearchersStep = await postUpdate(
      callbackUpdate(70007, 555, String(otherResearchersSkip?.callback_data)),
    );
    allMessages.push(...otherResearchersStep.messages);
    const skipCalls = acceptedAnswers(otherResearchersStep.drf);
    allAcceptedAnswers.push(...skipCalls);
    expect(skipCalls).toHaveLength(1);
    expect(skipCalls[0].body).toMatchObject({
      action: "answer-intake",
      skip: true,
    });

    const extraDetailsReply = findPrompt(
      otherResearchersStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(extraDetailsReply).toBeDefined();
    const extraDetailsSkip = inlineButtons(extraDetailsReply!).find((button) =>
      String(button.callback_data ?? "").includes("skip"),
    );
    expect(extraDetailsSkip?.callback_data).toBeTruthy();

    // Degree and Major are never prompted or accepted in this flow.
    for (const message of allMessages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
      expect(String(message.text)).not.toContain(
        "مقطع تحصیلی خود را انتخاب کنید",
      );
      expect(String(message.text)).not.toContain(
        "نام رشته تحصیلی خود را وارد کنید",
      );
      for (const button of inlineButtons(message)) {
        expect(DEGREE_LABELS).not.toContain(button.text);
        expect(String(button.callback_data ?? "")).not.toContain(":degree");
        expect(String(button.callback_data ?? "")).not.toContain(":major");
      }
    }
    for (const call of allAcceptedAnswers) {
      expect(call.body.field).not.toBe("degree");
      expect(call.body.field).not.toBe("major");
    }

    const readDraft = await postPrivate("intake/read", {
      action: "read-intake",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
    });
    expect(readDraft.status).toBe(200);
    expect(readDraft.body.outcome).toBe("draft_read");
    expect(readDraft.body.draft?.service).toBe(
      "research-project-proposal-writing",
    );
    const answers = readDraft.body.draft?.answers ?? {};
    expect(answers).not.toHaveProperty("degree");
    expect(answers).not.toHaveProperty("major");
  } finally {
    await database.close();
  }
}, 30_000);
