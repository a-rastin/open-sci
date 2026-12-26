import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-12T09:00:00.000Z");
const RESOLVE_MS = Date.parse("2026-03-12T09:01:00.000Z");
const DECISION_MS = Date.parse("2026-03-12T09:02:00.000Z");
const CUSTOMER_ACTOR = 557_424_074;
const CUSTOMER_PHONE = "+989121242474";
const BOT_TOKEN = "test-bot-token";

const ORDER_ID = "order-s04-t07-ambiguous-closure";
const DRAFT_ID = "draft-s04-t07-ambiguous-closure";
const DEPOSIT_CHARGE_ID = "tg-charge-s04-t07-ambig-deposit-0001";
const FINAL_CHARGE_ID = "tg-charge-s04-t07-ambig-final-0002";
const DEPOSIT_ATTEMPT_ID = "attempt-s04-t07-ambig-deposit";
const FINAL_ATTEMPT_ID = "attempt-s04-t07-ambig-final";
const AMBIGUOUS_WORK_ID = "work-s04-t07-ambiguous-delivery";
const AMBIGUOUS_ATTEMPT_ID = "delivery-attempt-s04-t07-ambiguous";
const AMBIGUOUS_FILE_ID = "archive-s04-t07-ambiguous-paper-v1";
const AMBIGUOUS_EVIDENCE = JSON.stringify({ reason: "telegram_send_timeout" });

const DELIVERED_ORDER_ID = "order-s04-t07-delivered-closure";
const DELIVERED_DRAFT_ID = "draft-s04-t07-delivered-closure";
const DELIVERED_DEPOSIT_CHARGE_ID = "tg-charge-s04-t07-deliv-deposit-0001";
const DELIVERED_FINAL_CHARGE_ID = "tg-charge-s04-t07-deliv-final-0002";
const DELIVERED_DEPOSIT_ATTEMPT_ID = "attempt-s04-t07-deliv-deposit";
const DELIVERED_FINAL_ATTEMPT_ID = "attempt-s04-t07-deliv-final";
const DELIVERED_WORK_ID = "work-s04-t07-delivered-delivery";
const DELIVERED_ATTEMPT_ID = "delivery-attempt-s04-t07-delivered";
const DELIVERED_FILE_ID = "archive-s04-t07-delivered-paper-v1";
const DELIVERED_MESSAGE_ID = 96_731;
const DELIVERED_EVIDENCE = JSON.stringify({
  message_id: DELIVERED_MESSAGE_ID,
  chat: { id: CUSTOMER_ACTOR, type: "private" },
  document: { file_id: DELIVERED_FILE_ID },
});

const SUPPORT_REQUEST =
  "Customer asked Support to cancel the Order after the send became uncertain";
const APPROVAL_REASON =
  "Customer cancellation approved only after resolving the uncertain send";
const DELIVERY_REASON = "Telegram evidence shows the ambiguous send failed";

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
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
  const digest = createHmac("sha1", decodeBase32(secret))
    .update(message)
    .digest();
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

