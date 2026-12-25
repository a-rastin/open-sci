import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;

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

type OfferAlternative = {
  total?: number;
  delivery_days?: number;
};

type PriceOfferView = {
  draft_id?: string;
  draft_version?: number;
  service?: string;
  degree?: string;
  alternatives?: {
    standard?: OfferAlternative;
    rush?: OfferAlternative;
  };
};

type QuoteView = {
  id?: string;
  draft_id?: string;
  draft_version?: number;
  service?: string;
  degree?: string;
  option?: string;
  total?: number;
  delivery_days?: number;
  deposit_amount?: number;
  final_payment_amount?: number;
  catalog_version?: number;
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
  offer?: PriceOfferView | null;
  quote?: QuoteView | null;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  quote?: QuoteView;
  customer?: { id?: string };
};

type CatalogServiceView = {
  service?: string;
  standard_days?: number;
  rush_days?: number;
  rush_surcharge?: number;
  version?: number;
  base_prices?: Array<{ degree?: string; base_price?: number }>;
};

type InlineButton = {
  text?: string;
  callback_data?: string;
};

type Session = { cookie: string; csrfToken: string };

type OfferButtons = {
  standard: string;
  rush: string;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const normalizeDigits = (text: string): string =>
  text
    .replace(/[۰-۹]/g, (digit) =>
      String(digit.charCodeAt(0) - 0x06f0),
    )
    .replace(/[٠-٩]/g, (digit) =>
      String(digit.charCodeAt(0) - 0x0660),
    )
    .replace(/[,٬،]/g, "");

const inlineButtons = (reply: Record<string, unknown>): InlineButton[] => {
  const markup = reply.reply_markup as
    | { inline_keyboard?: InlineButton[][] }
    | undefined;
  return markup?.inline_keyboard?.flat() ?? [];
};

const expectOfferPresentation = (
  messages: Record<string, unknown>[],
  expected: {
    standardTotal: number;
    standardDays: number;
    rushTotal: number;
    rushDays: number;
  },
): OfferButtons => {
  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) {
    expect(message.chat_id).toBe(555);
  }
  const text = normalizeDigits(
    messages.map((message) => String(message.text ?? "")).join("\n"),
  );
  expect(text).toMatch(/\p{Script=Arabic}/u);

  const labels = ["استاندارد", "عجله دارم"] as const;
  const positions = labels
    .map((label) => ({ label, index: text.indexOf(label) }))
    .sort((left, right) => left.index - right.index);
  for (const position of positions) {
    expect(position.index, position.label).toBeGreaterThanOrEqual(0);
  }
  for (let index = 0; index < positions.length; index += 1) {
    const current = positions[index];
    const next = positions[index + 1];
    const section = text.slice(
      current.index,
      next ? next.index : text.length,
    );
    const numbers =
      current.label === "استاندارد"
        ? [expected.standardTotal, expected.standardDays]
        : [expected.rushTotal, expected.rushDays];
    for (const number of numbers) {
      expect(section, `${current.label} ${number}`).toMatch(
        new RegExp(`\\b${number}\\b`),
      );
    }
  }
  expect(text).toContain("روز");

  const buttons = messages.flatMap((message) => inlineButtons(message));
  const standard = buttons.find((button) =>
    String(button.text ?? "").includes("استاندارد"),
  );
  const rush = buttons.find((button) =>
    String(button.text ?? "").includes("عجله دارم"),
  );
  expect(standard?.callback_data, "standard offer button").toBeTruthy();
  expect(rush?.callback_data, "rush offer button").toBeTruthy();
  expect(standard?.callback_data).not.toBe(rush?.callback_data);
  return {
    standard: String(standard?.callback_data),
    rush: String(rush?.callback_data),
  };
};

