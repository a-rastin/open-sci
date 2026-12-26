import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-10T09:00:00.000Z");
const DECISION_MS = Date.parse("2026-03-10T09:01:00.000Z");
const CUSTOMER_ACTOR = 557_424_072;
const CUSTOMER_PHONE = "+989121242472";
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t07-unpaid-approved-cancellation";
const DRAFT_ID = "draft-s04-t07-unpaid-approved-cancellation";
const DEPOSIT_CHARGE_ID = "tg-charge-s04-t07-unpaid-deposit-0001";
const DEPOSIT_ATTEMPT_ID = "attempt-s04-t07-deposit";
const FINAL_ATTEMPT_ID = "attempt-s04-t07-final-open";
const NOTICE_WORK_ID = "work-s04-t07-readiness-notice";
const WALLET_GRANT_ID = "grant-s04-t07-open-final-hold";
const SUPPORT_REQUEST =
  "Customer asked Support to cancel the Order before any work was delivered";
const APPROVAL_REASON =
  "Customer cancellation approved before delivery and before Final Payment";

type Session = { cookie: string; csrfToken: string };

type TelegramCall = {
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

test("an approved Customer Cancellation closes an unpaid pre-dispatch Order, invalidates open payment attempts, releases Wallet holds, suppresses unsent readiness work, and records a source-valid Deposit refund separately from closure", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);
    const telegramCalls: TelegramCall[] = [];
    let requestsAtRefundCall: RefundRequestRow[] = [];
    let attemptsAtRefundCall: RefundAttemptRow[] = [];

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
          requestsAtRefundCall = (
            await database.query<RefundRequestRow>(
              "select id, status, order_id from refund_requests where order_id = $1 order by id",
              [ORDER_ID],
            )
          ).rows;
          attemptsAtRefundCall = (
            await database.query<RefundAttemptRow>(
              "select ra.id, ra.refund_request_id, ra.telegram_charge_id, ra.payer_telegram_id, ra.amount, ra.status, ra.evidence from refund_attempts ra join refund_requests rr on rr.id = ra.refund_request_id where rr.order_id = $1 order by ra.id",
              [ORDER_ID],
            )
          ).rows;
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
        update_id: 707_100,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "707100:verify-contact",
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

    const quote = {
      draft_id: DRAFT_ID,
      draft_version: 1,
      service: "article-writing",
      degree: "all",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
      catalog_version: 1,
    };
    const createdAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 7 * 24 * 60 * 60_000).toISOString();
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, selected_deliverable_version) values ($1, $2, $3, $4, 'awaiting_final_payment', 1, $5::jsonb, $6::jsonb, $7, $8, $9, 1)",
      [
        ORDER_ID,
        customerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({}),
        createdAt,
        acceptedAt,
        dueAt,
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
      [`${ORDER_ID}-deposit`, ORDER_ID, createdAt],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', 400, $3)",
      [`${ORDER_ID}-final`, ORDER_ID, createdAt],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        DEPOSIT_CHARGE_ID,
        ORDER_ID,
        CUSTOMER_ACTOR,
        JSON.stringify({ amount: 400 }),
        createdAt,
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'settled', $7::jsonb, $8)",
      [
        DEPOSIT_ATTEMPT_ID,
        customerId,
        DRAFT_ID,
        `deposit:${DRAFT_ID}`,
        CUSTOMER_ACTOR,
        "payload-s04-t07-deposit",
        JSON.stringify({ prices: [{ label: "deposit", amount: 100 }] }),
        createdAt,
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 300, $6, 'active', $7::jsonb, $8)",
      [
        FINAL_ATTEMPT_ID,
        customerId,
        DRAFT_ID,
        `final_payment:${ORDER_ID}`,
        CUSTOMER_ACTOR,
        "payload-s04-t07-final-open",
        JSON.stringify({ prices: [{ label: "final", amount: 300 }] }),
        new Date(DECISION_MS - 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 500, $3)",
      [WALLET_GRANT_ID, customerId, createdAt],
    );
    await database.query(
      "insert into wallet_holds (id, customer_id, attempt_id, grant_id, amount, status, created_at) values ($1, $2, $3, $4, 100, 'active', $5)",
      [
        "hold-s04-t07-final-open",
        customerId,
        FINAL_ATTEMPT_ID,
        WALLET_GRANT_ID,
        new Date(DECISION_MS - 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, -1001987654326, 94701, 'archive-s04-t07-paper-v1', $4)",
      [
        "deliverable-s04-t07-v1",
        ORDER_ID,
        `sha256-${"7".repeat(64)}`,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'readiness_notice', $2, $3, 'pending', $4)",
      [NOTICE_WORK_ID, customerId, ORDER_ID, new Date(NOW_MS - 20 * 60_000).toISOString()],
    );

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars);
    };

    const readCustomerOrderDetail = async () => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: ORDER_ID,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readCustomerOrderStatus = async () => {
      const response = await postPrivate("orders/status", {
        action: "read-order-status",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: ORDER_ID,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_status_read");
      return response.body;
    };

    const readManagerOrderDetail = async () => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: { Cookie: fulfilmentManager.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const sweepDueWork = async () => {
      const response = await postPrivate("work/sweep", {
        action: "sweep-due-work",
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("due_work_swept");
      return (response.body.due_work ?? []) as Array<Record<string, any>>;
    };

    const postCancellation = (
      session: Session,
      fields: URLSearchParams,
    ) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${ORDER_ID}/cancellation`,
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

    const before = await readCustomerOrderDetail();
    expect(before.status).toBe("awaiting_final_payment");
    expect(before.version).toBe(1);
    expect(before.accepted_at).toBe(acceptedAt);
    expect(before.due_at).toBe(dueAt);
    expect(before.first_delivered_at).toBeNull();
    expect(await readWallet()).toBe(400);
    expect(
      (await sweepDueWork()).some((item) => item.id === NOTICE_WORK_ID),
    ).toBe(true);
    const beforeStatus = await readCustomerOrderStatus();
    expect(beforeStatus.order).toMatchObject({
      id: ORDER_ID,
      status: "awaiting_final_payment",
    });
    expect(beforeStatus.refunds).toEqual([]);

    currentTime = DECISION_MS;
    const fields = new URLSearchParams({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    fields.append("refund_xtr_charge_id", DEPOSIT_CHARGE_ID);
    const approved = await postCancellation(refundsManager, fields);
    expect(approved.status).toBe(200);
    const approvedBody = parseBody(await approved.text());
    expect(approvedBody.outcome).toBe("customer_cancellation_approved");
    expect(approvedBody.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
      version: 2,
    });
    expect(approvedBody.cancellation).toMatchObject({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      decided_at: new Date(DECISION_MS).toISOString(),
    });

    // The selected settled XTR charge is persisted before Telegram is called
    // and refunded in full to its original payer.
    const refundCalls = telegramCalls.filter(
      (call) => call.method === "refundStarPayment",
    );
    expect(refundCalls).toHaveLength(1);
    expect(refundCalls[0]?.body).toMatchObject({
      user_id: CUSTOMER_ACTOR,
      telegram_payment_charge_id: DEPOSIT_CHARGE_ID,
    });
    expect(requestsAtRefundCall).toHaveLength(1);
    expect(requestsAtRefundCall[0]).toMatchObject({
      status: "requested",
      order_id: ORDER_ID,
    });
    expect(attemptsAtRefundCall).toHaveLength(1);
    expect(attemptsAtRefundCall[0]?.status).toBe("pending");
    expect(attemptsAtRefundCall[0]?.telegram_charge_id).toBe(
      DEPOSIT_CHARGE_ID,
    );
    expect(Number(attemptsAtRefundCall[0]?.payer_telegram_id)).toBe(
      CUSTOMER_ACTOR,
    );
    expect(Number(attemptsAtRefundCall[0]?.amount)).toBe(400);

    const refundRequests = (
      await database.query<RefundRequestRow>(
        "select id, status, order_id from refund_requests where order_id = $1 order by id",
        [ORDER_ID],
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
    expect(Number(refundAttempts[0]?.amount)).toBe(400);

    // The open Final Payment attempt is invalidated, its Wallet hold is
    // released, and the unsent readiness notice can never be dispatched.
    const attempts = (
      await database.query<{ id: string; status: string }>(
        "select id, status from settlement_attempts where customer_id = $1 order by id",
        [customerId],
      )
    ).rows;
    expect(attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: DEPOSIT_ATTEMPT_ID, status: "settled" }),
        expect.objectContaining({ id: FINAL_ATTEMPT_ID, status: "invalidated" }),
      ]),
    );
    expect(await readWallet()).toBe(500);
    expect(
      (await sweepDueWork()).some((item) => item.id === NOTICE_WORK_ID),
    ).toBe(false);
    const suppressedNotice = await postPrivate("work/process", {
      action: "process-work",
      work_id: NOTICE_WORK_ID,
    });
    expect([200, 404]).toContain(suppressedNotice.status);
    if (suppressedNotice.status === 200) {
      expect(suppressedNotice.body.outcome).toBe("already_processed");
    }
    expect(
      telegramCalls.filter((call) => call.method === "sendMessage"),
    ).toHaveLength(0);

    // Customer history keeps the cancelled Order and reports the refund
    // outcome separately from closure, distinct from Order Rejection.
    const after = await readCustomerOrderDetail();
    expect(after.status).toBe("cancelled");
    expect(after.version).toBe(2);
    expect(after.accepted_at).toBe(acceptedAt);
    expect(after.due_at).toBe(dueAt);
    expect(after.first_delivered_at).toBeNull();
    const afterStatus = await readCustomerOrderStatus();
    expect(afterStatus.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
    });
    expect(afterStatus.refunds).toEqual([
      expect.objectContaining({
        id: refundRequests[0]?.id,
        status: "confirmed",
      }),
    ]);

    const managerAfter = await readManagerOrderDetail();
    expect(managerAfter.status).toBe("cancelled");
    expect(managerAfter.version).toBe(2);
    expect(managerAfter.cancellation).toMatchObject({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      decided_at: new Date(DECISION_MS).toISOString(),
    });

    const auditRows = (
      await database.query<{ manager: string; target: string; reason: string }>(
        "select manager, target, reason from audit_entries where target = $1 order by id",
        [ORDER_ID],
      )
    ).rows;
    expect(
      auditRows.some(
        (row) =>
          row.manager === "manager-refunds" &&
          /customer_cancellation_approved/i.test(row.reason) &&
          row.reason.includes(APPROVAL_REASON),
      ),
    ).toBe(true);

    // A stale replay cannot reopen the Order or issue another refund.
    const replayFields = new URLSearchParams({
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: APPROVAL_REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    replayFields.append("refund_xtr_charge_id", DEPOSIT_CHARGE_ID);
    const replay = await postCancellation(refundsManager, replayFields);
    expect(replay.status).toBe(409);
    expect(
      telegramCalls.filter((call) => call.method === "refundStarPayment"),
    ).toHaveLength(1);
    const refundRequestsAfterReplay = (
      await database.query<{ count: number | string }>(
        "select count(*) as count from refund_requests where order_id = $1",
        [ORDER_ID],
      )
    ).rows;
    expect(Number(refundRequestsAfterReplay[0]?.count ?? 0)).toBe(1);
    const afterReplay = await readCustomerOrderDetail();
    expect(afterReplay.status).toBe("cancelled");
    expect(afterReplay.version).toBe(2);
  } finally {
    await database.close();
  }
}, 30_000);
