import { createHmac } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-22T10:00:00.000Z");
const ACCEPT_MS = Date.parse("2026-02-22T10:10:00.000Z");
const READY_MS = Date.parse("2026-02-22T10:20:00.000Z");
const PROPOSAL_ACTOR = 557_424_006;
const PROPOSAL_PHONE = "+989121242406";
const THESIS_ACTOR = 557_424_007;
const THESIS_PHONE = "+989121242407";
const ARCHIVE_CHAT_ID = -1001987654326;
const PROPOSAL_READY_NOTICE = "پروپوزال شما آماده است!";
const THESIS_READY_NOTICE = "پایان‌نامه شما آماده است!";

type Session = { cookie: string; csrfToken: string };

type ArchiveUpload = {
  chatId: string;
  bytes: Uint8Array;
  fileName: string;
};

type SentMessage = {
  chatId: string;
  text: string;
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
const SLIDES_HTML_BYTES = encoder.encode(
  "<!doctype html><html><body><section>slides</section></body></html>",
);

const PROPOSAL_ZIP = buildZip([
  { name: "proposal.pdf", data: PDF_BYTES, method: 8 },
  { name: "proposal.docx", data: DOCX_BYTES, method: 8 },
  { name: "slides.pdf", data: PDF_BYTES, method: 8 },
  { name: "slides.html", data: SLIDES_HTML_BYTES, method: 8 },
]);

const THESIS_ZIP = buildZip([
  { name: "thesis.pdf", data: PDF_BYTES, method: 8 },
  { name: "thesis.docx", data: DOCX_BYTES, method: 8 },
  { name: "slides.pdf", data: PDF_BYTES, method: 8 },
  { name: "slides.html", data: SLIDES_HTML_BYTES, method: 8 },
]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("failed Telegram private-archive uploads register no Deliverable version and a retry registers one, denied or stale registration is rejected, and readiness selection enqueues the Persian proposal and thesis notices", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    let sendDocumentAttempt = 0;
    const archiveUploads: ArchiveUpload[] = [];
    const sentMessages: SentMessage[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/sendDocument")) {
          sendDocumentAttempt += 1;
          if (sendDocumentAttempt === 1) {
            throw new TypeError("archive network failure");
          }
          if (sendDocumentAttempt === 2) {
            return Response.json(
              { ok: false, error_code: 400, description: "Bad Request: archive rejected" },
              { status: 400 },
            );
          }
          if (sendDocumentAttempt === 3) {
            return Response.json({
              ok: true,
              result: {
                message_id: 94_199,
                chat: { id: PROPOSAL_ACTOR, type: "private" },
                date: Math.floor(currentTime / 1000),
                document: {
                  file_id: "s04-t04-06-wrong-chat",
                  file_unique_id: "s04-t04-06-wrong-chat-unique",
                  file_name: "proposal.zip",
                  mime_type: "application/zip",
                  file_size: PROPOSAL_ZIP.byteLength,
                },
              },
            });
          }
          const form = await request.clone().formData();
          const chatId = String(form.get("chat_id") ?? "");
          const documentValue = form.get("document");
          let bytes = new Uint8Array();
          let fileName = "";
          if (documentValue instanceof Blob) {
            bytes = new Uint8Array(await documentValue.arrayBuffer());
            if (typeof (documentValue as File).name === "string") {
              fileName = (documentValue as File).name;
            }
          }
          archiveUploads.push({ chatId, bytes, fileName });
          return Response.json({
            ok: true,
            result: {
              message_id: 94_200 + archiveUploads.length,
              chat: { id: Number(chatId), type: "channel" },
              date: Math.floor(currentTime / 1000),
              document: {
                file_id: `s04-t04-06-archive-${archiveUploads.length}`,
                file_unique_id: `s04-t04-06-archive-unique-${archiveUploads.length}`,
                file_name: fileName,
                mime_type: "application/zip",
                file_size: bytes.byteLength,
              },
            },
          });
        }

        if (url.pathname.endsWith("/sendMessage")) {
          const payload = parseBody(await request.clone().text());
          const chatId = String(payload.chat_id ?? "");
          const text = String(payload.text ?? "");
          sentMessages.push({ chatId, text });
          return Response.json({
            ok: true,
            result: {
              message_id: 95_200 + sentMessages.length,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(currentTime / 1000),
              text,
            },
          });
        }

        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
      botToken: "test-bot-token",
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
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now: () => new Date(currentTime),
      botToken: "test-bot-token",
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

    const registerCustomer = async (
      actor: number,
      phone: string,
      updateId: number,
    ) => {
      const verified = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actor },
          chat: { id: actor, type: "private" },
          contact: { user_id: actor, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(verified.status).toBe(200);
      expect(verified.body.outcome).toBe("customer_active");
      const customerId = String(verified.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const proposalCustomerId = await registerCustomer(
      PROPOSAL_ACTOR,
      PROPOSAL_PHONE,
      594_600,
    );
    const thesisCustomerId = await registerCustomer(
      THESIS_ACTOR,
      THESIS_PHONE,
      594_601,
    );

    const insertOrder = async (input: {
      id: string;
      customerId: string;
      service: string;
    }) => {
      const draftId = `draft-${input.id}`;
      const quote = {
        draft_id: draftId,
        draft_version: 1,
        service: input.service,
        degree: "all",
        option: "standard",
        total: 800,
        delivery_days: 7,
        deposit_amount: 400,
        final_payment_amount: 400,
        catalog_version: 1,
      };
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at) values ($1, $2, $3, $4, 'awaiting_manager_acceptance', 1, $5::jsonb, $6::jsonb, $7)",
        [
          input.id,
          input.customerId,
          draftId,
          input.service,
          JSON.stringify(quote),
          JSON.stringify({}),
          new Date(NOW_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', 400, $3)",
        [`${input.id}-deposit`, input.id, new Date(NOW_MS).toISOString()],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', 400, $3)",
        [`${input.id}-final`, input.id, new Date(NOW_MS).toISOString()],
      );
    };

    const proposalOrderId = "order-s04-t04-06-proposal";
    const thesisOrderId = "order-s04-t04-06-thesis";
    await insertOrder({
      id: proposalOrderId,
      customerId: proposalCustomerId,
      service: "thesis-proposal-writing",
    });
    await insertOrder({
      id: thesisOrderId,
      customerId: thesisCustomerId,
      service: "thesis-writing",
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
      return {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        csrfToken: csrfCookie.slice("manager_csrf=".length),
      };
    };

    const fulfilmentManager = await signIn("manager-fulfilment");
    const pricesManager = await signIn("manager-prices");

    const postAccept = async (orderId: string, version: number) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}/accept`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: fulfilmentManager.cookie,
            "X-CSRF-Token": fulfilmentManager.csrfToken,
          },
          body: new URLSearchParams({ version: String(version) }),
        }),
      );
      await response.text();
      return response.status;
    };

    const postDeliverable = async (
      session: Session | null,
      orderId: string,
      version: number,
      fileName: string,
      bytes: Uint8Array,
    ) => {
      const form = new FormData();
      form.append("version", String(version));
      form.append(
        "file",
        new Blob([bytes], { type: "application/zip" }),
        fileName,
      );
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}/deliverables`, {
          method: "POST",
          headers: {
            ...(session
              ? {
                  Cookie: session.cookie,
                  "X-CSRF-Token": session.csrfToken,
                }
              : {}),
          },
          body: form,
        }),
      );
      const text = await response.text();
      return { status: response.status, text, body: parseBody(text) };
    };

    const postReady = async (
      orderId: string,
      version: number,
      deliverableVersion: number,
    ) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}/ready`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: fulfilmentManager.cookie,
            "X-CSRF-Token": fulfilmentManager.csrfToken,
          },
          body: new URLSearchParams({
            version: String(version),
            deliverable_version: String(deliverableVersion),
          }),
        }),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    const readCustomerOrder = async (actor: number, orderId: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: actor },
        chat: { id: actor, type: "private" },
        order_id: orderId,
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("order_detail_read");
      return response.body.order as Record<string, any>;
    };

    currentTime = ACCEPT_MS;
    expect(await postAccept(proposalOrderId, 1)).toBe(204);
    expect(await postAccept(thesisOrderId, 1)).toBe(204);

    // Denied and stale Deliverable registration attempts never reach the
    // archive and leave the accepted Orders unchanged.
    const unauthenticatedRegistration = await postDeliverable(
      null,
      proposalOrderId,
      2,
      "proposal.zip",
      PROPOSAL_ZIP,
    );
    expect(unauthenticatedRegistration.status).toBe(401);
    const deniedRegistration = await postDeliverable(
      pricesManager,
      proposalOrderId,
      2,
      "proposal.zip",
      PROPOSAL_ZIP,
    );
    expect(deniedRegistration.status).toBe(403);
    const staleRegistration = await postDeliverable(
      fulfilmentManager,
      proposalOrderId,
      1,
      "proposal.zip",
      PROPOSAL_ZIP,
    );
    expect(staleRegistration.status).toBe(409);
    expect(sendDocumentAttempt).toBe(0);
    expect(archiveUploads).toHaveLength(0);

    // A network failure followed by a Telegram non-ok response registers no
    // version: readiness selection of version 1 is rejected until a successful
    // upload retry registers exactly version 1.
    const networkFailure = await postDeliverable(
      fulfilmentManager,
      proposalOrderId,
      2,
      "proposal.zip",
      PROPOSAL_ZIP,
    );
    expect(networkFailure.status).toBe(503);
    expect(
      (await readCustomerOrder(PROPOSAL_ACTOR, proposalOrderId)).status,
    ).toBe("in_progress");
    expect(
      (await postReady(proposalOrderId, 2, 1)).status,
    ).toBe(422);

    const telegramFailure = await postDeliverable(
      fulfilmentManager,
      proposalOrderId,
      2,
      "proposal.zip",
      PROPOSAL_ZIP,
    );
    expect(telegramFailure.status).toBe(503);
    expect(
      (await postReady(proposalOrderId, 2, 1)).status,
    ).toBe(422);

    // A Telegram response that accepts the bytes into another chat rather than
    // the configured private archive is also an archive failure: it registers
    // no version, and the retry still starts at version 1.
    const wrongChatFailure = await postDeliverable(
      fulfilmentManager,
      proposalOrderId,
      2,
      "proposal.zip",
      PROPOSAL_ZIP,
    );
    expect(wrongChatFailure.status).toBe(503);
    expect(
      (await postReady(proposalOrderId, 2, 1)).status,
    ).toBe(422);
    expect(sendDocumentAttempt).toBe(3);
    expect(archiveUploads).toHaveLength(0);

    const proposalRetry = await postDeliverable(
      fulfilmentManager,
      proposalOrderId,
      2,
      "proposal.zip",
      PROPOSAL_ZIP,
    );
    expect(proposalRetry.status).toBe(201);
    expect(proposalRetry.body.outcome).toBe("deliverable_registered");
    expect(proposalRetry.body.deliverable?.version).toBe(1);
    expect(proposalRetry.body.deliverable?.package_name).toBe("proposal.zip");
    expect(archiveUploads).toHaveLength(1);
    expect(archiveUploads[0]?.fileName).toBe("proposal.zip");

    const thesisRegistration = await postDeliverable(
      fulfilmentManager,
      thesisOrderId,
      2,
      "thesis.zip",
      THESIS_ZIP,
    );
    expect(thesisRegistration.status).toBe(201);
    expect(thesisRegistration.body.deliverable?.version).toBe(1);
    expect(thesisRegistration.body.deliverable?.package_name).toBe("thesis.zip");
    expect(archiveUploads).toHaveLength(2);
    expect(archiveUploads[1]?.fileName).toBe("thesis.zip");

    // Explicit selection of each registered version marks each Order ready,
    // preserves readiness early, and enqueues one notice per Order.
    currentTime = READY_MS;
    const proposalReady = await postReady(proposalOrderId, 2, 1);
    expect(proposalReady.status).toBe(200);
    expect(proposalReady.body.deliverable_version).toBe(1);
    const thesisReady = await postReady(thesisOrderId, 2, 1);
    expect(thesisReady.status).toBe(200);
    expect(thesisReady.body.deliverable_version).toBe(1);

    expect(
      (await readCustomerOrder(PROPOSAL_ACTOR, proposalOrderId)).status,
    ).toBe("awaiting_final_payment");
    expect(
      (await readCustomerOrder(THESIS_ACTOR, thesisOrderId)).status,
    ).toBe("awaiting_final_payment");

    const swept = await postPrivate("work/sweep", { action: "sweep-due-work" });
    expect(swept.status).toBe(200);
    const dueWork = Array.isArray(swept.body.due_work)
      ? (swept.body.due_work as Array<Record<string, any>>)
      : [];
    const proposalWork = dueWork.filter(
      (item) =>
        item.kind === "readiness_notice" &&
        item.order_id === proposalOrderId,
    );
    const thesisWork = dueWork.filter(
      (item) =>
        item.kind === "readiness_notice" && item.order_id === thesisOrderId,
    );
    expect(proposalWork).toHaveLength(1);
    expect(thesisWork).toHaveLength(1);
    expect(proposalWork[0]?.customer_id).toBe(proposalCustomerId);
    expect(thesisWork[0]?.customer_id).toBe(thesisCustomerId);

    const proposalProcessed = await postPrivate("work/process", {
      action: "process-work",
      work_id: String(proposalWork[0]?.id),
    });
    expect(proposalProcessed.status).toBe(200);
    const thesisProcessed = await postPrivate("work/process", {
      action: "process-work",
      work_id: String(thesisWork[0]?.id),
    });
    expect(thesisProcessed.status).toBe(200);
    expect(sentMessages).toEqual([
      { chatId: String(PROPOSAL_ACTOR), text: PROPOSAL_READY_NOTICE },
      { chatId: String(THESIS_ACTOR), text: THESIS_READY_NOTICE },
    ]);

    await postPrivate("work/process", {
      action: "process-work",
      work_id: String(proposalWork[0]?.id),
    });
    await postPrivate("work/process", {
      action: "process-work",
      work_id: String(thesisWork[0]?.id),
    });
    expect(sentMessages).toHaveLength(2);
  } finally {
    await database.close();
  }
}, 30_000);
