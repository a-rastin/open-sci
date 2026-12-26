import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-12-26T09:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_607;
const CUSTOMER_PHONE = "+989121242607";
const ORDER_ID = "order-s06-t01-file-access";
const OTHER_ORDER_ID = "order-s06-t01-file-access-other";
const DRAFT_ID = "draft-s06-t01-file-access";
const ORDER_FILE_ID = "file-s06-t01-order-record";
const REVISION_ID = "revision-s06-t01-file-access";
const OTHER_REVISION_ID = "revision-s06-t01-file-access-other";
const REVISION_FILE_ID = "file-s06-t01-revision-record";
const RAW_TELEGRAM_ORDER_FILE_ID = "telegram-file-s06-t01-order-raw";
const RAW_TELEGRAM_REVISION_FILE_ID = "telegram-file-s06-t01-revision-raw";
const ORDER_FILE_CONTENT = "confidential-s06-t01-order-file-bytes";
const REVISION_FILE_CONTENT = "confidential-s06-t01-revision-file-bytes";

type Session = { cookie: string };

type AuditEntry = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: string | Date;
};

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

test("a Manager's Customer file access is permissioned and restricted to the owning Order or Revision Request, with a redacted audit entry for each file read", async () => {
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
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      files: [
        {
          id: ORDER_FILE_ID,
          orderId: ORDER_ID,
          content: ORDER_FILE_CONTENT,
        },
        {
          id: REVISION_FILE_ID,
          revisionRequestId: REVISION_ID,
          content: REVISION_FILE_CONTENT,
        },
      ],
      database,
      now,
    });

    const verifyResponse = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "600007:verify-contact",
          },
          body: JSON.stringify({
            update_id: 600_007,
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

    const createdAt = new Date(NOW_MS - 60 * 60_000).toISOString();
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
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at) values ($1, $2, $3, $4, 'in_progress', 1, $5::jsonb, $6::jsonb, $7)",
      [
        ORDER_ID,
        customerId,
        DRAFT_ID,
        "article-writing",
        JSON.stringify(quote),
        JSON.stringify({ title: "confidential-s06-t01-file-intake" }),
        createdAt,
      ],
    );
    await database.query(
      "insert into order_files (id, order_id, draft_id, content_type, byte_length, telegram_file_id, created_at) values ($1, $2, $3, 'application/pdf', 39, $4, $5)",
      [
        ORDER_FILE_ID,
        ORDER_ID,
        DRAFT_ID,
        RAW_TELEGRAM_ORDER_FILE_ID,
        createdAt,
      ],
    );
    await database.query(
      "insert into revision_requests (id, order_id, status, content, content_version, submitted_at) values ($1, $2, 'open', $3, 1, $4)",
      [REVISION_ID, ORDER_ID, "confidential-s06-t01-revision-text", createdAt],
    );
    await database.query(
      "insert into revision_files (id, revision_request_id, content_type, byte_length, telegram_file_id) values ($1, $2, 'application/pdf', 43, $3)",
      [REVISION_FILE_ID, REVISION_ID, RAW_TELEGRAM_REVISION_FILE_ID],
    );
    await database.exec(`
      create table if not exists audit_entries (
        id serial primary key,
        manager text not null,
        role text not null,
        target text not null,
        reason text not null,
        created_at timestamptz not null default now()
      );
    `);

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
      expect(sessionCookie).not.toBe("");
      return { cookie: sessionCookie };
    };

    const fulfilmentManager = await signIn("manager-fulfilment");
    const pricesManager = await signIn("manager-prices");

    const getFile = async (session: Session | null, path: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example${path}`, {
          method: "GET",
          headers: session ? { Cookie: session.cookie } : {},
        }),
      );
      const text = await response.text();
      return { status: response.status, text };
    };

    const expectDenied = async (
      session: Session | null,
      path: string,
      secretContent: string,
      statuses: number[],
    ) => {
      const response = await getFile(session, path);
      expect(statuses).toContain(response.status);
      expect(response.text).not.toContain(secretContent);
    };

    const readAudit = async (): Promise<AuditEntry[]> =>
      (
        await database.query<AuditEntry>(
          "select manager, role, target, reason, created_at from audit_entries order by id",
        )
      ).rows;

    const orderPath = `/managers/orders/${ORDER_ID}/files/${ORDER_FILE_ID}`;
    const revisionPath = `/managers/revision-requests/${REVISION_ID}/files/${REVISION_FILE_ID}`;

    // Unauthenticated callers and Managers without fulfilment permission cannot
    // read Customer files.
    await expectDenied(null, orderPath, ORDER_FILE_CONTENT, [401]);
    await expectDenied(null, revisionPath, REVISION_FILE_CONTENT, [401]);
    await expectDenied(pricesManager, orderPath, ORDER_FILE_CONTENT, [403]);
    await expectDenied(
      pricesManager,
      revisionPath,
      REVISION_FILE_CONTENT,
      [403],
    );

    // Even a fulfilment Manager cannot reach a file through another Order,
    // another Revision Request, the wrong owning record type, or a generic
    // file route.
    await expectDenied(
      fulfilmentManager,
      `/managers/orders/${OTHER_ORDER_ID}/files/${ORDER_FILE_ID}`,
      ORDER_FILE_CONTENT,
      [403, 404],
    );
    await expectDenied(
      fulfilmentManager,
      `/managers/orders/${ORDER_ID}/files/${REVISION_FILE_ID}`,
      REVISION_FILE_CONTENT,
      [403, 404],
    );
    await expectDenied(
      fulfilmentManager,
      `/managers/revision-requests/${OTHER_REVISION_ID}/files/${REVISION_FILE_ID}`,
      REVISION_FILE_CONTENT,
      [403, 404],
    );
    await expectDenied(
      fulfilmentManager,
      `/managers/revision-requests/${REVISION_ID}/files/${ORDER_FILE_ID}`,
      ORDER_FILE_CONTENT,
      [403, 404],
    );
    for (const publicPath of [
      `/files/${ORDER_FILE_ID}`,
      `/managers/files/${ORDER_FILE_ID}`,
    ]) {
      await expectDenied(
        fulfilmentManager,
        publicPath,
        ORDER_FILE_CONTENT,
        [401, 403, 404],
      );
    }

    // Access through the owning Order appends an audit entry for the file read.
    const auditBeforeOrderRead = await readAudit();
    const orderFile = await getFile(fulfilmentManager, orderPath);
    expect(orderFile.status).toBe(200);
    expect(orderFile.text).toBe(ORDER_FILE_CONTENT);
    expect(orderFile.text).not.toContain(RAW_TELEGRAM_ORDER_FILE_ID);
    const auditAfterOrderRead = await readAudit();
    expect(auditAfterOrderRead.length).toBeGreaterThan(
      auditBeforeOrderRead.length,
    );
    const orderFileAudit = auditAfterOrderRead
      .slice(auditBeforeOrderRead.length)
      .find(
        (entry) =>
          entry.manager === "manager-fulfilment" &&
          entry.role === "fulfilment" &&
          entry.target.includes(ORDER_ID),
      );
    expect(orderFileAudit).toBeTruthy();
    expect(String(orderFileAudit?.reason ?? "")).toMatch(/file/i);
    expect(
      Number.isNaN(Date.parse(String(orderFileAudit?.created_at))),
    ).toBe(false);

    // Access through the owning Revision Request appends its own audit entry.
    const auditBeforeRevisionRead = await readAudit();
    const revisionFile = await getFile(fulfilmentManager, revisionPath);
    expect(revisionFile.status).toBe(200);
    expect(revisionFile.text).toBe(REVISION_FILE_CONTENT);
    expect(revisionFile.text).not.toContain(RAW_TELEGRAM_REVISION_FILE_ID);
    const auditAfterRevisionRead = await readAudit();
    expect(auditAfterRevisionRead.length).toBeGreaterThan(
      auditBeforeRevisionRead.length,
    );
    const revisionFileAudit = auditAfterRevisionRead
      .slice(auditBeforeRevisionRead.length)
      .find(
        (entry) =>
          entry.manager === "manager-fulfilment" &&
          entry.role === "fulfilment" &&
          entry.target.includes(REVISION_ID),
      );
    expect(revisionFileAudit).toBeTruthy();
    expect(String(revisionFileAudit?.reason ?? "")).toMatch(/file/i);
    expect(
      Number.isNaN(Date.parse(String(revisionFileAudit?.created_at))),
    ).toBe(false);

    // Audit entries redact file contents, raw Telegram file references, and
    // credentials.
    for (const entry of auditAfterRevisionRead) {
      const auditText = JSON.stringify(entry);
      expect(auditText).not.toContain(ORDER_FILE_CONTENT);
      expect(auditText).not.toContain(REVISION_FILE_CONTENT);
      expect(auditText).not.toContain(RAW_TELEGRAM_ORDER_FILE_ID);
      expect(auditText).not.toContain(RAW_TELEGRAM_REVISION_FILE_ID);
      expect(auditText).not.toContain(PASSWORD);
      expect(auditText).not.toContain(TOTP_SECRET);
      expect(auditText).not.toContain(WORKLOAD_CREDENTIAL);
    }
  } finally {
    await database.close();
  }
}, 30_000);
