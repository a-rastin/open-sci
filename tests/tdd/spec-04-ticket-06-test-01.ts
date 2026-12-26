import { createHmac, createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-08T10:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_019;
const CUSTOMER_PHONE = "+989121242419";
const AUTHORIZED_ACTOR = 557_424_020;
const ARCHIVE_CHAT_ID = -1001987654326;
const BOT_TOKEN = "test-bot-token";
const ORDER_ID = "order-s04-t06-delivery-recovery";
const DELIVERY_WORK_ID = "work-s04-t06-delivery-recovery";
const FROZEN_ARCHIVE_FILE_ID = "s04-t06-archive-paper-frozen-v2";
const REPAIRED_ARCHIVE_FILE_ID = "s04-t06-archive-paper-repaired-v2";
const REPAIRED_MESSAGE_ID = 94_712;
const SENT_MESSAGE_ID = 96_310;

type Session = { cookie: string; csrfToken: string };

type SentDocument = {
  chatId: string;
  document: string;
};

type ZipEntry = {
  name: string;
  data: Uint8Array;
  method?: number;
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

// Build fixtures independently of production validation code.
const buildZip = (entries: ZipEntry[]): Uint8Array => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 0;
    const flags = 0x0800;
    const nameBytes = Buffer.from(entry.name, "utf8");
    const payload =
      method === 8 ? deflateRawSync(entry.data) : Buffer.from(entry.data);
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(entry.data.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(entry.data.byteLength, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    localParts.push(local, payload);
    centralParts.push(central);
    offset += local.byteLength + payload.byteLength;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, centralDirectory, eocd]));
};

const encoder = new TextEncoder();

const CONTENT_TYPES_XML = encoder.encode(
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
);
const DOCUMENT_XML = encoder.encode(
  '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
);
const ALTERNATE_DOCUMENT_XML = encoder.encode(
  '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>different package</w:t></w:r></w:p></w:body></w:document>',
);

