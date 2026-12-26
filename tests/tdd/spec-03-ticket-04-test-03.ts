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
const PHONE = "+989121230430";
const PHONE_DIGITS = "989121230430";
const ACTOR = 555_123_430;
const DEPOSIT = 400;

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type RefundMode = "fail" | "timeout" | "confirm";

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

test("a confirmed Telegram refund failure can be retried through the authorized Manager interface, while a timeout enters in-review with no automatic resend and requires an audited manual resolution before another attempt, keeping refund outcomes separate from Order state and out of raw Telegram identifiers in customer-facing status", async () => {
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
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    const refundModes: RefundMode[] = ["fail", "confirm", "timeout", "confirm"];
    const refundSnapshots: Array<{
      call: number;
      requests: RefundRequestRow[];
      attempts: RefundAttemptRow[];
    }> = [];
    let refundCallCount = 0;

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
          refundCallCount += 1;
          // The refund request and outgoing attempt must be durable before
          // the external call and its outcome is classified as failed,
          // confirmed, or in review afterwards.
          const requests = (
            await database.query<RefundRequestRow>(
              "select id, status, order_id from refund_requests order by id",
            )
          ).rows;
          const attempts = (
            await database.query<RefundAttemptRow>(
              "select id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence from refund_attempts order by id",
            )
          ).rows;
          refundSnapshots.push({
            call: refundCallCount,
            requests,
            attempts,
          });

          const mode = refundModes.shift() ?? "confirm";
          if (mode === "fail") {
            return Response.json(
              {
                ok: false,
                error_code: 400,
                description: "Bad Request: charge already refunded",
              },
              { status: 400 },
            );
          }
          if (mode === "timeout") {
            throw new Error("Telegram refund request timed out");
          }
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

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 96_001,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "96001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    let nextUpdateId = 96_100;
    const postIntake = async (
      action: string,
      fields: Record<string, unknown>,
    ) => {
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

    const createSettledDeposit = async (chargeId: string) => {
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

      const settlementUpdateId = nextUpdateId++;
      const settlement = await postPrivate(
        "payments/start-settlement",
        {
          update_id: settlementUpdateId,
          action: "start-settlement",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          funding: "xtr",
        },
        `${settlementUpdateId}:start-settlement`,
      );
      expect(settlement.status).toBe(200);
      expect(settlement.body.outcome).toBe("invoice_issued");
      expect(settlement.body.invoice?.prices?.[0]?.amount).toBe(DEPOSIT);
      const invoicePayload = String(settlement.body.invoice?.payload ?? "");
      expect(invoicePayload.length).toBeGreaterThan(0);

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
            total_amount: DEPOSIT,
            invoice_payload: invoicePayload,
            telegram_payment_charge_id: chargeId,
            provider_payment_charge_id: "",
          },
        },
        `${eventUpdateId}:successful_payment`,
      );
      expect(paymentEvent.status).toBe(200);
      expect(paymentEvent.body.outcome).toBe("settled");
      const orderId = String(paymentEvent.body.order?.id ?? "");
      expect(orderId.length).toBeGreaterThan(0);
      expect(paymentEvent.body.order?.status).toBe(
        "awaiting_manager_acceptance",
      );
      return { orderId, chargeId };
    };

    const orderA = await createSettledDeposit(
      "tg-charge-s03-t04-refund-lifecycle-a-0001",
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

    const refundsManager = await signIn("manager-refunds");

    const postRefundDecision = (fields: Record<string, string>) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/refund-decisions", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: refundsManager.cookie,
            "X-CSRF-Token": refundsManager.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );

    const readManagerRefunds = async (orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/refunds?orderId=${encodeURIComponent(orderId)}`,
          {
            method: "GET",
            headers: { Cookie: refundsManager.cookie },
          },
        ),
      );
      const text = await response.text();
      return { status: response.status, body: parseRecordBody(text) };
    };

    const readCustomerOrderStatus = async (orderId: string) => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body;
    };

    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");

    const readRefundRequests = async (orderId: string) =>
      (
        await database.query<RefundRequestRow>(
          "select id, status, order_id from refund_requests where order_id = $1 order by id",
          [orderId],
        )
      ).rows;

    const readRefundAttempts = async (refundRequestId: string) =>
      (
        await database.query<RefundAttemptRow>(
          "select id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence from refund_attempts where refund_request_id = $1 order by id",
          [refundRequestId],
        )
      ).rows;

    // A confirmed Telegram failure is recorded as failed rather than left
    // requested/pending, and the attempt retains outcome evidence.
    const failedDecision = await postRefundDecision({
      orderId: orderA.orderId,
      action: "refund-deposit",
      version: "1",
      reason: "Refund rejected Order deposit",
      totp: CURRENT_TOTP,
    });
    expect(failedDecision.status).toBe(502);

    expect(refundCallCount).toBe(1);
    expect(refundSnapshots[0]?.requests).toHaveLength(1);
    expect(refundSnapshots[0]?.requests[0]).toMatchObject({
      status: "requested",
      order_id: orderA.orderId,
    });
    expect(refundSnapshots[0]?.attempts).toHaveLength(1);
    expect(refundSnapshots[0]?.attempts[0]?.status).toBe("pending");

    const requestsAfterFailure = await readRefundRequests(orderA.orderId);
    expect(requestsAfterFailure).toHaveLength(1);
    expect(requestsAfterFailure[0]?.status).toBe("failed");
    const failedRequestId = String(requestsAfterFailure[0]?.id ?? "");
    expect(failedRequestId.length).toBeGreaterThan(0);
    const attemptsAfterFailure = await readRefundAttempts(failedRequestId);
    expect(attemptsAfterFailure).toHaveLength(1);
    expect(attemptsAfterFailure[0]?.status).toBe("failed");
    expect(attemptsAfterFailure[0]?.evidence).not.toBeNull();
    expect(attemptsAfterFailure[0]?.evidence).not.toBeUndefined();

    const managerAfterFailure = await readManagerRefunds(orderA.orderId);
    expect(managerAfterFailure.status).toBe(200);
    expect(managerAfterFailure.body.outcome).toBe("refunds_read");
    expect(managerAfterFailure.body.order).toMatchObject({
      id: orderA.orderId,
      status: "awaiting_manager_acceptance",
    });
    expect(managerAfterFailure.body.refund_requests).toHaveLength(1);
    expect(managerAfterFailure.body.refund_requests[0]).toMatchObject({
      id: failedRequestId,
      status: "failed",
    });
    expect(managerAfterFailure.body.refund_requests[0].attempts).toHaveLength(
      1,
    );
    expect(
      managerAfterFailure.body.refund_requests[0].attempts[0].status,
    ).toBe("failed");

    const customerAfterFailure = await readCustomerOrderStatus(orderA.orderId);
    expect(customerAfterFailure.order).toMatchObject({
      id: orderA.orderId,
      status: "awaiting_manager_acceptance",
    });
    expect(customerAfterFailure.refunds).toHaveLength(1);
    expect(customerAfterFailure.refunds[0]).toMatchObject({
      id: failedRequestId,
      status: "failed",
    });
    const customerFailureJson = JSON.stringify(customerAfterFailure);
    for (const forbidden of [
      orderA.chargeId,
      String(ACTOR),
      "telegram_charge_id",
      "payer_telegram_id",
      "evidence",
    ]) {
      expect(customerFailureJson).not.toContain(forbidden);
    }

    // Retrying still requires fresh MFA and adds no attempt or Telegram call
    // when denied; the authorized retry records another attempt and confirms
    // the same refund request only after Telegram succeeds.
    const retryFields: Record<string, string> = {
      orderId: orderA.orderId,
      refundRequestId: failedRequestId,
      action: "retry-refund",
      version: "2",
      reason: "Retry confirmed failed refund",
    };
    const retryWithoutMfa = await postRefundDecision({
      ...retryFields,
      totp: "000000",
    });
    expect(retryWithoutMfa.status).toBe(403);
    expect(refundCalls()).toHaveLength(1);

    const retryDecision = await postRefundDecision({
      ...retryFields,
      totp: CURRENT_TOTP,
    });
    expect(retryDecision.status).toBe(200);
    const retryBody = parseRecordBody(await retryDecision.text());
    expect(retryBody.outcome).toBe("refund_confirmed");
    expect(retryBody.refund_request).toMatchObject({
      id: failedRequestId,
      status: "confirmed",
    });
    expect(refundCalls()).toHaveLength(2);
    expect(refundCalls()[1]?.body).toMatchObject({
      user_id: ACTOR,
      telegram_payment_charge_id: orderA.chargeId,
    });
    expect(refundSnapshots[1]?.requests).toHaveLength(1);
    expect(refundSnapshots[1]?.requests[0]?.status).toBe("requested");
    expect(refundSnapshots[1]?.attempts).toHaveLength(2);
    expect(
      refundSnapshots[1]?.attempts.filter(
        (attempt) => attempt.status === "pending",
      ),
    ).toHaveLength(1);

    const managerAfterRetry = await readManagerRefunds(orderA.orderId);
    expect(managerAfterRetry.status).toBe(200);
    expect(managerAfterRetry.body.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(managerAfterRetry.body.refund_requests).toHaveLength(1);
    expect(managerAfterRetry.body.refund_requests[0]).toMatchObject({
      id: failedRequestId,
      status: "confirmed",
    });
    expect(managerAfterRetry.body.refund_requests[0].attempts).toHaveLength(2);
    expect(
      managerAfterRetry.body.refund_requests[0].attempts
        .map((attempt: { status: string }) => attempt.status)
        .sort(),
    ).toEqual(["confirmed", "failed"]);

    const customerAfterRetry = await readCustomerOrderStatus(orderA.orderId);
    expect(customerAfterRetry.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(customerAfterRetry.refunds).toHaveLength(1);
    expect(customerAfterRetry.refunds[0]).toMatchObject({
      id: failedRequestId,
      status: "confirmed",
    });

    const orderB = await createSettledDeposit(
      "tg-charge-s03-t04-refund-lifecycle-b-0001",
    );

    // A timeout is ambiguous: it enters in_review with retained evidence and
    // never triggers an automatic resend.
    const ambiguousDecision = await postRefundDecision({
      orderId: orderB.orderId,
      action: "refund-deposit",
      version: "1",
      reason: "Refund second rejected Order deposit",
      totp: CURRENT_TOTP,
    });
    expect(ambiguousDecision.status).toBe(503);
    expect(refundCalls()).toHaveLength(3);
    expect(refundSnapshots[2]?.requests).toHaveLength(2);
    expect(
      refundSnapshots[2]?.requests.find(
        (request) => request.order_id === orderB.orderId,
      )?.status,
    ).toBe("requested");
    expect(
      refundSnapshots[2]?.attempts.filter(
        (attempt) => attempt.telegram_charge_id === orderB.chargeId,
      ),
    ).toHaveLength(1);

    const requestsAfterAmbiguous = await readRefundRequests(orderB.orderId);
    expect(requestsAfterAmbiguous).toHaveLength(1);
    expect(requestsAfterAmbiguous[0]?.status).toBe("in_review");
    const inReviewRequestId = String(requestsAfterAmbiguous[0]?.id ?? "");
    expect(inReviewRequestId.length).toBeGreaterThan(0);
    const attemptsAfterAmbiguous =
      await readRefundAttempts(inReviewRequestId);
    expect(attemptsAfterAmbiguous).toHaveLength(1);
    expect(attemptsAfterAmbiguous[0]?.status).toBe("in_review");
    expect(attemptsAfterAmbiguous[0]?.evidence).not.toBeNull();
    expect(attemptsAfterAmbiguous[0]?.evidence).not.toBeUndefined();

    const managerAmbiguous = await readManagerRefunds(orderB.orderId);
    expect(managerAmbiguous.status).toBe(200);
    expect(managerAmbiguous.body.order).toMatchObject({
      id: orderB.orderId,
      status: "awaiting_manager_acceptance",
    });
    expect(managerAmbiguous.body.refund_requests).toHaveLength(1);
    expect(managerAmbiguous.body.refund_requests[0]).toMatchObject({
      id: inReviewRequestId,
      status: "in_review",
    });
    expect(managerAmbiguous.body.refund_requests[0].attempts).toHaveLength(1);
    expect(
      managerAmbiguous.body.refund_requests[0].attempts[0].status,
    ).toBe("in_review");

    const customerAmbiguous = await readCustomerOrderStatus(orderB.orderId);
    expect(customerAmbiguous.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(customerAmbiguous.refunds).toHaveLength(1);
    expect(customerAmbiguous.refunds[0]).toMatchObject({
      id: inReviewRequestId,
      status: "in_review",
    });
    const customerAmbiguousJson = JSON.stringify(customerAmbiguous);
    for (const forbidden of [
      orderB.chargeId,
      String(ACTOR),
      "telegram_charge_id",
      "payer_telegram_id",
      "evidence",
    ]) {
      expect(customerAmbiguousJson).not.toContain(forbidden);
    }
    expect(refundCalls()).toHaveLength(3);

    // A blind retry of an ambiguous refund is refused without a new attempt
    // or Telegram refund call.
    const blindRetry = await postRefundDecision({
      orderId: orderB.orderId,
      refundRequestId: inReviewRequestId,
      action: "retry-refund",
      version: "2",
      reason: "Blind retry of ambiguous refund",
      totp: CURRENT_TOTP,
    });
    expect([409, 422]).toContain(blindRetry.status);
    expect(refundCalls()).toHaveLength(3);
    expect((await readRefundRequests(orderB.orderId))[0]?.status).toBe(
      "in_review",
    );
    expect(await readRefundAttempts(inReviewRequestId)).toHaveLength(1);

    // Audited manual resolution records the failed outcome without calling
    // Telegram, then allows a further authorized attempt.
    const resolved = await postRefundDecision({
      orderId: orderB.orderId,
      refundRequestId: inReviewRequestId,
      action: "resolve-refund",
      resolution: "failed",
      version: "2",
      reason: "Telegram evidence confirms failed refund",
      totp: CURRENT_TOTP,
    });
    expect(resolved.status).toBe(200);
    const resolvedBody = parseRecordBody(await resolved.text());
    expect(resolvedBody.outcome).toBe("refund_resolved");
    expect(resolvedBody.refund_request).toMatchObject({
      id: inReviewRequestId,
      status: "failed",
    });
    expect(refundCalls()).toHaveLength(3);

    const managerAfterResolution = await readManagerRefunds(orderB.orderId);
    expect(managerAfterResolution.body.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(managerAfterResolution.body.refund_requests[0]).toMatchObject({
      id: inReviewRequestId,
      status: "failed",
    });
    expect(
      managerAfterResolution.body.refund_requests[0].attempts[0].status,
    ).toBe("failed");

    const audits = await database.query<AuditRow>(
      "select manager, role, target, reason, created_at from audit_entries order by id",
    );
    const resolutionAudit = audits.rows.find(
      (row) => row.reason === "Telegram evidence confirms failed refund",
    );
    expect(resolutionAudit).toBeDefined();
    expect(resolutionAudit?.manager).toBe("manager-refunds");
    expect(String(resolutionAudit?.role)).toMatch(/refund|manager/i);
    expect(String(resolutionAudit?.target).length).toBeGreaterThan(0);
    expect(new Date(resolutionAudit?.created_at ?? 0).getTime()).toBe(NOW_MS);
    for (const audit of audits.rows) {
      const auditJson = JSON.stringify(audit);
      for (const forbidden of [
        orderA.chargeId,
        orderB.chargeId,
        String(ACTOR),
        PHONE_DIGITS,
        WORKLOAD_CREDENTIAL,
      ]) {
        expect(auditJson).not.toContain(forbidden);
      }
    }

    const retryAfterResolution = await postRefundDecision({
      orderId: orderB.orderId,
      refundRequestId: inReviewRequestId,
      action: "retry-refund",
      version: "3",
      reason: "Retry after audited manual resolution",
      totp: CURRENT_TOTP,
    });
    expect(retryAfterResolution.status).toBe(200);
    const retryAfterResolutionBody = parseRecordBody(
      await retryAfterResolution.text(),
    );
    expect(retryAfterResolutionBody.outcome).toBe("refund_confirmed");
    expect(retryAfterResolutionBody.refund_request).toMatchObject({
      id: inReviewRequestId,
      status: "confirmed",
    });
    expect(refundCalls()).toHaveLength(4);
    expect(refundCalls()[3]?.body).toMatchObject({
      user_id: ACTOR,
      telegram_payment_charge_id: orderB.chargeId,
    });
    expect(
      refundSnapshots[3]?.requests.find(
        (request) => request.order_id === orderB.orderId,
      )?.status,
    ).toBe("requested");
    expect(
      refundSnapshots[3]?.attempts.filter(
        (attempt) => attempt.telegram_charge_id === orderB.chargeId,
      ),
    ).toHaveLength(2);

    const managerFinal = await readManagerRefunds(orderB.orderId);
    expect(managerFinal.status).toBe(200);
    expect(managerFinal.body.order?.status).toBe(
      "awaiting_manager_acceptance",
    );
    expect(managerFinal.body.refund_requests).toHaveLength(1);
    expect(managerFinal.body.refund_requests[0]).toMatchObject({
      id: inReviewRequestId,
      status: "confirmed",
    });
    expect(managerFinal.body.refund_requests[0].attempts).toHaveLength(2);
    expect(
      managerFinal.body.refund_requests[0].attempts
        .map((attempt: { status: string }) => attempt.status)
        .sort(),
    ).toEqual(["confirmed", "failed"]);

    const customerFinal = await readCustomerOrderStatus(orderB.orderId);
    expect(customerFinal.order?.status).toBe("awaiting_manager_acceptance");
    expect(customerFinal.refunds).toHaveLength(1);
    expect(customerFinal.refunds[0]).toMatchObject({
      id: inReviewRequestId,
      status: "confirmed",
    });
    const customerFinalJson = JSON.stringify(customerFinal);
    for (const forbidden of [
      orderB.chargeId,
      String(ACTOR),
      "telegram_charge_id",
      "payer_telegram_id",
      "evidence",
    ]) {
      expect(customerFinalJson).not.toContain(forbidden);
    }

    const orderRows = await database.query<{ status: string }>(
      "select status from orders order by id",
    );
    expect(orderRows.rows).toHaveLength(2);
    expect(
      orderRows.rows.every(
        (row) => row.status === "awaiting_manager_acceptance",
      ),
    ).toBe(true);
  } finally {
    await database.close();
  }
}, 30_000);
