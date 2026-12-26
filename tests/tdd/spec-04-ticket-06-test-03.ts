import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-10T10:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_041;
const CUSTOMER_PHONE = "+989121242441";
const AUTHORIZED_ACTOR = 557_424_042;
const ARCHIVE_CHAT_ID = -1001987654326;
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t06-blocked-destination";
const DELIVERY_WORK_ID = "work-s04-t06-blocked-destination";
const FROZEN_ARCHIVE_FILE_ID = "s04-t06-archive-paper-blocked-v2";
const SENT_MESSAGE_ID = 98_120;

type Session = { cookie: string; csrfToken: string };

type SentDocument = {
  chatId: string;
  document: string;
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

test("a paid delivery blocked by an inactive destination is shown as a Manager problem and recovers to the restored authorized chat through retry without a duplicate send or a second charge", async () => {
  const database = new PGlite();

  try {
    const sentDocuments: SentDocument[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/sendDocument")) {
          const payload = parseBody(await request.clone().text());
          const chatId = String(payload.chat_id ?? "");
          const document =
            typeof payload.document === "string" ? payload.document : "";
          sentDocuments.push({ chatId, document });
          return Response.json({
            ok: true,
            result: {
              message_id: SENT_MESSAGE_ID,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(NOW_MS / 1000),
              document: {
                file_id: document,
                file_unique_id: "s04-t06-blocked-delivered-unique",
                file_name: "paper.zip",
                mime_type: "application/zip",
                file_size: 4_096,
              },
            },
          });
        }

        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      botToken: BOT_TOKEN,
      archiveChatId: ARCHIVE_CHAT_ID,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
      ],
      database,
      now: () => new Date(NOW_MS),
      botToken: BOT_TOKEN,
      archiveChatId: ARCHIVE_CHAT_ID,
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
      return { status: response.status, text, body: parseBody(text) };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 710_001,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "710001:verify-contact",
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
            totp: totpAt(TOTP_SECRET, NOW_MS),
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

    const fulfilmentManager = await signIn("manager-fulfilment");

    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilmentManager.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quote = {
      draft_id: "draft-s04-t06-blocked-destination",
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
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, selected_deliverable_version) values ($1, $2, $3, $4, 'awaiting_delivery', 5, $5::jsonb, $6::jsonb, $7, $8, $9, 2)",
      [
        ORDER_ID,
        customerId,
        quote.draft_id,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({}),
        new Date(NOW_MS - 3 * 24 * 60 * 60_000).toISOString(),
        new Date(NOW_MS - 2 * 24 * 60 * 60_000).toISOString(),
        new Date(NOW_MS + 5 * 24 * 60 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
      [
        `${ORDER_ID}-deposit`,
        ORDER_ID,
        new Date(NOW_MS - 2 * 24 * 60 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
      [
        `${ORDER_ID}-final`,
        ORDER_ID,
        new Date(NOW_MS - 60 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 2, 'paper.zip', $3, $4, 94722, $5, $6)",
      [
        "deliverable-s04-t06-blocked-v2",
        ORDER_ID,
        `sha256-${"2".repeat(64)}`,
        ARCHIVE_CHAT_ID,
        FROZEN_ARCHIVE_FILE_ID,
        new Date(NOW_MS - 60 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'pending', $4)",
      [
        DELIVERY_WORK_ID,
        customerId,
        ORDER_ID,
        new Date(NOW_MS - 30 * 60_000).toISOString(),
      ],
    );

    // The Customer's only linked private chat is inactive: destination access
    // is unavailable before delivery begins.
    await database.query(
      "update customer_associations set active = false where telegram_id = $1",
      [CUSTOMER_ACTOR],
    );

    const processWork = async (workId: string) =>
      postPrivate("work/process", { action: "process-work", work_id: workId });

    const currentOrderVersion = async (): Promise<number> => {
      const rows = await database.query<{ version: number | string }>(
        "select version from orders where id = $1",
        [ORDER_ID],
      );
      return Number(rows.rows[0]?.version);
    };

    const readOrderDetail = async () => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: { Cookie: fulfilmentManager.cookie },
        }),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    const postRecovery = async (fields: Record<string, string>) => {
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) {
        form.append(key, value);
      }
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${ORDER_ID}/delivery-recovery`,
          {
            method: "POST",
            headers: {
              Cookie: fulfilmentManager.cookie,
              "X-CSRF-Token": fulfilmentManager.csrfToken,
            },
            body: form,
          },
        ),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    const totp = totpAt(TOTP_SECRET, NOW_MS);

    // 1. Processing finds no active destination: blocked without a send and
    // without losing the paid Order.
    const blockedAttempt = await processWork(DELIVERY_WORK_ID);
    expect(blockedAttempt.status).toBe(409);
    expect(blockedAttempt.body.outcome).toBe("delivery_blocked");
    expect(sentDocuments).toEqual([]);

    // The Manager view exposes the paid delivery problem even though no
    // send attempt was made.
    const problemView = await readOrderDetail();
    expect(problemView.status).toBe(200);
    expect(problemView.body.outcome).toBe("order_detail_read");
    expect(problemView.body.order.status).toBe("awaiting_delivery");
    expect(problemView.body.order.delivery_attempts).toEqual([]);
    expect(problemView.body.order.delivery_problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "destination_unavailable" }),
      ]),
    );

    // 2. Retry stays unavailable while destination access is still missing.
    const blockedRetry = await postRecovery({
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "destination still unavailable",
      totp,
    });
    expect(blockedRetry.status).toBe(409);
    expect(sentDocuments).toEqual([]);

    // 3. Once an authorized private chat is active again, the Manager retry
    // action schedules recovery instead of being blocked by unfinished work.
    await database.query(
      "insert into customer_associations (telegram_id, customer_id, active) values ($1, $2, true)",
      [AUTHORIZED_ACTOR, customerId],
    );
    const retry = await postRecovery({
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "destination restored",
      totp,
    });
    expect(retry.status).toBe(200);
    expect(retry.body.outcome).toBe("delivery_retry_scheduled");
    const retryWorkId = String(retry.body.work_id ?? "");
    expect(retryWorkId.length).toBeGreaterThan(0);

    // 4. The recovered send goes only to the restored authorized private chat.
    const deliveredAttempt = await processWork(retryWorkId);
    expect(deliveredAttempt.status).toBe(200);
    expect(deliveredAttempt.body.outcome).toBe("deliverable_delivered");
    expect(sentDocuments).toEqual([
      {
        chatId: String(AUTHORIZED_ACTOR),
        document: FROZEN_ARCHIVE_FILE_ID,
      },
    ]);

    // The original blocked work cannot dispatch a duplicate send.
    const staleReplay = await processWork(DELIVERY_WORK_ID);
    expect(staleReplay.body.outcome).toBe("already_processed");
    expect(sentDocuments).toHaveLength(1);

    const deliveredOrder = await database.query<{
      status: string;
      first_delivered_at: string | null;
      selected_deliverable_version: number | string;
    }>(
      "select status, first_delivered_at, selected_deliverable_version from orders where id = $1",
      [ORDER_ID],
    );
    expect(deliveredOrder.rows[0]?.status).toBe("delivered");
    expect(deliveredOrder.rows[0]?.first_delivered_at).not.toBeNull();
    expect(Number(deliveredOrder.rows[0]?.selected_deliverable_version)).toBe(
      2,
    );

    const finalView = await readOrderDetail();
    expect(finalView.body.order.delivery_problems).toEqual([]);

    // Delivery of the same paid Order creates no second charge or checkout.
    const installments = await database.query<{
      kind: string;
      status: string;
      amount: number | string;
    }>(
      "select kind, status, amount from installment_payments where order_id = $1 order by kind",
      [ORDER_ID],
    );
    expect(
      installments.rows.map((row) => ({
        kind: row.kind,
        status: row.status,
        amount: Number(row.amount),
      })),
    ).toEqual([
      { kind: "deposit", status: "settled", amount: 400 },
      { kind: "final_payment", status: "settled", amount: 400 },
    ]);
    const paymentAttempts = await database.query<{ count: number | string }>(
      "select count(*) as count from settlement_attempts where customer_id = $1",
      [customerId],
    );
    expect(Number(paymentAttempts.rows[0]?.count)).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
