import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const BOT_TOKEN = "test-bot-token";
const PHONE = "+989121230607";
const ACTOR = 555_123_607;
const WALLET_AMOUNT = 250;
const XTR_AMOUNT = 150;
const DEPOSIT = WALLET_AMOUNT + XTR_AMOUNT;
const CHARGE_ID = "tg-charge-s03-t06-lost-refund-0001";

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type StarTransaction = {
  id: string;
  amount: number;
  date: number;
  source?: {
    type: string;
    user: { id: number; is_bot: boolean; first_name: string };
    invoice_payload: string;
  };
  receiver: { type: string; user?: { id: number; is_bot: boolean; first_name: string } };
};

type RefundRequestView = {
  id: string;
  status: string;
  attempts: Array<{
    id: string;
    status: string;
    evidence: unknown;
  }>;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("an authorized Manager reconciles lost refund evidence from Telegram Star Transactions into the existing in-review refund outcome without a second external refund or duplicate Wallet Credit, and repeated scans stay idempotent", async () => {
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
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce", "refund-decisions"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    let starTransactions: StarTransaction[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;
        const method = new URL(url).pathname.split("/").pop() ?? "";
        const rawBody = await request.clone().text();
        let body: Record<string, unknown> = {};
        if (rawBody) {
          try {
            body = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            body = Object.fromEntries(new URLSearchParams(rawBody));
          }
        }
        telegramCalls.push({ url, method, body });

        if (method === "getStarTransactions") {
          return Response.json({
            ok: true,
            result: { transactions: starTransactions },
          });
        }

        if (method === "refundStarPayment") {
          // The refund actually reached Telegram, but the response was lost
          // to a timeout, leaving the persisted refund outcome ambiguous.
          throw new Error("Telegram refund request timed out");
        }

        return Response.json({ ok: true, result: { message_id: 1 } });
      }),
    );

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
      return { status: response.status, text, body: parseRecordBody(text) };
    };

    const readWallet = async () => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return Number(
        (wallet.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 97_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "97001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', $3, $4)",
      [
        "grant-s03-t06-lost-refund-credit",
        customerId,
        WALLET_AMOUNT,
        new Date(NOW_MS - 1_000).toISOString(),
      ],
    );
    expect(await readWallet()).toBe(WALLET_AMOUNT);

    let nextUpdateId = 97_100;
    const postIntake = async (action: string, fields: Record<string, unknown>) => {
      const updateId = nextUpdateId++;
      return postPrivate(
        "intake",
        {
          update_id: updateId,
          action,
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          ...fields,
        },
        `${updateId}:${action}`,
      );
    };

    const started = await postIntake("start-intake", {
      service: "research-project-proposal-writing",
    });
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    let draft = started.body.draft as {
      id: string;
      version: number;
      step: string;
    };

    const answer = async (input: { value?: string; skip?: boolean }) => {
      const result = await postIntake("answer-intake", {
        draft_id: draft.id,
        version: draft.version,
        field: draft.step,
        ...input,
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      draft = result.body.draft as typeof draft;
    };

    await answer({ value: "دانشگاه علوم پزشکی تهران" });
    await answer({ value: "بررسی اثر داروی جدید بر فشار خون" });
    await answer({ value: "مقطعی (Cross-sectional)" });
    await answer({ value: "دکتر مریم کریمی" });
    await answer({ skip: true });
    await answer({ skip: true });
    await answer({ skip: true });
    expect(draft.step).toBe("price_offer");

    const locked = await postIntake("select-offer", {
      draft_id: draft.id,
      version: draft.version,
      option: "standard",
    });
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("quote_locked");
    expect(locked.body.quote).toMatchObject({
      total: 800,
      deposit_amount: DEPOSIT,
      final_payment_amount: DEPOSIT,
    });

    const commitUpdateId = nextUpdateId++;
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: commitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "wallet",
        expected_split: {
          wallet_amount: WALLET_AMOUNT,
          xtr_amount: XTR_AMOUNT,
        },
      },
      `${commitUpdateId}:commit-checkout`,
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    expect(committed.body.invoice?.prices?.[0]?.amount).toBe(XTR_AMOUNT);
    const payloadToken = String(committed.body.invoice?.payload ?? "");
    expect(payloadToken.length).toBeGreaterThan(0);

    const eventUpdateId = nextUpdateId++;
    const paymentEvent = await postPrivate(
      "payments/events",
      {
        update_id: eventUpdateId,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: XTR_AMOUNT,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      `${eventUpdateId}:successful_payment`,
    );
    expect(paymentEvent.status).toBe(200);
    expect(paymentEvent.body.outcome).toBe("settled");
    const orderId = String(paymentEvent.body.order?.id ?? "");
    expect(orderId.length).toBeGreaterThan(0);
    expect(paymentEvent.body.order?.status).toBe("awaiting_manager_acceptance");
    expect(await readWallet()).toBe(0);

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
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

    const manager = await signIn("manager-commerce");

    const postRefundDecision = (fields: Record<string, string>) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/refund-decisions", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: manager.cookie,
            "X-CSRF-Token": manager.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );

    const readManagerRefunds = async () => {
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/refunds?orderId=${encodeURIComponent(orderId)}`,
          { method: "GET", headers: { Cookie: manager.cookie } },
        ),
      );
      const text = await response.text();
      return { status: response.status, body: parseRecordBody(text) };
    };

    const reconciliation = () =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/payment-reconciliation", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: manager.cookie,
            "X-CSRF-Token": manager.csrfToken,
          },
          body: new URLSearchParams(),
        }),
      );

    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");
    const starTransactionCalls = () =>
      telegramCalls.filter((call) => call.method === "getStarTransactions");

    // The settled Wallet portion is refunded once through the normal Manager
    // action; this credits the Customer's Wallet back to its original 250.
    const walletRefund = await postRefundDecision({
      orderId,
      action: "refund-wallet",
      amount: String(WALLET_AMOUNT),
      version: "1",
      reason: "Refund Wallet portion of rejected Deposit",
      totp: CURRENT_TOTP,
    });
    expect(walletRefund.status).toBe(200);
    expect(parseRecordBody(await walletRefund.text()).outcome).toBe(
      "refund_confirmed",
    );
    expect(await readWallet()).toBe(WALLET_AMOUNT);
    expect(refundCalls()).toHaveLength(0);

    // The Manager requests the original XTR refund. Telegram processes it,
    // but the response times out, so the request enters review without proof
    // that the refund succeeded or failed.
    const xtrRefund = await postRefundDecision({
      orderId,
      action: "refund-deposit",
      version: "2",
      reason: "Refund original XTR charge",
      totp: CURRENT_TOTP,
    });
    expect(xtrRefund.status).toBe(503);
    expect(refundCalls()).toHaveLength(1);

    const managerAwaitingEvidence = await readManagerRefunds();
    expect(managerAwaitingEvidence.status).toBe(200);
    expect(managerAwaitingEvidence.body.outcome).toBe("refunds_read");
    const requestsBefore = managerAwaitingEvidence.body
      .refund_requests as RefundRequestView[];
    expect(requestsBefore).toHaveLength(2);
    const inReview = requestsBefore.find(
      (request) => request.attempts.length > 0,
    );
    expect(inReview).toBeDefined();
    expect(inReview?.status).toBe("in_review");
    expect(inReview?.attempts).toHaveLength(1);
    expect(inReview?.attempts[0]?.status).toBe("in_review");
    expect(inReview?.attempts[0]?.evidence).not.toBeNull();
    expect(inReview?.attempts[0]?.evidence).not.toBeUndefined();
    const refundRequestId = String(inReview?.id ?? "");
    expect(refundRequestId.length).toBeGreaterThan(0);
    expect(await readWallet()).toBe(WALLET_AMOUNT);

    // Telegram Star Transactions now shows both the original incoming charge
    // and the matching outgoing refund with the same transaction/charge ID,
    // amount, and original payer.
    const transactionDate = Math.floor(NOW_MS / 1000);
    starTransactions = [
      {
        id: CHARGE_ID,
        amount: XTR_AMOUNT,
        date: transactionDate - 10,
        source: {
          type: "user",
          user: { id: ACTOR, is_bot: false, first_name: "Customer" },
          invoice_payload: payloadToken,
        },
        receiver: { type: "bot" },
      },
      {
        id: CHARGE_ID,
        amount: XTR_AMOUNT,
        date: transactionDate,
        receiver: {
          type: "user",
          user: { id: ACTOR, is_bot: false, first_name: "Customer" },
        },
      },
    ];

    const reconciled = await reconciliation();
    expect(reconciled.status).toBe(200);
    expect(parseRecordBody(await reconciled.text()).outcome).toBe(
      "reconciliation_completed",
    );
    expect(starTransactionCalls()).toHaveLength(1);
    expect(starTransactionCalls()[0]?.url).toContain(
      `/bot${BOT_TOKEN}/getStarTransactions`,
    );

    // Matched refund evidence confirms the existing refund outcome. It never
    // sends another external refund or grants a second Wallet Credit.
    expect(refundCalls()).toHaveLength(1);
    expect(await readWallet()).toBe(WALLET_AMOUNT);

    const managerAfterEvidence = await readManagerRefunds();
    expect(managerAfterEvidence.status).toBe(200);
    const requestsAfter = managerAfterEvidence.body
      .refund_requests as RefundRequestView[];
    expect(requestsAfter).toHaveLength(2);
    const confirmed = requestsAfter.find(
      (request) => request.id === refundRequestId,
    );
    expect(confirmed?.status).toBe("confirmed");
    expect(confirmed?.attempts).toHaveLength(1);
    expect(confirmed?.attempts[0]?.status).toBe("confirmed");
    expect(confirmed?.attempts[0]?.evidence).not.toBeNull();
    expect(confirmed?.attempts[0]?.evidence).not.toBeUndefined();

    const customerStatus = await postPrivate("orders/status", {
      action: "read-order-status",
      actor: { telegram_id: ACTOR },
      chat: { id: ACTOR, type: "private" },
      order_id: orderId,
    });
    expect(customerStatus.status).toBe(200);
    expect(customerStatus.body.outcome).toBe("order_status_read");
    expect(customerStatus.body.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(
      (
        customerStatus.body.refunds as Array<{
          id: string;
          status: string;
        }>
      ).find((refund) => refund.id === refundRequestId)?.status,
    ).toBe("confirmed");
    for (const forbidden of [
      CHARGE_ID,
      String(ACTOR),
      "telegram_charge_id",
      "payer_telegram_id",
      "evidence",
    ]) {
      expect(customerStatus.text).not.toContain(forbidden);
    }

    // Repeating the scan and replaying the refund does not call Telegram
    // again, revert or duplicate the outcome, or add Wallet Credit.
    const rescanned = await reconciliation();
    expect(rescanned.status).toBe(200);
    expect(parseRecordBody(await rescanned.text()).outcome).toBe(
      "reconciliation_completed",
    );
    expect(starTransactionCalls()).toHaveLength(2);
    expect(refundCalls()).toHaveLength(1);
    expect(await readWallet()).toBe(WALLET_AMOUNT);

    const lateRefundUpdateId = nextUpdateId++;
    const lateRefund = await postPrivate(
      "payments/events",
      {
        update_id: lateRefundUpdateId,
        action: "ingest-payment-event",
        kind: "refunded_payment",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: XTR_AMOUNT,
          invoice_payload: payloadToken,
          telegram_payment_charge_id: CHARGE_ID,
          provider_payment_charge_id: "",
        },
      },
      `${lateRefundUpdateId}:refunded_payment`,
    );
    expect(lateRefund.status).toBe(200);
    expect(refundCalls()).toHaveLength(1);
    expect(await readWallet()).toBe(WALLET_AMOUNT);

    const managerFinal = await readManagerRefunds();
    const finalRequests = managerFinal.body
      .refund_requests as RefundRequestView[];
    expect(finalRequests).toHaveLength(2);
    expect(
      finalRequests.find((request) => request.id === refundRequestId)?.status,
    ).toBe("confirmed");
    expect(
      finalRequests.find((request) => request.id === refundRequestId)?.attempts,
    ).toHaveLength(1);
  } finally {
    await database.close();
  }
}, 30_000);
