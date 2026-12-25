import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const OTHER_PHONE = "+989121260603";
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

const wordList = (count: number) =>
  Array.from({ length: count }, (_, index) => `واژه${index + 1}`).join(" ");

test("the research-project proposal path requires mandatory answers, rejects skips on mandatory fields, stores explicit optional skips as null, enforces the 500-word extra-details limit, and re-renders the same Persian prompt at the unchanged step and version after invalid input", async () => {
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

    const answerIntakeCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "answer-intake",
      );

    const expectSingleAnswerCall = (
      calls: DrfCall[],
      expected: Record<string, unknown>,
    ) => {
      const answerCalls = answerIntakeCalls(calls);
      expect(answerCalls).toHaveLength(1);
      const call = answerCalls[0];
      expect(call.method).toBe("POST");
      expect(call.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
      expect(call.idempotencyKey).toBe(`${expected.update_id}:answer-intake`);
      expect(call.body).toMatchObject({
        action: "answer-intake",
        ...expected,
      });
      return call;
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

    const verifyCustomer = async (
      updateId: number,
      telegramId: number,
      phone: string,
    ) => {
      const result = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: telegramId },
          chat: { id: telegramId, type: "private" },
          contact: { user_id: telegramId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("customer_active");
    };

    const startResearchProjectDraft = async (
      updateId: number,
      actorId: number,
    ) => {
      const startStep = await postUpdate(
        callbackUpdate(
          updateId,
          actorId,
          "service:research-project-proposal-writing",
        ),
      );
      const startCalls = startStep.drf.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "start-intake",
      );
      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].status).toBe(200);
      const startBody = JSON.parse(
        startCalls[0].responseText,
      ) as IntakeResponse;
      expect(startBody.outcome).toBe("draft_started");
      expect(startBody.draft?.service).toBe("research-project-proposal-writing");
      expect(startBody.draft?.version).toBe(1);
      expect(startBody.draft?.step).toBe("university");
      return {
        startStep,
        draftId: String(startBody.draft?.id ?? ""),
      };
    };

    const selectStudyType = async (
      messages: Record<string, unknown>[],
      updateId: number,
      actorId: number,
      label: string,
    ) => {
      const prompt = findPrompt(messages, "نوع مطالعه خود را انتخاب کنید");
      expect(prompt).toBeDefined();
      const button = inlineButtons(prompt!).find(
        (candidate) => candidate.text === label,
      );
      expect(button?.callback_data).toBeTruthy();
      return postUpdate(
        callbackUpdate(updateId, actorId, String(button?.callback_data)),
      );
    };

    await verifyCustomer(71001, 555, PHONE);
    const { draftId, startStep } = await startResearchProjectDraft(71002, 555);
    const universityPrompt = findPrompt(
      startStep.messages,
      "نام دانشگاه محل انجام مطالعه را وارد کنید",
    );
    expect(universityPrompt).toBeDefined();
    expect(
      inlineButtons(universityPrompt!).some((button) =>
        String(button.callback_data ?? "").includes("skip"),
      ),
    ).toBe(false);

    // A mandatory field rejects a blank answer and an explicit skip without
    // advancing, keeping the same version and rendering the prompt again.
    const blankUniversity = await postUpdate(
      messageUpdate(71003, 555, "   "),
    );
    const blankUniversityCall = expectSingleAnswerCall(blankUniversity.drf, {
      update_id: 71003,
      draft_id: draftId,
      version: 1,
      field: "university",
      value: "   ",
    });
    expect(blankUniversityCall.status).toBe(422);
    expect(
      (JSON.parse(blankUniversityCall.responseText) as IntakeResponse).outcome,
    ).toBe("invalid_answer");
    expectSamePrompt(blankUniversity.messages, universityPrompt!);
    const afterBlankUniversity = await readDraft(555);
    expect(afterBlankUniversity.id).toBe(draftId);
    expect(afterBlankUniversity.version).toBe(1);
    expect(afterBlankUniversity.step).toBe("university");

    const skippedUniversity = await postUpdate(
      callbackUpdate(71004, 555, "intake:skip:university"),
    );
    const skippedUniversityCall = expectSingleAnswerCall(
      skippedUniversity.drf,
      {
        update_id: 71004,
        draft_id: draftId,
        version: 1,
        field: "university",
        skip: true,
      },
    );
    expect(skippedUniversityCall.status).toBe(422);
    expect(
      (JSON.parse(skippedUniversityCall.responseText) as IntakeResponse)
        .outcome,
    ).toBe("invalid_answer");
    expectSamePrompt(skippedUniversity.messages, universityPrompt!);
    const afterSkippedUniversity = await readDraft(555);
    expect(afterSkippedUniversity.version).toBe(1);
    expect(afterSkippedUniversity.step).toBe("university");

    const universityStep = await postUpdate(
      messageUpdate(71005, 555, "دانشگاه علوم پزشکی تهران"),
    );
    const universityCall = expectSingleAnswerCall(universityStep.drf, {
      update_id: 71005,
      draft_id: draftId,
      version: 1,
      field: "university",
      value: "دانشگاه علوم پزشکی تهران",
    });
    expect(universityCall.status).toBe(200);
    const titlePrompt = findPrompt(
      universityStep.messages,
      "عنوان طرح تحقیقاتی را وارد کنید",
    );
    expect(titlePrompt).toBeDefined();
    expect(
      inlineButtons(titlePrompt!).some((button) =>
        String(button.callback_data ?? "").includes("skip"),
      ),
    ).toBe(false);

    const skippedTitle = await postUpdate(
      callbackUpdate(71006, 555, "intake:skip:title"),
    );
    const skippedTitleCall = expectSingleAnswerCall(skippedTitle.drf, {
      update_id: 71006,
      draft_id: draftId,
      version: 2,
      field: "title",
      skip: true,
    });
    expect(skippedTitleCall.status).toBe(422);
    expectSamePrompt(skippedTitle.messages, titlePrompt!);
    const afterSkippedTitle = await readDraft(555);
    expect(afterSkippedTitle.version).toBe(2);
    expect(afterSkippedTitle.step).toBe("title");
    expect(afterSkippedTitle.answers?.university).toBe(
      "دانشگاه علوم پزشکی تهران",
    );

    const titleStep = await postUpdate(
      messageUpdate(71007, 555, "بررسی اثر داروی جدید بر فشار خون"),
    );
    const titleCall = expectSingleAnswerCall(titleStep.drf, {
      update_id: 71007,
      draft_id: draftId,
      version: 2,
      field: "title",
      value: "بررسی اثر داروی جدید بر فشار خون",
    });
    expect(titleCall.status).toBe(200);
    const studyTypePrompt = findPrompt(
      titleStep.messages,
      "نوع مطالعه خود را انتخاب کنید",
    );
    expect(studyTypePrompt).toBeDefined();
    expect(inlineButtons(studyTypePrompt!)).toHaveLength(10);
    expect(
      inlineButtons(studyTypePrompt!).some((button) =>
        String(button.callback_data ?? "").includes("skip"),
      ),
    ).toBe(false);

    const skippedStudyType = await postUpdate(
      callbackUpdate(71008, 555, "intake:skip:study_type"),
    );
    const skippedStudyTypeCall = expectSingleAnswerCall(skippedStudyType.drf, {
      update_id: 71008,
      draft_id: draftId,
      version: 3,
      field: "study_type",
      skip: true,
    });
    expect(skippedStudyTypeCall.status).toBe(422);
    expectSamePrompt(skippedStudyType.messages, studyTypePrompt!);
    const afterSkippedStudyType = await readDraft(555);
    expect(afterSkippedStudyType.version).toBe(3);
    expect(afterSkippedStudyType.step).toBe("study_type");

    const invalidStudyType = await postUpdate(
      messageUpdate(71009, 555, "نوع مطالعه نامعتبر"),
    );
    const invalidStudyTypeCall = expectSingleAnswerCall(invalidStudyType.drf, {
      update_id: 71009,
      draft_id: draftId,
      version: 3,
      field: "study_type",
      value: "نوع مطالعه نامعتبر",
    });
    expect(invalidStudyTypeCall.status).toBe(422);
    expect(
      (JSON.parse(invalidStudyTypeCall.responseText) as IntakeResponse)
        .outcome,
    ).toBe("invalid_answer");
    expectSamePrompt(invalidStudyType.messages, studyTypePrompt!);
    const afterInvalidStudyType = await readDraft(555);
    expect(afterInvalidStudyType.version).toBe(3);
    expect(afterInvalidStudyType.step).toBe("study_type");

    const studyTypeStep = await selectStudyType(
      invalidStudyType.messages,
      71010,
      555,
      "مقطعی (Cross-sectional)",
    );
    const leadResearcherPrompt = findPrompt(
      studyTypeStep.messages,
      "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
    );
    expect(leadResearcherPrompt).toBeDefined();
    expect(
      inlineButtons(leadResearcherPrompt!).some((button) =>
        String(button.callback_data ?? "").includes("skip"),
      ),
    ).toBe(false);

    const skippedLeadResearcher = await postUpdate(
      callbackUpdate(71011, 555, "intake:skip:lead_researcher"),
    );
    const skippedLeadResearcherCall = expectSingleAnswerCall(
      skippedLeadResearcher.drf,
      {
        update_id: 71011,
        draft_id: draftId,
        version: 4,
        field: "lead_researcher",
        skip: true,
      },
    );
    expect(skippedLeadResearcherCall.status).toBe(422);
    expect(
      (JSON.parse(skippedLeadResearcherCall.responseText) as IntakeResponse)
        .outcome,
    ).toBe("invalid_answer");
    expectSamePrompt(
      skippedLeadResearcher.messages,
      leadResearcherPrompt!,
    );
    const afterSkippedLeadResearcher = await readDraft(555);
    expect(afterSkippedLeadResearcher.version).toBe(4);
    expect(afterSkippedLeadResearcher.step).toBe("lead_researcher");

    const leadResearcherStep = await postUpdate(
      messageUpdate(71012, 555, "دکتر مریم کریمی"),
    );
    const otherResearchersPrompt = findPrompt(
      leadResearcherStep.messages,
      "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
    );
    expect(otherResearchersPrompt).toBeDefined();
    const otherResearchersSkip = inlineButtons(
      otherResearchersPrompt!,
    ).find((button) =>
      String(button.callback_data ?? "").includes("skip"),
    );
    expect(otherResearchersSkip?.callback_data).toBe(
      "intake:skip:other_researchers",
    );

    // Explicit optional skip of other researchers stores null on the versioned
    // Order Draft and advances to optional extra details.
    const otherResearchersStep = await postUpdate(
      callbackUpdate(
        71013,
        555,
        String(otherResearchersSkip?.callback_data),
      ),
    );
    const otherResearchersCall = expectSingleAnswerCall(
      otherResearchersStep.drf,
      {
        update_id: 71013,
        draft_id: draftId,
        version: 5,
        field: "other_researchers",
        skip: true,
      },
    );
    expect(otherResearchersCall.status).toBe(200);
    const otherResearchersBody = JSON.parse(
      otherResearchersCall.responseText,
    ) as IntakeResponse;
    expect(otherResearchersBody.outcome).toBe("answer_accepted");
    expect(otherResearchersBody.draft?.version).toBe(6);
    expect(otherResearchersBody.draft?.step).toBe("extra_details");
    expect(
      Object.prototype.hasOwnProperty.call(
        otherResearchersBody.draft?.answers ?? {},
        "other_researchers",
      ),
    ).toBe(true);
    expect(
      otherResearchersBody.draft?.answers?.other_researchers,
    ).toBeNull();
    const extraDetailsPrompt = findPrompt(
      otherResearchersStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(extraDetailsPrompt).toBeDefined();
    const extraDetailsSkip = inlineButtons(extraDetailsPrompt!).find(
      (button) => String(button.callback_data ?? "").includes("skip"),
    );
    expect(extraDetailsSkip?.callback_data).toBe("intake:skip:extra_details");

    // Explicit optional skip of extra details stores null and reaches the
    // Price Offer.
    const extraDetailsStep = await postUpdate(
      callbackUpdate(71014, 555, String(extraDetailsSkip?.callback_data)),
    );
    const extraDetailsCall = expectSingleAnswerCall(extraDetailsStep.drf, {
      update_id: 71014,
      draft_id: draftId,
      version: 6,
      field: "extra_details",
      skip: true,
    });
    expect(extraDetailsCall.status).toBe(200);
    const extraDetailsBody = JSON.parse(
      extraDetailsCall.responseText,
    ) as IntakeResponse;
    expect(extraDetailsBody.outcome).toBe("answer_accepted");
    expect(extraDetailsBody.draft?.version).toBe(7);
    expect(extraDetailsBody.draft?.step).toBe("price_offer");
    expect(
      Object.prototype.hasOwnProperty.call(
        extraDetailsBody.draft?.answers ?? {},
        "extra_details",
      ),
    ).toBe(true);
    expect(extraDetailsBody.draft?.answers?.extra_details).toBeNull();

    const persistedSkippedDraft = await readDraft(555);
    expect(persistedSkippedDraft.id).toBe(draftId);
    expect(persistedSkippedDraft.service).toBe(
      "research-project-proposal-writing",
    );
    expect(persistedSkippedDraft.version).toBe(7);
    expect(persistedSkippedDraft.step).toBe("price_offer");
    expect(persistedSkippedDraft.answers).toEqual({
      university: "دانشگاه علوم پزشکی تهران",
      title: "بررسی اثر داروی جدید بر فشار خون",
      study_type: "مقطعی (Cross-sectional)",
      lead_researcher: "دکتر مریم کریمی",
      other_researchers: null,
      extra_details: null,
    });
    expect(persistedSkippedDraft.offer?.alternatives).toMatchObject({
      standard: { total: 800, delivery_days: 7 },
      rush: { total: 950, delivery_days: 3 },
    });

    // A second Customer drives the same path to extra details and exercises
    // the 501-word rejection and 500-word acceptance.
    await verifyCustomer(72001, 556, OTHER_PHONE);
    const secondStart = await startResearchProjectDraft(72002, 556);
    const secondDraftId = secondStart.draftId;
    expect(secondDraftId).not.toBe(draftId);

    await postUpdate(messageUpdate(72003, 556, "دانشگاه تهران"));
    const secondTitleStep = await postUpdate(
      messageUpdate(72004, 556, "اثر تمرین هوازی بر سلامت"),
    );
    const secondStudyTypeStep = await selectStudyType(
      secondTitleStep.messages,
      72005,
      556,
      "هم‌گروهی (Cohort)",
    );
    const secondLeadStep = await postUpdate(
      messageUpdate(72006, 556, "دکتر حسین رضایی"),
    );
    const secondOtherResearchersPrompt = findPrompt(
      secondLeadStep.messages,
      "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
    );
    expect(secondOtherResearchersPrompt).toBeDefined();
    const secondOtherResearchersSkip = inlineButtons(
      secondOtherResearchersPrompt!,
    ).find((button) =>
      String(button.callback_data ?? "").includes("skip"),
    );
    const secondOtherResearchersStep = await postUpdate(
      callbackUpdate(
        72007,
        556,
        String(secondOtherResearchersSkip?.callback_data),
      ),
    );
    const secondExtraDetailsPrompt = findPrompt(
      secondOtherResearchersStep.messages,
      "توضیحات اضافه خود را وارد کنید",
    );
    expect(secondExtraDetailsPrompt).toBeDefined();
    const secondDraftBeforeWords = await readDraft(556);
    expect(secondDraftBeforeWords.id).toBe(secondDraftId);
    expect(secondDraftBeforeWords.version).toBe(6);
    expect(secondDraftBeforeWords.step).toBe("extra_details");

    const words501 = wordList(501);
    const rejectedExtra = await postUpdate(
      messageUpdate(72008, 556, words501),
    );
    const rejectedExtraCall = expectSingleAnswerCall(rejectedExtra.drf, {
      update_id: 72008,
      draft_id: secondDraftId,
      version: 6,
      field: "extra_details",
      value: words501,
    });
    expect(rejectedExtraCall.status).toBe(422);
    expect(
      (JSON.parse(rejectedExtraCall.responseText) as IntakeResponse).outcome,
    ).toBe("invalid_answer");
    expectSamePrompt(rejectedExtra.messages, secondExtraDetailsPrompt!);
    const afterRejectedExtra = await readDraft(556);
    expect(afterRejectedExtra.id).toBe(secondDraftId);
    expect(afterRejectedExtra.version).toBe(6);
    expect(afterRejectedExtra.step).toBe("extra_details");
    expect(
      Object.prototype.hasOwnProperty.call(
        afterRejectedExtra.answers ?? {},
        "extra_details",
      ),
    ).toBe(false);

    const words500 = wordList(500);
    const acceptedExtra = await postUpdate(
      messageUpdate(72009, 556, words500),
    );
    const acceptedExtraCall = expectSingleAnswerCall(acceptedExtra.drf, {
      update_id: 72009,
      draft_id: secondDraftId,
      version: 6,
      field: "extra_details",
      value: words500,
    });
    expect(acceptedExtraCall.status).toBe(200);
    const acceptedExtraBody = JSON.parse(
      acceptedExtraCall.responseText,
    ) as IntakeResponse;
    expect(acceptedExtraBody.outcome).toBe("answer_accepted");
    expect(acceptedExtraBody.draft?.version).toBe(7);
    expect(acceptedExtraBody.draft?.step).toBe("price_offer");
    expect(acceptedExtraBody.draft?.answers?.extra_details).toBe(words500);
    expect(acceptedExtraBody.draft?.answers?.other_researchers).toBeNull();

    const persistedAcceptedDraft = await readDraft(556);
    expect(persistedAcceptedDraft.id).toBe(secondDraftId);
    expect(persistedAcceptedDraft.version).toBe(7);
    expect(persistedAcceptedDraft.step).toBe("price_offer");
    expect(persistedAcceptedDraft.answers).toMatchObject({
      university: "دانشگاه تهران",
      title: "اثر تمرین هوازی بر سلامت",
      study_type: "هم‌گروهی (Cohort)",
      lead_researcher: "دکتر حسین رضایی",
      other_researchers: null,
      extra_details: words500,
    });
  } finally {
    await database.close();
  }
}, 30_000);
