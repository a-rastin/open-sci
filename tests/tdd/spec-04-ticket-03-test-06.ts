import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-03-01T08:00:00.000Z");
const ACCEPT_MS = Date.parse("2026-03-01T08:20:00.000Z");
const EXACT_DUE_MS = Date.parse("2026-03-08T08:20:00.000Z");
const PAST_DUE_MS = EXACT_DUE_MS + 60_000;
const EXPECTED_ACCEPTED_AT = "2026-03-01T08:20:00.000Z";
const EXPECTED_DUE_AT = "2026-03-08T08:20:00.000Z";
const CUSTOMER_ACTOR = 557_416_001;
const CUSTOMER_PHONE = "+989121241601";
const ORDER_ID = "order-s04-t03-overdue-separate";

type DrfResponse = {
  status: number;
  body: Record<string, any>;
};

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
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

test("an accepted Order is not overdue at the exact due instant and displays overdue after the clock passes due, without becoming ready or changing lifecycle state automatically", async () => {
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
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
      ],
      database,
      now,
    });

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
        update_id: 566_000,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "566000:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const draftId = `draft-${ORDER_ID}`;
    const quote = {
      draft_id: draftId,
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
    const stagedId = `staged-${ORDER_ID}`;
    const intake = {
      source_document: {
        staged_id: stagedId,
        content_type: "application/pdf",
        byte_length: 512,
      },
    };
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)",
      [
        ORDER_ID,
        customerId,
        draftId,
        quote.service,
        "awaiting_manager_acceptance",
        1,
        JSON.stringify(quote),
        JSON.stringify(intake),
        new Date(NOW_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
      [`${ORDER_ID}-deposit`, ORDER_ID, 400, new Date(NOW_MS).toISOString()],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
      [`${ORDER_ID}-final`, ORDER_ID, 400, new Date(NOW_MS).toISOString()],
    );
    await database.query(
      "insert into order_files (id, order_id, draft_id, content_type, byte_length, telegram_file_id, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
      [
        stagedId,
        ORDER_ID,
        draftId,
        "application/pdf",
        512,
        `archive-${ORDER_ID}`,
        new Date(NOW_MS).toISOString(),
      ],
    );

    const signIn = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-fulfilment",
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

    const readManagerOrder = async (session: Session): Promise<Record<string, any>> => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      return (body.order ?? body) as Record<string, any>;
    };

    const readCustomerOrder = async (): Promise<Record<string, any>> => {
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

    const finalPayment = (order: Record<string, any>) =>
      (Array.isArray(order.installments) ? order.installments : []).find(
        (installment: Record<string, any>) => installment.kind === "final_payment",
      );

    currentTime = ACCEPT_MS;
    const acceptanceSession = await signIn();
    const accepted = await handleDashboardRequest(
      new Request(`https://shop.example/managers/orders/${ORDER_ID}/accept`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: acceptanceSession.cookie,
          "X-CSRF-Token": acceptanceSession.csrfToken,
        },
        body: new URLSearchParams({ version: "1" }),
      }),
    );
    expect([200, 204]).toContain(accepted.status);

    const afterAcceptance = await readCustomerOrder();
    expect(afterAcceptance.status).toBe("in_progress");
    expect(afterAcceptance.version).toBe(2);
    expect(afterAcceptance.accepted_at).toBe(EXPECTED_ACCEPTED_AT);
    expect(afterAcceptance.due_at).toBe(EXPECTED_DUE_AT);
    expect(afterAcceptance.overdue).toBe(false);
    expect(finalPayment(afterAcceptance)?.status).toBe("outstanding");

    // At the exact due instant the Order is due but not yet overdue, and it
    // remains in progress with Final Payment still outstanding.
    currentTime = EXACT_DUE_MS;
    const dueInstantSession = await signIn();
    const customerAtDue = await readCustomerOrder();
    expect(customerAtDue.status).toBe("in_progress");
    expect(customerAtDue.version).toBe(2);
    expect(customerAtDue.accepted_at).toBe(EXPECTED_ACCEPTED_AT);
    expect(customerAtDue.due_at).toBe(EXPECTED_DUE_AT);
    expect(customerAtDue.overdue).toBe(false);
    expect(finalPayment(customerAtDue)?.status).toBe("outstanding");
    const managerAtDue = await readManagerOrder(dueInstantSession);
    expect(managerAtDue.status).toBe("in_progress");
    expect(managerAtDue.version).toBe(2);
    expect(managerAtDue.overdue).toBe(false);

    // Once the clock passes the due instant, overdue is shown separately from
    // the lifecycle state; advancing the clock neither marks the Order ready
    // nor changes its status or version automatically.
    currentTime = PAST_DUE_MS;
    const pastDueSession = await signIn();
    const customerPastDue = await readCustomerOrder();
    expect(customerPastDue.status).toBe("in_progress");
    expect(customerPastDue.version).toBe(2);
    expect(customerPastDue.accepted_at).toBe(EXPECTED_ACCEPTED_AT);
    expect(customerPastDue.due_at).toBe(EXPECTED_DUE_AT);
    expect(customerPastDue.overdue).toBe(true);
    expect(finalPayment(customerPastDue)?.status).toBe("outstanding");
    const managerPastDue = await readManagerOrder(pastDueSession);
    expect(managerPastDue.status).toBe("in_progress");
    expect(managerPastDue.version).toBe(2);
    expect(managerPastDue.overdue).toBe(true);
  } finally {
    await database.close();
  }
}, 30_000);
