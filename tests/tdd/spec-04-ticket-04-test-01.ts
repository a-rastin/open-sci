import { createHash, createHmac } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-20T10:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_001;
const CUSTOMER_PHONE = "+989121242401";
const ARCHIVE_CHAT_ID = -1001987654324;
const ARCHIVE_FILE_ID = "s04-t04-archive-paper-zip";
const ARCHIVE_MESSAGE_ID = 94_001;

type Session = { cookie: string; csrfToken: string };

type ArchiveUpload = {
  chatId: string;
  bytes: Uint8Array;
  fileName: string;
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
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

type ZipEntry = {
  name: string;
  data: Uint8Array;
  method?: number;
  flags?: number;
  declaredUncompressedSize?: number;
};

// Build a ZIP fixture independently of production code so validation is
// observed rather than shared with the implementation.
const buildZip = (entries: ZipEntry[]): Uint8Array => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0x0800;
    const nameBytes = Buffer.from(entry.name, "utf8");
    const payload =
      method === 8 ? deflateRawSync(entry.data) : Buffer.from(entry.data);
    const uncompressedSize =
      entry.declaredUncompressedSize ?? entry.data.byteLength;
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(uncompressedSize, 24);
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

const PDF_BYTES = buildMinimalPdf();
const DOCX_BYTES = buildZip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
  { name: "word/document.xml", data: DOCUMENT_XML },
]);
const SLIDES_PDF_BYTES = PDF_BYTES;
const SLIDES_HTML_BYTES = encoder.encode(
  "<!doctype html><html><body><section>slides</section></body></html>",
);

const PAPER_ZIP = buildZip([
  { name: "paper.pdf", data: PDF_BYTES, method: 8 },
  { name: "paper.docx", data: DOCX_BYTES, method: 8 },
]);
const PAPER_ZIP_CHECKSUM = createHash("sha256")
  .update(PAPER_ZIP)
  .digest("hex");

