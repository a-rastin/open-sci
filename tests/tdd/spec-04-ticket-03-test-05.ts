import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-11T09:00:00.000Z");
const ACCEPT_MS = Date.parse("2026-02-11T09:10:00.000Z");
const CUSTOMER_ACTOR = 557_415_001;
const CUSTOMER_PHONE = "+989121241501";
const ORDER_ID = "order-s04-t03-title-acceptance-race";
const ORIGINAL_TITLE = "عنوان پروپوزال پیش از ویرایش";
const EDITED_TITLE = "عنوان پروپوزال اصلاح‌شده پیش از پذیرش";
const LATE_TITLE = "عنوان دیررس نباید عنوان پذیرفته‌شده را تغییر دهد";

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

test("a Customer title edit advances the version so a Manager decision with the stale expected version is rejected without a decision, and after acceptance a title edit is rejected while acceptance and history retain the accepted title", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const now = () => new Date(currentTime);

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });

    let nextUpdateId = 564_500;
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

    const verifyUpdateId = nextUpdateId++;
    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: verifyUpdateId,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      `${verifyUpdateId}:verify-contact`,
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const quote = {
      draft_id: `draft-${ORDER_ID}`,
      draft_version: 1,
      service: "thesis-proposal-writing",
      degree: "all",
      option: "standard",
      total: 800,
      delivery_days: 7,
      deposit_amount: 400,
      final_payment_amount: 400,
      catalog_version: 1,
    };
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, quote, intake, created_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)",
      [
        ORDER_ID,
        customerId,
        quote.draft_id,
        quote.service,
        "awaiting_manager_acceptance",
        JSON.stringify(quote),
        JSON.stringify({ title: ORIGINAL_TITLE }),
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

    const signInResponse = await handleDashboardRequest(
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
    expect(signInResponse.status).toBe(204);
    const cookies = signInResponse.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0]);
    const sessionCookie =
      cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    const csrfCookie =
      cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
    expect(sessionCookie).not.toBe("");
    expect(csrfCookie).not.toBe("");
    const managerSession: Session = {
      cookie: `${sessionCookie}; ${csrfCookie}`,
      csrfToken: csrfCookie.slice("manager_csrf=".length),
    };

    const readManagerOrder = async (): Promise<Record<string, any>> => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: { Cookie: managerSession.cookie },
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

    const postAccept = (expectedVersion: unknown) =>
      handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}/accept`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: managerSession.cookie,
            "X-CSRF-Token": managerSession.csrfToken,
          },
          body: new URLSearchParams({ version: String(expectedVersion) }),
        }),
      );

    const editTitle = (version: number, title: string): Promise<DrfResponse> => {
      const updateId = nextUpdateId++;
      return postPrivate(
        "orders/title",
        {
          update_id: updateId,
          action: "edit-order-title",
          actor: { telegram_id: CUSTOMER_ACTOR },
          chat: { id: CUSTOMER_ACTOR, type: "private" },
          order_id: ORDER_ID,
          version,
          title,
        },
        `${updateId}:edit-order-title`,
      );
    };

    const countAcceptanceAudit = async (): Promise<number> => {
      const rows = await database.query<{ count: number }>(
        "select count(*)::int as count from audit_entries where target = $1 and reason = 'order_accepted'",
        [ORDER_ID],
      );
      return Number(rows.rows[0]?.count ?? 0);
    };

    // The Manager reviews the current Order version before deciding.
    const reviewedBeforeEdit = await readManagerOrder();
    expect(reviewedBeforeEdit.status).toBe("awaiting_manager_acceptance");
    expect(reviewedBeforeEdit.intake?.title).toBe(ORIGINAL_TITLE);
    expect(reviewedBeforeEdit.version).toBe(1);

    // The owning Customer edits the title, advancing the Order version.
    const editResponse = await editTitle(1, EDITED_TITLE);
    expect(editResponse.status).toBe(200);
    expect(editResponse.body.outcome).toBe("order_title_updated");

    const reviewedAfterEdit = await readManagerOrder();
    expect(reviewedAfterEdit.version).toBe(2);
    expect(reviewedAfterEdit.intake?.title).toBe(EDITED_TITLE);

    // A Manager decision using the stale expected version from before the edit
    // is rejected, leaving the Order awaiting acceptance with no decision.
    const staleAccept = await postAccept(reviewedBeforeEdit.version);
    expect(staleAccept.status).toBe(409);
    expect(await countAcceptanceAudit()).toBe(0);

    const afterStaleAccept = await readCustomerOrder();
    expect(afterStaleAccept.status).toBe("awaiting_manager_acceptance");
    expect(afterStaleAccept.version).toBe(2);
    expect(afterStaleAccept.intake?.title).toBe(EDITED_TITLE);

    // The Manager accepts using the version that reflects the edited title.
    currentTime = ACCEPT_MS;
    const accepted = await postAccept(reviewedAfterEdit.version);
    expect([200, 204]).toContain(accepted.status);
    expect(await countAcceptanceAudit()).toBe(1);

    const acceptedOrder = await readManagerOrder();
    expect(acceptedOrder.status).toBe("in_progress");
    expect(acceptedOrder.version).toBe(3);
    expect(acceptedOrder.intake?.title).toBe(EDITED_TITLE);

    // Once accepted, a Customer title edit cannot overwrite the accepted
    // title and is rejected, while acceptance and history retain it.
    const lateEdit = await editTitle(acceptedOrder.version, LATE_TITLE);
    expect(lateEdit.status).toBe(409);

    const finalManagerOrder = await readManagerOrder();
    expect(finalManagerOrder.status).toBe("in_progress");
    expect(finalManagerOrder.version).toBe(3);
    expect(finalManagerOrder.intake?.title).toBe(EDITED_TITLE);

    const finalHistoryOrder = await readCustomerOrder();
    expect(finalHistoryOrder.status).toBe("in_progress");
    expect(finalHistoryOrder.version).toBe(3);
    expect(finalHistoryOrder.intake?.title).toBe(EDITED_TITLE);
  } finally {
    await database.close();
  }
}, 30_000);
