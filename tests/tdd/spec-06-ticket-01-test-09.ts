import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const BOT_TOKEN = "test-bot-token-s06-t01-actions";
const CUSTOMER_ACTOR = 557_424_610;
const CUSTOMER_PHONE = "+989121242610";
const PHONE_DIGITS = "989121242610";
const NEW_ACTOR = 557_424_611;
const CORROBORATION = "Support independently confirmed the recovery request";
const SENSITIVE_INTAKE = "confidential-s06-t01-actions-thesis-title";

const ORDER_DECISION = "order-s06-t01-actions-decision";
const DRAFT_DECISION = "draft-s06-t01-actions-decision";
const ORDER_REFUND = "order-s06-t01-actions-refund";
const DRAFT_REFUND = "draft-s06-t01-actions-refund";
const ORDER_MANUAL = "order-s06-t01-actions-manual";
const DRAFT_MANUAL = "draft-s06-t01-actions-manual";
const ORDER_RAW = "order-s06-t01-actions-raw";
const DRAFT_RAW = "draft-s06-t01-actions-raw";
const RAW_CHARGE_ID = "charge-s06-t01-actions-raw";
const RAW_ARCHIVE_FILE_ID = "telegram-file-s06-t01-actions-archive-raw";
const SETTLEMENT_ATTEMPT_ID = "attempt-s06-t01-actions-settlement";
const WORK_MANUAL_ID = "work-s06-t01-actions-manual";
const ATTEMPT_MANUAL_ID = "attempt-s06-t01-actions-manual";
const WALLET_GRANT_ID = "grant-s06-t01-actions-wallet";
const PRICE_SERVICE = "thesis-proposal-writing";

type Session = { cookie: string; csrfToken: string };

type AuditRow = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: string | Date;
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