const THESIS_ZIP = buildZip([
  { name: "thesis.pdf", data: PDF_BYTES, method: 8 },
  { name: "thesis.docx", data: DOCX_BYTES, method: 8 },
  { name: "slides.pdf", data: SLIDES_PDF_BYTES, method: 8 },
  { name: "slides.html", data: SLIDES_HTML_BYTES, method: 8 },
]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a Manager registering a Deliverable for an article-writing Order rejects incomplete, extra, mismatched, malformed, unsafe, encrypted, under-declared, and oversized paper.zip packages, and registers a complete validated package version with its checksum and private archive reference", async () => {
  const database = new PGlite();

  try {
    const archiveUploads: ArchiveUpload[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/sendDocument")) {
          const form = await request.clone().formData();
          const chatId = String(form.get("chat_id") ?? "");
          const documentValue = form.get("document");
          let bytes = new Uint8Array();
          let fileName = "";
          if (documentValue instanceof Blob) {
            bytes = new Uint8Array(await documentValue.arrayBuffer());
            if (
              typeof (documentValue as File).name === "string" &&
              (documentValue as File).name.length > 0
            ) {
              fileName = (documentValue as File).name;
            }
          } else if (typeof documentValue === "string") {
            fileName = documentValue;
          }
          archiveUploads.push({ chatId, bytes, fileName });
          return Response.json({
            ok: true,
            result: {
              message_id: ARCHIVE_MESSAGE_ID,
              chat: { id: Number(chatId), type: "channel" },
              date: Math.floor(NOW_MS / 1000),
              document: {
                file_id: ARCHIVE_FILE_ID,
                file_unique_id: "s04-t04-archive-paper-zip-unique",
                file_name: fileName,
                mime_type: "application/zip",
                file_size: bytes.byteLength,
              },
            },
          });
        }

        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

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
      ],
      database,
      now,
      botToken: "test-bot-token",
      archiveChatId: ARCHIVE_CHAT_ID,
    } as Parameters<typeof createManagerDashboard>[0]);

    const verifiedResponse = await handlePrivateRequest(
      new Request(
        "https://django.internal/private/v1/customer-identity/verify-contact",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
            "Idempotency-Key": "594000:verify-contact",
          },
          body: JSON.stringify({
            update_id: 594_000,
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
    expect(verifiedResponse.status).toBe(200);
    const verified = parseBody(await verifiedResponse.text());
    expect(verified.outcome).toBe("customer_active");
    const customerId = String(verified.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const orderId = "order-s04-t04-deliverable-validation";
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)",
      [
        orderId,
        customerId,
        "draft-s04-t04-deliverable-validation",
        "article-writing",
        "in_progress",
        1,
        JSON.stringify({
          draft_id: "draft-s04-t04-deliverable-validation",
          draft_version: 1,
          service: "article-writing",
          degree: "all",
          option: "standard",
          total: 800,
          delivery_days: 7,
          deposit_amount: 400,
          final_payment_amount: 400,
          catalog_version: 1,
        }),
        JSON.stringify({}),
        new Date(NOW_MS).toISOString(),
      ],
    );

    const signInResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-fulfilment",
          password: PASSWORD,
          totp: totpAt(TOTP_SECRET, NOW_MS),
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

    const postDeliverable = async (input: {
      version: number;
      fileName: string;
      bytes: Uint8Array;
    }) => {
      const form = new FormData();
      form.append("version", String(input.version));
      form.append(
        "file",
        new Blob([input.bytes], { type: "application/zip" }),
        input.fileName,
      );
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${orderId}/deliverables`,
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
      return { status: response.status, text, body: parseBody(text) };
    };

    const oversizedData = new Uint8Array(21 * 1024 * 1024);
    const declaredOversizedBytes = 21 * 1024 * 1024;

    const invalidPackages = [
      {
        label: "missing required member",
        fileName: "paper.zip",
        bytes: buildZip([{ name: "paper.pdf", data: PDF_BYTES, method: 8 }]),
      },
      {
        label: "extra disallowed member",
        fileName: "paper.zip",
        bytes: buildZip([
          { name: "paper.pdf", data: PDF_BYTES, method: 8 },
          { name: "paper.docx", data: DOCX_BYTES, method: 8 },
          { name: "slides.pdf", data: SLIDES_PDF_BYTES, method: 8 },
        ]),
      },
      {
        label: "package for a different Research Service",
        fileName: "thesis.zip",
        bytes: THESIS_ZIP,
      },
      {
        label: "malformed PDF content",
        fileName: "paper.zip",
        bytes: buildZip([
          { name: "paper.pdf", data: encoder.encode("not a pdf"), method: 8 },
          { name: "paper.docx", data: DOCX_BYTES, method: 8 },
        ]),
      },
      {
        label: "malformed DOCX content",
        fileName: "paper.zip",
        bytes: buildZip([
          { name: "paper.pdf", data: PDF_BYTES, method: 8 },
          { name: "paper.docx", data: encoder.encode("not a docx"), method: 8 },
        ]),
      },
      {
        label: "unsafe path",
        fileName: "paper.zip",
        bytes: buildZip([
          { name: "../paper.pdf", data: PDF_BYTES, method: 8 },
          { name: "paper.docx", data: DOCX_BYTES, method: 8 },
        ]),
      },
      {
        label: "encrypted member",
        fileName: "paper.zip",
        bytes: buildZip([
          {
            name: "paper.pdf",
            data: PDF_BYTES,
            method: 8,
            flags: 0x0801,
          },
          { name: "paper.docx", data: DOCX_BYTES, method: 8 },
        ]),
      },
      {
        label: "declared size over the 20 MB cap",
        fileName: "paper.zip",
        bytes: buildZip([
          {
            name: "paper.pdf",
            data: PDF_BYTES,
            method: 8,
            declaredUncompressedSize: declaredOversizedBytes,
          },
          { name: "paper.docx", data: DOCX_BYTES, method: 8 },
        ]),
      },
      {
        label: "unbounded expansion past the 20 MB cap",
        fileName: "paper.zip",
        bytes: buildZip([
          {
            name: "paper.pdf",
            data: oversizedData,
            method: 8,
            declaredUncompressedSize: 1024,
          },
          { name: "paper.docx", data: DOCX_BYTES, method: 8 },
        ]),
      },
    ];

    for (const invalidPackage of invalidPackages) {
      const response = await postDeliverable({
        version: 1,
        fileName: invalidPackage.fileName,
        bytes: invalidPackage.bytes,
      });
      expect(response.status, invalidPackage.label).toBe(422);
    }
    expect(archiveUploads).toHaveLength(0);

    const accepted = await postDeliverable({
      version: 1,
      fileName: "paper.zip",
      bytes: PAPER_ZIP,
    });
    expect(accepted.status).toBe(201);
    expect(accepted.body.outcome).toBe("deliverable_registered");
    expect(accepted.body.deliverable).toMatchObject({
      version: 1,
      package_name: "paper.zip",
      checksum_sha256: PAPER_ZIP_CHECKSUM,
      archive: {
        chat_id: ARCHIVE_CHAT_ID,
        message_id: ARCHIVE_MESSAGE_ID,
        file_id: ARCHIVE_FILE_ID,
      },
    });
    expect(accepted.text).not.toContain("api.telegram.org");
    expect(accepted.text).not.toContain("file/bot");
    expect(accepted.text).not.toMatch(/file_path|download_url/i);

    expect(archiveUploads).toHaveLength(1);
    expect(archiveUploads[0]?.chatId).toBe(String(ARCHIVE_CHAT_ID));
    expect(archiveUploads[0]?.fileName).toBe("paper.zip");
    expect(Array.from(archiveUploads[0]?.bytes ?? [])).toEqual(
      Array.from(PAPER_ZIP),
    );

    // A later invalid upload cannot register or upload another version.
    const invalidAfterRegistration = await postDeliverable({
      version: 2,
      fileName: "paper.zip",
      bytes: THESIS_ZIP,
    });
    expect(invalidAfterRegistration.status).toBe(422);
    expect(archiveUploads).toHaveLength(1);
  } finally {
    await database.close();
  }
}, 30_000);
