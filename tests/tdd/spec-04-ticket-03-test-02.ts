import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-01-04T09:00:00.000Z");
const CUSTOMER_ACTOR = 557_404_021;
const CUSTOMER_PHONE = "+989121240521";
const ARCHIVE_CHAT_ID = -1001987654322;
const SOURCE_FILE_ID = "s04-t03-confirmed-source-file-02";
const SOURCE_FILE_PATH = "documents/s04-t03-source-02.pdf";
const ARCHIVED_FILE_ID = "s04-t03-archived-source-file-id-02";
const TEMP_ARCHIVE_FILE_PATH = "documents/s04-t03-ephemeral-download-02.pdf";
const INTAKE_DETAILS = "Please emphasize the literature review and findings chapter.";

type DrfResponse = {
  status: number;
  body: Record<string, any>;
};

type ArchiveUpload = {
  chatId: string;
  bytes: Uint8Array;
  fileName: string;
};

type AuditEntry = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: Date | string;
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

const buildMinimalPdf = (): string => {
  const parts: string[] = [];
  let offset = 0;
  const encoder = new TextEncoder();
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
  return parts.join("");
};

const PDF_CONTENT = buildMinimalPdf();
const PDF_BYTES = new TextEncoder().encode(PDF_CONTENT);
const PDF_BYTE_LENGTH = PDF_BYTES.byteLength;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("Managers access confirmed Order intake and archived files only through the owning Order under permission and audit, without public links or stored temporary Telegram download URLs", async () => {
  const database = new PGlite();

  try {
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

    const now = () => new Date(NOW_MS);
    const archiveUploads: ArchiveUpload[] = [];
    const getFileRequests: string[] = [];
    const downloadPaths: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/getFile")) {
          let fileId = url.searchParams.get("file_id") ?? "";
          if (!fileId) {
            const body = parseBody(await request.clone().text());
            fileId = String(body.file_id ?? "");
          }
          getFileRequests.push(fileId);
          if (fileId === SOURCE_FILE_ID) {
            return Response.json({
              ok: true,
              result: {
                file_id: SOURCE_FILE_ID,
                file_unique_id: "s04-t03-source-02-unique",
                file_size: PDF_BYTE_LENGTH,
                file_path: SOURCE_FILE_PATH,
              },
            });
          }
          if (fileId === ARCHIVED_FILE_ID) {
            return Response.json({
              ok: true,
              result: {
                file_id: ARCHIVED_FILE_ID,
                file_unique_id: "s04-t03-archive-02-unique",
                file_size: PDF_BYTE_LENGTH,
                file_path: TEMP_ARCHIVE_FILE_PATH,
              },
            });
          }
          return Response.json(
            { ok: false, error_code: 400, description: "Bad Request: invalid file_id" },
            { status: 400 },
          );
        }

        if (url.pathname.includes("/file/bot")) {
          downloadPaths.push(url.pathname);
          return new Response(PDF_BYTES, {
            status: 200,
            headers: {
              "Content-Type": "application/pdf",
              "Content-Length": String(PDF_BYTE_LENGTH),
            },
          });
        }

        if (url.pathname.endsWith("/sendDocument")) {
          const form = await request.clone().formData();
          const chatId = String(form.get("chat_id") ?? "");
          const documentValue = form.get("document");
          let bytes = new Uint8Array();
          let fileName = "confirmed-source.pdf";
          if (documentValue instanceof Blob) {
            bytes = new Uint8Array(await documentValue.arrayBuffer());
            if (typeof (documentValue as File).name === "string" && (documentValue as File).name.length > 0) {
              fileName = (documentValue as File).name;
            }
          }
          archiveUploads.push({ chatId, bytes, fileName });
          return Response.json({
            ok: true,
            result: {
              message_id: 91_000 + archiveUploads.length,
              chat: { id: Number(chatId), type: "channel" },
              date: Math.floor(NOW_MS / 1000),
              document: {
                file_id: ARCHIVED_FILE_ID,
                file_unique_id: "s04-t03-archive-02-unique",
                file_name: fileName,
                mime_type: "application/pdf",
                file_size: PDF_BYTE_LENGTH,
              },
            },
          });
        }

        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

    const drfOptions = {
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
      botToken: "test-bot-token",
      archiveChatId: ARCHIVE_CHAT_ID,
    };
    const handlePrivateRequest = createPrivateDrfHandler(drfOptions);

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

    // Confirm one Order with validated intake text and a staged attachment.
    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 505_100,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "505100:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'topup', 800, $3)",
      ["grant-s04-t03-file-access", customerId, new Date(NOW_MS).toISOString()],
    );

    const started = await postPrivate(
      "intake",
      {
        update_id: 505_101,
        action: "start-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        service: "article-writing",
      },
      "505101:start-intake",
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    let draft = started.body.draft as { id: string; version: number; step: string };
    expect(draft.step).toBe("source_document");

    const uploaded = await postPrivate(
      "intake",
      {
        update_id: 505_102,
        action: "answer-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        field: "source_document",
        file: {
          file_id: SOURCE_FILE_ID,
          file_unique_id: "s04-t03-source-02-unique",
          file_name: "article-source.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
      },
      "505102:answer-intake",
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.outcome).toBe("answer_accepted");
    draft = uploaded.body.draft as typeof draft;
    expect(draft.step).toBe("extra_details");

    const details = await postPrivate(
      "intake",
      {
        update_id: 505_103,
        action: "answer-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        field: "extra_details",
        value: INTAKE_DETAILS,
      },
      "505103:answer-intake",
    );
    expect(details.status).toBe(200);
    expect(details.body.outcome).toBe("answer_accepted");
    draft = details.body.draft as typeof draft;
    expect(draft.step).toBe("gift_code");

    const skippedGift = await postPrivate(
      "intake",
      {
        update_id: 505_104,
        action: "answer-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        field: "gift_code",
        skip: true,
      },
      "505104:answer-intake",
    );
    expect(skippedGift.status).toBe(200);
    expect(skippedGift.body.outcome).toBe("answer_accepted");
    draft = skippedGift.body.draft as typeof draft;
    expect(draft.step).toBe("price_offer");

    const selected = await postPrivate(
      "intake",
      {
        update_id: 505_105,
        action: "select-offer",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      },
      "505105:select-offer",
    );
    expect(selected.status).toBe(200);
    expect(selected.body.outcome).toBe("quote_locked");

    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: 505_106,
        action: "commit-checkout",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "wallet",
        expected_split: { wallet_amount: 400, xtr_amount: 0 },
      },
      "505106:commit-checkout",
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("checkout_committed");

    const orderRows = await database.query<{ id: string; status: string }>(
      "select id, status from orders where draft_id = $1 and customer_id = $2",
      [draft.id, customerId],
    );
    expect(orderRows.rows).toHaveLength(1);
    expect(orderRows.rows[0]?.status).toBe("awaiting_manager_acceptance");
    const orderId = orderRows.rows[0]!.id;

    const sweep = await postPrivate("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweep.status).toBe(200);
    const dueWork = Array.isArray(sweep.body.due_work)
      ? (sweep.body.due_work as Array<Record<string, any>>)
      : [];
    const archiveWork = dueWork.find(
      (item) =>
        item.kind === "order_archive" &&
        (item.draft_id === draft.id || item.customer_id === customerId),
    );
    expect(archiveWork?.id).toBeTruthy();
    const processed = await postPrivate("work/process", {
      action: "process-work",
      work_id: String(archiveWork?.id),
    });
    expect(processed.status).toBe(200);
    expect(processed.body.outcome).toBe("archive_registered");
    expect(archiveUploads).toHaveLength(1);
    expect(archiveUploads[0]?.chatId).toBe(String(ARCHIVE_CHAT_ID));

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
      botToken: "test-bot-token",
    });

    const signIn = async (name: string): Promise<string> => {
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
      return sessionCookie;
    };

    const dashboardGet = (cookie: string | null, path: string) =>
      handleDashboardRequest(
        new Request(`https://shop.example${path}`, {
          method: "GET",
          headers: cookie ? { Cookie: cookie } : {},
        }),
      );

    const fulfilmentCookie = await signIn("manager-fulfilment");
    const pricesCookie = await signIn("manager-prices");

    const readAuditEntries = async (): Promise<AuditEntry[]> => {
      const rows = await database.query<AuditEntry>(
        "select manager, role, target, reason, created_at from audit_entries order by id",
      );
      return rows.rows;
    };

    const decoded = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

    // Unauthenticated and wrong-permission Managers cannot read intake.
    const unauthenticatedDetail = await dashboardGet(
      null,
      `/managers/orders/${orderId}`,
    );
    expect([401, 403, 404]).toContain(unauthenticatedDetail.status);
    expect(await unauthenticatedDetail.text()).not.toContain(INTAKE_DETAILS);

    const pricesDetail = await dashboardGet(
      pricesCookie,
      `/managers/orders/${orderId}`,
    );
    expect([403, 404]).toContain(pricesDetail.status);
    expect(await pricesDetail.text()).not.toContain(INTAKE_DETAILS);

    // A fulfilment Manager reads confirmed intake through the owning Order.
    const detailResponse = await dashboardGet(
      fulfilmentCookie,
      `/managers/orders/${orderId}`,
    );
    expect(detailResponse.status).toBe(200);
    const detail = parseBody(await detailResponse.text());
    const orderView =
      detail.order && typeof detail.order === "object"
        ? (detail.order as Record<string, any>)
        : detail;
    expect(orderView.id).toBe(orderId);
    expect(orderView.status).toBe("awaiting_manager_acceptance");
    expect(orderView.service).toBe("article-writing");
    expect(orderView.quote).toBeTruthy();
    const intake =
      orderView.intake && typeof orderView.intake === "object"
        ? orderView.intake
        : detail.intake;
    expect(JSON.stringify(intake ?? null)).toContain(INTAKE_DETAILS);
    const fileRefs = Array.isArray(orderView.files)
      ? (orderView.files as Array<Record<string, any>>)
      : Array.isArray(detail.files)
        ? (detail.files as Array<Record<string, any>>)
        : [];
    expect(fileRefs.length).toBeGreaterThan(0);
    const fileRef = fileRefs.find(
      (candidate) =>
        candidate && typeof candidate.id === "string" && candidate.id.length > 0,
    );
    expect(fileRef).toBeTruthy();
    const fileId = String(fileRef?.id ?? "");
    expect(fileId.length).toBeGreaterThan(0);

    const detailText = JSON.stringify(detail);
    expect(detailText).not.toContain(TEMP_ARCHIVE_FILE_PATH);
    expect(detailText).not.toContain("api.telegram.org/file");
    expect(detailText).not.toContain("file/bot");
    expect(detailText).not.toMatch(/https?:\/\//);

    const auditAfterDetail = await readAuditEntries();
    expect(
      auditAfterDetail.some(
        (entry) =>
          entry.manager === "manager-fulfilment" &&
          `${entry.target} ${entry.reason}`.includes(orderId),
      ),
    ).toBe(true);
    for (const entry of auditAfterDetail) {
      const text = `${entry.target} ${entry.reason}`;
      expect(text).not.toContain(TEMP_ARCHIVE_FILE_PATH);
      expect(text).not.toContain(CUSTOMER_PHONE);
      expect(text).not.toContain("api.telegram.org");
      expect(entry.role.length).toBeGreaterThan(0);
    }

    // Fetching the archived file resolves the archive at access time and
    // returns the original confirmed bytes through the owning Order.
    const archivedGetFilesBefore = getFileRequests.filter(
      (fileIdRequested) => fileIdRequested === ARCHIVED_FILE_ID,
    ).length;
    const fileResponse = await dashboardGet(
      fulfilmentCookie,
      `/managers/orders/${orderId}/files/${fileId}`,
    );
    expect(fileResponse.status).toBe(200);
    const fileBytes = new Uint8Array(await fileResponse.arrayBuffer());
    expect(Array.from(fileBytes)).toEqual(Array.from(PDF_BYTES));
    expect(fileResponse.headers.get("content-type") ?? "").toContain(
      "application/pdf",
    );
    expect(fileResponse.headers.get("location")).toBeNull();
    for (const [name, value] of fileResponse.headers) {
      expect(name.toLowerCase()).not.toBe("location");
      expect(value).not.toContain(TEMP_ARCHIVE_FILE_PATH);
      expect(value).not.toContain("api.telegram.org");
    }
    expect(
      getFileRequests.filter(
        (fileIdRequested) => fileIdRequested === ARCHIVED_FILE_ID,
      ).length,
    ).toBeGreaterThan(archivedGetFilesBefore);
    expect(downloadPaths.length).toBeGreaterThan(0);

    const auditAfterFile = await readAuditEntries();
    expect(auditAfterFile.length).toBeGreaterThan(auditAfterDetail.length);
    expect(
      auditAfterFile.some(
        (entry) =>
          entry.manager === "manager-fulfilment" &&
          `${entry.target} ${entry.reason}`.includes(fileId),
      ),
    ).toBe(true);
    expect(
      auditAfterFile.every((entry) => entry.manager === "manager-fulfilment"),
    ).toBe(true);

    // Wrong permission, unauthenticated, and other-Order paths cannot obtain
    // the bytes.
    const deniedPaths: Array<{ cookie: string | null; path: string }> = [
      { cookie: pricesCookie, path: `/managers/orders/${orderId}/files/${fileId}` },
      { cookie: null, path: `/managers/orders/${orderId}/files/${fileId}` },
      { cookie: fulfilmentCookie, path: `/managers/orders/order-other/files/${fileId}` },
      { cookie: fulfilmentCookie, path: `/managers/orders/${orderId}/files/file-other` },
      { cookie: null, path: `/files/${fileId}` },
      { cookie: fulfilmentCookie, path: `/files/${fileId}` },
      { cookie: null, path: `/managers/files/${fileId}` },
      { cookie: fulfilmentCookie, path: `/managers/files/${fileId}` },
    ];
    for (const { cookie, path } of deniedPaths) {
      const response = await dashboardGet(cookie, path);
      expect([401, 403, 404]).toContain(response.status);
      const bodyBytes = new Uint8Array(await response.arrayBuffer());
      expect(decoded(bodyBytes)).not.toContain("%PDF");
    }

    // No temporary Bot API download URL or path returned by getFile is stored
    // in any durable record.
    const findInDatabase = async (needle: string): Promise<boolean> => {
      const tables = await database.query<{ table_name: string }>(
        "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
      );
      for (const { table_name } of tables.rows) {
        const escapedName = table_name.replace(/"/g, '""');
        const rows = await database.query<{ row: string }>(
          `select row_to_json(t)::text as row from "${escapedName}" t`,
        );
        if (rows.rows.some((row) => row.row.includes(needle))) {
          return true;
        }
      }
      return false;
    };
    expect(await findInDatabase(TEMP_ARCHIVE_FILE_PATH)).toBe(false);
    expect(await findInDatabase("api.telegram.org/file/bot")).toBe(false);
  } finally {
    await database.close();
  }
}, 30_000);
