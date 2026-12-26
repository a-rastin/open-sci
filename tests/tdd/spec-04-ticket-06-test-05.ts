import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-12T10:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_061;
const CUSTOMER_PHONE = "+989121242461";
const ARCHIVE_CHAT_ID = -1001987654326;
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t06-gateway-ambiguity";
const DELIVERY_WORK_ID = "work-s04-t06-gateway-ambiguity";
const FROZEN_ARCHIVE_FILE_ID = "s04-t06-archive-paper-gateway-v2";
const SENT_MESSAGE_ID = 99_520;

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

test("a gateway error response from a paid Deliverable send is ambiguous rather than a known failure: Manager retry is blocked until an audited resolution, and the same package later delivers without a second charge", async () => {
  const database = new PGlite();

  try {
    const sentDocuments: SentDocument[] = [];
    let sendCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/sendDocument")) {
          sendCalls += 1;
          const payload = parseBody(await request.clone().text());
          const chatId = String(payload.chat_id ?? "");
          const document =
            typeof payload.document === "string" ? payload.document : "";
          sentDocuments.push({ chatId, document });

          if (sendCalls === 1) {
            // A gateway error response carries no Telegram ok:false decision,
            // so it is no proof that the send failed.
            return new Response("<html><body>502 Bad Gateway</body></html>", {
              status: 502,
              headers: { "Content-Type": "text/html" },
            });
          }

          return Response.json({
            ok: true,
            result: {
              message_id: SENT_MESSAGE_ID,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(NOW_MS / 1000),
              document: {
                file_id: document,
                file_unique_id: "s04-t06-gateway-delivered-unique",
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
        update_id: 713_001,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "713001:verify-contact",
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
      draft_id: "draft-s04-t06-gateway-ambiguity",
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
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, $4, 94751, $5, $6)",
      [
        "deliverable-s04-t06-gateway-v1",
        ORDER_ID,
        `sha256-${"1".repeat(64)}`,
        ARCHIVE_CHAT_ID,
        "s04-t06-archive-paper-gateway-v1",
        new Date(NOW_MS - 90 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 2, 'paper.zip', $3, $4, 94752, $5, $6)",
      [
        "deliverable-s04-t06-gateway-v2",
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

    // 1. The paid send gets a gateway error without Telegram's own
    // rejection: ambiguous review, not proof of failure or receipt.
    const gatewayAttempt = await processWork(DELIVERY_WORK_ID);
    expect(gatewayAttempt.status).toBe(503);
    expect(gatewayAttempt.body.outcome).toBe("delivery_review");
    expect(sentDocuments).toEqual([
      {
        chatId: String(CUSTOMER_ACTOR),
        document: FROZEN_ARCHIVE_FILE_ID,
      },
    ]);

    const afterGatewayError = await database.query<{
      status: string;
      first_delivered_at: string | null;
    }>("select status, first_delivered_at from orders where id = $1", [
      ORDER_ID,
    ]);
    expect(afterGatewayError.rows[0]?.status).toBe("awaiting_delivery");
    expect(afterGatewayError.rows[0]?.first_delivered_at).toBeNull();

    // Replaying the work never resends automatically.
    const replay = await processWork(DELIVERY_WORK_ID);
    expect(replay.status).toBe(200);
    expect(replay.body.outcome).toBe("already_processed");
    expect(sentDocuments).toHaveLength(1);

    // The Manager view exposes the ambiguous attempt for resolution.
    const problemView = await readOrderDetail();
    expect(problemView.status).toBe(200);
    expect(problemView.body.outcome).toBe("order_detail_read");
    expect(problemView.body.order.delivery_attempts).toEqual([
      expect.objectContaining({
        status: "review",
        destination_chat_id: CUSTOMER_ACTOR,
        archive_file_id: FROZEN_ARCHIVE_FILE_ID,
      }),
    ]);

    // A new send is blocked while the gateway error is unresolved.
    const retryWhileAmbiguous = await postRecovery({
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "try sending again",
      totp,
    });
    expect(retryWhileAmbiguous.status).toBe(409);
    expect(sentDocuments).toHaveLength(1);

    // Audited Manager resolution lets recovery proceed without a charge.
    const resolutionReason =
      "Telegram evidence confirms the gateway-failed send did not arrive";
    const resolved = await postRecovery({
      action: "resolve-ambiguous",
      version: String(await currentOrderVersion()),
      resolution: "not_delivered",
      reason: resolutionReason,
      totp,
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.outcome).toBe("ambiguous_delivery_resolved");
    const resolutionAudit = await database.query<{ reason: string }>(
      "select reason from audit_entries where target = $1 and reason like $2",
      [ORDER_ID, `%${resolutionReason}%`],
    );
    expect(resolutionAudit.rows.length).toBeGreaterThan(0);

    // The recovered attempt delivers the same frozen package to the same
    // authorized destination.
    const retry = await postRecovery({
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "resolved gateway ambiguity",
      totp,
    });
    expect(retry.status).toBe(200);
    expect(retry.body.outcome).toBe("delivery_retry_scheduled");
    const retryWorkId = String(retry.body.work_id ?? "");
    expect(retryWorkId.length).toBeGreaterThan(0);

    const deliveredAttempt = await processWork(retryWorkId);
    expect(deliveredAttempt.status).toBe(200);
    expect(deliveredAttempt.body.outcome).toBe("deliverable_delivered");
    expect(sentDocuments).toEqual([
      {
        chatId: String(CUSTOMER_ACTOR),
        document: FROZEN_ARCHIVE_FILE_ID,
      },
      {
        chatId: String(CUSTOMER_ACTOR),
        document: FROZEN_ARCHIVE_FILE_ID,
      },
    ]);

    const deliveredOrder = await database.query<{
      status: string;
      first_delivered_at: string | null;
      free_revision_closes_at: string | null;
      selected_deliverable_version: number | string;
    }>(
      "select status, first_delivered_at, free_revision_closes_at, selected_deliverable_version from orders where id = $1",
      [ORDER_ID],
    );
    expect(deliveredOrder.rows[0]?.status).toBe("delivered");
    expect(deliveredOrder.rows[0]?.first_delivered_at).not.toBeNull();
    expect(deliveredOrder.rows[0]?.free_revision_closes_at).not.toBeNull();
    expect(Number(deliveredOrder.rows[0]?.selected_deliverable_version)).toBe(
      2,
    );

    const attempts = await database.query<{
      status: string;
      destination_chat_id: number | string;
      archive_file_id: string;
      telegram_message_id: number | string | null;
    }>(
      "select status, destination_chat_id, archive_file_id, telegram_message_id from delivery_attempts where customer_id = $1 order by created_at, id",
      [customerId],
    );
    expect(attempts.rows).toHaveLength(2);
    expect(
      attempts.rows.map((attempt) => ({
        status: attempt.status,
        destination: Number(attempt.destination_chat_id),
        archiveFileId: attempt.archive_file_id,
      })),
    ).toEqual([
      {
        status: "failed",
        destination: CUSTOMER_ACTOR,
        archiveFileId: FROZEN_ARCHIVE_FILE_ID,
      },
      {
        status: "succeeded",
        destination: CUSTOMER_ACTOR,
        archiveFileId: FROZEN_ARCHIVE_FILE_ID,
      },
    ]);
    const succeeded = attempts.rows.find(
      (attempt) => attempt.status === "succeeded",
    );
    expect(Number(succeeded?.telegram_message_id)).toBe(SENT_MESSAGE_ID);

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