test("thesis proposal writing stores and presents both Price Offer alternatives, refreshes them after any Manager term change, rejects an old selection callback, and locks only a current selection", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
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

    const callPrivate = async (
      handler: (request: Request) => Promise<Response>,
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
      const response = await handler(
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
          services?: CatalogServiceView[];
        },
      };
    };

    const postPrivate = (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ) => callPrivate(handlePrivateRequest, path, body, idempotencyKey);

    const readDraftFrom = async (
      handler: (request: Request) => Promise<Response>,
    ): Promise<DraftView> => {
      const result = await callPrivate(handler, "intake/read", {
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

    const selectOfferCalls = (calls: DrfCall[]) =>
      calls.filter(
        (call) =>
          call.url === "https://django.internal/private/v1/intake" &&
          call.body.action === "select-offer",
      );

    const expectOffer = (
      draft: DraftView,
      expected: {
        version: number;
        standardTotal: number;
        standardDays: number;
        rushTotal: number;
        rushDays: number;
      },
    ) => {
      expect(draft.version).toBe(expected.version);
      expect(draft.step).toBe("price_offer");
      expect(draft.quote ?? null).toBeNull();
      expect(draft.offer, "stored Price Offer").toBeDefined();
      const offer = draft.offer as PriceOfferView;
      expect(offer.draft_id).toBe(draftId);
      expect(offer.draft_version).toBe(expected.version);
      expect(offer.service).toBe("thesis-proposal-writing");
      expect(offer.alternatives?.standard).toMatchObject({
        total: expected.standardTotal,
        delivery_days: expected.standardDays,
      });
      expect(offer.alternatives?.rush).toMatchObject({
        total: expected.rushTotal,
        delivery_days: expected.rushDays,
      });
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 30001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "30001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");
    expect(String(verifyContact.body.customer?.id ?? "").length).toBeGreaterThan(0);

    const start = await postPrivate(
      "intake",
      {
        update_id: 30002,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-proposal-writing",
      },
      "30002:start-intake",
    );
    expect(start.status).toBe(200);
    expect(start.body.outcome).toBe("draft_started");
    const draftId = String(start.body.draft?.id ?? "");
    expect(draftId.length).toBeGreaterThan(0);

    const answer = async (
      updateId: number,
      version: number,
      field: string,
      payload: { value: string } | { skip: true },
    ) => {
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: 555 },
          chat: { id: 555, type: "private" },
          draft_id: draftId,
          version,
          field,
          ...payload,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status, field).toBe(200);
      expect(result.body.outcome, field).toBe("answer_accepted");
    };

    // Reach the final intake prompt directly through private DRF; the intake
    // assertions already belong to the previous test.
    await answer(30003, 1, "university", { value: "دانشگاه علوم پزشکی تهران" });
    await answer(30004, 2, "degree", { value: "PhD" });
    await answer(30005, 3, "major", { value: "مهندسی هوافضا" });
    await answer(30006, 4, "title", { value: "بررسی سازه‌های هوافضایی" });
    await answer(30007, 5, "study_type", { value: "مقطعی (Cross-sectional)" });
    await answer(30008, 6, "student", { value: "سارا محمدی" });
    await answer(30009, 7, "supervisor", { value: "دکتر علی رضایی" });
    await answer(30010, 8, "advisor", { skip: true });

    // The final Persian message advances to price_offer; the bot must present
    // and the draft must store Standard and Rush totals and delivery days.
    const offerStep = await postUpdate(
      messageUpdate(30011, 555, "توضیحات اضافی نمونه"),
    );
    const initialButtons = expectOfferPresentation(offerStep.messages, {
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 950,
      rushDays: 3,
    });

    const initialDraft = await readDraftFrom(handlePrivateRequest);
    expectOffer(initialDraft, {
      version: 10,
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 950,
      rushDays: 3,
    });

    // A fresh handler over the same PGlite database still reads the stored
    // offer against the same draft/version.
    const freshBeforeChanges = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const persistedOffer = await readDraftFrom(freshBeforeChanges);
    expectOffer(persistedOffer, {
      version: 10,
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 950,
      rushDays: 3,
    });

    const signIn = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-prices",
            password: PASSWORD,
            totp: CURRENT_TOTP,
          }),
        }),
      );
      expect(response.status).toBe(204);
      const cookies = response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0]);
      const sessionCookie =
        cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
      const csrfCookie =
        cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
      expect(sessionCookie).not.toBe("");
      expect(csrfCookie).not.toBe("");
      return {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        csrfToken: csrfCookie.slice("manager_csrf=".length),
      };
    };

    const manager = await signIn();
    const dashboardPrices = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: manager.cookie },
      }),
    );
    expect(dashboardPrices.status).toBe(200);

    const postTerms = async (fields: Record<string, string>) => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/prices", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: manager.cookie,
            "X-CSRF-Token": manager.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );
      return response.status;
    };

    const readProposalTerms = async (): Promise<CatalogServiceView> => {
      const result = await postPrivate("catalog/prices", {
        action: "read-prices",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("prices_read");
      const entry = result.body.services?.find(
        (service) => service.service === "thesis-proposal-writing",
      );
      expect(entry).toBeDefined();
      return entry as CatalogServiceView;
    };

    // Change only the unselected Rush alternative's total: Standard stays
    // 800 / 7 days while Rush becomes 1,000 / 3 days.
    const beforeFirstChange = await readProposalTerms();
    const firstVersion = Number(beforeFirstChange.version);
    expect(
      await postTerms({
        service: "thesis-proposal-writing",
        standardDays: "7",
        rushDays: "3",
        rushSurcharge: "200",
        version: String(firstVersion),
      }),
    ).toBe(204);
    const afterFirstChange = await readProposalTerms();
    expect(afterFirstChange.standard_days).toBe(7);
    expect(afterFirstChange.rush_days).toBe(3);
    expect(afterFirstChange.rush_surcharge).toBe(200);
    expect(Number(afterFirstChange.version)).toBeGreaterThan(firstVersion);

    // Selecting the old Standard offer now compares both alternatives, finds
    // the changed Rush total, stores and redisplays a fresh offer, and locks
    // no Quote.
    const firstStale = await postUpdate(
      callbackUpdate(30200, 555, initialButtons.standard),
    );
    const firstStaleCalls = selectOfferCalls(firstStale.drf);
    expect(firstStaleCalls).toHaveLength(1);
    const firstStaleCall = firstStaleCalls[0];
    expect(firstStaleCall.method).toBe("POST");
    expect(firstStaleCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(firstStaleCall.idempotencyKey).toBe("30200:select-offer");
    expect(firstStaleCall.body).toMatchObject({
      update_id: 30200,
      action: "select-offer",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      draft_id: draftId,
      version: 10,
      option: "standard",
    });
    expect(firstStaleCall.status).toBe(409);
    expect(
      (JSON.parse(firstStaleCall.responseText) as IntakeResponse).outcome,
    ).toBe("stale_offer");

    const refreshedOnceButtons = expectOfferPresentation(firstStale.messages, {
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 1000,
      rushDays: 3,
    });
    expect(refreshedOnceButtons.standard).not.toBe(initialButtons.standard);
    expect(refreshedOnceButtons.rush).not.toBe(initialButtons.rush);

    const refreshedOnceDraft = await readDraftFrom(handlePrivateRequest);
    expectOffer(refreshedOnceDraft, {
      version: 11,
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 1000,
      rushDays: 3,
    });

    // The old callback from the first offer cannot select the refreshed offer.
    const oldCallbackUpdate = await postUpdate(
      callbackUpdate(30201, 555, initialButtons.standard),
    );
    for (const call of selectOfferCalls(oldCallbackUpdate.drf)) {
      expect(call.status).not.toBe(200);
    }
    expect(oldCallbackUpdate.messages.length).toBeGreaterThan(0);
    for (const message of oldCallbackUpdate.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    const afterOldCallback = await readDraftFrom(handlePrivateRequest);
    expectOffer(afterOldCallback, {
      version: 11,
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 1000,
      rushDays: 3,
    });

    // The stale draft version also cannot select the refreshed offer through
    // private DRF.
    const directOldSelection = await postPrivate(
      "intake",
      {
        update_id: 30900,
        action: "select-offer",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        draft_id: draftId,
        version: 10,
        option: "standard",
      },
      "30900:select-offer",
    );
    expect(directOldSelection.status).toBe(409);
    expect(directOldSelection.body.outcome).toBe("stale_version");

    // Change only a delivery duration: totals and Standard days stay 800 / 7
    // and 1,000, while Rush becomes 2 days.
    const secondVersion = Number(afterFirstChange.version);
    expect(
      await postTerms({
        service: "thesis-proposal-writing",
        standardDays: "7",
        rushDays: "2",
        rushSurcharge: "200",
        version: String(secondVersion),
      }),
    ).toBe(204);
    const afterSecondChange = await readProposalTerms();
    expect(afterSecondChange.standard_days).toBe(7);
    expect(afterSecondChange.rush_days).toBe(2);
    expect(afterSecondChange.rush_surcharge).toBe(200);
    expect(Number(afterSecondChange.version)).toBeGreaterThan(secondVersion);

    // Selecting the once-refreshed Standard offer also detects the changed
    // duration of the unselected Rush alternative and refreshes again.
    const secondStale = await postUpdate(
      callbackUpdate(30210, 555, refreshedOnceButtons.standard),
    );
    const secondStaleCalls = selectOfferCalls(secondStale.drf);
    expect(secondStaleCalls).toHaveLength(1);
    const secondStaleCall = secondStaleCalls[0];
    expect(secondStaleCall.idempotencyKey).toBe("30210:select-offer");
    expect(secondStaleCall.body).toMatchObject({
      update_id: 30210,
      action: "select-offer",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      draft_id: draftId,
      version: 11,
      option: "standard",
    });
    expect(secondStaleCall.status).toBe(409);
    expect(
      (JSON.parse(secondStaleCall.responseText) as IntakeResponse).outcome,
    ).toBe("stale_offer");

    const refreshedTwiceButtons = expectOfferPresentation(secondStale.messages, {
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 1000,
      rushDays: 2,
    });
    expect(refreshedTwiceButtons.standard).not.toBe(refreshedOnceButtons.standard);
    expect(refreshedTwiceButtons.rush).not.toBe(refreshedOnceButtons.rush);

    const refreshedTwiceDraft = await readDraftFrom(handlePrivateRequest);
    expectOffer(refreshedTwiceDraft, {
      version: 12,
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 1000,
      rushDays: 2,
    });

    // A current selection locks the Rush Quote with its total, delivery days,
    // split installments, and catalog provenance.
    const finalSelection = await postUpdate(
      callbackUpdate(30220, 555, refreshedTwiceButtons.rush),
    );
    const finalSelectCalls = selectOfferCalls(finalSelection.drf);
    expect(finalSelectCalls).toHaveLength(1);
    const finalSelectCall = finalSelectCalls[0];
    expect(finalSelectCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(finalSelectCall.idempotencyKey).toBe("30220:select-offer");
    expect(finalSelectCall.body).toMatchObject({
      update_id: 30220,
      action: "select-offer",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      draft_id: draftId,
      version: 12,
      option: "rush",
    });
    expect(finalSelectCall.status).toBe(200);
    const finalBody = JSON.parse(finalSelectCall.responseText) as IntakeResponse;
    expect(finalBody.outcome).toBe("quote_locked");
    expect(finalBody.quote, "locked Quote").toBeDefined();
    const quote = finalBody.quote as QuoteView;
    expect(quote.draft_id).toBe(draftId);
    expect(quote.draft_version).toBe(12);
    expect(quote.service).toBe("thesis-proposal-writing");
    expect(quote.option).toBe("rush");
    expect(quote.total).toBe(1000);
    expect(quote.delivery_days).toBe(2);
    expect(quote.deposit_amount).toBe(500);
    expect(quote.final_payment_amount).toBe(500);
    const finalTerms = await readProposalTerms();
    expect(quote.catalog_version).toBe(Number(finalTerms.version));

    expect(finalSelection.messages.length).toBeGreaterThan(0);
    for (const message of finalSelection.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }

    const freshAfterLock = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const lockedDraft = await readDraftFrom(freshAfterLock);
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 12,
      service: "thesis-proposal-writing",
      option: "rush",
      total: 1000,
      delivery_days: 2,
      deposit_amount: 500,
      final_payment_amount: 500,
      catalog_version: Number(finalTerms.version),
    });
  } finally {
    await database.close();
  }
}, 30_000);
