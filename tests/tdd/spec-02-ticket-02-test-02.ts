import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const OTHER_PHONE = "+989121260603";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");

const DEGREE_OPTIONS = [
  "دکتری فوق تخصصی بالینی",
  "دکتری تخصصی بالینی",
  "دکتری حرفه‌ای",
  "PhD",
  "کارشناسی ارشد",
] as const;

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
] as const;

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
  started_at?: string | number;
  expires_at?: string | number;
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

const expectButtonsInOrder = (
  buttons: InlineButton[],
  labels: readonly string[],
) => {
  let previousIndex = -1;
  for (const label of labels) {
    const index = buttons.findIndex((button) =>
      String(button.text ?? "").includes(label),
    );
    expect(index, label).toBeGreaterThan(previousIndex);
    expect(String(buttons[index]?.callback_data ?? "").length, label).toBeGreaterThan(0);
    previousIndex = index;
  }
};

test("thesis proposal writing intake prompts in order, renders the Degree and study-type choices, accepts a free-text Major, enforces optional skips and answer validation, and guards draft ownership and version", async () => {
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
          const requestBody = parseBody(
            await request
              .clone()
              .text(),
          );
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

    const postUpdate = (update: Record<string, unknown>) =>
      handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );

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
        body: parseBody(text) as IntakeResponse & {
          customer?: { id?: string };
        },
      };
    };

    const sendUpdate = async (update: Record<string, unknown>) => {
      const drfStart = drfCalls.length;
      const telegramStart = telegramCalls.length;
      const response = await postUpdate(update);
      expect(response.status).toBe(200);
      const intake = drfCalls
        .slice(drfStart)
        .filter(
          (call) => call.url === "https://django.internal/private/v1/intake",
        );
      const messages = telegramCalls
        .slice(telegramStart)
        .filter((call) => call.method === "sendMessage")
        .map((call) => call.body);
      return { intake, messages };
    };

    const verifyContact = async (
      updateId: number,
      actorId: number,
      phone: string,
    ) => {
      const result = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("customer_active");
      return String(result.body.customer?.id ?? "");
    };

    const customerId = await verifyContact(20001, 555, PHONE);
    expect(customerId.length).toBeGreaterThan(0);

    // Start the thesis proposal writing draft through the shop callback.
    const start = await sendUpdate(
      callbackUpdate(20003, 555, "service:thesis-proposal-writing"),
    );
    expect(start.intake).toHaveLength(1);
    const startBody = JSON.parse(start.intake[0].responseText) as IntakeResponse;
    expect(startBody.outcome).toBe("draft_started");
    const draftId = String(startBody.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);
    expect(startBody.draft?.version).toBe(1);
    expect(startBody.draft?.step).toBe("university");

    const expectIntakeCall = (
      call: DrfCall | undefined,
      expected: {
        updateId: number;
        version: number;
        field: string;
        value?: string;
        skip?: boolean;
      },
    ) => {
      expect(call).toBeDefined();
      if (!call) {
        throw new Error("expected an intake call");
      }
      expect(call.method).toBe("POST");
      expect(call.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
      expect(call.idempotencyKey).toBe(`${expected.updateId}:answer-intake`);
      expect(call.body).toMatchObject({
        update_id: expected.updateId,
        action: "answer-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        draft_id: draftId,
        version: expected.version,
        field: expected.field,
      });
      if (expected.skip) {
        expect(call.body.skip).toBe(true);
      } else {
        expect(call.body.value).toBe(expected.value);
      }
      return call;
    };

    // Step 1: university text answer advances the draft to Degree.
    const university = "دانشگاه علوم پزشکی تهران";
    const degreeStep = await sendUpdate(messageUpdate(20004, 555, university));
    expect(degreeStep.intake).toHaveLength(1);
    const universityCall = expectIntakeCall(degreeStep.intake[0], {
      updateId: 20004,
      version: 1,
      field: "university",
      value: university,
    });
    const universityBody = JSON.parse(
      universityCall.responseText,
    ) as IntakeResponse;
    expect(universityBody.outcome).toBe("answer_accepted");
    expect(universityBody.draft?.version).toBe(2);
    expect(universityBody.draft?.step).toBe("degree");
    expect(universityBody.draft?.answers?.university).toBe(university);

    expect(degreeStep.messages).toHaveLength(1);
    const degreeReply = degreeStep.messages[0];
    expect(degreeReply.chat_id).toBe(555);
    expect(String(degreeReply.text)).toContain("مقطع تحصیلی خود را انتخاب کنید");
    const degreeButtons = inlineButtons(degreeReply);
    expectButtonsInOrder(degreeButtons, DEGREE_OPTIONS);

    // An invalid Degree choice does not advance the current step or version.
    const invalidDegree = await postPrivate(
      "intake",
      {
        update_id: 20050,
        action: "answer-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        draft_id: draftId,
        version: 2,
        field: "degree",
        value: "مقطع نامعتبر",
      },
      "20050:answer-intake",
    );
    expect(invalidDegree.status).toBe(422);
    expect(invalidDegree.body.outcome).toBe("invalid_answer");

    const phdButton = degreeButtons.find((button) =>
      String(button.text ?? "").includes("PhD"),
    );
    expect(phdButton?.callback_data).toBeTruthy();

    // Step 2: Degree selection advances to Major.
    const majorStep = await sendUpdate(
      callbackUpdate(20005, 555, String(phdButton?.callback_data)),
    );
    expect(majorStep.intake).toHaveLength(1);
    const degreeCall = expectIntakeCall(majorStep.intake[0], {
      updateId: 20005,
      version: 2,
      field: "degree",
      value: "PhD",
    });
    const degreeBody = JSON.parse(degreeCall.responseText) as IntakeResponse;
    expect(degreeBody.outcome).toBe("answer_accepted");
    expect(degreeBody.draft?.version).toBe(3);
    expect(degreeBody.draft?.step).toBe("major");
    expect(degreeBody.draft?.answers).toMatchObject({
      university,
      degree: "PhD",
    });
    expect(majorStep.messages).toHaveLength(1);
    expect(majorStep.messages[0].chat_id).toBe(555);
    expect(String(majorStep.messages[0].text)).toContain(
      "نام رشته تحصیلی خود را وارد کنید",
    );

    // Step 3: any free-text Major is accepted and advances to the title.
    const major = "مهندسی هوافضا (سازه‌ها)";
    const titleStep = await sendUpdate(messageUpdate(20006, 555, major));
    expect(titleStep.intake).toHaveLength(1);
    const majorCall = expectIntakeCall(titleStep.intake[0], {
      updateId: 20006,
      version: 3,
      field: "major",
      value: major,
    });
    const majorBody = JSON.parse(majorCall.responseText) as IntakeResponse;
    expect(majorBody.draft?.version).toBe(4);
    expect(majorBody.draft?.step).toBe("title");
    expect(majorBody.draft?.answers?.major).toBe(major);
    expect(titleStep.messages).toHaveLength(1);
    expect(String(titleStep.messages[0].text)).toContain(
      "عنوان پروپوزال خود را وارد کنید",
    );

    // Step 4: proposal title advances to study type.
    const title = "بررسی رفتار سازه‌های هوافضایی";
    const studyTypeStep = await sendUpdate(messageUpdate(20007, 555, title));
    expect(studyTypeStep.intake).toHaveLength(1);
    const titleCall = expectIntakeCall(studyTypeStep.intake[0], {
      updateId: 20007,
      version: 4,
      field: "title",
      value: title,
    });
    const titleBody = JSON.parse(titleCall.responseText) as IntakeResponse;
    expect(titleBody.draft?.version).toBe(5);
    expect(titleBody.draft?.step).toBe("study_type");
    expect(titleBody.draft?.answers?.title).toBe(title);
    expect(studyTypeStep.messages).toHaveLength(1);
    const studyTypeReply = studyTypeStep.messages[0];
    expect(String(studyTypeReply.text)).toContain("نوع مطالعه خود را انتخاب کنید");
    const studyTypeButtons = inlineButtons(studyTypeReply);
    expectButtonsInOrder(studyTypeButtons, STUDY_TYPES);

    // Step 5: study-type choice advances to student.
    const studyType = "مقطعی (Cross-sectional)";
    const studyTypeButton = studyTypeButtons.find((button) =>
      String(button.text ?? "").includes(studyType),
    );
    expect(studyTypeButton?.callback_data).toBeTruthy();
    const studentStep = await sendUpdate(
      callbackUpdate(20008, 555, String(studyTypeButton?.callback_data)),
    );
    expect(studentStep.intake).toHaveLength(1);
    const studyTypeCall = expectIntakeCall(studentStep.intake[0], {
      updateId: 20008,
      version: 5,
      field: "study_type",
      value: studyType,
    });
    const studyTypeBody = JSON.parse(
      studyTypeCall.responseText,
    ) as IntakeResponse;
    expect(studyTypeBody.draft?.version).toBe(6);
    expect(studyTypeBody.draft?.step).toBe("student");
    expect(studyTypeBody.draft?.answers?.study_type).toBe(studyType);
    expect(studentStep.messages).toHaveLength(1);
    expect(String(studentStep.messages[0].text)).toContain(
      "نام و نام خانوادگی دانشجو را وارد کنید",
    );

    // Step 6: student advances to supervisor.
    const student = "سارا محمدی";
    const supervisorStep = await sendUpdate(messageUpdate(20009, 555, student));
    expect(supervisorStep.intake).toHaveLength(1);
    const studentCall = expectIntakeCall(supervisorStep.intake[0], {
      updateId: 20009,
      version: 6,
      field: "student",
      value: student,
    });
    const studentBody = JSON.parse(studentCall.responseText) as IntakeResponse;
    expect(studentBody.draft?.version).toBe(7);
    expect(studentBody.draft?.step).toBe("supervisor");
    expect(studentBody.draft?.answers?.student).toBe(student);
    expect(supervisorStep.messages).toHaveLength(1);
    expect(String(supervisorStep.messages[0].text)).toContain(
      "نام استاد(ان) راهنما خود را وارد کنید",
    );

    // Step 7: supervisor advances to the optional advisor.
    const supervisor = "دکتر علی رضایی";
    const advisorStep = await sendUpdate(messageUpdate(20010, 555, supervisor));
    expect(advisorStep.intake).toHaveLength(1);
    const supervisorCall = expectIntakeCall(advisorStep.intake[0], {
      updateId: 20010,
      version: 7,
      field: "supervisor",
      value: supervisor,
    });
    const supervisorBody = JSON.parse(
      supervisorCall.responseText,
    ) as IntakeResponse;
    expect(supervisorBody.draft?.version).toBe(8);
    expect(supervisorBody.draft?.step).toBe("advisor");
    expect(supervisorBody.draft?.answers?.supervisor).toBe(supervisor);
    expect(advisorStep.messages).toHaveLength(1);
    const advisorReply = advisorStep.messages[0];
    expect(String(advisorReply.text)).toContain(
      "نام استاد(ان) مشاور خود را وارد کنید",
    );

    // Step 8: the optional advisor is explicitly skipped and stored as null.
    const skipButton = inlineButtons(advisorReply).find((button) =>
      /رد|بدون|خالی/.test(String(button.text ?? "")),
    );
    expect(skipButton?.callback_data).toBeTruthy();
    const extraDetailsStep = await sendUpdate(
      callbackUpdate(20011, 555, String(skipButton?.callback_data)),
    );
    expect(extraDetailsStep.intake).toHaveLength(1);
    const skipCall = expectIntakeCall(extraDetailsStep.intake[0], {
      updateId: 20011,
      version: 8,
      field: "advisor",
      skip: true,
    });
    const skipBody = JSON.parse(skipCall.responseText) as IntakeResponse;
    expect(skipBody.outcome).toBe("answer_accepted");
    expect(skipBody.draft?.version).toBe(9);
    expect(skipBody.draft?.step).toBe("extra_details");
    expect(Object.prototype.hasOwnProperty.call(skipBody.draft?.answers ?? {}, "advisor")).toBe(
      true,
    );
    expect(skipBody.draft?.answers?.advisor).toBeNull();
    expect(extraDetailsStep.messages).toHaveLength(1);
    const extraDetailsReply = extraDetailsStep.messages[0];
    expect(String(extraDetailsReply.text)).toContain(
      "توضیحات اضافه خود را وارد کنید",
    );

    // Step 9: 501 words are rejected without advancing the step or version.
    const words = Array.from({ length: 501 }, (_, index) => `واژه${index + 1}`);
    const words501 = words.join(" ");
    const rejectedExtra = await sendUpdate(messageUpdate(20012, 555, words501));
    expect(rejectedExtra.intake).toHaveLength(1);
    expectIntakeCall(rejectedExtra.intake[0], {
      updateId: 20012,
      version: 9,
      field: "extra_details",
      value: words501,
    });
    expect(rejectedExtra.intake[0].status).toBe(422);
    const rejectedBody = JSON.parse(
      rejectedExtra.intake[0].responseText,
    ) as IntakeResponse;
    expect(rejectedBody.outcome).toBe("invalid_answer");
    expect(rejectedExtra.messages.length).toBeGreaterThan(0);
    for (const message of rejectedExtra.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }

    // Exactly 500 words are accepted and advance to the Price Offer step.
    const words500 = words.slice(0, 500).join(" ");
    const offerStep = await sendUpdate(messageUpdate(20013, 555, words500));
    expect(offerStep.intake).toHaveLength(1);
    const offerCall = expectIntakeCall(offerStep.intake[0], {
      updateId: 20013,
      version: 9,
      field: "extra_details",
      value: words500,
    });
    expect(offerCall.status).toBe(200);
    const offerBody = JSON.parse(offerCall.responseText) as IntakeResponse;
    expect(offerBody.outcome).toBe("answer_accepted");
    expect(offerBody.draft?.version).toBe(10);
    expect(offerBody.draft?.step).toBe("price_offer");
    expect(offerBody.draft?.answers).toMatchObject({
      university,
      degree: "PhD",
      major,
      title,
      study_type: studyType,
      student,
      supervisor,
      advisor: null,
      extra_details: words500,
    });
    expect(offerStep.messages.length).toBeGreaterThan(0);
    expect(
      offerStep.messages.some(
        (message) =>
          message.chat_id === 555 &&
          /\p{Script=Arabic}/u.test(String(message.text)),
      ),
    ).toBe(true);

    // Replaying the accepted answer returns its durable outcome once.
    const replayStart = drfCalls.length;
    const replayResponse = await handlePrivateRequest(
      new Request("https://django.internal/private/v1/intake", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
          "Idempotency-Key": String(offerCall.idempotencyKey),
        },
        body: JSON.stringify(offerCall.body),
      }),
    );
    expect(replayResponse.status).toBe(200);
    const replayBody = (await replayResponse.json()) as IntakeResponse;
    expect(replayBody.outcome).toBe("answer_accepted");
    expect(replayBody.draft?.id).toBe(draftId);
    expect(replayBody.draft?.version).toBe(10);
    expect(replayBody.draft?.step).toBe("price_offer");
    expect(
      drfCalls
        .slice(replayStart)
        .filter((call) => call.url.endsWith("/private/v1/intake")),
    ).toHaveLength(0);

    // Another Customer cannot advance someone else's draft.
    const otherCustomerId = await verifyContact(20020, 556, OTHER_PHONE);
    expect(otherCustomerId.length).toBeGreaterThan(0);
    expect(otherCustomerId).not.toBe(customerId);
    const foreignDraft = await postPrivate(
      "intake",
      {
        update_id: 20021,
        action: "answer-intake",
        actor: { telegram_id: 556 },
        chat: { id: 556, type: "private" },
        draft_id: draftId,
        version: 10,
        field: "extra_details",
        value: "پاسخ کاربر دیگر",
      },
      "20021:answer-intake",
    );
    expect(foreignDraft.status).toBe(404);
    expect(foreignDraft.body.outcome).toBe("not_found");

    // The owning Customer cannot apply an answer against a stale version.
    const staleDraft = await postPrivate(
      "intake",
      {
        update_id: 20022,
        action: "answer-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        draft_id: draftId,
        version: 1,
        field: "university",
        value: university,
      },
      "20022:answer-intake",
    );
    expect(staleDraft.status).toBe(409);
    expect(staleDraft.body.outcome).toBe("stale_version");
  } finally {
    await database.close();
  }
}, 30_000);