test("Customer Cancellation closure is unavailable after successful delivery and blocked during an ambiguous send until the Manager resolves that send without resending", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);
    const telegramCalls: TelegramCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const method = new URL(request.url).pathname.split("/").pop() ?? "";
        const rawBody = await request.clone().text();
        const body = rawBody
          ? (JSON.parse(rawBody) as Record<string, unknown>)
          : {};
        telegramCalls.push({ method, body });

        if (method === "refundStarPayment") {
          return Response.json({ ok: true, result: true });
        }

        throw new Error(`unexpected Telegram call ${method}`);
      }),
    );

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
      return { status: response.status, body: parseBody(text) };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 707_300,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "707300:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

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
    const fulfilmentManager = await signIn("manager-fulfilment");

    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilmentManager.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const seedOrder = async (options: {
      orderId: string;
      draftId: string;
      status: string;
      version: number;
      quote: Record<string, unknown>;
      depositAt: string;
      finalAt: string;
      acceptedAt: string;
      dueAt: string;
      firstDeliveredAt?: string | null;
      freeRevisionClosesAt?: string | null;
      depositChargeId: string;
      finalChargeId: string;
      depositAttemptId: string;
      finalAttemptId: string;
      archiveFileId: string;
    }) => {
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, selected_deliverable_version, first_delivered_at, free_revision_closes_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, 1, $12, $13)",
        [
          options.orderId,
          customerId,
          options.draftId,
          "article-writing",
          options.status,
          options.version,
          JSON.stringify(options.quote),
          JSON.stringify({}),
          options.depositAt,
          options.acceptedAt,
          options.dueAt,
          options.firstDeliveredAt ?? null,
          options.freeRevisionClosesAt ?? null,
        ],
      );
      const depositAmount = Number(options.quote.deposit_amount);
      const finalAmount = Number(options.quote.final_payment_amount);
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
        [`${options.orderId}-deposit`, options.orderId, depositAmount, options.depositAt],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', $3, $4)",
        [`${options.orderId}-final`, options.orderId, finalAmount, options.finalAt],
      );
      await database.query(
        "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
        [
          options.depositChargeId,
          options.orderId,
          CUSTOMER_ACTOR,
          JSON.stringify({ amount: depositAmount }),
          options.depositAt,
        ],
      );
      await database.query(
        "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
        [
          options.finalChargeId,
          options.orderId,
          CUSTOMER_ACTOR,
          JSON.stringify({ amount: finalAmount }),
          options.finalAt,
        ],
      );
      await database.query(
        "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', $6, $7, 'settled', $8::jsonb, $9)",
        [
          options.depositAttemptId,
          customerId,
          options.draftId,
          `deposit:${options.draftId}`,
          CUSTOMER_ACTOR,
          depositAmount,
          `payload-${options.depositAttemptId}`,
          JSON.stringify({ prices: [{ label: "deposit", amount: depositAmount }] }),
          options.depositAt,
        ],
      );
      await database.query(
        "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', $6, $7, 'settled', $8::jsonb, $9)",
        [
          options.finalAttemptId,
          customerId,
          options.draftId,
          `final_payment:${options.orderId}`,
          CUSTOMER_ACTOR,
          finalAmount,
          `payload-${options.finalAttemptId}`,
          JSON.stringify({ prices: [{ label: "final", amount: finalAmount }] }),
          options.finalAt,
        ],
      );
      await database.query(
        "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, -1001987654326, 94701, $4, $5)",
        [
          `deliverable-${options.orderId}-v1`,
          options.orderId,
          `sha256-${options.orderId}-${"9".repeat(50)}`,
          options.archiveFileId,
          options.depositAt,
        ],
      );
    };

    const deliveredAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const deliveredAcceptedAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const deliveredDueAt = new Date(NOW_MS + 4 * 24 * 60 * 60_000).toISOString();
    await seedOrder({
      orderId: DELIVERED_ORDER_ID,
      draftId: DELIVERED_DRAFT_ID,
      status: "delivered",
      version: 5,
      quote: {
        draft_id: DELIVERED_DRAFT_ID,
        draft_version: 1,
        service: "article-writing",
        degree: "all",
        option: "standard",
        total: 800,
        delivery_days: 7,
        deposit_amount: 400,
        final_payment_amount: 400,
        catalog_version: 1,
      },
      depositAt: new Date(NOW_MS - 4 * 60 * 60_000).toISOString(),
      finalAt: new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
      acceptedAt: deliveredAcceptedAt,
      dueAt: deliveredDueAt,
      firstDeliveredAt: deliveredAt,
      freeRevisionClosesAt: new Date(NOW_MS + 29 * 24 * 60 * 60_000).toISOString(),
      depositChargeId: DELIVERED_DEPOSIT_CHARGE_ID,
      finalChargeId: DELIVERED_FINAL_CHARGE_ID,
      depositAttemptId: DELIVERED_DEPOSIT_ATTEMPT_ID,
      finalAttemptId: DELIVERED_FINAL_ATTEMPT_ID,
      archiveFileId: DELIVERED_FILE_ID,
    });
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'completed', $4)",
      [
        DELIVERED_WORK_ID,
        customerId,
        DELIVERED_ORDER_ID,
        new Date(NOW_MS - 2 * 60 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'succeeded', $6, $7::jsonb, $8)",
      [
        DELIVERED_ATTEMPT_ID,
        DELIVERED_WORK_ID,
        customerId,
        CUSTOMER_ACTOR,
        DELIVERED_FILE_ID,
        DELIVERED_MESSAGE_ID,
        DELIVERED_EVIDENCE,
        deliveredAt,
      ],
    );

    const ambiguousDepositAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const ambiguousFinalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const ambiguousAcceptedAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const ambiguousDueAt = new Date(NOW_MS + 5 * 24 * 60 * 60_000).toISOString();
    await seedOrder({
      orderId: ORDER_ID,
      draftId: DRAFT_ID,
      status: "awaiting_delivery",
      version: 1,
      quote: {
        draft_id: DRAFT_ID,
        draft_version: 1,
        service: "article-writing",
        degree: "all",
        option: "standard",
        total: 801,
        delivery_days: 7,
        deposit_amount: 400,
        final_payment_amount: 401,
        catalog_version: 1,
      },
      depositAt: ambiguousDepositAt,
      finalAt: ambiguousFinalAt,
      acceptedAt: ambiguousAcceptedAt,
      dueAt: ambiguousDueAt,
      depositChargeId: DEPOSIT_CHARGE_ID,
      finalChargeId: FINAL_CHARGE_ID,
      depositAttemptId: DEPOSIT_ATTEMPT_ID,
      finalAttemptId: FINAL_ATTEMPT_ID,
      archiveFileId: AMBIGUOUS_FILE_ID,
    });
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'review', $4)",
      [
        AMBIGUOUS_WORK_ID,
        customerId,
        ORDER_ID,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'review', null, $6::jsonb, $7)",
      [
        AMBIGUOUS_ATTEMPT_ID,
        AMBIGUOUS_WORK_ID,
        customerId,
        CUSTOMER_ACTOR,
        AMBIGUOUS_FILE_ID,
        AMBIGUOUS_EVIDENCE,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );

    const readCustomerOrderDetail = async (orderId: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readCustomerOrderStatus = async (orderId: string) => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body;
    };

    const readManagerOrderDetail = async (orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}`, {
          method: "GET",
          headers: { Cookie: fulfilmentManager.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const postCancellation = (
      session: Session,
      orderId: string,
      fields: URLSearchParams,
    ) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${orderId}/cancellation`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrfToken,
            },
            body: fields,
          },
        ),
      );

    const postDeliveryRecovery = (
      session: Session,
      orderId: string,
      fields: URLSearchParams,
    ) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${orderId}/delivery-recovery`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrfToken,
            },
            body: fields,
          },
        ),
      );

    const approvedFields = (version: string) => {
      const fields = new URLSearchParams({
        support_request: SUPPORT_REQUEST,
        decision: "approved",
        reason: APPROVAL_REASON,
        version,
        totp: totpAt(TOTP_SECRET, currentTime),
      });
      fields.append("refund_xtr_charge_id", DEPOSIT_CHARGE_ID);
      fields.append("refund_xtr_charge_id", FINAL_CHARGE_ID);
      return fields;
    };

    const beforeDelivered = await readCustomerOrderDetail(DELIVERED_ORDER_ID);
    expect(beforeDelivered.status).toBe("delivered");
    expect(beforeDelivered.version).toBe(5);
    expect(beforeDelivered.first_delivered_at).toBe(deliveredAt);
    const beforeAmbiguous = await readCustomerOrderDetail(ORDER_ID);
    expect(beforeAmbiguous.status).toBe("awaiting_delivery");
    expect(beforeAmbiguous.version).toBe(1);
    expect(beforeAmbiguous.first_delivered_at).toBeNull();
    const ambiguousDetailBefore = await readManagerOrderDetail(ORDER_ID);
    expect(ambiguousDetailBefore.delivery_attempts).toEqual([
      expect.objectContaining({
        id: AMBIGUOUS_ATTEMPT_ID,
        status: "review",
        destination_chat_id: CUSTOMER_ACTOR,
        archive_file_id: AMBIGUOUS_FILE_ID,
      }),
    ]);

    // Successful delivery already happened: cancellation is unavailable and
    // must preserve the Order's fulfilment evidence.
    const deliveredAttemptFields = new URLSearchParams({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      version: "5",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    deliveredAttemptFields.append(
      "refund_xtr_charge_id",
      DELIVERED_DEPOSIT_CHARGE_ID,
    );
    deliveredAttemptFields.append(
      "refund_xtr_charge_id",
      DELIVERED_FINAL_CHARGE_ID,
    );
    const blockedDelivered = await postCancellation(
      refundsManager,
      DELIVERED_ORDER_ID,
      deliveredAttemptFields,
    );
    expect(blockedDelivered.status).toBe(409);
    expect(telegramCalls).toHaveLength(0);
    const deliveredAfterBlock = await readCustomerOrderDetail(
      DELIVERED_ORDER_ID,
    );
    expect(deliveredAfterBlock.status).toBe("delivered");
    expect(deliveredAfterBlock.version).toBe(5);
    expect(deliveredAfterBlock.first_delivered_at).toBe(deliveredAt);
    const deliveredAttemptRow = (
      await database.query<{
        status: string;
        telegram_message_id: number | string | null;
        archive_file_id: string;
        evidence: unknown;
      }>(
        "select status, telegram_message_id, archive_file_id, evidence from delivery_attempts where id = $1",
        [DELIVERED_ATTEMPT_ID],
      )
    ).rows[0];
    expect(deliveredAttemptRow).toMatchObject({
      status: "succeeded",
      archive_file_id: DELIVERED_FILE_ID,
    });
    expect(Number(deliveredAttemptRow?.telegram_message_id)).toBe(
      DELIVERED_MESSAGE_ID,
    );
    expect(JSON.stringify(deliveredAttemptRow?.evidence)).toContain(
      String(DELIVERED_MESSAGE_ID),
    );
    const deliveredRefunds = await database.query<{ count: number | string }>(
      "select count(*) as count from refund_requests where order_id = $1",
      [DELIVERED_ORDER_ID],
    );
    expect(Number(deliveredRefunds.rows[0]?.count ?? 0)).toBe(0);

    // An ambiguous send blocks closure before any refund or state change.
    const blockedAmbiguous = await postCancellation(
      refundsManager,
      ORDER_ID,
      approvedFields("1"),
    );
    expect(blockedAmbiguous.status).toBe(409);
    expect(telegramCalls).toHaveLength(0);
    const afterBlockedAmbiguous = await readCustomerOrderDetail(ORDER_ID);
    expect(afterBlockedAmbiguous.status).toBe("awaiting_delivery");
    expect(afterBlockedAmbiguous.version).toBe(1);
    expect(afterBlockedAmbiguous.first_delivered_at).toBeNull();
    const ambiguousStatusBlocked = await readCustomerOrderStatus(ORDER_ID);
    expect(ambiguousStatusBlocked.refunds).toEqual([]);
    const preservedAmbiguousAttempt = (
      await database.query<{
        status: string;
        archive_file_id: string;
        evidence: unknown;
      }>(
        "select status, archive_file_id, evidence from delivery_attempts where id = $1",
        [AMBIGUOUS_ATTEMPT_ID],
      )
    ).rows[0];
    expect(preservedAmbiguousAttempt).toMatchObject({
      status: "review",
      archive_file_id: AMBIGUOUS_FILE_ID,
    });
    expect(JSON.stringify(preservedAmbiguousAttempt?.evidence)).toBe(
      AMBIGUOUS_EVIDENCE,
    );

    // Resolving the ambiguity as not delivered unblocks closure without
    // resending the Deliverable.
    currentTime = RESOLVE_MS;
    const resolution = await postDeliveryRecovery(
      fulfilmentManager,
      ORDER_ID,
      new URLSearchParams({
        action: "resolve-ambiguous",
        resolution: "not_delivered",
        reason: DELIVERY_REASON,
        version: "1",
        totp: totpAt(TOTP_SECRET, currentTime),
      }),
    );
    expect(resolution.status).toBe(200);
    const resolutionBody = parseBody(await resolution.text());
    expect(resolutionBody.outcome).toBe("ambiguous_delivery_resolved");
    expect(
      telegramCalls.filter(
        (call) =>
          call.method === "sendDocument" || call.method === "sendMessage",
      ),
    ).toHaveLength(0);
    const resolvedAttempt = (
      await database.query<{ status: string; evidence: unknown }>(
        "select status, evidence from delivery_attempts where id = $1",
        [AMBIGUOUS_ATTEMPT_ID],
      )
    ).rows[0];
    expect(resolvedAttempt?.status).toBe("failed");
    expect(JSON.stringify(resolvedAttempt?.evidence)).toBe(AMBIGUOUS_EVIDENCE);

    currentTime = DECISION_MS;
    const approvedAfterResolution = await postCancellation(
      refundsManager,
      ORDER_ID,
      approvedFields("2"),
    );
    expect(approvedAfterResolution.status).toBe(200);
    const approvedBody = parseBody(await approvedAfterResolution.text());
    expect(approvedBody.outcome).toBe("customer_cancellation_approved");
    expect(approvedBody.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
      version: 3,
    });

    const refundCalls = telegramCalls.filter(
      (call) => call.method === "refundStarPayment",
    );
    expect(refundCalls).toHaveLength(2);
    const refundRequests = (
      await database.query<{ id: string; status: string }>(
        "select id, status from refund_requests where order_id = $1 order by id",
        [ORDER_ID],
      )
    ).rows;
    expect(refundRequests).toHaveLength(2);
    expect(refundRequests.every((request) => request.status === "confirmed")).toBe(
      true,
    );
    const after = await readCustomerOrderDetail(ORDER_ID);
    expect(after.status).toBe("cancelled");
    expect(after.version).toBe(3);
    expect(after.accepted_at).toBe(ambiguousAcceptedAt);
    expect(after.due_at).toBe(ambiguousDueAt);
    expect(after.first_delivered_at).toBeNull();
    const afterStatus = await readCustomerOrderStatus(ORDER_ID);
    expect(afterStatus.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
    });
    expect(afterStatus.refunds).toHaveLength(2);
    const managerAfter = await readManagerOrderDetail(ORDER_ID);
    expect(managerAfter.status).toBe("cancelled");
    expect(managerAfter.cancellation).toMatchObject({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      decided_at: new Date(DECISION_MS).toISOString(),
    });
    expect(managerAfter.delivery_attempts).toEqual([
      expect.objectContaining({
        id: AMBIGUOUS_ATTEMPT_ID,
        status: "failed",
        destination_chat_id: CUSTOMER_ACTOR,
        archive_file_id: AMBIGUOUS_FILE_ID,
      }),
    ]);

    // The delivered Order remains delivered with its evidence intact.
    const deliveredStill = await readCustomerOrderDetail(DELIVERED_ORDER_ID);
    expect(deliveredStill.status).toBe("delivered");
    expect(deliveredStill.first_delivered_at).toBe(deliveredAt);
  } finally {
    await database.close();
  }
}, 30_000);
