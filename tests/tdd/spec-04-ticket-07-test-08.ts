import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-16T09:00:00.000Z");
const RESOLVE_MS = Date.parse("2026-03-16T09:01:00.000Z");
const DECISION_MS = Date.parse("2026-03-16T09:02:00.000Z");
const CUSTOMER_ACTOR = 557_424_078;
const CUSTOMER_PHONE = "+989121242478";
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t07-dispatch-closure-exclusive";
const DRAFT_ID = "draft-s04-t07-dispatch-closure-exclusive";
const DELIVERY_WORK_ID = "work-s04-t07-inflight-delivery";
const DELIVERY_ATTEMPT_ID = "delivery-attempt-s04-t07-inflight";
const ARCHIVE_FILE_ID = "archive-s04-t07-exclusive-paper-v1";
const LATE_DELIVERY_WORK_ID = "work-s04-t07-late-delivery-after-closure";
const LATE_NOTICE_WORK_ID = "work-s04-t07-late-notice-after-closure";
const SUPPORT_REQUEST =
  "Customer asked Support to cancel while a Deliverable send was in flight";
const APPROVAL_REASON =
  "Customer cancellation approved after the in-flight send was resolved as not delivered";
const DELIVERY_REASON =
  "Telegram evidence shows the in-flight send did not deliver";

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

