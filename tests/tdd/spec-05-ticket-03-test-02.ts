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
const SUBMIT_MS = Date.parse("2026-02-28T08:00:00.000Z");
const DECLINE_MS = Date.parse("2026-02-28T08:15:00.000Z");
const REVIEW_MS = Date.parse("2026-02-28T08:10:00.000Z");
const CONFIRM_MS = Date.parse("2026-02-28T08:20:00.000Z");
const AFTER_CONFIRM_MS = Date.parse("2026-02-28T09:00:00.000Z");
const OWNER_ACTOR = 561_570_302;
const OWNER_PHONE = "+989121257302";
const DECLINE_ORDER_ID = "order-s05-t03-manager-decline";
const CONFIRMED_ORDER_ID = "order-s05-t03-decline-after-confirm";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const DECLINE_REASON = "The requested changes are outside the revision scope.";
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

test("an authorized Manager can decline an open Revision Request through Unfold before confirmation, recording the reason, auditing the decision and showing the declined outcome through Customer and Manager reads, while unauthorized managers and missing reasons are refused and decline cannot close a confirmed request", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = SUBMIT_MS;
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
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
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
        update_id: 819_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "819001:verify-contact",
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

    await seedDeliveredOrder(DECLINE_ORDER_ID);
    await seedDeliveredOrder(CONFIRMED_ORDER_ID);

    const submitRevision = (orderId: string, updateId: number) =>
      postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          order_id: orderId,
          content: REVISION_TEXT,
        },
        `${updateId}:submit-revision-request`,
      );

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

    const postRevisionAction = (
      session: Session,
      revisionId: string,
      action: "review" | "confirm" | "decline",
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

    const readDeclineAudit = async (revisionId: string) => {
      const rows = await database.query<{
        manager: string;
        role: string;
        target: string;
        reason: string;
      }>(
        "select manager, role, target, reason from audit_entries where target = $1 order by id",
        [`revision_decline:${revisionId}`],
      );
      return rows.rows;
    };

    const fulfilment = await signInManager("manager-fulfilment");
    const commerce = await signInManager("manager-commerce");

    currentTimeMs = SUBMIT_MS;
    const submitted = await submitRevision(DECLINE_ORDER_ID, 819_010);
    expect(submitted.status).toBe(200);
    expect(submitted.body.outcome).toBe("revision_request_submitted");
    const revision = submitted.body.revision_request as Record<string, any>;
    expect(revision).toMatchObject({
      order_id: DECLINE_ORDER_ID,
      status: "open",
      kind: "free",
      fee_stars: 0,
    });

    // A Manager without fulfilment permission cannot decline the request.
    currentTimeMs = DECLINE_MS;
    const forbiddenDecline = await postRevisionAction(
      commerce,
      revision.id,
      "decline",
      { content_version: "1", reason: DECLINE_REASON },
    );
    expect(forbiddenDecline.status).toBe(403);

    // A decline requires a recorded reason.
    const reasonlessDecline = await postRevisionAction(
      fulfilment,
      revision.id,
      "decline",
      { content_version: "1", reason: "   " },
    );
    expect(reasonlessDecline.status).toBe(422);

    const declined = await postRevisionAction(
      fulfilment,
      revision.id,
      "decline",
      { content_version: "1", reason: DECLINE_REASON },
    );
    expect(declined.status).toBe(200);
    expect(parseBody(await declined.text()).outcome).toBe(
      "revision_request_declined",
    );

    const customerDetail = await readCustomerOrder(DECLINE_ORDER_ID);
    const managerDetail = await readManagerOrder(fulfilment, DECLINE_ORDER_ID);
    for (const detail of [customerDetail, managerDetail]) {
      const closed = detail.revision_requests.find(
        (entry: Record<string, any>) => entry.id === revision.id,
      );
      expect(closed).toMatchObject({
        id: revision.id,
        order_id: DECLINE_ORDER_ID,
        status: "declined",
        kind: "free",
        fee_stars: 0,
        reason: DECLINE_REASON,
        confirmed_at: null,
        due_at: null,
      });
    }

    const auditEntries = await readDeclineAudit(revision.id);
    expect(auditEntries).toHaveLength(1);
    expect(auditEntries[0]).toMatchObject({
      manager: "manager-fulfilment",
      role: "fulfilment",
      target: `revision_decline:${revision.id}`,
    });
    expect(auditEntries[0].reason).toMatch(/revision_request_declined/i);
    expect(auditEntries[0].reason).toContain(DECLINE_REASON);

    // Decline cannot close a request after Manager confirmation.
    currentTimeMs = SUBMIT_MS;
    const confirmableSubmitted = await submitRevision(
      CONFIRMED_ORDER_ID,
      819_020,
    );
    expect(confirmableSubmitted.status).toBe(200);
    const confirmable =
      confirmableSubmitted.body.revision_request as Record<string, any>;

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
    const lateFulfilment = await signInManager("manager-fulfilment");
    const lateDecline = await postRevisionAction(
      lateFulfilment,
      confirmable.id,
      "decline",
      { content_version: "1", reason: DECLINE_REASON },
    );
    expect(lateDecline.status).toBe(409);
    expect(await readDeclineAudit(confirmable.id)).toHaveLength(0);

    const detailAfterLateDecline = await readCustomerOrder(CONFIRMED_ORDER_ID);
    expect(detailAfterLateDecline.revision_requests).toHaveLength(1);
    expect(detailAfterLateDecline.revision_requests[0]).toMatchObject({
      id: confirmable.id,
      status: "confirmed",
      confirmed_at: new Date(CONFIRM_MS).toISOString(),
      due_at: new Date(CONFIRM_MS + 96 * HOUR_MS).toISOString(),
    });
  } finally {
    await database.close();
  }
}, 30_000);
