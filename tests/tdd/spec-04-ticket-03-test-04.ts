import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-10T15:20:00.000Z");
const ACCEPT_MS = Date.parse("2026-02-10T15:30:00.000Z");
const PAST_DUE_MS = Date.parse("2026-02-18T15:30:00.000Z");
const EXPECTED_ACCEPTED_AT = "2026-02-10T15:30:00.000Z";
const EXPECTED_DUE_AT = "2026-02-17T15:30:00.000Z";
const CUSTOMER_ACTOR = 557_414_001;
const CUSTOMER_PHONE = "+989121241401";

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

test("a named Manager accept action requires the fulfilment permission and expected Order version, accepts only an awaiting Order whose required intake files are available, and fixes accepted_at and due_at from the acceptance clock plus quoted days x 24h", async () => {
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
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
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
        update_id: 564_000,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "564000:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const insertOrder = async (input: {
      id: string;
      service: string;
      status: string;
      version?: number;
      deliveryDays: number;
      hasArchivedFile: boolean;
    }) => {
      const draftId = `draft-${input.id}`;
      const quote = {
        draft_id: draftId,
        draft_version: 1,
        service: input.service,
        degree: "all",
        option: "standard",
        total: 800,
        delivery_days: input.deliveryDays,
        deposit_amount: 400,
        final_payment_amount: 400,
        catalog_version: 1,
      };
      const stagedId = `staged-${input.id}`;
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
          input.id,
          customerId,
          draftId,
          input.service,
          input.status,
          input.version ?? 1,
          JSON.stringify(quote),
          JSON.stringify(intake),
          new Date(NOW_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
        [`${input.id}-deposit`, input.id, 400, new Date(NOW_MS).toISOString()],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
        [`${input.id}-final`, input.id, 400, new Date(NOW_MS).toISOString()],
      );
      if (input.hasArchivedFile) {
        await database.query(
          "insert into order_files (id, order_id, draft_id, content_type, byte_length, telegram_file_id, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
          [
            stagedId,
            input.id,
            draftId,
            "application/pdf",
            512,
            `archive-${input.id}`,
            new Date(NOW_MS).toISOString(),
          ],
        );
      }
    };

    const eligibleOrderId = "order-s04-t03-accept-eligible";
    const missingFilesOrderId = "order-s04-t03-accept-missing-files";
    const wrongStateOrderId = "order-s04-t03-accept-wrong-state";

    await insertOrder({
      id: eligibleOrderId,
      service: "article-writing",
      status: "awaiting_manager_acceptance",
      deliveryDays: 7,
      hasArchivedFile: true,
    });
    await insertOrder({
      id: missingFilesOrderId,
      service: "article-writing",
      status: "awaiting_manager_acceptance",
      deliveryDays: 7,
      hasArchivedFile: false,
    });
    await insertOrder({
      id: wrongStateOrderId,
      service: "article-writing",
      status: "in_progress",
      deliveryDays: 7,
      hasArchivedFile: true,
    });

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

    const postAccept = (
      session: Session | null,
      orderId: string,
      version: number,
    ) =>
      handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}/accept`, {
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
          body: new URLSearchParams({ version: String(version) }),
        }),
      );

    const readOrderDetail = async (
      orderId: string,
    ): Promise<Record<string, any>> => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const beforeAcceptance = await readOrderDetail(eligibleOrderId);
    expect(beforeAcceptance.status).toBe("awaiting_manager_acceptance");
    expect(beforeAcceptance.version).toBe(1);
    expect(beforeAcceptance.quote.delivery_days).toBe(7);

    // Missing permission and unauthenticated callers cannot accept.
    const unauthorizedAccept = await postAccept(
      pricesManager,
      eligibleOrderId,
      1,
    );
    expect(unauthorizedAccept.status).toBe(403);
    const unauthenticatedAccept = await postAccept(null, eligibleOrderId, 1);
    expect(unauthenticatedAccept.status).toBe(401);

    // Missing required archived intake files blocks acceptance.
    const missingFilesAccept = await postAccept(
      fulfilmentManager,
      missingFilesOrderId,
      1,
    );
    expect(missingFilesAccept.status).toBe(409);
    const afterMissingFiles = await readOrderDetail(missingFilesOrderId);
    expect(afterMissingFiles.status).toBe("awaiting_manager_acceptance");
    expect(afterMissingFiles.version).toBe(1);

    // An Order not awaiting Manager Acceptance cannot be accepted.
    const wrongStateAccept = await postAccept(
      fulfilmentManager,
      wrongStateOrderId,
      1,
    );
    expect(wrongStateAccept.status).toBe(409);
    const afterWrongState = await readOrderDetail(wrongStateOrderId);
    expect(afterWrongState.status).toBe("in_progress");
    expect(afterWrongState.version).toBe(1);

    // A stale expected version is rejected without changing the Order.
    const staleAccept = await postAccept(
      fulfilmentManager,
      eligibleOrderId,
      2,
    );
    expect(staleAccept.status).toBe(409);
    const afterStale = await readOrderDetail(eligibleOrderId);
    expect(afterStale.status).toBe("awaiting_manager_acceptance");
    expect(afterStale.version).toBe(1);

    // Acceptance happens later than Order creation, and the due instant is
    // fixed from that acceptance time plus quoted days x 24 hours.
    currentTime = ACCEPT_MS;
    const accepted = await postAccept(
      fulfilmentManager,
      eligibleOrderId,
      1,
    );
    expect([200, 204]).toContain(accepted.status);

    const afterAcceptance = await readOrderDetail(eligibleOrderId);
    expect(afterAcceptance.status).toBe("in_progress");
    expect(afterAcceptance.version).toBe(2);
    expect(afterAcceptance.accepted_at).toBe(EXPECTED_ACCEPTED_AT);
    expect(afterAcceptance.due_at).toBe(EXPECTED_DUE_AT);
    expect(afterAcceptance.quote.delivery_days).toBe(7);

    // Replaying acceptance cannot re-accept or move the fixed due instant.
    const replayedStaleAccept = await postAccept(
      fulfilmentManager,
      eligibleOrderId,
      1,
    );
    expect(replayedStaleAccept.status).toBe(409);
    const replayedCurrentAccept = await postAccept(
      fulfilmentManager,
      eligibleOrderId,
      2,
    );
    expect(replayedCurrentAccept.status).toBe(409);

    // Advancing the clock past the due instant never changes the Order state.
    currentTime = PAST_DUE_MS;
    const afterDue = await readOrderDetail(eligibleOrderId);
    expect(afterDue.status).toBe("in_progress");
    expect(afterDue.accepted_at).toBe(EXPECTED_ACCEPTED_AT);
    expect(afterDue.due_at).toBe(EXPECTED_DUE_AT);
  } finally {
    await database.close();
  }
}, 30_000);