const buildMinimalPdf = (): Uint8Array => {
  const parts: string[] = [];
  let offset = 0;
  const push = (chunk: string) => {
    parts.push(chunk);
    offset += encoder.encode(chunk).byteLength;
  };
  push("%PDF-1.4\n");
  const objectOffsets: number[] = [];
  const addObject = (body: string) => {
    objectOffsets.push(offset);
    push(`${objectOffsets.length} 0 obj\n${body}\nendobj\n`);
  };
  addObject("<< /Type /Catalog /Pages 2 0 R >>");
  addObject("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObject("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>");
  const xrefOffset = offset;
  push(`xref\n0 ${objectOffsets.length + 1}\n`);
  push("0000000000 65535 f \n");
  for (const objectOffset of objectOffsets) {
    push(`${String(objectOffset).padStart(10, "0")} 00000 n \n`);
  }
  push(
    `trailer\n<< /Size ${objectOffsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );
  return encoder.encode(parts.join(""));
};

const PDF_BYTES = buildMinimalPdf();
const DOCX_BYTES = buildZip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
  { name: "word/document.xml", data: DOCUMENT_XML },
]);
const ALTERNATE_DOCX_BYTES = buildZip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
  { name: "word/document.xml", data: ALTERNATE_DOCUMENT_XML },
]);

const FROZEN_PAPER_ZIP = buildZip([
  { name: "paper.pdf", data: PDF_BYTES, method: 8 },
  { name: "paper.docx", data: DOCX_BYTES, method: 8 },
]);
const DIFFERENT_PAPER_ZIP = buildZip([
  { name: "paper.pdf", data: PDF_BYTES, method: 8 },
  { name: "paper.docx", data: ALTERNATE_DOCX_BYTES, method: 8 },
]);
const FROZEN_CHECKSUM = createHash("sha256").update(FROZEN_PAPER_ZIP).digest("hex");
const DIFFERENT_CHECKSUM = createHash("sha256").update(DIFFERENT_PAPER_ZIP).digest("hex");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("paid delivery recovery retries a blocked chat, rejects a different ZIP checksum, repairs the frozen package, resolves ambiguity without automatic resend, and delivers the same package without charging again", async () => {
  expect(DIFFERENT_CHECKSUM).not.toBe(FROZEN_CHECKSUM);
  const database = new PGlite();

  try {
    const sentDocuments: SentDocument[] = [];
    let archiveUploads = 0;
    let customerSendCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/sendDocument")) {
          const contentType = request.headers.get("content-type") ?? "";
          if (contentType.includes("multipart/form-data")) {
            archiveUploads += 1;
            return Response.json({
              ok: true,
              result: {
                message_id: REPAIRED_MESSAGE_ID,
                chat: { id: ARCHIVE_CHAT_ID, type: "channel" },
                document: {
                  file_id: REPAIRED_ARCHIVE_FILE_ID,
                  file_unique_id: "s04-t06-repaired-unique",
                  file_name: "paper.zip",
                  mime_type: "application/zip",
                  file_size: FROZEN_PAPER_ZIP.byteLength,
                },
              },
            });
          }

          const payload = parseBody(await request.clone().text());
          const chatId = String(payload.chat_id ?? "");
          const document =
            typeof payload.document === "string" ? payload.document : "";
          sentDocuments.push({ chatId, document });
          customerSendCount += 1;

          if (customerSendCount === 1) {
            // Telegram confirms the chat is blocked: a known failure.
            return Response.json(
              {
                ok: false,
                error_code: 403,
                description: "Forbidden: bot was blocked by the user",
              },
              { status: 403 },
            );
          }
          if (customerSendCount === 2) {
            // No response: ambiguous send, not proof of failure or receipt.
            throw new Error("telegram send timed out");
          }
          return Response.json({
            ok: true,
            result: {
              message_id: SENT_MESSAGE_ID,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(NOW_MS / 1000),
              document: {
                file_id: document,
                file_unique_id: "s04-t06-delivered-unique",
                file_name: "paper.zip",
                mime_type: "application/zip",
                file_size: FROZEN_PAPER_ZIP.byteLength,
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
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
      ],
      database,
      now: () => new Date(NOW_MS),
      botToken: BOT_TOKEN,
      archiveChatId: ARCHIVE_CHAT_ID,
    } as Parameters<typeof createManagerDashboard>[0]);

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
        update_id: 706_001,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "706001:verify-contact",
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
    const commerceManager = await signIn("manager-commerce");

    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: fulfilmentManager.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quote = {
      draft_id: "draft-s04-t06-delivery-recovery",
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
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 1, 'paper.zip', $3, $4, 94701, $5, $6)",
      [
        "deliverable-s04-t06-v1",
        ORDER_ID,
        `sha256-${"1".repeat(64)}`,
        ARCHIVE_CHAT_ID,
        "s04-t06-archive-paper-v1",
        new Date(NOW_MS - 90 * 60_000).toISOString(),
      ],
    );
    await database.query(
      "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, 2, 'paper.zip', $3, $4, 94702, $5, $6)",
      [
        "deliverable-s04-t06-v2",
        ORDER_ID,
        FROZEN_CHECKSUM,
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

    const currentOrderVersion = async (): Promise<number> => {
      const rows = await database.query<{ version: number | string }>(
        "select version from orders where id = $1",
        [ORDER_ID],
      );
      return Number(rows.rows[0]?.version);
    };

    const postRecovery = async (
      session: Session | null,
      fields: Record<string, string>,
      file?: { name: string; bytes: Uint8Array },
    ) => {
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) {
        form.append(key, value);
      }
      if (file) {
        form.append(
          "file",
          new Blob([file.bytes], { type: "application/zip" }),
          file.name,
        );
      }
      const headers: Record<string, string> = {};
      if (session) {
        headers.Cookie = session.cookie;
        headers["X-CSRF-Token"] = session.csrfToken;
      }
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${ORDER_ID}/delivery-recovery`,
          { method: "POST", headers, body: form },
        ),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    const totp = totpAt(TOTP_SECRET, NOW_MS);

    // 1. A paid Order hits a confirmed blocked-chat failure without delivery.
    const firstAttempt = await processWork(DELIVERY_WORK_ID);
    expect(firstAttempt.body.outcome).toBe("delivery_failed");
    expect(sentDocuments).toEqual([
      {
        chatId: String(CUSTOMER_ACTOR),
        document: FROZEN_ARCHIVE_FILE_ID,
      },
    ]);

    const beforeRecovery = await database.query<{
      status: string;
      first_delivered_at: string | null;
    }>("select status, first_delivered_at from orders where id = $1", [
      ORDER_ID,
    ]);
    expect(beforeRecovery.rows[0]?.status).toBe("awaiting_delivery");
    expect(beforeRecovery.rows[0]?.first_delivered_at).toBeNull();

    // The Manager view exposes the paid delivery problem and its attempt.
    const problemView = await readOrderDetail();
    expect(problemView.status).toBe(200);
    expect(problemView.body.outcome).toBe("order_detail_read");
    expect(problemView.body.order.status).toBe("awaiting_delivery");
    expect(problemView.body.order.delivery_attempts).toEqual([
      expect.objectContaining({
        status: "failed",
        destination_chat_id: CUSTOMER_ACTOR,
        archive_file_id: FROZEN_ARCHIVE_FILE_ID,
      }),
    ]);

    // A Manager without fulfilment permission cannot run delivery recovery.
    const forbiddenRecovery = await postRecovery(commerceManager, {
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "destination restored",
      totp,
    });
    expect(forbiddenRecovery.status).toBe(403);

    // The authorized private chat is now the active association.
    await database.query(
      "update customer_associations set active = false where customer_id = $1",
      [customerId],
    );
    await database.query(
      "insert into customer_associations (telegram_id, customer_id, active) values ($1, $2, true)",
      [AUTHORIZED_ACTOR, customerId],
    );

    // 2. A structurally valid but different ZIP is rejected and changes nothing.
    const mismatchedRepair = await postRecovery(
      fulfilmentManager,
      {
        action: "repair-archive",
        version: String(await currentOrderVersion()),
        reason: "restore frozen package",
        totp,
      },
      { name: "paper.zip", bytes: DIFFERENT_PAPER_ZIP },
    );
    expect(mismatchedRepair.status).toBe(422);
    expect(archiveUploads).toBe(0);
    const unchangedDeliverable = await database.query<{
      version: number | string;
      checksum_sha256: string;
      archive_file_id: string;
    }>(
      "select version, checksum_sha256, archive_file_id from deliverables where order_id = $1 and version = 2",
      [ORDER_ID],
    );
    expect(unchangedDeliverable.rows[0]?.checksum_sha256).toBe(FROZEN_CHECKSUM);
    expect(unchangedDeliverable.rows[0]?.archive_file_id).toBe(
      FROZEN_ARCHIVE_FILE_ID,
    );

    // The matching frozen ZIP restores the selected package and is audited.
    const repaired = await postRecovery(
      fulfilmentManager,
      {
        action: "repair-archive",
        version: String(await currentOrderVersion()),
        reason: "restore frozen package",
        totp,
      },
      { name: "paper.zip", bytes: FROZEN_PAPER_ZIP },
    );
    expect(repaired.status).toBe(200);
    expect(repaired.body.outcome).toBe("deliverable_repaired");
    expect(archiveUploads).toBe(1);
    const repairedDeliverable = await database.query<{
      version: number | string;
      checksum_sha256: string;
      archive_file_id: string;
    }>(
      "select version, checksum_sha256, archive_file_id from deliverables where order_id = $1 and version = 2",
      [ORDER_ID],
    );
    expect(Number(repairedDeliverable.rows[0]?.version)).toBe(2);
    expect(repairedDeliverable.rows[0]?.checksum_sha256).toBe(FROZEN_CHECKSUM);
    expect(repairedDeliverable.rows[0]?.archive_file_id).toBe(
      REPAIRED_ARCHIVE_FILE_ID,
    );
    const selectedVersion = await database.query<{
      selected_deliverable_version: number | string;
    }>(
      "select selected_deliverable_version from orders where id = $1",
      [ORDER_ID],
    );
    expect(Number(selectedVersion.rows[0]?.selected_deliverable_version)).toBe(
      2,
    );
    const repairAudit = await database.query<{ reason: string }>(
      "select reason from audit_entries where target = $1 and reason like 'deliverable_repaired%'",
      [ORDER_ID],
    );
    expect(repairAudit.rows).toHaveLength(1);

    // 3. The known blocked-chat failure can be retried to the active chat.
    const firstRetry = await postRecovery(fulfilmentManager, {
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "destination restored",
      totp,
    });
    expect(firstRetry.status).toBe(200);
    expect(firstRetry.body.outcome).toBe("delivery_retry_scheduled");
    const firstRetryWorkId = String(firstRetry.body.work_id ?? "");
    expect(firstRetryWorkId.length).toBeGreaterThan(0);

    // This second send times out: it is ambiguous, not a failure or receipt.
    const ambiguousAttempt = await processWork(firstRetryWorkId);
    expect(ambiguousAttempt.body.outcome).toBe("delivery_review");
    expect(sentDocuments).toEqual([
      {
        chatId: String(CUSTOMER_ACTOR),
        document: FROZEN_ARCHIVE_FILE_ID,
      },
      {
        chatId: String(AUTHORIZED_ACTOR),
        document: REPAIRED_ARCHIVE_FILE_ID,
      },
    ]);

    // Replaying ambiguous work never resends automatically.
    const replay = await processWork(firstRetryWorkId);
    expect(replay.status).toBe(200);
    expect(replay.body.outcome).toBe("already_processed");
    expect(sentDocuments).toHaveLength(2);

    // An ambiguous attempt cannot be retried before it is resolved.
    const retryWhileAmbiguous = await postRecovery(fulfilmentManager, {
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "try again",
      totp,
    });
    expect(retryWhileAmbiguous.status).toBe(409);
    expect(sentDocuments).toHaveLength(2);

    // An operator note alone cannot declare the ambiguous send delivered.
    const noteOnlyReceipt = await postRecovery(fulfilmentManager, {
      action: "resolve-ambiguous",
      version: String(await currentOrderVersion()),
      resolution: "delivered",
      reason: "Customer said they received it",
      totp,
    });
    expect(noteOnlyReceipt.status).toBe(422);
    const stillUndelivered = await database.query<{
      status: string;
      first_delivered_at: string | null;
    }>("select status, first_delivered_at from orders where id = $1", [
      ORDER_ID,
    ]);
    expect(stillUndelivered.rows[0]?.status).toBe("awaiting_delivery");
    expect(stillUndelivered.rows[0]?.first_delivered_at).toBeNull();

    // Audited Manager resolution lets recovery move forward to a new attempt.
    const resolutionReason =
      "Telegram evidence shows the ambiguous send did not complete";
    const resolved = await postRecovery(fulfilmentManager, {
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

    const secondRetry = await postRecovery(fulfilmentManager, {
      action: "retry",
      version: String(await currentOrderVersion()),
      reason: "resolved ambiguity, attempt again",
      totp,
    });
    expect(secondRetry.status).toBe(200);
    expect(secondRetry.body.outcome).toBe("delivery_retry_scheduled");
    const secondRetryWorkId = String(secondRetry.body.work_id ?? "");
    expect(secondRetryWorkId.length).toBeGreaterThan(0);

    const deliveredAttempt = await processWork(secondRetryWorkId);
    expect(deliveredAttempt.status).toBe(200);
    expect(deliveredAttempt.body.outcome).toBe("deliverable_delivered");
    expect(sentDocuments).toEqual([
      {
        chatId: String(CUSTOMER_ACTOR),
        document: FROZEN_ARCHIVE_FILE_ID,
      },
      {
        chatId: String(AUTHORIZED_ACTOR),
        document: REPAIRED_ARCHIVE_FILE_ID,
      },
      {
        chatId: String(AUTHORIZED_ACTOR),
        document: REPAIRED_ARCHIVE_FILE_ID,
      },
    ]);

    // Earlier attempts are preserved alongside the successful one.
    const attempts = await database.query<{
      status: string;
      destination_chat_id: number | string;
      archive_file_id: string;
    }>(
      "select status, destination_chat_id, archive_file_id from delivery_attempts where customer_id = $1",
      [customerId],
    );
    expect(attempts.rows).toHaveLength(3);
    expect(
      attempts.rows.some(
        (attempt) =>
          attempt.destination_chat_id === CUSTOMER_ACTOR ||
          Number(attempt.destination_chat_id) === CUSTOMER_ACTOR
          ? attempt.archive_file_id === FROZEN_ARCHIVE_FILE_ID
          : false,
      ),
    ).toBe(true);
    const succeededAttempts = attempts.rows.filter(
      (attempt) => attempt.status === "succeeded",
    );
    expect(succeededAttempts).toHaveLength(1);
    expect(Number(succeededAttempts[0]?.destination_chat_id)).toBe(
      AUTHORIZED_ACTOR,
    );
    expect(succeededAttempts[0]?.archive_file_id).toBe(
      REPAIRED_ARCHIVE_FILE_ID,
    );

    // Delivery of the same selected package completes without another charge.
    const deliveredOrder = await database.query<{
      status: string;
      first_delivered_at: string | null;
      selected_deliverable_version: number | string;
    }>(
      "select status, first_delivered_at, selected_deliverable_version from orders where id = $1",
      [ORDER_ID],
    );
    expect(deliveredOrder.rows[0]?.status).toBe("delivered");
    expect(deliveredOrder.rows[0]?.first_delivered_at).not.toBeNull();
    expect(Number(deliveredOrder.rows[0]?.selected_deliverable_version)).toBe(
      2,
    );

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
    const newPaymentAttempts = await database.query<{ count: number | string }>(
      "select count(*) as count from settlement_attempts where customer_id = $1",
      [customerId],
    );
    expect(Number(newPaymentAttempts.rows[0]?.count)).toBe(0);
  } finally {
    await database.close();
  }
}, 30_000);
