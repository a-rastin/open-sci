import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-09T09:00:00.000Z");
const DECISION_MS = Date.parse("2026-03-09T09:01:00.000Z");
const CUSTOMER_ACTOR = 557_424_071;
const CUSTOMER_PHONE = "+989121242471";
const ORDER_ID = "order-s04-t07-cancel-refusal";
const SUPPORT_REQUEST =
  "Customer asked Support to cancel the Order before work is delivered";
const DECLINE_REASON = "Customer decided to continue with the Order";

type Session = { cookie: string; csrfToken: string };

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

test("a Manager records a Customer Cancellation Support request and can decline it with refund permission, fresh MFA and the expected Order version, leaving lifecycle state unchanged and distinct from Order Rejection", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);
    const externalCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        externalCalls.push(
          input instanceof Request ? input.url : String(input),
        );
        return Response.json({ ok: true, result: true });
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
      botToken: "test-bot-token",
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
        update_id: 707_001,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "707001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const quote = {
      draft_id: "draft-s04-t07-cancel-refusal",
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
    const createdAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 6 * 24 * 60 * 60_000).toISOString();
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, 'in_progress', 1, $5::jsonb, $6::jsonb, $7, $8, $9)",
      [
        ORDER_ID,
        customerId,
        quote.draft_id,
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

    // Initialize the Manager order-access schema before seeding assertions.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilmentManager.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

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

    const postCancellation = (
      session: Session | null,
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${ORDER_ID}/cancellation`,
          {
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
          },
        ),
      );

    const readAuditEntries = async () =>
      (
        await database.query<{
          manager: string;
          role: string;
          target: string;
          reason: string;
        }>(
          "select manager, role, target, reason from audit_entries where target = $1 order by id",
          [ORDER_ID],
        )
      ).rows;

    const before = await readCustomerOrderDetail();
    expect(before.status).toBe("in_progress");
    expect(before.version).toBe(1);
    expect(before.accepted_at).toBe(acceptedAt);
    expect(before.due_at).toBe(dueAt);
    expect(before.first_delivered_at).toBeNull();
    const managerBefore = await readManagerOrderDetail();
    expect(managerBefore.cancellation ?? null).toBeNull();

    const validFields = {
      support_request: SUPPORT_REQUEST,
      decision: "declined",
      reason: DECLINE_REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
    };

    // A Manager without the refund permission cannot record or decline a
    // Customer Cancellation request.
    const unauthorised = await postCancellation(
      fulfilmentManager,
      validFields,
    );
    expect(unauthorised.status).toBe(403);

    const missingMfa = await postCancellation(refundsManager, {
      ...validFields,
      totp: "",
    });
    expect(missingMfa.status).toBe(403);

    const staleMfa = await postCancellation(refundsManager, {
      ...validFields,
      totp: totpAt(TOTP_SECRET, currentTime - 60_000),
    });
    expect(staleMfa.status).toBe(403);

    const staleVersion = await postCancellation(refundsManager, {
      ...validFields,
      version: "2",
    });
    expect(staleVersion.status).toBe(409);

    const missingSupportRequest = await postCancellation(refundsManager, {
      ...validFields,
      support_request: "   ",
    });
    expect(missingSupportRequest.status).toBe(422);

    const missingReason = await postCancellation(refundsManager, {
      ...validFields,
      reason: "",
    });
    expect(missingReason.status).toBe(422);

    expect(await readAuditEntries()).toHaveLength(0);
    const unchanged = await readCustomerOrderDetail();
    expect(unchanged.status).toBe("in_progress");
    expect(unchanged.version).toBe(1);
    expect(unchanged.accepted_at).toBe(acceptedAt);
    expect(unchanged.due_at).toBe(dueAt);
    expect(externalCalls).toHaveLength(0);

    // With refund permission, fresh MFA, and the current version, the Manager
    // records the Support request and declines the cancellation without
    // changing the Order lifecycle state or refunding anything.
    currentTime = DECISION_MS;
    const declined = await postCancellation(refundsManager, {
      support_request: SUPPORT_REQUEST,
      decision: "declined",
      reason: DECLINE_REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(declined.status).toBe(200);
    const declinedBody = parseBody(await declined.text());
    expect(declinedBody.outcome).toBe("customer_cancellation_declined");
    expect(declinedBody.order).toMatchObject({
      id: ORDER_ID,
      status: "in_progress",
      version: 2,
    });
    expect(declinedBody.cancellation).toMatchObject({
      support_request: SUPPORT_REQUEST,
      decision: "declined",
      reason: DECLINE_REASON,
      decided_at: new Date(DECISION_MS).toISOString(),
    });

    const afterDecline = await readCustomerOrderDetail();
    expect(afterDecline.status).toBe("in_progress");
    expect(afterDecline.version).toBe(2);
    expect(afterDecline.accepted_at).toBe(acceptedAt);
    expect(afterDecline.due_at).toBe(dueAt);
    expect(afterDecline.first_delivered_at).toBeNull();

    const managerAfter = await readManagerOrderDetail();
    expect(managerAfter.status).toBe("in_progress");
    expect(managerAfter.version).toBe(2);
    expect(managerAfter.cancellation).toMatchObject({
      support_request: SUPPORT_REQUEST,
      decision: "declined",
      reason: DECLINE_REASON,
      decided_at: new Date(DECISION_MS).toISOString(),
    });

    const afterDeclineStatus = await readCustomerOrderStatus();
    expect(afterDeclineStatus.order).toMatchObject({
      id: ORDER_ID,
      status: "in_progress",
    });
    expect(afterDeclineStatus.refunds).toEqual([]);

    const auditEntries = await readAuditEntries();
    expect(
      auditEntries.some(
        (entry) =>
          entry.manager === "manager-refunds" &&
          entry.target === ORDER_ID &&
          /customer_cancellation_declined/i.test(entry.reason) &&
          entry.reason.includes(DECLINE_REASON),
      ),
    ).toBe(true);
    expect(externalCalls).toHaveLength(0);

    // Replaying the declined decision with the stale version cannot overwrite
    // the recorded decision, add another audit entry, or move the Order.
    const replayStale = await postCancellation(refundsManager, {
      support_request: SUPPORT_REQUEST,
      decision: "declined",
      reason: DECLINE_REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(replayStale.status).toBe(409);
    expect(await readAuditEntries()).toHaveLength(1);
    const afterReplay = await readCustomerOrderDetail();
    expect(afterReplay.status).toBe("in_progress");
    expect(afterReplay.version).toBe(2);
    expect(externalCalls).toHaveLength(0);
  } finally {
    await database.close();
  }
}, 30_000);
