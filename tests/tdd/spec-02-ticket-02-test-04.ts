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
  answers?: Record<string, unknown>;
  offer?: PriceOfferView | null;
  quote?: QuoteView | null;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  quote?: QuoteView;
  customer?: { id?: string };
  services?: CatalogServiceView[];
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

const expectOfferPresentation = (
  messages: Record<string, unknown>[],
  expected: {
    standardTotal: number;
    standardDays: number;
    rushTotal: number;
    rushDays: number;
  },
): { standard: string; rush: string } => {
  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) {
    expect(message.chat_id).toBe(555);
  }
  const text = normalizeDigits(
    messages.map((message) => String(message.text ?? "")).join("\n"),
  );
  expect(text).toMatch(/\p{Script=Arabic}/u);
  for (const number of [
    expected.standardTotal,
    expected.standardDays,
    expected.rushTotal,
    expected.rushDays,
  ]) {
    expect(text, String(number)).toMatch(new RegExp(`\\b${number}\\b`));
  }
  expect(text).toContain("استاندارد");
  expect(text).toContain("عجله دارم");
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

test("an odd total created by a Manager price change locks a 400 + 401 Quote whose snapshot includes catalog provenance, survives later Manager edits and callbacks, and creates no Order or Installment Payment", async () => {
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
        body: parseBody(text) as IntakeResponse,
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

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 40001,
        action: "verify-contact",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        contact: { user_id: 555, phone_number: PHONE },
      },
      "40001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");
    expect(String(verifyContact.body.customer?.id ?? "").length).toBeGreaterThan(0);

    const start = await postPrivate(
      "intake",
      {
        update_id: 40002,
        action: "start-intake",
        actor: { telegram_id: 555 },
        chat: { id: 555, type: "private" },
        service: "thesis-proposal-writing",
      },
      "40002:start-intake",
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

    await answer(40003, 1, "university", { value: "دانشگاه علوم پزشکی تهران" });
    await answer(40004, 2, "degree", { value: "PhD" });
    await answer(40005, 3, "major", { value: "مهندسی هوافضا" });
    await answer(40006, 4, "title", { value: "بررسی سازه‌های هوافضایی" });
    await answer(40007, 5, "study_type", {
      value: "مقطعی (Cross-sectional)",
    });
    await answer(40008, 6, "student", { value: "سارا محمدی" });
    await answer(40009, 7, "supervisor", { value: "دکتر علی رضایی" });
    await answer(40010, 8, "advisor", { skip: true });

    // Finish intake through the Persian bot to present the initial Price Offer.
    const initialOfferStep = await postUpdate(
      messageUpdate(40011, 555, "توضیحات تکمیلی نمونه"),
    );
    const initialButtons = expectOfferPresentation(initialOfferStep.messages, {
      standardTotal: 800,
      standardDays: 7,
      rushTotal: 950,
      rushDays: 3,
    });

    const postTerms = async (
      manager: Session,
      fields: Record<string, string>,
    ) => {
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

    const manager = await signIn();
    const dashboardPrices = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: manager.cookie },
      }),
    );
    expect(dashboardPrices.status).toBe(200);

    // Change the effective PhD Base Price to 801 Stars through the Manager
    // pricing action, making the Standard total odd while Rush is 951.
    const beforeOddChange = await readProposalTerms();
    const beforeOddVersion = Number(beforeOddChange.version);
    expect(
      beforeOddChange.base_prices?.find((entry) => entry.degree === "PhD")
        ?.base_price,
    ).toBe(800);
    expect(
      await postTerms(manager, {
        service: "thesis-proposal-writing",
        degree: "PhD",
        basePrice: "801",
        standardDays: "7",
        rushDays: "3",
        rushSurcharge: "150",
        version: String(beforeOddVersion),
      }),
    ).toBe(204);
    const oddTerms = await readProposalTerms();
    expect(oddTerms.standard_days).toBe(7);
    expect(oddTerms.rush_days).toBe(3);
    expect(oddTerms.rush_surcharge).toBe(150);
    expect(
      oddTerms.base_prices?.find((entry) => entry.degree === "PhD")?.base_price,
    ).toBe(801);
    expect(
      oddTerms.base_prices?.find((entry) => entry.degree === "کارشناسی ارشد")
        ?.base_price,
    ).toBe(700);
    const lockedCatalogVersion = Number(oddTerms.version);
    expect(lockedCatalogVersion).toBeGreaterThan(beforeOddVersion);

    // Selecting the old 800-Star offer refreshes it to the current 801/951
    // terms before any Quote can lock.
    const refresh = await postUpdate(
      callbackUpdate(40020, 555, initialButtons.standard),
    );
    const refreshCalls = selectOfferCalls(refresh.drf);
    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0].status).toBe(409);
    expect(
      (JSON.parse(refreshCalls[0].responseText) as IntakeResponse).outcome,
    ).toBe("stale_offer");
    const refreshedButtons = expectOfferPresentation(refresh.messages, {
      standardTotal: 801,
      standardDays: 7,
      rushTotal: 951,
      rushDays: 3,
    });
    expect(refreshedButtons.standard).not.toBe(initialButtons.standard);

    const refreshedDraft = await readDraftFrom(handlePrivateRequest);
    expect(refreshedDraft.version).toBe(11);
    expect(refreshedDraft.step).toBe("price_offer");
    expect(refreshedDraft.quote ?? null).toBeNull();
    expect(refreshedDraft.offer).toMatchObject({
      draft_id: draftId,
      draft_version: 11,
      service: "thesis-proposal-writing",
      degree: "PhD",
      alternatives: {
        standard: { total: 801, delivery_days: 7 },
        rush: { total: 951, delivery_days: 3 },
      },
    });

    // Lock the current Standard selection: 801 splits into a rounded-down
    // 400 Deposit and a 401 remainder Final Payment, with catalog provenance.
    const lock = await postUpdate(
      callbackUpdate(40021, 555, refreshedButtons.standard),
    );
    const lockCalls = selectOfferCalls(lock.drf);
    expect(lockCalls).toHaveLength(1);
    const lockCall = lockCalls[0];
    expect(lockCall.authorization).toBe(`Bearer ${WORKLOAD_CREDENTIAL}`);
    expect(lockCall.idempotencyKey).toBe("40021:select-offer");
    expect(lockCall.body).toMatchObject({
      update_id: 40021,
      action: "select-offer",
      actor: { telegram_id: 555 },
      chat: { id: 555, type: "private" },
      draft_id: draftId,
      version: 11,
      option: "standard",
    });
    expect(lockCall.status).toBe(200);
    const lockBody = JSON.parse(lockCall.responseText) as IntakeResponse;
    expect(lockBody.outcome).toBe("quote_locked");
    const lockedQuote = lockBody.quote as QuoteView;
    expect(lockedQuote).toMatchObject({
      draft_id: draftId,
      draft_version: 11,
      service: "thesis-proposal-writing",
      degree: "PhD",
      option: "standard",
      total: 801,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 401,
      catalog_version: lockedCatalogVersion,
    });
    expect(
      Number(lockedQuote.deposit_amount) + Number(lockedQuote.final_payment_amount),
    ).toBe(lockedQuote.total);

    expect(lock.messages.length).toBeGreaterThan(0);
    const lockText = normalizeDigits(
      lock.messages.map((message) => String(message.text ?? "")).join("\n"),
    );
    expect(lockText).toMatch(/\p{Script=Arabic}/u);
    for (const number of [801, 400, 401, 7]) {
      expect(lockText, String(number)).toMatch(new RegExp(`\\b${number}\\b`));
    }

    const freshAfterLock = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const lockedDraft = await readDraftFrom(freshAfterLock);
    expect(lockedDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 11,
      service: "thesis-proposal-writing",
      degree: "PhD",
      option: "standard",
      total: 801,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 401,
      catalog_version: lockedCatalogVersion,
    });

    // Locking a Quote alone creates no Order and no Installment Payment
    // records or payment attempts.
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

    // A later Manager price and term edit must not change the locked Quote.
    const beforeLaterEdit = await readProposalTerms();
    const beforeLaterVersion = Number(beforeLaterEdit.version);
    expect(
      await postTerms(manager, {
        service: "thesis-proposal-writing",
        degree: "PhD",
        basePrice: "901",
        standardDays: "9",
        rushDays: "2",
        rushSurcharge: "200",
        version: String(beforeLaterVersion),
      }),
    ).toBe(204);
    const afterLaterEdit = await readProposalTerms();
    const laterCatalogVersion = Number(afterLaterEdit.version);
    expect(laterCatalogVersion).toBeGreaterThan(lockedCatalogVersion);
    expect(
      afterLaterEdit.base_prices?.find((entry) => entry.degree === "PhD")
        ?.base_price,
    ).toBe(901);

    const freshAfterEdit = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const afterEditDraft = await readDraftFrom(freshAfterEdit);
    expect(afterEditDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 11,
      service: "thesis-proposal-writing",
      degree: "PhD",
      option: "standard",
      total: 801,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 401,
      catalog_version: lockedCatalogVersion,
    });

    // Replaying the pre-edit selection callback after the Manager change must
    // also leave the already locked Quote intact rather than repricing it or
    // clearing it. The bot still answers in Persian.
    const afterLockCallback = await postUpdate(
      callbackUpdate(40022, 555, refreshedButtons.standard),
    );
    expect(afterLockCallback.messages.length).toBeGreaterThan(0);
    for (const message of afterLockCallback.messages) {
      expect(message.chat_id).toBe(555);
      expect(String(message.text)).toMatch(/\p{Script=Arabic}/u);
    }
    const freshAfterCallback = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const afterCallbackDraft = await readDraftFrom(freshAfterCallback);
    expect(afterCallbackDraft.quote).toMatchObject({
      draft_id: draftId,
      draft_version: 11,
      service: "thesis-proposal-writing",
      degree: "PhD",
      option: "standard",
      total: 801,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 401,
      catalog_version: lockedCatalogVersion,
    });
  } finally {
    await database.close();
  }
}, 30_000);
