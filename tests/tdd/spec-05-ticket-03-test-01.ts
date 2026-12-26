import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const SUBMIT_FREE_MS = Date.parse("2026-02-28T08:00:00.000Z");
const WITHDRAW_FIRST_MS = Date.parse("2026-02-28T08:05:00.000Z");
const SUBMIT_REPLACEMENT_MS = Date.parse("2026-02-28T09:00:00.000Z");
const WITHDRAW_REPLACEMENT_MS = Date.parse("2026-02-28T09:30:00.000Z");
const CONFIRM_SOURCE_MS = Date.parse("2026-02-28T08:00:00.000Z");
const REVIEW_MS = Date.parse("2026-02-28T08:10:00.000Z");
const CONFIRM_MS = Date.parse("2026-02-28T08:20:00.000Z");
const AFTER_CONFIRM_MS = Date.parse("2026-02-28T09:00:00.000Z");
const OWNER_ACTOR = 561_570_301;
const OWNER_PHONE = "+989121257301";
const WITHDRAW_ORDER_ID = "order-s05-t03-withdraw-free";
const CONFIRMED_ORDER_ID = "order-s05-t03-withdraw-after-confirm";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const HOUR_MS = 60 * 60_000;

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

test("the owning Customer can withdraw an open Revision Request before confirmation, closing it as withdrawn through Customer and Manager reads and releasing an unconsumed Free Revision reservation so a replacement request before the cutoff is free while one at the cutoff is paid, and withdrawal is refused after confirmation", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = SUBMIT_FREE_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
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
      now: () => new Date(currentTimeMs),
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
        update_id: 818_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "818001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const seedDeliveredOrder = async (orderId: string) => {
      const quote = {
        draft_id: `draft-${orderId}`,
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
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at, first_delivered_at, free_revision_closes_at) values ($1, $2, $3, $4, 'delivered', 4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)",
        [
          orderId,
          customerId,
          quote.draft_id,
          quote.service,
          JSON.stringify(quote),
          JSON.stringify({}),
          new Date(DELIVERED_AT_MS - 3 * 24 * HOUR_MS).toISOString(),
          new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
          new Date(DELIVERED_AT_MS + 5 * 24 * HOUR_MS).toISOString(),
          new Date(DELIVERED_AT_MS).toISOString(),
          new Date(CUTOFF_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
        [
          `${orderId}-deposit`,
          orderId,
          new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
        [
          `${orderId}-final`,
          orderId,
          new Date(DELIVERED_AT_MS - HOUR_MS).toISOString(),
        ],
      );
    };

    await seedDeliveredOrder(WITHDRAW_ORDER_ID);
    await seedDeliveredOrder(CONFIRMED_ORDER_ID);

    const submitRevision = (
      orderId: string,
      updateId: number,
      content = REVISION_TEXT,
    ) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          order_id: orderId,
          content,
        },
        `${updateId}:submit-revision-request`,
      );

    const withdrawRevision = (revisionId: string, updateId: number) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "withdraw-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          revision_request_id: revisionId,
        },
        `${updateId}:withdraw-revision-request`,
      );

    const readCustomerOrder = async (orderId: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const signInManager = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, currentTimeMs),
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

    const readManagerOrder = async (session: Session, orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const postRevisionAction = (
      session: Session,
      revisionId: string,
      action: "review" | "confirm",
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request(
          `https://shop.example/managers/revision-requests/${revisionId}/${action}`,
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

    // A timely Free Revision is reserved by submission, then withdrawn before
    // confirmation, closing the request and releasing the reservation.
    currentTimeMs = SUBMIT_FREE_MS;
    const firstSubmitted = await submitRevision(WITHDRAW_ORDER_ID, 818_010);
    expect(firstSubmitted.status).toBe(200);
    expect(firstSubmitted.body.outcome).toBe("revision_request_submitted");
    const firstRevision = firstSubmitted.body.revision_request as Record<string, any>;
    expect(firstRevision).toMatchObject({
      order_id: WITHDRAW_ORDER_ID,
      status: "open",
      kind: "free",
      fee_stars: 0,
    });

    currentTimeMs = WITHDRAW_FIRST_MS;
    const firstWithdrawn = await withdrawRevision(firstRevision.id, 818_011);
    expect(firstWithdrawn.status).toBe(200);
    expect(firstWithdrawn.body.outcome).toBe("revision_request_withdrawn");
    expect(firstWithdrawn.body.revision_request).toMatchObject({
      id: firstRevision.id,
      order_id: WITHDRAW_ORDER_ID,
      status: "withdrawn",
      kind: "free",
      fee_stars: 0,
      confirmed_at: null,
      due_at: null,
    });

    const fulfilment = await signInManager("manager-fulfilment");
    const customerDetailAfterWithdraw = await readCustomerOrder(WITHDRAW_ORDER_ID);
    const managerDetailAfterWithdraw = await readManagerOrder(
      fulfilment,
      WITHDRAW_ORDER_ID,
    );
    for (const detail of [
      customerDetailAfterWithdraw,
      managerDetailAfterWithdraw,
    ]) {
      const closed = detail.revision_requests.find(
        (revision: Record<string, any>) => revision.id === firstRevision.id,
      );
      expect(closed).toMatchObject({
        id: firstRevision.id,
        status: "withdrawn",
        kind: "free",
        fee_stars: 0,
        confirmed_at: null,
        due_at: null,
      });
    }

    // The released reservation makes a replacement request inside the original
    // window free again.
    currentTimeMs = SUBMIT_REPLACEMENT_MS;
    const replacementSubmitted = await submitRevision(
      WITHDRAW_ORDER_ID,
      818_012,
    );
    expect(replacementSubmitted.status).toBe(200);
    expect(replacementSubmitted.body.outcome).toBe("revision_request_submitted");
    const replacement = replacementSubmitted.body.revision_request as Record<string, any>;
    expect(replacement.id).not.toBe(firstRevision.id);
    expect(replacement).toMatchObject({
      order_id: WITHDRAW_ORDER_ID,
      status: "open",
      kind: "free",
      fee_stars: 0,
    });

    currentTimeMs = WITHDRAW_REPLACEMENT_MS;
    const replacementWithdrawn = await withdrawRevision(replacement.id, 818_013);
    expect(replacementWithdrawn.status).toBe(200);
    expect(replacementWithdrawn.body.outcome).toBe("revision_request_withdrawn");

    // Once the original delivery window closes, the released reservation does
    // not make a later request free; assessment uses the new submission time.
    currentTimeMs = CUTOFF_MS;
    const atCutoffSubmitted = await submitRevision(WITHDRAW_ORDER_ID, 818_014);
    expect(atCutoffSubmitted.status).toBe(200);
    expect(atCutoffSubmitted.body.outcome).toBe("revision_request_submitted");
    const atCutoffRevision = atCutoffSubmitted.body.revision_request as Record<string, any>;
    expect(atCutoffRevision).toMatchObject({
      order_id: WITHDRAW_ORDER_ID,
      status: "open",
      kind: "paid",
      fee_stars: 350,
      submitted_at: new Date(CUTOFF_MS).toISOString(),
    });

    const detailAfterCutoff = await readCustomerOrder(WITHDRAW_ORDER_ID);
    expect(detailAfterCutoff.revision_requests).toHaveLength(3);
    expect(
      detailAfterCutoff.revision_requests.map(
        (revision: Record<string, any>) => revision.status,
      ),
    ).toEqual(["withdrawn", "withdrawn", "open"]);
    expect(
      detailAfterCutoff.revision_requests.map(
        (revision: Record<string, any>) => revision.kind,
      ),
    ).toEqual(["free", "free", "paid"]);

    // Withdrawal cannot close a request after Manager confirmation.
    currentTimeMs = CONFIRM_SOURCE_MS;
    const confirmableSubmitted = await submitRevision(
      CONFIRMED_ORDER_ID,
      818_020,
    );
    expect(confirmableSubmitted.status).toBe(200);
    const confirmable = confirmableSubmitted.body.revision_request as Record<string, any>;
    expect(confirmable).toMatchObject({
      order_id: CONFIRMED_ORDER_ID,
      status: "open",
      kind: "free",
    });

    currentTimeMs = REVIEW_MS;
    const reviewed = await postRevisionAction(
      fulfilment,
      confirmable.id,
      "review",
      { content_version: "1" },
    );
    expect(reviewed.status).toBe(200);

    currentTimeMs = CONFIRM_MS;
    const confirmed = await postRevisionAction(
      fulfilment,
      confirmable.id,
      "confirm",
      { content_version: "1" },
    );
    expect(confirmed.status).toBe(200);
    expect(parseBody(await confirmed.text()).outcome).toBe(
      "revision_request_confirmed",
    );

    currentTimeMs = AFTER_CONFIRM_MS;
    const lateWithdraw = await withdrawRevision(confirmable.id, 818_021);
    expect(lateWithdraw.status).toBe(409);
    expect(lateWithdraw.body.outcome).toBe("conflict");

    const detailAfterLateWithdraw = await readCustomerOrder(CONFIRMED_ORDER_ID);
    expect(detailAfterLateWithdraw.revision_requests).toHaveLength(1);
    expect(detailAfterLateWithdraw.revision_requests[0]).toMatchObject({
      id: confirmable.id,
      status: "confirmed",
      confirmed_at: new Date(CONFIRM_MS).toISOString(),
      due_at: new Date(CONFIRM_MS + 96 * HOUR_MS).toISOString(),
    });
  } finally {
    await database.close();
  }
}, 30_000);