test("Manager changes route only through named domain actions with protected-state raw edits rejected, stale versions and permissions denied, and redacted audit entries for state decisions, refunds, settings/promotions, access recovery, and manual resolution", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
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
          name: "manager-refunds",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["refund-decisions"],
        },
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
        {
          name: "manager-recovery",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["customer-access-recovery"],
        },
      ],
      database,
      now,
      botToken: BOT_TOKEN,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const method = new URL(request.url).pathname.split("/").pop() ?? "";
        if (method === "refundStarPayment") {
          return Response.json({ ok: true, result: true });
        }
        throw new Error(`unexpected Telegram call ${method}`);
      }),
    );

    const verifyContact = async (
      actorId: number,
      updateId: number,
    ): Promise<{ status: number; body: Record<string, any> }> => {
      const response = await handlePrivateRequest(
        new Request(
          "https://django.internal/private/v1/customer-identity/verify-contact",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
              "Idempotency-Key": `${updateId}:verify-contact`,
            },
            body: JSON.stringify({
              update_id: updateId,
              action: "verify-contact",
              actor: { telegram_id: actorId },
              chat: { id: actorId, type: "private" },
              contact: {
                user_id: actorId,
                phone_number: CUSTOMER_PHONE,
              },
            }),
          },
        ),
      );
      return { status: response.status, body: parseBody(await response.text()) };
    };

    const initialContact = await verifyContact(CUSTOMER_ACTOR, 600_091);
    expect(initialContact.status).toBe(200);
    expect(initialContact.body.outcome).toBe("customer_active");
    const customerId = String(initialContact.body.customer?.id ?? "");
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

    const sessions = {
      fulfilment: await signIn("manager-fulfilment"),
      refunds: await signIn("manager-refunds"),
      commerce: await signIn("manager-commerce"),
      prices: await signIn("manager-prices"),
      recovery: await signIn("manager-recovery"),
    };

    // Initialize the owning Order view schema before seeding the scenarios.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: sessions.fulfilment.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quoteFor = (draftId: string) => ({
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
    });
    const createdAt = new Date(NOW_MS - 60 * 60_000).toISOString();
    const seedOrder = async (
      id: string,
      draftId: string,
      status: string,
      version: number,
    ) => {
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)",
        [
          id,
          customerId,
          draftId,
          "article-writing",
          status,
          version,
          JSON.stringify(quoteFor(draftId)),
          JSON.stringify({ title: SENSITIVE_INTAKE }),
          createdAt,
        ],
      );
    };

    await seedOrder(
      ORDER_DECISION,
      DRAFT_DECISION,
      "awaiting_manager_acceptance",
      1,
    );
    await seedOrder(
      ORDER_REFUND,
      DRAFT_REFUND,
      "awaiting_manager_acceptance",
      1,
    );
    await seedOrder(ORDER_MANUAL, DRAFT_MANUAL, "awaiting_delivery", 3);
    await seedOrder(ORDER_RAW, DRAFT_RAW, "awaiting_manager_acceptance", 1);

    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3), ($4, $5, 'deposit', 'settled', 400, $3)",
      [
        `${ORDER_DECISION}-deposit`,
        ORDER_DECISION,
        createdAt,
        `${ORDER_REFUND}-deposit`,
        ORDER_REFUND,
      ],
    );
    await database.query(
      "insert into payment_events (telegram_charge_id, kind, outcome, order_id, payer_telegram_id, evidence, created_at) values ($1, 'successful_payment', 'settled', $2, $3, $4::jsonb, $5)",
      [
        RAW_CHARGE_ID,
        ORDER_REFUND,
        CUSTOMER_ACTOR,
        JSON.stringify({ amount: 400 }),
        createdAt,
      ],
    );
    await database.query(
      "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, status, invoice, created_at) values ($1, $2, $3, $4, $5, 'xtr', 400, $6, 'settled', $7::jsonb, $8)",
      [
        SETTLEMENT_ATTEMPT_ID,
        customerId,
        DRAFT_REFUND,
        `deposit:${DRAFT_REFUND}`,
        CUSTOMER_ACTOR,
        "payload-s06-t01-actions-refund",
        JSON.stringify({ prices: [{ label: "deposit", amount: 400 }] }),
        createdAt,
      ],
    );
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 250, $3)",
      [WALLET_GRANT_ID, customerId, createdAt],
    );
    await database.query(
      "insert into work_items (id, kind, customer_id, order_id, status, created_at) values ($1, 'delivery', $2, $3, 'review', $4)",
      [WORK_MANUAL_ID, customerId, ORDER_MANUAL, createdAt],
    );
    await database.query(
      "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status, telegram_message_id, evidence, created_at) values ($1, $2, $3, $4, $5, 'in_review', null, $6::jsonb, $7)",
      [
        ATTEMPT_MANUAL_ID,
        WORK_MANUAL_ID,
        customerId,
        CUSTOMER_ACTOR,
        RAW_ARCHIVE_FILE_ID,
        JSON.stringify({ reason: "ambiguous_send" }),
        createdAt,
      ],
    );

    const readAudit = async (): Promise<AuditRow[]> =>
      (
        await database.query<AuditRow>(
          "select manager, role, target, reason, created_at from audit_entries order by id",
        )
      ).rows;

    const forbiddenSecrets: string[] = [
      WORKLOAD_CREDENTIAL,
      PASSWORD,
      TOTP_SECRET,
      BOT_TOKEN,
      CUSTOMER_PHONE,
      PHONE_DIGITS,
      String(CUSTOMER_ACTOR),
      String(NEW_ACTOR),
      RAW_CHARGE_ID,
      RAW_ARCHIVE_FILE_ID,
      SENSITIVE_INTAKE,
      CORROBORATION,
    ];

    const assertRedactedAudit = (row: AuditRow | undefined) => {
      expect(row).toBeTruthy();
      expect(String(row?.manager ?? "").length).toBeGreaterThan(0);
      expect(String(row?.role ?? "").length).toBeGreaterThan(0);
      expect(String(row?.target ?? "").length).toBeGreaterThan(0);
      expect(String(row?.reason ?? "").length).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(String(row?.created_at)))).toBe(false);
      const json = JSON.stringify(row);
      for (const secret of forbiddenSecrets) {
        if (secret.length > 0) {
          expect(json).not.toContain(secret);
        }
      }
    };

    const newAuditAfter = async (
      beforeLength: number,
    ): Promise<AuditRow[]> => (await readAudit()).slice(beforeLength);

    const orderState = async (orderId: string) => {
      const rows = await database.query<{
        status: string;
        version: number | string;
        quote: unknown;
        intake: unknown;
      }>(
        "select status, version, quote, intake from orders where id = $1",
        [orderId],
      );
      return rows.rows[0];
    };

    const postAction = (
      session: Session | null,
      path: string,
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request(`https://shop.example${path}`, {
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
        }),
      );

    // Unfold-style raw edits to protected records are unavailable through
    // generic paths: lifecycle state, settled payments, locked Quotes, and
    // Wallet balances cannot be changed without a named domain action.
    const auditBeforeRawEdits = (await readAudit()).length;
    const rawEditAttempts: Array<{
      method: string;
      path: string;
      fields: Record<string, string>;
    }> = [
      {
        method: "PATCH",
        path: `/managers/orders/${ORDER_DECISION}`,
        fields: {
          status: "delivered",
          quote: JSON.stringify({ total: 1 }),
          version: "1",
        },
      },
      {
        method: "POST",
        path: `/managers/orders/${ORDER_DECISION}/state`,
        fields: { status: "delivered", version: "1" },
      },
      {
        method: "POST",
        path: `/managers/orders/${ORDER_DECISION}/quote`,
        fields: { total: "1", version: "1" },
      },
      {
        method: "POST",
        path: `/managers/payments`,
        fields: { orderId: ORDER_DECISION, status: "refunded" },
      },
      {
        method: "POST",
        path: `/managers/customers/${customerId}/wallet`,
        fields: { amount: "99999", balance: "99999" },
      },
    ];
    for (const attempt of rawEditAttempts) {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example${attempt.path}`, {
          method: attempt.method,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: sessions.fulfilment.cookie,
            "X-CSRF-Token": sessions.fulfilment.csrfToken,
          },
          body: new URLSearchParams(attempt.fields),
        }),
      );
      expect([403, 404, 405, 422]).toContain(response.status);
    }
    expect((await readAudit()).length).toBe(auditBeforeRawEdits);
    const protectedAfterRawEdits = await orderState(ORDER_DECISION);
    expect(protectedAfterRawEdits?.status).toBe("awaiting_manager_acceptance");
    expect(Number(protectedAfterRawEdits?.version)).toBe(1);
    expect(protectedAfterRawEdits?.quote).toEqual(quoteFor(DRAFT_DECISION));
    const paymentAfterRawEdits = await database.query<{ status: string }>(
      "select status from installment_payments where id = $1",
      [`${ORDER_DECISION}-deposit`],
    );
    expect(paymentAfterRawEdits.rows[0]?.status).toBe("settled");
    const walletAfterRawEdits = await database.query<{ total: number | string }>(
      "select coalesce(sum(amount), 0) as total from wallet_grants where customer_id = $1",
      [customerId],
    );
    expect(Number(walletAfterRawEdits.rows[0]?.total)).toBe(250);

    // State decision: permission denial and stale versions are refused before
    // any transition or audit entry, then the named action records a redacted
    // audit entry.
    const auditBeforeAccept = (await readAudit()).length;
    const deniedAccept = await postAction(
      sessions.prices,
      `/managers/orders/${ORDER_DECISION}/accept`,
      { version: "1" },
    );
    expect(deniedAccept.status).toBe(403);
    const staleAccept = await postAction(
      sessions.fulfilment,
      `/managers/orders/${ORDER_DECISION}/accept`,
      { version: "2" },
    );
    expect(staleAccept.status).toBe(409);
    expect((await readAudit()).length).toBe(auditBeforeAccept);
    expect((await orderState(ORDER_DECISION))?.status).toBe(
      "awaiting_manager_acceptance",
    );

    const accepted = await postAction(
      sessions.fulfilment,
      `/managers/orders/${ORDER_DECISION}/accept`,
      { version: "1" },
    );
    expect(accepted.status).toBe(204);
    const acceptedOrder = await orderState(ORDER_DECISION);
    expect(acceptedOrder?.status).toBe("in_progress");
    expect(Number(acceptedOrder?.version)).toBe(2);
    expect(acceptedOrder?.quote).toEqual(quoteFor(DRAFT_DECISION));
    const acceptAudits = await newAuditAfter(auditBeforeAccept);
    expect(acceptAudits).toHaveLength(1);
    expect(acceptAudits[0]).toMatchObject({
      manager: "manager-fulfilment",
      role: "fulfilment",
      target: ORDER_DECISION,
      reason: "order_accepted",
    });
    assertRedactedAudit(acceptAudits[0]);

    // Refund decision: permission, fresh MFA, and expected version are enforced;
    // the refund action's audit entry stays free of raw Telegram charge
    // references and intake contents.
    const auditBeforeRefund = (await readAudit()).length;
    const refundFields: Record<string, string> = {
      orderId: ORDER_REFUND,
      action: "refund-deposit",
      version: "1",
      reason: "Refund after manual review",
      totp: totpAt(TOTP_SECRET, NOW_MS),
    };
    const deniedRefund = await postAction(
      sessions.prices,
      "/managers/refund-decisions",
      refundFields,
    );
    expect(deniedRefund.status).toBe(403);
    const staleMfaRefund = await postAction(
      sessions.refunds,
      "/managers/refund-decisions",
      { ...refundFields, totp: totpAt(TOTP_SECRET, NOW_MS - 60_000) },
    );
    expect(staleMfaRefund.status).toBe(403);
    const staleRefund = await postAction(
      sessions.refunds,
      "/managers/refund-decisions",
      { ...refundFields, version: "2" },
    );
    expect(staleRefund.status).toBe(409);
    expect((await readAudit()).length).toBe(auditBeforeRefund);
    const refundsBefore = await database.query<{ count: number }>(
      "select count(*)::int as count from refund_requests where order_id = $1",
      [ORDER_REFUND],
    );
    expect(Number(refundsBefore.rows[0]?.count)).toBe(0);

    const refunded = await postAction(
      sessions.refunds,
      "/managers/refund-decisions",
      refundFields,
    );
    expect(refunded.status).toBe(200);
    expect((await refunded.json()).outcome).toBe("refund_confirmed");
    const refundAudits = await newAuditAfter(auditBeforeRefund);
    expect(refundAudits).toHaveLength(1);
    expect(refundAudits[0]).toMatchObject({
      manager: "manager-refunds",
      role: "refund",
      target: ORDER_REFUND,
      reason: "Refund after manual review",
    });
    assertRedactedAudit(refundAudits[0]);

    // Manual resolution of ambiguous delivery work: denied and stale attempts
    // leave work untouched, and the resolution audit is redacted.
    const auditBeforeManual = (await readAudit()).length;
    const manualFields: Record<string, string> = {
      action: "resolve-ambiguous",
      resolution: "not_delivered",
      version: "3",
      reason: "Telegram send was not received",
      totp: totpAt(TOTP_SECRET, NOW_MS),
    };
    const deniedManual = await postAction(
      sessions.prices,
      `/managers/orders/${ORDER_MANUAL}/delivery-recovery`,
      manualFields,
    );
    expect(deniedManual.status).toBe(403);
    const staleManual = await postAction(
      sessions.fulfilment,
      `/managers/orders/${ORDER_MANUAL}/delivery-recovery`,
      { ...manualFields, version: "4" },
    );
    expect(staleManual.status).toBe(409);
    expect((await readAudit()).length).toBe(auditBeforeManual);
    expect((await orderState(ORDER_MANUAL))?.status).toBe("awaiting_delivery");

    const resolved = await postAction(
      sessions.fulfilment,
      `/managers/orders/${ORDER_MANUAL}/delivery-recovery`,
      manualFields,
    );
    expect(resolved.status).toBe(200);
    expect((await resolved.json()).outcome).toBe("ambiguous_delivery_resolved");
    expect((await orderState(ORDER_MANUAL))?.status).toBe("awaiting_delivery");
    expect(Number((await orderState(ORDER_MANUAL))?.version)).toBe(4);
    const manualAudits = await newAuditAfter(auditBeforeManual);
    expect(manualAudits).toHaveLength(1);
    expect(manualAudits[0]?.manager).toBe("manager-fulfilment");
    expect(manualAudits[0]?.role).toBe("fulfilment");
    expect(manualAudits[0]?.target).toBe(ORDER_MANUAL);
    expect(manualAudits[0]?.reason).toContain("ambiguous_delivery_resolved");
    assertRedactedAudit(manualAudits[0]);

    // Access recovery: permission and version are enforced, then the approved
    // transfer appends a redacted audit entry without contact evidence or the
    // one-time approval token.
    const pendingContact = await verifyContact(NEW_ACTOR, 600_092);
    expect(pendingContact.status).toBe(202);
    expect(pendingContact.body.outcome).toBe("transfer_pending");
    const pendingAssociationId = String(pendingContact.body.approval_token ?? "");
    expect(pendingAssociationId.length).toBeGreaterThan(0);
    forbiddenSecrets.push(pendingAssociationId);

    const recoveryFields: Record<string, string> = {
      customerId,
      action: "approve-transfer",
      pendingAssociationId,
      version: "1",
      reason: "Customer recovered access after Support verification",
      corroboration: CORROBORATION,
      totp: totpAt(TOTP_SECRET, NOW_MS),
    };
    const auditBeforeRecovery = (await readAudit()).length;
    const deniedRecovery = await postAction(
      sessions.prices,
      "/managers/customer-access-recovery",
      recoveryFields,
    );
    expect(deniedRecovery.status).toBe(403);
    const staleRecovery = await postAction(
      sessions.recovery,
      "/managers/customer-access-recovery",
      { ...recoveryFields, version: "2" },
    );
    expect(staleRecovery.status).toBe(409);
    expect((await readAudit()).length).toBe(auditBeforeRecovery);

    const recovered = await postAction(
      sessions.recovery,
      "/managers/customer-access-recovery",
      recoveryFields,
    );
    expect(recovered.status).toBe(204);
    const recoveryAudits = await newAuditAfter(auditBeforeRecovery);
    expect(recoveryAudits).toHaveLength(1);
    expect(recoveryAudits[0]?.manager).toBe("manager-recovery");
    expect(recoveryAudits[0]?.target).toBe(customerId);
    expect(recoveryAudits[0]?.reason).toBe(recoveryFields.reason);
    assertRedactedAudit(recoveryAudits[0]);

    // Settings: a Manager changes Standard/Rush terms through the named prices
    // action, and its audit entry records the safe change summary.
    const priceRead = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        method: "GET",
        headers: { Cookie: sessions.prices.cookie },
      }),
    );
    expect(priceRead.status).toBe(200);
    const catalog = (await priceRead.json()) as Array<{
      service: string;
      version: number;
      standard_days: number;
      rush_days: number;
      rush_surcharge: number;
    }>;
    const priceService = catalog.find((entry) => entry.service === PRICE_SERVICE);
    expect(priceService).toBeDefined();
    const auditBeforeSettings = (await readAudit()).length;
    const settingsSaved = await postAction(
      sessions.prices,
      "/managers/prices",
      {
        service: PRICE_SERVICE,
        standardDays: "8",
        rushDays: "3",
        rushSurcharge: "180",
        version: String(priceService?.version ?? 1),
        totp: totpAt(TOTP_SECRET, NOW_MS),
      },
    );
    expect(settingsSaved.status).toBe(204);
    const settingsAudits = await newAuditAfter(auditBeforeSettings);
    expect(settingsAudits).toHaveLength(1);
    expect(settingsAudits[0]).toMatchObject({
      manager: "manager-prices",
      role: "prices",
      target: PRICE_SERVICE,
    });
    expect(settingsAudits[0]?.reason).toContain("standardDays=8");
    expect(settingsAudits[0]?.reason).toContain("rushDays=3");
    expect(settingsAudits[0]?.reason).toContain("rushSurcharge=180");
    assertRedactedAudit(settingsAudits[0]);

    // Promotions: issuing a Gift Code is a named action whose audit entry
    // never exposes the issued code itself.
    const auditBeforeGift = (await readAudit()).length;
    const giftIssued = await postAction(
      sessions.commerce,
      "/managers/gift-codes",
      { amount: "150" },
    );
    expect(giftIssued.status).toBe(201);
    const giftBody = parseBody(await giftIssued.text());
    expect(giftBody.outcome).toBe("gift_code_issued");
    const issuedGiftCode = String(giftBody.gift_code?.code ?? "");
    expect(issuedGiftCode.length).toBeGreaterThan(0);
    forbiddenSecrets.push(issuedGiftCode);
    const giftAudits = await newAuditAfter(auditBeforeGift);
    expect(giftAudits).toHaveLength(1);
    expect(giftAudits[0]).toMatchObject({
      manager: "manager-commerce",
      role: "commerce",
      target: "gift_code",
    });
    expect(giftAudits[0]?.reason).toContain("amount=150");
    assertRedactedAudit(giftAudits[0]);

    // Named actions reject raw edits to protected fields instead of treating
    // them as an ordinary action or silently applying them.
    const auditBeforeRawFields = (await readAudit()).length;
    const rawFieldAttempt = await postAction(
      sessions.fulfilment,
      `/managers/orders/${ORDER_RAW}/accept`,
      {
        version: "1",
        status: "delivered",
        quote: JSON.stringify({ total: 1, delivery_days: 0 }),
        payment_status: "refunded",
        wallet_balance: "99999",
      },
    );
    expect(rawFieldAttempt.status).toBe(422);
    const rawOrder = await orderState(ORDER_RAW);
    expect(rawOrder?.status).toBe("awaiting_manager_acceptance");
    expect(Number(rawOrder?.version)).toBe(1);
    expect(rawOrder?.quote).toEqual(quoteFor(DRAFT_RAW));
    expect((await readAudit()).length).toBe(auditBeforeRawFields);
  } finally {
    await database.close();
  }
}, 30_000);
