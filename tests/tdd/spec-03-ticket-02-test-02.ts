import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const PHONE_DIGITS = "989121260602";
const PUBLIC_CHANNEL = "-1001234567890";
const NOW_MS = Date.parse("2026-01-01T09:00:00.000Z");
const ACTOR = 555;

type DraftView = {
  id: string;
  version: number;
  step: string;
  offer?: {
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: { deposit_amount?: number } | null;
};

type ResponseBody = {
  outcome?: string;
  draft?: DraftView;
  quote?: Record<string, unknown>;
  invoice?: {
    currency?: unknown;
    provider_token?: unknown;
    payload?: unknown;
    prices?: Array<{ amount?: unknown }>;
  };
  [key: string]: unknown;
};

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

const parseBody = (text: string): ResponseBody =>
  text ? (JSON.parse(text) as ResponseBody) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("native Telegram pre-checkout validates an issued XTR Deposit invoice, records and replays the query decision, rejects another query reusing the approved attempt, and creates no Order", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
    });

    const telegramCalls: TelegramCall[] = [];
    let membershipMode: "member" | "left" = "member";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);

        if (request.url.startsWith("https://django.internal/")) {
          return handlePrivateRequest(request);
        }

        const method = request.url.split("/").pop() ?? "";
        const bodyText = await request.clone().text();
        const body = (bodyText ? JSON.parse(bodyText) : {}) as Record<
          string,
          unknown
        >;
        telegramCalls.push({ method, body });

        if (method === "getChatMember") {
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                status: membershipMode === "member" ? "member" : "left",
                user: {
                  id: body.user_id,
                  is_bot: false,
                  first_name: "Customer",
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: PUBLIC_CHANNEL,
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey: string,
    ) => {
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        text,
        body: parseBody(text),
      };
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 1001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "1001:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startIntake = await postPrivate(
      "intake",
      {
        update_id: 1002,
        action: "start-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        service: "research-project-proposal-writing",
      },
      "1002:start-intake",
    );
    expect(startIntake.status).toBe(200);
    expect(startIntake.body.outcome).toBe("draft_started");
    let draft = startIntake.body.draft as DraftView;

    let nextUpdateId = 1003;
    const answer = async (
      current: DraftView,
      input: { value?: string; skip?: boolean },
    ): Promise<DraftView> => {
      const updateId = nextUpdateId++;
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: current.id,
          version: current.version,
          field: current.step,
          ...input,
        },
        `${updateId}:answer-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      return result.body.draft as DraftView;
    };

    draft = await answer(draft, { value: "دانشگاه علوم پزشکی تهران" });
    draft = await answer(draft, { value: "بررسی اثر داروی جدید بر فشار خون" });
    draft = await answer(draft, { value: "مقطعی (Cross-sectional)" });
    draft = await answer(draft, { value: "دکتر مریم کریمی" });
    draft = await answer(draft, { skip: true });
    draft = await answer(draft, { skip: true });
    draft = await answer(draft, { skip: true });
    expect(draft.step).toBe("price_offer");
    expect(draft.offer?.alternatives?.standard).toEqual({
      total: 800,
      delivery_days: 7,
    });

    const selectUpdateId = nextUpdateId++;
    const locked = await postPrivate(
      "intake",
      {
        update_id: selectUpdateId,
        action: "select-offer",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      },
      `${selectUpdateId}:select-offer`,
    );
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("quote_locked");
    expect(locked.body.quote).toMatchObject({
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const startSettlement = await postPrivate(
      "payments/start-settlement",
      {
        update_id: 2001,
        action: "start-settlement",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "xtr",
      },
      "2001:start-settlement",
    );
    expect(startSettlement.status).toBe(200);
    expect(startSettlement.body.outcome).toBe("invoice_issued");
    expect(startSettlement.body.invoice?.prices?.[0]?.amount).toBe(400);
    const payloadToken = String(startSettlement.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    const performPreCheckout = async (input: {
      updateId: number;
      queryId: string;
      payload: string;
      currency?: string;
      amount?: number;
    }) => {
      const start = telegramCalls.length;
      const startedAt = Date.now();
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify({
            update_id: input.updateId,
            pre_checkout_query: {
              id: input.queryId,
              from: { id: ACTOR, is_bot: false, first_name: "Customer" },
              currency: input.currency ?? "XTR",
              total_amount: input.amount ?? 400,
              invoice_payload: input.payload,
              chat_instance: "private-chat",
            },
          }),
        }),
      );
      const text = await response.text();
      const elapsedMs = Date.now() - startedAt;
      const calls = telegramCalls.slice(start);
      return {
        status: response.status,
        text,
        elapsedMs,
        answers: calls
          .filter((call) => call.method === "answerPreCheckoutQuery")
          .map((call) => call.body),
        membershipChecks: calls
          .filter((call) => call.method === "getChatMember")
          .map((call) => call.body),
        messages: calls
          .filter((call) => call.method === "sendMessage")
          .map((call) => call.body),
      };
    };

    const assertNoLeak = (
      result: Awaited<ReturnType<typeof performPreCheckout>>,
    ) => {
      expect(result.elapsedMs).toBeLessThan(10_000);
      expect(result.messages).toHaveLength(0);
      const exposed = JSON.stringify({
        text: result.text,
        answers: result.answers,
        messages: result.messages,
      });
      expect(exposed).not.toContain(payloadToken);
      expect(exposed).not.toContain(PHONE_DIGITS);
      expect(exposed).not.toContain(WORKLOAD_CREDENTIAL);
    };

    // A nonmember is declined even with the issued invoice payload and amount.
    membershipMode = "left";
    const nonMember = await performPreCheckout({
      updateId: 3001,
      queryId: "pcq-nonmember",
      payload: payloadToken,
    });
    expect(nonMember.status).toBe(200);
    expect(nonMember.answers).toHaveLength(1);
    expect(nonMember.answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-nonmember",
      ok: false,
    });
    expect(nonMember.membershipChecks).toHaveLength(1);
    assertNoLeak(nonMember);

    // The quote total is not the Deposit amount, so it cannot approve the charge.
    membershipMode = "member";
    const wrongAmount = await performPreCheckout({
      updateId: 3002,
      queryId: "pcq-wrong-amount",
      payload: payloadToken,
      amount: 800,
    });
    expect(wrongAmount.status).toBe(200);
    expect(wrongAmount.answers).toHaveLength(1);
    expect(wrongAmount.answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-wrong-amount",
      ok: false,
    });
    assertNoLeak(wrongAmount);

    // A member paying the exact Deposit approves the issued attempt.
    const approved = await performPreCheckout({
      updateId: 3003,
      queryId: "pcq-approved",
      payload: payloadToken,
    });
    expect(approved.status).toBe(200);
    expect(approved.answers).toHaveLength(1);
    expect(approved.answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-approved",
      ok: true,
    });
    expect(approved.membershipChecks).toHaveLength(1);
    expect(approved.membershipChecks[0]).toMatchObject({
      chat_id: PUBLIC_CHANNEL,
      user_id: ACTOR,
    });
    assertNoLeak(approved);

    // Replaying the same query returns the recorded approval even if membership
    // has since left; decision replay is keyed by the query, not recomputed.
    membershipMode = "left";
    const replayed = await performPreCheckout({
      updateId: 3004,
      queryId: "pcq-approved",
      payload: payloadToken,
    });
    expect(replayed.status).toBe(200);
    expect(replayed.answers).toHaveLength(1);
    expect(replayed.answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-approved",
      ok: true,
    });
    assertNoLeak(replayed);

    // Another query cannot reuse the already approved attempt.
    membershipMode = "member";
    const reusedAttempt = await performPreCheckout({
      updateId: 3005,
      queryId: "pcq-another-query",
      payload: payloadToken,
    });
    expect(reusedAttempt.status).toBe(200);
    expect(reusedAttempt.answers).toHaveLength(1);
    expect(reusedAttempt.answers[0]).toMatchObject({
      pre_checkout_query_id: "pcq-another-query",
      ok: false,
    });
    assertNoLeak(reusedAttempt);

    // Invoice issuance and pre-checkout approval leave the draft and Quote in
    // place and create no Order, Installment Payment, or settlement records.
    const draftRows = await database.query<{ count: number | string }>(
      "select count(*)::int as count from order_drafts where id = $1 and quote is not null",
      [draft.id],
    );
    expect(Number(draftRows.rows[0]?.count ?? 0)).toBe(1);
    const orderPaymentTables = await database.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and (table_name ilike '%order%' or table_name ilike '%installment%' or table_name ilike '%payment%')",
    );
    for (const { table_name } of orderPaymentTables.rows) {
      if (table_name === "order_drafts") {
        continue;
      }
      const rows = await database.query<{ count: number | string }>(
        `select count(*)::int as count from "${table_name.replace(/"/g, '""')}"`,
      );
      expect(Number(rows.rows[0]?.count ?? 0), table_name).toBe(0);
    }
  } finally {
    await database.close();
  }
}, 30_000);