test("an in-flight delivery send blocks Customer Cancellation closure, and after resolution closure prevents later queued delivery and readiness dispatch", async () => {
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
        if (method === "sendMessage") {
          return Response.json({
            ok: true,
            result: { message_id: 88_001 },
          });
        }
        return Response.json({ ok: true, result: true });
      }),
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
      botToken: BOT_TOKEN,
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
        update_id: 707_700,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "707700:verify-contact",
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
    const depositAt = new Date(NOW_MS - 3 * 60 * 60_000).toISOString();
    const finalAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 5 * 24 * 60 * 60_000).toISOString();
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, selected_deliverable_version) values ($1, $2, $3, $4, 'awaiting_delivery', 1, $5::jsonb, $6::jsonb, $7, $8, $9, 1)",
      [
        ORDER_ID,
        customerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({}),
        depositAt,
        acceptedAt,
        dueAt,
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
      [`${ORDER_ID}-deposit`, ORDER_ID, depositAt],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
      [`${ORDER_ID}-final`, ORDER_ID, finalAt],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, -1001987654326, 94701, $4, $5)",
      [
        "deliverable-s04-t07-exclusive-v1",
        ORDER_ID,
        `sha256-${"6".repeat(64)}`,
        ARCHIVE_FILE_ID,
        new Date(NOW_MS - 45 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'in_progress', $4)",
      [
        DELIVERY_WORK_ID,
        customerId,
        ORDER_ID,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'in_flight', null, null, $6)",
      [
        DELIVERY_ATTEMPT_ID,
        DELIVERY_WORK_ID,
        customerId,
        CUSTOMER_ACTOR,
        ARCHIVE_FILE_ID,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );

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

    const postCancellation = (fields: URLSearchParams) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${ORDER_ID}/cancellation`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: refundsManager.cookie,
              "X-CSRF-Token": refundsManager.csrfToken,
            },
            body: fields,
          },
        ),
      );

    const before = await readCustomerOrderDetail();
    expect(before.status).toBe("awaiting_delivery");
    expect(before.version).toBe(1);
    expect(before.first_delivered_at).toBeNull();

    // While the delivery send is in flight, closure is blocked with no
    // external send or state change.
    const blocked = await postCancellation(
      new URLSearchParams({
        support_request: SUPPORT_REQUEST,
        decision: "approved",
        reason: APPROVAL_REASON,
        version: "1",
        totp: totpAt(TOTP_SECRET, currentTime),
      }),
    );
    expect(blocked.status).toBe(409);
    expect(telegramCalls).toHaveLength(0);
    const afterBlocked = await readCustomerOrderDetail();
    expect(afterBlocked.status).toBe("awaiting_delivery");
    expect(afterBlocked.version).toBe(1);
    const preservedAttempt = (
      await database.query<{ status: string; archive_file_id: string }>(
        "select status, archive_file_id from delivery_attempts where id = $1",
        [DELIVERY_ATTEMPT_ID],
      )
    ).rows[0];
    expect(preservedAttempt).toMatchObject({
      status: "in_flight",
      archive_file_id: ARCHIVE_FILE_ID,
    });

    // Resolve the in-flight send as not delivered; no automatic resend occurs.
    currentTime = RESOLVE_MS;
    const resolved = await handleDashboardRequest(
      new Request(
        `https://shop.example/managers/orders/${ORDER_ID}/delivery-recovery`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: fulfilmentManager.cookie,
            "X-CSRF-Token": fulfilmentManager.csrfToken,
          },
          body: new URLSearchParams({
            action: "resolve-ambiguous",
            resolution: "not_delivered",
            reason: DELIVERY_REASON,
            version: "1",
            totp: totpAt(TOTP_SECRET, currentTime),
          }),
        },
      ),
    );
    expect(resolved.status).toBe(200);
    expect(parseBody(await resolved.text()).outcome).toBe(
      "ambiguous_delivery_resolved",
    );
    expect(telegramCalls).toHaveLength(0);

    // Closure is now allowed and makes future dispatch mutually exclusive.
    currentTime = DECISION_MS;
    const cancelled = await postCancellation(
      new URLSearchParams({
        support_request: SUPPORT_REQUEST,
        decision: "approved",
        reason: APPROVAL_REASON,
        version: "2",
        totp: totpAt(TOTP_SECRET, currentTime),
      }),
    );
    expect(cancelled.status).toBe(200);
    const cancelledBody = parseBody(await cancelled.text());
    expect(cancelledBody.outcome).toBe("customer_cancellation_approved");
    expect(cancelledBody.order).toMatchObject({
      id: ORDER_ID,
      status: "cancelled",
      version: 3,
    });

    // A delivery work item queued after closure must not dispatch.
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'pending', $4)",
      [
        LATE_DELIVERY_WORK_ID,
        customerId,
        ORDER_ID,
        new Date(NOW_MS + 10_000).toISOString(),
      ],
    );
    const blockedLateDelivery = await postPrivate("work/process", {
      action: "process-work",
      work_id: LATE_DELIVERY_WORK_ID,
    });
    expect(blockedLateDelivery.status).toBe(409);
    expect(blockedLateDelivery.body.outcome).toBe("delivery_blocked");
    expect(
      telegramCalls.filter((call) => call.method === "sendDocument"),
    ).toHaveLength(0);

    // A readiness notice queued after closure must also not dispatch to the
    // Customer for the cancelled Order.
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'readiness_notice', $2, $3, 'pending', $4)",
      [
        LATE_NOTICE_WORK_ID,
        customerId,
        ORDER_ID,
        new Date(NOW_MS + 20_000).toISOString(),
      ],
    );
    const blockedLateNotice = await postPrivate("work/process", {
      action: "process-work",
      work_id: LATE_NOTICE_WORK_ID,
    });
    expect(blockedLateNotice.status).toBe(409);
    expect(blockedLateNotice.body.outcome).toBe("notification_blocked");
    expect(
      telegramCalls.filter((call) => call.method === "sendMessage"),
    ).toHaveLength(0);
    const noticeWork = (
      await database.query<{ status: string }>(
        "select status from work_items where id = $1",
        [LATE_NOTICE_WORK_ID],
      )
    ).rows[0];
    expect(noticeWork?.status).toBe("failed");

    const after = await readCustomerOrderDetail();
    expect(after.status).toBe("cancelled");
    expect(after.version).toBe(3);
    expect(after.first_delivered_at).toBeNull();
  } finally {
    await database.close();
  }
}, 30_000);
