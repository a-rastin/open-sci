import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-02T09:00:00.000Z");
const REJECT_MS = Date.parse("2026-03-02T09:01:00.000Z");
const BOT_TOKEN = "test-bot-token";
const CUSTOMER_ACTOR = 557_417_001;
const CUSTOMER_PHONE = "+989121241701";
const DEPOSIT = 400;

type DrfResponse = {
  status: number;
  body: Record<string, any>;
};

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

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

const decodeBase32 = (input: string): Buffer => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/=+$/, "")) {
    const index = alphabet.indexOf(char);
    if (index === -1) {
      continue;
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
};

const totpAt = (secret: string, timeMs: number): string => {
  const counter = Math.floor(timeMs / 1000 / 30);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Manager rejects an awaiting Order only with refund permission, fresh MFA and expected version, records the decision and durably requests a full Deposit XTR refund to the original payer, while Customer history keeps the rejected Order with a distinct refund outcome and replay cannot refund twice", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);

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
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    const telegramCalls: TelegramCall[] = [];
    let requestsAtRefundCall: RefundRequestRow[] = [];
    let attemptsAtRefundCall: RefundAttemptRow[] = [];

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
          requestsAtRefundCall = (
            await database.query<RefundRequestRow>(
              "select id, status, order_id from refund_requests order by id",
            )
          ).rows;
          attemptsAtRefundCall = (
            await database.query<RefundAttemptRow>(
              "select id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence from refund_attempts order by id",
            )
          ).rows;
          return Response.json({ ok: true, result: true });
        }

        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ): Promise<DrfResponse> => {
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
      return { status: response.status, body: parseBody(text) };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 570_000,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "570000:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");

    let nextUpdateId = 570_100;

    const createSettledXtrDeposit = async (chargeId: string) => {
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
            actor: { telegram_id: CUSTOMER_ACTOR },
            chat: { id: CUSTOMER_ACTOR, type: "private" },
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

      const settlementUpdateId = nextUpdateId++;
      const settlement = await postPrivate(
        "payments/start-settlement",
        {
          update_id: settlementUpdateId,
          action: "start-settlement",
          actor: { telegram_id: CUSTOMER_ACTOR },
          chat: { id: CUSTOMER_ACTOR, type: "private" },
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
          actor: { telegram_id: CUSTOMER_ACTOR },
          chat: { id: CUSTOMER_ACTOR, type: "private" },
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
      return orderId;
    };

    const orderId = await createSettledXtrDeposit(
      "tg-charge-s04-t03-reject-xtr-0001",
    );
    const acceptedOrderId = await createSettledXtrDeposit(
      "tg-charge-s04-t03-reject-xtr-0002",
    );

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, currentTime),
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
    const pricesManager = await signIn("manager-prices");
    const fulfilmentManager = await signIn("manager-fulfilment");

    const postAccept = (session: Session, id: string, version: number) =>
      handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${id}/accept`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams({ version: String(version) }),
        }),
      );

    const postReject = (
      session: Session | null,
      id: string,
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${id}/reject`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            ...(session
              ? {
                  Cookie: session.cookie,
                  "X-CSRF-Token": session.csrfToken,
                }
              : {}),
          },
          body: new URLSearchParams(fields),
        }),
      );

    const readCustomerOrderDetail = async (id: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: id,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readCustomerOrderStatus = async (id: string) => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: id,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body;
    };

    const refundCalls = () =>
      telegramCalls.filter((call) => call.method === "refundStarPayment");

    const beforeRejection = await readCustomerOrderDetail(orderId);
    expect(beforeRejection.status).toBe("awaiting_manager_acceptance");
    expect(beforeRejection.version).toBe(1);

    // Rejection requires the refund permission, fresh MFA, and the current
    // expected Order version; denied attempts change nothing and call no
    // external refund API.
    const unauthorizedReject = await postReject(pricesManager, orderId, {
      version: "1",
      reason: "Order rejected after review",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(unauthorizedReject.status).toBe(403);

    const missingMfaReject = await postReject(refundsManager, orderId, {
      version: "1",
      reason: "Order rejected after review",
    });
    expect(missingMfaReject.status).toBe(403);

    const staleMfaReject = await postReject(refundsManager, orderId, {
      version: "1",
      reason: "Order rejected after review",
      totp: totpAt(TOTP_SECRET, currentTime - 60_000),
    });
    expect(staleMfaReject.status).toBe(403);

    const staleVersionReject = await postReject(refundsManager, orderId, {
      version: "2",
      reason: "Order rejected with stale version",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(staleVersionReject.status).toBe(409);

    expect(refundCalls()).toHaveLength(0);
    const afterDeniedReject = await readCustomerOrderDetail(orderId);
    expect(afterDeniedReject.status).toBe("awaiting_manager_acceptance");
    expect(afterDeniedReject.version).toBe(1);

    // An accepted Order is no longer awaiting acceptance and cannot be
    // rejected even with the right permission, fresh MFA, and current version.
    const accepted = await postAccept(fulfilmentManager, acceptedOrderId, 1);
    expect([200, 204]).toContain(accepted.status);
    const acceptedDetail = await readCustomerOrderDetail(acceptedOrderId);
    expect(acceptedDetail.status).toBe("in_progress");
    expect(acceptedDetail.version).toBe(2);

    const rejectAccepted = await postReject(refundsManager, acceptedOrderId, {
      version: "2",
      reason: "Reject an already accepted Order",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(rejectAccepted.status).toBe(409);
    expect(refundCalls()).toHaveLength(0);
    const acceptedAfterRejectAttempt = await readCustomerOrderDetail(
      acceptedOrderId,
    );
    expect(acceptedAfterRejectAttempt.status).toBe("in_progress");
    expect(acceptedAfterRejectAttempt.version).toBe(2);

    // With fresh MFA at the decision clock and the expected version, rejection
    // records the decision and durably requests a full Deposit XTR refund to
    // the original payer before calling Telegram.
    currentTime = REJECT_MS;
    const rejected = await postReject(refundsManager, orderId, {
      version: "1",
      reason: "Order rejected after review",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect([200, 204]).toContain(rejected.status);

    expect(refundCalls()).toHaveLength(1);
    expect(refundCalls()[0]?.url).toContain(
      `/bot${BOT_TOKEN}/refundStarPayment`,
    );
    expect(refundCalls()[0]?.body).toMatchObject({
      user_id: CUSTOMER_ACTOR,
      telegram_payment_charge_id: "tg-charge-s04-t03-reject-xtr-0001",
    });

    expect(requestsAtRefundCall).toHaveLength(1);
    expect(requestsAtRefundCall[0]).toMatchObject({
      status: "requested",
      order_id: orderId,
    });
    expect(attemptsAtRefundCall).toHaveLength(1);
    expect(attemptsAtRefundCall[0]?.status).toBe("pending");
    expect(attemptsAtRefundCall[0]?.telegram_charge_id).toBe(
      "tg-charge-s04-t03-reject-xtr-0001",
    );
    expect(Number(attemptsAtRefundCall[0]?.payer_telegram_id)).toBe(
      CUSTOMER_ACTOR,
    );
    expect(Number(attemptsAtRefundCall[0]?.amount)).toBe(DEPOSIT);

    const refundRequests = (
      await database.query<RefundRequestRow>(
        "select id, status, order_id from refund_requests where order_id = $1 order by id",
        [orderId],
      )
    ).rows;
    expect(refundRequests).toHaveLength(1);
    expect(refundRequests[0]?.status).toBe("confirmed");

    const refundAttempts = (
      await database.query<RefundAttemptRow>(
        "select id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status, evidence from refund_attempts where refund_request_id = $1 order by id",
        [refundRequests[0]!.id],
      )
    ).rows;
    expect(refundAttempts).toHaveLength(1);
    expect(refundAttempts[0]?.status).toBe("confirmed");
    expect(refundAttempts[0]?.evidence).not.toBeNull();
    expect(refundAttempts[0]?.evidence).not.toBeUndefined();
    expect(Number(refundAttempts[0]?.amount)).toBe(DEPOSIT);

    const auditRows = (
      await database.query<{ manager: string; role: string; target: string; reason: string }>(
        "select manager, role, target, reason from audit_entries where target = $1 order by id",
        [orderId],
      )
    ).rows;
    expect(
      auditRows.some(
        (row) =>
          row.manager === "manager-refunds" &&
          /reject/i.test(String(row.reason)),
      ),
    ).toBe(true);
    for (const row of auditRows) {
      const text = JSON.stringify(row);
      expect(text).not.toContain("tg-charge-s04-t03-reject-xtr-0001");
      expect(text).not.toContain(String(CUSTOMER_ACTOR));
      expect(text).not.toContain(WORKLOAD_CREDENTIAL);
    }

    // The rejected Order stays in Customer history with its Order state and
    // refund outcome reported separately.
    const detailAfterRejection = await readCustomerOrderDetail(orderId);
    expect(detailAfterRejection.status).toBe("rejected");
    expect(detailAfterRejection.version).toBe(2);

    const historyResponse = await postPrivate("orders/history", {
      action: "read-order-history",
      actor: { telegram_id: CUSTOMER_ACTOR },
      chat: { id: CUSTOMER_ACTOR, type: "private" },
    });
    expect(historyResponse.status).toBe(200);
    expect(historyResponse.body.outcome).toBe("order_history_read");
    const historyOrders = Array.isArray(historyResponse.body.orders)
      ? (historyResponse.body.orders as Array<Record<string, any>>)
      : [];
    const historyOrder = historyOrders.find((order) => order.id === orderId);
    expect(historyOrder?.status).toBe("rejected");

    const statusAfterRejection = await readCustomerOrderStatus(orderId);
    expect(statusAfterRejection.order).toMatchObject({
      id: orderId,
      status: "rejected",
    });
    expect(statusAfterRejection.refunds).toHaveLength(1);
    expect(statusAfterRejection.refunds[0]).toMatchObject({
      id: refundRequests[0]?.id,
      status: "confirmed",
    });

    // Replaying the rejection, with either its stale version or the current
    // version, cannot reject again, issue another Telegram refund, or create
    // another durable refund request or attempt.
    const replayStale = await postReject(refundsManager, orderId, {
      version: "1",
      reason: "Replay rejected Order decision",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(replayStale.status).toBe(409);
    const replayCurrent = await postReject(refundsManager, orderId, {
      version: "2",
      reason: "Replay rejected Order decision",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(replayCurrent.status).toBe(409);

    expect(refundCalls()).toHaveLength(1);
    const requestsAfterReplay = (
      await database.query<{ count: number }>(
        "select count(*)::int as count from refund_requests where order_id = $1",
        [orderId],
      )
    ).rows;
    expect(Number(requestsAfterReplay[0]?.count ?? 0)).toBe(1);
    const attemptsAfterReplay = (
      await database.query<{ count: number }>(
        "select count(*)::int as count from refund_attempts where refund_request_id = $1",
        [refundRequests[0]!.id],
      )
    ).rows;
    expect(Number(attemptsAfterReplay[0]?.count ?? 0)).toBe(1);
  } finally {
    await database.close();
  }
}, 30_000);
