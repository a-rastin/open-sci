import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const DECISION_MS = Date.parse("2026-12-26T09:02:00.000Z");
const CUSTOMER_ACTOR = 557_424_601;
const CUSTOMER_PHONE = "+989121242601";
const ORDER_ID = "order-s06-t01-cancelled-refund";
const DRAFT_ID = "draft-s06-t01-cancelled-refund";
const CHARGE_ID = "charge-s06-t01-deposit";
const ATTEMPT_ID = "attempt-s06-t01-deposit";
const SUPPORT_REQUEST =
  "Customer asked Support to cancel the Order before work is delivered";
const REASON = "Customer requested cancellation before any delivery";
const SENSITIVE_INTAKE = "confidential-s06-t01-thesis-title";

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

test("an authorized Manager sees a cancelled Order's status independently from its settled payment, unresolved refund, and refund attempt statuses in a redacted Order view", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const method = new URL(request.url).pathname.split("/").pop() ?? "";
        if (method === "refundStarPayment") {
          throw new Error("Telegram refund request timed out");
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
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
        {
          name: "manager-refunds",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["refund-decisions"],
        },
      ],
      database,
      now,
      botToken: "test-bot-token",
    });

    const verifyResponse = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "600001:verify-contact",
          },
          body: JSON.stringify({
            update_id: 600_001,
            action: "verify-contact",
            actor: { telegram_id: CUSTOMER_ACTOR },
            chat: { id: CUSTOMER_ACTOR, type: "private" },
            contact: {
              user_id: CUSTOMER_ACTOR,
              phone_number: CUSTOMER_PHONE,
            },
          }),
        },
      ),
    );
    expect(verifyResponse.status).toBe(200);
    const verified = (await verifyResponse.json()) as {
      outcome?: string;
      customer?: { id?: string };
    };
    expect(verified.outcome).toBe("customer_active");
    const customerId = String(verified.customer?.id ?? "");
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

    const fulfilmentManager = await signIn("manager-fulfilment");
    const pricesManager = await signIn("manager-prices");
    const refundsManager = await signIn("manager-refunds");

    // Initialize the owning Order view schema before seeding the scenario.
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
    const createdAt = new Date(NOW_MS - 2 * 60 * 60_000).toISOString();
    const acceptedAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const dueAt = new Date(NOW_MS + 6 * 24 * 60 * 60_000).toISOString();
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, 'in_progress', 1, $5::jsonb, $6::jsonb, $7, $8, $9)",
      [
        ORDER_ID,
        customerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({ title: SENSITIVE_INTAKE }),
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
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        CHARGE_ID,
        ORDER_ID,
        CUSTOMER_ACTOR,
        JSON.stringify({ amount: 400 }),
        createdAt,
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'settled', $7::jsonb, $8)",
      [
        ATTEMPT_ID,
        customerId,
        DRAFT_ID,
        `deposit:${DRAFT_ID}`,
        CUSTOMER_ACTOR,
        "payload-s06-t01-deposit",
        JSON.stringify({ prices: [{ label: "deposit", amount: 400 }] }),
        createdAt,
      ],
    );

    const postCancellation = (
      session: Session,
      fields: Record<string, string>,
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
            body: new URLSearchParams(fields),
          },
        ),
      );

    const validFields: Record<string, string> = {
      support_request: SUPPORT_REQUEST,
      decision: "approved",
      reason: REASON,
      version: "1",
      totp: totpAt(TOTP_SECRET, currentTime),
      refund_xtr_charge_id: CHARGE_ID,
    };

    // A Manager without the refund permission cannot approve the cancellation.
    const forbidden = await postCancellation(fulfilmentManager, validFields);
    expect(forbidden.status).toBe(403);

    // An active session without fresh TOTP MFA cannot approve it either.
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

    // The approved cancellation commits Order closure separately from the
    // refund attempt. Telegram's refund outcome is ambiguous (timeout), so the
    // Order is cancelled while the refund remains unresolved in review.
    currentTime = DECISION_MS;
    const cancellation = await postCancellation(refundsManager, {
      ...validFields,
      totp: totpAt(TOTP_SECRET, currentTime),
    });
    expect(cancellation.status).toBe(503);

    const readOrderDetail = async (session: Session | null) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: session ? { Cookie: session.cookie } : {},
        }),
      );
      const text = await response.text();
      return { status: response.status, text, body: parseBody(text) };
    };

    // A Manager without the fulfilment permission cannot read the Order view.
    const deniedRead = await readOrderDetail(pricesManager);
    expect(deniedRead.status).toBe(403);
    expect(deniedRead.text).not.toContain(CHARGE_ID);
    expect(deniedRead.text).not.toContain(SENSITIVE_INTAKE);

    const detail = await readOrderDetail(fulfilmentManager);
    expect(detail.status).toBe(200);
    expect(detail.body.outcome).toBe("order_detail_read");

    const orderView =
      detail.body.order && typeof detail.body.order === "object"
        ? (detail.body.order as Record<string, any>)
        : detail.body;

    // Order lifecycle status is cancelled, while payment settlement, refund
    // request, and outgoing refund attempt keep their own independent states.
    expect(orderView.id).toBe(ORDER_ID);
    expect(orderView.status).toBe("cancelled");
    expect(orderView.payments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "deposit",
          status: "settled",
          amount: 400,
        }),
      ]),
    );
    expect(orderView.refund_requests).toHaveLength(1);
    expect(orderView.refund_requests[0]).toMatchObject({
      status: "in_review",
    });
    expect(orderView.refund_requests[0].attempts).toEqual([
      expect.objectContaining({ status: "in_review" }),
    ]);

    // The Manager view and its appended audit record expose no raw Telegram
    // charge identifier or Customer intake content.
    expect(detail.text).not.toContain(CHARGE_ID);
    const auditRows = (
      await database.query<{
        manager: string;
        role: string;
        target: string;
        reason: string;
        created_at: string | Date;
      }>(
        "select manager, role, target, reason, created_at from audit_entries where manager = $1 order by id",
        ["manager-fulfilment"],
      )
    ).rows;
    const viewAudit = auditRows.find((row) =>
      row.target.includes(ORDER_ID),
    );
    expect(viewAudit).toBeTruthy();
    expect(viewAudit?.role.length).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(String(viewAudit?.created_at)))).toBe(false);
    const auditText = JSON.stringify(viewAudit);
    expect(auditText).not.toContain(CHARGE_ID);
    expect(auditText).not.toContain(SENSITIVE_INTAKE);
  } finally {
    await database.close();
  }
}, 30_000);
