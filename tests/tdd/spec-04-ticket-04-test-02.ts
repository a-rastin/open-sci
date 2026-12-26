import { createHmac } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-20T10:00:00.000Z");
const ACCEPT_MS = Date.parse("2026-02-20T10:10:00.000Z");
const READY_MS = Date.parse("2026-02-20T10:20:00.000Z");
const MAIN_DUE_MS = ACCEPT_MS + 7 * 24 * 60 * 60 * 1000;
const SECONDARY_DUE_MS = ACCEPT_MS + 3 * 24 * 60 * 60 * 1000;
const PAST_DUE_MS = Date.parse("2026-02-24T10:00:00.000Z");
const CUSTOMER_ACTOR = 557_424_002;
const CUSTOMER_PHONE = "+989121242402";
const ARCHIVE_CHAT_ID = -1001987654325;
const ARTICLE_READY_NOTICE = "مقاله شما آماده است!";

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
  flags?: number;
};

// Build the fixture ZIP independently of production validation code.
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
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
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
    central.writeUInt16LE(flags, 8);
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

test("a Manager marks an accepted Order ready only by explicitly selecting a registered Deliverable version, freezing that version, preserving the due instant, enabling only the locked Final Payment, and durably enqueuing the Persian article readiness notice without the due date or an archive upload triggering readiness", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    let archiveUploadCount = 0;
    const archiveUploads: ArchiveUpload[] = [];
    const sentMessages: SentMessage[] = [];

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
          archiveUploadCount += 1;
          return Response.json({
            ok: true,
            result: {
              message_id: 94_100 + archiveUploadCount,
              chat: { id: Number(chatId), type: "channel" },
              date: Math.floor(currentTime / 1000),
              document: {
                file_id: `s04-t04-02-archive-v${archiveUploadCount}`,
                file_unique_id: `s04-t04-02-archive-unique-v${archiveUploadCount}`,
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
              message_id: 95_000 + sentMessages.length,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(currentTime / 1000),
              text,
            },
          });
        }

        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const drfOptions = {
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
      botToken: "test-bot-token",
      archiveChatId: ARCHIVE_CHAT_ID,
    };
    const handlePrivateRequest = createPrivateDrfHandler(drfOptions);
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

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 594_200,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: {
          user_id: CUSTOMER_ACTOR,
          phone_number: CUSTOMER_PHONE,
        },
      },
      "594200:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const insertOrder = async (input: {
      id: string;
      deliveryDays: number;
    }) => {
      const draftId = `draft-${input.id}`;
      const quote = {
        draft_id: draftId,
        draft_version: 1,
        service: "article-writing",
        degree: "all",
        option: "standard",
        total: 800,
        delivery_days: input.deliveryDays,
        deposit_amount: 400,
        final_payment_amount: 400,
        catalog_version: 1,
      };
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)",
        [
          input.id,
          customerId,
          draftId,
          "article-writing",
          "awaiting_manager_acceptance",
          1,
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

    const mainOrderId = "order-s04-t04-02-ready-main";
    const secondaryOrderId = "order-s04-t04-02-ready-not-due-triggered";
    await insertOrder({ id: mainOrderId, deliveryDays: 7 });
    await insertOrder({ id: secondaryOrderId, deliveryDays: 3 });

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

    const postAccept = async (
      session: Session,
      orderId: string,
      version: number,
    ) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}/accept`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams({ version: String(version) }),
        }),
      );
      await response.text();
      return response.status;
    };

    const postDeliverable = async (
      session: Session,
      orderId: string,
      expectedOrderVersion: number,
    ) => {
      const form = new FormData();
      form.append("version", String(expectedOrderVersion));
      form.append(
        "file",
        new Blob([PAPER_ZIP], { type: "application/zip" }),
        "paper.zip",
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
      return { status: response.status, body: parseBody(text) };
    };

    const postReady = async (
      session: Session | null,
      orderId: string,
      orderVersion: number,
      deliverableVersion?: number,
    ) => {
      const form = new URLSearchParams({ version: String(orderVersion) });
      if (deliverableVersion !== undefined) {
        form.set("deliverable_version", String(deliverableVersion));
      }
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}/ready`, {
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
          body: form,
        }),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    const readManagerOrder = async (session: Session, orderId: string) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}`, {
          method: "GET",
          headers: { Cookie: session.cookie },
        }),
      );
      const text = await response.text();
      expect(response.status).toBe(200);
      return parseBody(text).order as Record<string, any>;
    };

    const readCustomerOrder = async (orderId: string) => {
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

    const sweepDueWork = async () => {
      const response = await postPrivate("work/sweep", {
        action: "sweep-due-work",
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("due_work_swept");
      return Array.isArray(response.body.due_work)
        ? (response.body.due_work as Array<Record<string, any>>)
        : [];
    };

    // Before Manager Acceptance, the Order cannot be marked ready.
    const readyBeforeAcceptance = await postReady(
      fulfilmentManager,
      mainOrderId,
      1,
      1,
    );
    expect(readyBeforeAcceptance.status).toBe(409);
    const beforeAcceptance = await readCustomerOrder(mainOrderId);
    expect(beforeAcceptance.status).toBe("awaiting_manager_acceptance");
    expect(beforeAcceptance.version).toBe(1);

    currentTime = ACCEPT_MS;
    expect(await postAccept(fulfilmentManager, mainOrderId, 1)).toBe(204);
    expect(await postAccept(fulfilmentManager, secondaryOrderId, 1)).toBe(204);

    const acceptedMain = await readCustomerOrder(mainOrderId);
    expect(acceptedMain.status).toBe("in_progress");
    expect(acceptedMain.version).toBe(2);
    expect(acceptedMain.accepted_at).toBe(new Date(ACCEPT_MS).toISOString());
    expect(acceptedMain.due_at).toBe(new Date(MAIN_DUE_MS).toISOString());

    // Register two valid versions on the main Order and one on the secondary
    // Order. Uploading alone neither selects a version nor marks ready.
    const firstVersion = await postDeliverable(
      fulfilmentManager,
      mainOrderId,
      2,
    );
    expect(firstVersion.status).toBe(201);
    expect(firstVersion.body.deliverable?.version).toBe(1);

    const secondVersion = await postDeliverable(
      fulfilmentManager,
      mainOrderId,
      2,
    );
    expect(secondVersion.status).toBe(201);
    expect(secondVersion.body.deliverable?.version).toBe(2);

    const secondaryVersion = await postDeliverable(
      fulfilmentManager,
      secondaryOrderId,
      2,
    );
    expect(secondaryVersion.status).toBe(201);
    expect(secondaryVersion.body.deliverable?.version).toBe(1);
    expect(archiveUploads).toHaveLength(3);

    const afterUploads = await readCustomerOrder(mainOrderId);
    expect(afterUploads.status).toBe("in_progress");
    expect(afterUploads.version).toBe(2);
    expect(
      (await sweepDueWork()).filter(
        (item) =>
          item.kind === "readiness_notice" && item.order_id === mainOrderId,
      ),
    ).toHaveLength(0);

    // Explicit selection of a registered version is required: missing or
    // unregistered selections, stale Order versions, and unauthorized callers
    // leave the accepted Order unchanged.
    const missingSelection = await postReady(fulfilmentManager, mainOrderId, 2);
    expect(missingSelection.status).toBe(422);
    const unregisteredSelection = await postReady(
      fulfilmentManager,
      mainOrderId,
      2,
      99,
    );
    expect(unregisteredSelection.status).toBe(422);
    const staleVersion = await postReady(
      fulfilmentManager,
      mainOrderId,
      1,
      1,
    );
    expect(staleVersion.status).toBe(409);
    const unauthorizedReady = await postReady(
      pricesManager,
      mainOrderId,
      2,
      1,
    );
    expect(unauthorizedReady.status).toBe(403);
    const unauthenticatedReady = await postReady(
      null,
      mainOrderId,
      2,
      1,
    );
    expect(unauthenticatedReady.status).toBe(401);

    const stillAccepted = await readCustomerOrder(mainOrderId);
    expect(stillAccepted.status).toBe("in_progress");
    expect(stillAccepted.version).toBe(2);

    // Readiness can happen early: before the due instant, an explicit
    // selection of version 1 freezes that version, preserves the due instant,
    // enables only the locked Final Payment, and durably enqueues the article
    // readiness notice. Version 2 remains unselected.
    currentTime = READY_MS;
    const ready = await postReady(fulfilmentManager, mainOrderId, 2, 1);
    expect(ready.status).toBe(200);
    expect(ready.body.outcome).toBe("order_ready");
    expect(ready.body.deliverable_version).toBe(1);

    const afterReady = await readCustomerOrder(mainOrderId);
    expect(afterReady.status).toBe("awaiting_final_payment");
    expect(afterReady.version).toBe(3);
    expect(afterReady.accepted_at).toBe(new Date(ACCEPT_MS).toISOString());
    expect(afterReady.due_at).toBe(new Date(MAIN_DUE_MS).toISOString());
    expect(afterReady.overdue).toBe(false);
    expect(afterReady.installments).toEqual([
      { kind: "deposit", status: "settled", amount: 400 },
      { kind: "final_payment", status: "outstanding", amount: 400 },
    ]);
    expect(afterReady.quote.final_payment_amount).toBe(400);

    const managerDetailAfterReady = await readManagerOrder(
      fulfilmentManager,
      mainOrderId,
    );
    expect(managerDetailAfterReady.status).toBe("awaiting_final_payment");
    expect(managerDetailAfterReady.selected_deliverable_version).toBe(1);

    // The frozen selection cannot be replaced by another registration after
    // readiness, and replaying readiness cannot duplicate or replace it.
    const uploadAfterReady = await postDeliverable(
      fulfilmentManager,
      mainOrderId,
      3,
    );
    expect(uploadAfterReady.status).toBe(409);
    const replayedReady = await postReady(fulfilmentManager, mainOrderId, 2, 1);
    expect(replayedReady.status).toBe(409);
    expect(archiveUploads).toHaveLength(3);

    const dueWorkAfterReady = await sweepDueWork();
    const readinessWorkForMain = dueWorkAfterReady.filter(
      (item) =>
        item.kind === "readiness_notice" && item.order_id === mainOrderId,
    );
    expect(readinessWorkForMain).toHaveLength(1);
    expect(readinessWorkForMain[0]?.customer_id).toBe(customerId);
    expect(
      dueWorkAfterReady.filter((item) => item.order_id === mainOrderId),
    ).toHaveLength(1);

    const processed = await postPrivate("work/process", {
      action: "process-work",
      work_id: String(readinessWorkForMain[0]?.id),
    });
    expect(processed.status).toBe(200);
    expect(sentMessages).toEqual([
      { chatId: String(CUSTOMER_ACTOR), text: ARTICLE_READY_NOTICE },
    ]);

    const replayedNotice = await postPrivate("work/process", {
      action: "process-work",
      work_id: String(readinessWorkForMain[0]?.id),
    });
    expect(replayedNotice.status).toBe(200);
    expect(sentMessages).toHaveLength(1);

    // Advancing the clock past the due instant neither marks the secondary
    // Order ready nor enqueues its notice, even though it has a registered
    // package; only explicit selection after acceptance can do that.
    currentTime = PAST_DUE_MS;
    const secondaryAfterDue = await readCustomerOrder(secondaryOrderId);
    expect(secondaryAfterDue.status).toBe("in_progress");
    expect(secondaryAfterDue.version).toBe(2);
    expect(secondaryAfterDue.due_at).toBe(
      new Date(SECONDARY_DUE_MS).toISOString(),
    );
    expect(secondaryAfterDue.overdue).toBe(true);
    expect(
      (await sweepDueWork()).filter(
        (item) =>
          item.kind === "readiness_notice" &&
          item.order_id === secondaryOrderId,
      ),
    ).toHaveLength(0);
  } finally {
    await database.close();
  }
}, 30_000);
