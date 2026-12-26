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
const PHONE = "+989121230404";
const PHONE_DIGITS = "989121230404";
const ORIGINAL_ACTOR = 555_123_404;
const NEW_ACTOR = 555_123_405;
const DEPOSIT = 400;

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type RefundRequestRow = {
  id: string;
  status: string;
  order_id: string;
};

type RefundAttemptRow = {
  id: string;
  refund_request_id: string;
  telegram_charge_id: string;
  payer_telegram_id: number | string;
  amount: number | string;
  status: string;
  evidence: unknown;
};

type AuditRow = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: string | Date;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("an authorized Manager records a full XTR Deposit refund to the original payer after account transfer, persisting the requested refund and outgoing attempt before Telegram confirmation while requiring fresh MFA and expected version and keeping refund outcomes separate from Order state", async () => {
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
          name: "manager-refunds",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["refund-decisions"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    let refundRequestsAtCall: RefundRequestRow[] = [];
    let refundAttemptsAtCall: RefundAttemptRow[] = [];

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

        if (method === "refundStarPayment") {
          // The refund request and its outgoing attempt must already be
          // durable before the external call, and no database transaction may
          // be held while Telegram is being called.
          refundRequestsAtCall = (
            await database.query<RefundRequestRow>(
              "select id, status, order_id from refund_requests order by id",
            )
          ).rows;
          refundAttemptsAtCall = (
            await database.query<RefundAttemptRow>(
              "select id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence from refund_attempts order by id",
            )
          ).rows;
          return Response.json({ ok: true, result: true });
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
      return {
        status: response.status,
        text,
        body: parseRecordBody(text),
      };
    };

    // The original Telegram account establishes the verified Customer and
    // settles a full-XTR Deposit Order.
    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 94_001,
        action: "verify-contact",
        actor: { telegram_id: ORIGINAL_ACTOR },
        chat: { id: ORIGINAL_ACTOR, type: "private" },
        contact: { user_id: ORIGINAL_ACTOR, phone_number: PHONE },
      },
      "94001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    let nextIntakeUpdateId = 94_100;
    const postIntake = async (
      action: string,
      fields: Record<string, unknown>,
    ) => {
      const updateId = nextIntakeUpdateId++;
      return postPrivate(
        "intake",
        {
          update_id: updateId,
          action,
          actor: { telegram_id: ORIGINAL_ACTOR },
          chat: { id: ORIGINAL_ACTOR, type: "private" },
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

    const settlement = await postPrivate(
      "payments/start-settlement",
      {
        update_id: 94_200,
        action: "start-settlement",
        actor: { telegram_id: ORIGINAL_ACTOR },
        chat: { id: ORIGINAL_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "xtr",
      },
      "94200:start-settlement",
    );
    expect(settlement.status).toBe(200);
    expect(settlement.body.outcome).toBe("invoice_issued");
    expect(settlement.body.invoice?.prices?.[0]?.amount).toBe(DEPOSIT);
    const invoicePayload = String(settlement.body.invoice?.payload ?? "");
    expect(invoicePayload.length).toBeGreaterThan(0);

    const chargeId = "tg-charge-s03-t04-refund-original-0001";
    const paymentEvent = await postPrivate(
      "payments/events",
      {
        update_id: 94_201,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: ORIGINAL_ACTOR },
        chat: { id: ORIGINAL_ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: DEPOSIT,
          invoice_payload: invoicePayload,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
      "94201:successful_payment",
    );
    expect(paymentEvent.status).toBe(200);
    expect(paymentEvent.body.outcome).toBe("settled");
    const orderId = String(paymentEvent.body.order?.id ?? "");
    expect(orderId.length).toBeGreaterThan(0);
    expect(paymentEvent.body.order?.status).toBe(
      "awaiting_manager_acceptance",
    );

    // The Customer transfers access to a new Telegram account. The original
    // payer remains attached to the settled Telegram charge.
    const pending = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 94_202,
        action: "verify-contact",
        actor: { telegram_id: NEW_ACTOR },
        chat: { id: NEW_ACTOR, type: "private" },
        contact: { user_id: NEW_ACTOR, phone_number: PHONE },
      },
      "94202:verify-contact",
    );
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const approvalToken = String(pending.body.approval_token ?? "");
    expect(approvalToken.length).toBeGreaterThan(0);

    const approved = await postPrivate(
      "customer-identity/approve-transfer",
      {
        update_id: 94_203,
        action: "approve-transfer",
        actor: { telegram_id: ORIGINAL_ACTOR },
        chat: { id: ORIGINAL_ACTOR, type: "private" },
        approval_token: approvalToken,
      },
      "94203:approve-transfer",
    );
    expect(approved.status).toBe(200);
    expect(approved.body.outcome).toBe("transfer_approved");
    const activeAssociations = await database.query<{
      telegram_id: number | string;
    }>(
      "select telegram_id from customer_associations where customer_id = $1 and active = true order by telegram_id",
      [customerId],
    );
    expect(
      activeAssociations.rows.map((row) => Number(row.telegram_id)),
    ).toEqual([NEW_ACTOR]);

    const originalCharge = await database.query<{
      outcome: string;
      order_id: string;
      payer_telegram_id: number | string;
    }>(
      "select outcome, order_id, payer_telegram_id from payment_events where telegram_charge_id = $1",
      [chargeId],
    );
    expect(originalCharge.rows).toHaveLength(1);
    expect(originalCharge.rows[0]?.outcome).toBe("settled");
    expect(originalCharge.rows[0]?.order_id).toBe(orderId);
    expect(Number(originalCharge.rows[0]?.payer_telegram_id)).toBe(
      ORIGINAL_ACTOR,
    );

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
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
        cookies.find((cookie) =>
          cookie.startsWith("manager_session="),
        ) ?? "";
      const csrfCookie =
        cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
      expect(sessionCookie).not.toBe("");
      expect(csrfCookie).not.toBe("");
      return {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        csrfToken: csrfCookie.slice("manager_csrf=".length),
      };
    };

    const refundsManager = await signIn("manager-refunds");
    const pricesManager = await signIn("manager-prices");

    const postRefundDecision = (
      session: Session,
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/refund-decisions", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );

    const refundFields: Record<string, string> = {
      orderId,
      action: "refund-deposit",
      version: "1",
      reason: "Order rejected after review",
    };
    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");

    // Permission and fresh MFA are both required, and denied decisions call
    // no external refund API.
    const missingMfa = await postRefundDecision(
      refundsManager,
      refundFields,
    );
    expect(missingMfa.status).toBe(403);
    const staleMfa = await postRefundDecision(refundsManager, {
      ...refundFields,
      totp: "000000",
    });
    expect(staleMfa.status).toBe(403);
    const unauthorized = await postRefundDecision(pricesManager, {
      ...refundFields,
      totp: CURRENT_TOTP,
    });
    expect(unauthorized.status).toBe(403);
    expect(refundCalls()).toHaveLength(0);

    // A valid decision records the refund request, persists the outgoing
    // attempt before Telegram, and confirms the full XTR charge against the
    // original payer and charge ID.
    const decision = await postRefundDecision(refundsManager, {
      ...refundFields,
      totp: CURRENT_TOTP,
    });
    expect(decision.status).toBe(200);
    const decisionBody = parseRecordBody(await decision.text());
    expect(decisionBody.outcome).toBe("refund_confirmed");
    expect(decisionBody.refund_request?.status).toBe("confirmed");

    expect(refundCalls()).toHaveLength(1);
    expect(refundCalls()[0]?.url).toContain(
      `/bot${BOT_TOKEN}/refundStarPayment`,
    );
    expect(refundCalls()[0]?.body).toMatchObject({
      user_id: ORIGINAL_ACTOR,
      telegram_payment_charge_id: chargeId,
    });

    expect(refundRequestsAtCall).toHaveLength(1);
    expect(refundRequestsAtCall[0]).toMatchObject({
      status: "requested",
      order_id: orderId,
    });
    expect(refundAttemptsAtCall).toHaveLength(1);
    expect(refundAttemptsAtCall[0]?.status).toBe("pending");
    expect(refundAttemptsAtCall[0]?.telegram_charge_id).toBe(chargeId);
    expect(Number(refundAttemptsAtCall[0]?.payer_telegram_id)).toBe(
      ORIGINAL_ACTOR,
    );
    expect(Number(refundAttemptsAtCall[0]?.amount)).toBe(DEPOSIT);

    const requests = await database.query<RefundRequestRow>(
      "select id, status, order_id from refund_requests order by id",
    );
    expect(requests.rows).toHaveLength(1);
    expect(requests.rows[0]).toMatchObject({
      status: "confirmed",
      order_id: orderId,
    });
    expect(decisionBody.refund_request?.id).toBe(requests.rows[0]?.id);

    const attempts = await database.query<RefundAttemptRow>(
      "select id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence from refund_attempts order by id",
    );
    expect(attempts.rows).toHaveLength(1);
    expect(attempts.rows[0]).toMatchObject({
      refund_request_id: requests.rows[0]?.id,
      telegram_charge_id: chargeId,
      status: "confirmed",
    });
    expect(Number(attempts.rows[0]?.payer_telegram_id)).toBe(ORIGINAL_ACTOR);
    expect(Number(attempts.rows[0]?.amount)).toBe(DEPOSIT);
    expect(attempts.rows[0]?.evidence).not.toBeNull();
    expect(attempts.rows[0]?.evidence).not.toBeUndefined();
    expect(String(attempts.rows[0]?.evidence).length).toBeGreaterThan(0);

    // Confirmed refund outcome is recorded separately from Order state: the
    // Order remains awaiting acceptance with its two installments.
    const orderRow = await database.query<{ status: string }>(
      "select status from orders where id = $1",
      [orderId],
    );
    expect(orderRow.rows[0]?.status).toBe("awaiting_manager_acceptance");
    const counts = await database.query<{
      orders: number;
      installments: number;
    }>(
      "select (select count(*)::int from orders) as orders, (select count(*)::int from installment_payments) as installments",
    );
    expect(counts.rows[0]).toEqual({ orders: 1, installments: 2 });

    // The audit entry names the Manager and stays free of raw Telegram charge,
    // payer, phone, and workload credential details.
    const audits = await database.query<AuditRow>(
      "select manager, role, target, reason, created_at from audit_entries order by id",
    );
    expect(audits.rows).toHaveLength(1);
    const audit = audits.rows[0];
    expect(audit.manager).toBe("manager-refunds");
    expect(String(audit.role)).toMatch(/refund|manager/i);
    expect(String(audit.target).length).toBeGreaterThan(0);
    expect(new Date(audit.created_at).getTime()).toBe(NOW_MS);
    const auditJson = JSON.stringify(audit);
    for (const forbidden of [
      chargeId,
      String(ORIGINAL_ACTOR),
      PHONE_DIGITS,
      WORKLOAD_CREDENTIAL,
    ]) {
      expect(auditJson).not.toContain(forbidden);
    }

    // A stale expected version is rejected without another Telegram refund,
    // refund request, attempt, or audit entry.
    const staleVersion = await postRefundDecision(refundsManager, {
      ...refundFields,
      version: "999",
      reason: "Stale duplicate decision",
      totp: CURRENT_TOTP,
    });
    expect(staleVersion.status).toBe(409);
    expect(refundCalls()).toHaveLength(1);
    const requestCount = await database.query<{ count: number }>(
      "select count(*)::int as count from refund_requests",
    );
    expect(Number(requestCount.rows[0]?.count)).toBe(1);
    const attemptCount = await database.query<{ count: number }>(
      "select count(*)::int as count from refund_attempts",
    );
    expect(Number(attemptCount.rows[0]?.count)).toBe(1);
    const auditCount = await database.query<{ count: number }>(
      "select count(*)::int as count from audit_entries",
    );
    expect(Number(auditCount.rows[0]?.count)).toBe(1);
  } finally {
    await database.close();
  }
}, 30_000);
