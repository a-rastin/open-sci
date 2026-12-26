import { createHmac } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const BOT_TOKEN = "test-bot-token";
const ARCHIVE_CHAT_ID = -1001987654328;
const REVISION_ARCHIVE_FILE_ID = "s05-t04-release-validation-archive-paper-revision";
const OWNER_ACTOR = 561_570_431;
const OWNER_PHONE = "+989121257431";
const REFERRER_ACTOR = 561_570_432;
const REFERRER_PHONE = "+989121257432";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const CONFIRMED_AT_MS = Date.parse("2026-02-20T09:00:00.000Z");
const RELEASE_MS = Date.parse("2026-02-21T10:00:00.000Z");
const ORDER_ID = "order-s05-t04-release-validation";
const REVISION_REQUEST_ID = "revision-s05-t04-release-validation";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const HOUR_MS = 60 * 60_000;

type Session = { cookie: string; csrfToken: string };
type ArchiveUpload = { chatId: string; fileName: string; bytes: Uint8Array };
type SentDocument = { chatId: string; document: string };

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

type ZipEntry = { name: string; data: Uint8Array; method?: number };

// Build the fixture package independently of production ZIP validation.
const buildZip = (entries: ZipEntry[]): Uint8Array => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 0;
    const nameBytes = Buffer.from(entry.name, "utf8");
    const payload =
      method === 8 ? deflateRawSync(entry.data) : Buffer.from(entry.data);
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(entry.data.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(entry.data.byteLength, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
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

const PAPER_ZIP = buildZip([
  { name: "paper.pdf", data: buildMinimalPdf(), method: 8 },
  {
    name: "paper.docx",
    data: buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
      { name: "word/document.xml", data: DOCUMENT_XML },
    ]),
    method: 8,
  },
]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Manager release rejects an invalid or mismatched package and refuses to register a destination that loses authorization during archiving, without closing the Revision Request or sending anything", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = RELEASE_MS;
    const archiveUploads: ArchiveUpload[] = [];
    const sentDocuments: SentDocument[] = [];
    let revokeDestinationDuringArchiveUpload = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/sendDocument")) {
          const contentType = request.headers.get("content-type") ?? "";
          if (contentType.includes("multipart/form-data")) {
            const form = await request.clone().formData();
            const chatId = String(form.get("chat_id") ?? "");
            const documentValue = form.get("document");
            let bytes = new Uint8Array();
            let fileName = "";
            if (documentValue instanceof Blob) {
              bytes = new Uint8Array(await documentValue.arrayBuffer());
              fileName = (documentValue as File).name ?? "";
            }
            archiveUploads.push({ chatId, fileName, bytes });
            if (revokeDestinationDuringArchiveUpload) {
              revokeDestinationDuringArchiveUpload = false;
              await database.query(
                "update customer_associations set active = false where telegram_id = $1",
                [OWNER_ACTOR],
              );
            }
            return Response.json({
              ok: true,
              result: {
                message_id: 97_401,
                chat: { id: Number(chatId), type: "channel" },
                date: Math.floor(currentTimeMs / 1000),
                document: {
                  file_id: REVISION_ARCHIVE_FILE_ID,
                  file_unique_id: "s05-t04-release-validation-archive-unique",
                  file_name: fileName,
                  mime_type: "application/zip",
                  file_size: bytes.byteLength,
                },
              },
            });
          }
          const body = parseBody(await request.clone().text());
          const chatId = String(body.chat_id ?? "");
          const document = String(body.document ?? "");
          sentDocuments.push({ chatId, document });
          return Response.json({
            ok: true,
            result: {
              message_id: 98_401,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(currentTimeMs / 1000),
              document: {
                file_id: document,
                file_unique_id: "s05-t04-release-validation-delivered-unique",
                file_name: "paper.zip",
                mime_type: "application/zip",
                file_size: PAPER_ZIP.byteLength,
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
      now: () => new Date(currentTimeMs),
      botToken: BOT_TOKEN,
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
      botToken: BOT_TOKEN,
      archiveChatId: ARCHIVE_CHAT_ID,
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

    const verifyCustomer = async (
      actorId: number,
      phone: string,
      updateId: number,
    ) => {
      const verified = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(verified.status).toBe(200);
      expect(verified.body.outcome).toBe("customer_active");
      const customerId = String(verified.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const ownerCustomerId = await verifyCustomer(OWNER_ACTOR, OWNER_PHONE, 844_001);
    const referrerCustomerId = await verifyCustomer(
      REFERRER_ACTOR,
      REFERRER_PHONE,
      844_002,
    );

    const signInResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-fulfilment",
          password: PASSWORD,
          totp: totpAt(TOTP_SECRET, currentTimeMs),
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
    const session: Session = {
      cookie: `${sessionCookie}; ${csrfCookie}`,
      csrfToken: csrfCookie.slice("manager_csrf=".length),
    };

    // Initializes the Manager dashboard's shared Order and Deliverable schema.
    const schemaProbe = await handleDashboardRequest(
      new Request("https://shop.example/managers/orders/schema-probe", {
        method: "GET",
        headers: { Cookie: session.cookie },
      }),
    );
    expect(schemaProbe.status).toBe(404);

    const quote = {
      draft_id: "draft-s05-t04-release-validation",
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
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, referrer_customer_id, created_at, accepted_at, due_at, first_delivered_at, free_revision_closes_at) values ($1, $2, $3, $4, 'delivered', 4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12)",
      [
        ORDER_ID,
        ownerCustomerId,
        quote.draft_id,
        quote.service,
        JSON.stringify(quote),
        JSON.stringify({}),
        referrerCustomerId,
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
        `${ORDER_ID}-deposit`,
        ORDER_ID,
        new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
      [
        `${ORDER_ID}-final`,
        ORDER_ID,
        new Date(DELIVERED_AT_MS - HOUR_MS).toISOString(),
      ],
    );
    const existingGrantId = "s05-t04-release-validation-existing-referral-grant";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', 100, $3)",
      [existingGrantId, referrerCustomerId, new Date(DELIVERED_AT_MS).toISOString()],
    );
    await database.query(
      "insert into referral_rewards (order_id, referrer_customer_id, referred_customer_id, amount, grant_id, delivered_at) values ($1, $2, $3, 100, $4, $5)",
      [
        ORDER_ID,
        referrerCustomerId,
        ownerCustomerId,
        existingGrantId,
        new Date(DELIVERED_AT_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars, reviewed_content_version, payment_status, confirmed_at, due_at) values ($1, $2, 'confirmed', $3, 1, $4, 'free', 0, 1, 'unpaid', $5, $6)",
      [
        REVISION_REQUEST_ID,
        ORDER_ID,
        REVISION_TEXT,
        new Date(CONFIRMED_AT_MS - HOUR_MS).toISOString(),
        new Date(CONFIRMED_AT_MS).toISOString(),
        new Date(CONFIRMED_AT_MS + 96 * HOUR_MS).toISOString(),
      ],
    );

    const readCustomerOrder = async () => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: ORDER_ID,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    const readManagerOrder = async () => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${ORDER_ID}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      expect(response.status).toBe(200);
      const body = parseBody(await response.text());
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const beforeManager = await readManagerOrder();
    expect(beforeManager.referral_reward).toMatchObject({
      amount: 100,
      referrer_customer_id: referrerCustomerId,
      delivered_at: new Date(DELIVERED_AT_MS).toISOString(),
    });

    const postRelease = async (
      contentVersion: string,
      fileName: string,
      bytes: Uint8Array,
    ) => {
      const form = new FormData();
      form.append("content_version", contentVersion);
      form.append("file", new File([bytes], fileName, { type: "application/zip" }));
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/revision-requests/${REVISION_REQUEST_ID}/release`,
          {
            method: "POST",
            headers: {
              Cookie: session.cookie,
              "X-CSRF-Token": session.csrfToken,
            },
            body: form,
          },
        ),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    // An invalid package is rejected before any archive upload or registration.
    const notAzip = await postRelease(
      "1",
      "paper.zip",
      encoder.encode("this is not a zip archive"),
    );
    expect(notAzip.status).toBe(422);
    expect(archiveUploads).toHaveLength(0);
    expect(sentDocuments).toHaveLength(0);

    // A package with a mismatched service name is rejected for this Order.
    const wrongServicePackage = await postRelease("1", "thesis.zip", PAPER_ZIP);
    expect(wrongServicePackage.status).toBe(422);
    expect(archiveUploads).toHaveLength(0);
    expect(sentDocuments).toHaveLength(0);

    // A package with a mismatched member set is rejected.
    const incompletePackage = buildZip([
      { name: "paper.pdf", data: buildMinimalPdf(), method: 8 },
    ]);
    const wrongMembers = await postRelease("1", "paper.zip", incompletePackage);
    expect(wrongMembers.status).toBe(422);
    expect(archiveUploads).toHaveLength(0);
    expect(sentDocuments).toHaveLength(0);

    // A valid package for a stale content version is rejected.
    const staleVersion = await postRelease("2", "paper.zip", PAPER_ZIP);
    expect(staleVersion.status).toBe(409);
    expect(archiveUploads).toHaveLength(0);
    expect(sentDocuments).toHaveLength(0);

    const afterRejectedPackages = await readManagerOrder();
    expect(afterRejectedPackages.revision_requests[0]).toMatchObject({
      id: REVISION_REQUEST_ID,
      status: "confirmed",
      content_version: 1,
    });
    expect(afterRejectedPackages.deliverables).toEqual([]);
    expect(afterRejectedPackages.delivery_attempts).toEqual([]);

    const afterRejectedPackagesCustomer = await readCustomerOrder();
    expect(afterRejectedPackagesCustomer.revision_requests[0]).toMatchObject({
      id: REVISION_REQUEST_ID,
      status: "confirmed",
    });

    // The destination becomes unauthorized while the validated package is
    // being archived: release must recheck authorization before registering
    // or scheduling a delivery.
    revokeDestinationDuringArchiveUpload = true;
    const unauthorizedDestination = await postRelease("1", "paper.zip", PAPER_ZIP);
    expect(unauthorizedDestination.status).toBe(409);
    expect(archiveUploads).toHaveLength(1);
    expect(sentDocuments).toHaveLength(0);

    const afterManager = await readManagerOrder();
    expect(afterManager.service).toBe("article-writing");
    expect(afterManager.status).toBe("delivered");
    expect(afterManager.referral_reward).toEqual(beforeManager.referral_reward);
    expect(afterManager.revision_requests[0]).toMatchObject({
      id: REVISION_REQUEST_ID,
      status: "confirmed",
      content_version: 1,
    });
    expect(afterManager.deliverables).toEqual([]);
    expect(afterManager.delivery_attempts).toEqual([]);

    const deliverables = await database.query<{ count: number | string }>(
      "select count(*) as count from deliverables where order_id = $1",
      [ORDER_ID],
    );
    expect(Number(deliverables.rows[0]?.count)).toBe(0);
    const works = await database.query<{ count: number | string }>(
      "select count(*) as count from work_items where order_id = $1",
      [ORDER_ID],
    );
    expect(Number(works.rows[0]?.count)).toBe(0);
    const attempts = await database.query<{ count: number | string }>(
      "select count(*) as count from delivery_attempts where customer_id = $1",
      [ownerCustomerId],
    );
    expect(Number(attempts.rows[0]?.count)).toBe(0);
    const rewards = await database.query<{ count: number | string }>(
      "select count(*) as count from referral_rewards where order_id = $1",
      [ORDER_ID],
    );
    expect(Number(rewards.rows[0]?.count)).toBe(1);
    const grants = await database.query<{ count: number | string }>(
      "select count(*) as count from wallet_grants where customer_id = $1",
      [referrerCustomerId],
    );
    expect(Number(grants.rows[0]?.count)).toBe(1);
  } finally {
    await database.close();
  }
}, 30_000);
