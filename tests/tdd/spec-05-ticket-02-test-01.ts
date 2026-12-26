import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const BOT_TOKEN = "test-bot-token";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const SUBMIT_MS = CUTOFF_MS;
const EDIT_MS = Date.parse("2026-02-28T12:00:00.000Z");
const OWNER_ACTOR = 561_570_201;
const OWNER_PHONE = "+989121257201";
const ORDER_ID = "order-s05-t02-edit-docx";
const REVISION_TEXT = "Please revise chapter two and correct the citations.";
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const VALID_DOCX_FILE_ID = "s05-t02-valid-docx-file";
const INVALID_FILE_ID = "s05-t02-invalid-docx-file";
const OVERSIZED_FILE_ID = "s05-t02-oversized-docx-file";
const MAX_SOURCE_FILE_BYTES = 20 * 1024 * 1024;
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

type ZipEntry = { name: string; data: Uint8Array };

// Build the fixture DOCX independently of production ZIP validation code.
const buildZip = (entries: ZipEntry[]): Uint8Array => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(entry.data.byteLength, 18);
    local.writeUInt32LE(entry.data.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(entry.data.byteLength, 20);
    central.writeUInt32LE(entry.data.byteLength, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    localParts.push(local, Buffer.from(entry.data));
    centralParts.push(central);
    offset += local.byteLength + entry.data.byteLength;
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
const DOCX_BYTES = buildZip([
  {
    name: "[Content_Types].xml",
    data: encoder.encode(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
  },
  {
    name: "word/document.xml",
    data: encoder.encode(
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
    ),
  },
]);
const INVALID_BYTES = encoder.encode("this is not a DOCX document");
const DOWNLOAD_BYTES: Record<string, Uint8Array> = {
  [VALID_DOCX_FILE_ID]: DOCX_BYTES,
  [INVALID_FILE_ID]: INVALID_BYTES,
  [OVERSIZED_FILE_ID]: DOCX_BYTES,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("the owning Customer can replace a text Revision Request with a validated DOCX before confirmation, so a valid edit increments the content version while preserving submission time and locked fee, invalidates prior review and the active checkout attempt, releases its Wallet hold, rejects invalid or oversized files and stale actions, and compensates a later charge without applying it", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = SUBMIT_MS;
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
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
      ],
      database,
      now: () => new Date(currentTimeMs),
      botToken: BOT_TOKEN,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.endsWith("/getFile")) {
          const body = parseBody(await request.clone().text());
          const fileId = String(body.file_id ?? "");
          const bytes = DOWNLOAD_BYTES[fileId];
          if (!bytes) {
            return Response.json(
              {
                ok: false,
                error_code: 400,
                description: "Bad Request: invalid file_id",
              },
              { status: 400 },
            );
          }
          return Response.json({
            ok: true,
            result: {
              file_id: fileId,
              file_unique_id: `unique-${fileId}`,
              file_size: bytes.byteLength,
              file_path: `documents/${fileId}.bin`,
            },
          });
        }
        if (url.pathname.includes("/file/bot")) {
          const fileName = url.pathname.split("/").pop() ?? "";
          const fileId = fileName.replace(/\.bin$/, "");
          const bytes = DOWNLOAD_BYTES[fileId];
          if (!bytes) {
            return new Response(null, { status: 404 });
          }
          return new Response(bytes, {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(bytes.byteLength),
            },
          });
        }
        throw new Error(`unexpected fetch ${request.url}`);
      }),
    );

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
        update_id: 812_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "812001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const quote = {
      draft_id: "draft-s05-t02-edit-docx",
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
        ORDER_ID,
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
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', 120, $3)",
      ["grant-s05-t02-edit", customerId, new Date(SUBMIT_MS).toISOString()],
    );

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      return Number(response.body.wallet?.spendable_stars ?? NaN);
    };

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
      action: "review" | "confirm",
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

    const submitted = await postPrivate(
      "revision-requests",
      {
        update_id: 812_010,
        action: "submit-revision-request",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: ORDER_ID,
        content: REVISION_TEXT,
      },
      "812010:submit-revision-request",
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body.outcome).toBe("revision_request_submitted");
    const revision = submitted.body.revision_request as Record<string, any>;
    expect(revision).toMatchObject({
      order_id: ORDER_ID,
      status: "open",
      content: REVISION_TEXT,
      content_version: 1,
      kind: "paid",
      fee_stars: 350,
      submitted_at: new Date(SUBMIT_MS).toISOString(),
    });

    const fulfilmentAtSubmit = await signInManager("manager-fulfilment");
    const reviewed = await postRevisionAction(
      fulfilmentAtSubmit,
      revision.id,
      "review",
      { content_version: "1" },
    );
    expect(reviewed.status).toBe(200);

    // An active mixed checkout attempt holds all 120 Stars of Wallet Credit.
    const proposed = await postPrivate("payments/checkout", {
      update_id: 812_011,
      action: "propose-checkout",
      actor: { telegram_id: OWNER_ACTOR },
      chat: { id: OWNER_ACTOR, type: "private" },
      revision_request_id: revision.id,
      version: 1,
      funding: "wallet",
    });
    expect(proposed.status).toBe(200);
    expect(proposed.body.split).toMatchObject({
      revision_request_id: revision.id,
      wallet_amount: 120,
      xtr_amount: 230,
    });
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: 812_012,
        action: "commit-checkout",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        revision_request_id: revision.id,
        version: 1,
        funding: "wallet",
        expected_split: { wallet_amount: 120, xtr_amount: 230 },
      },
      "812012:commit-checkout",
    );
    expect(committed.status).toBe(200);
    expect(committed.body.outcome).toBe("invoice_issued");
    const oldInvoice = committed.body.invoice as Record<string, any>;
    expect(oldInvoice.prices).toEqual([
      expect.objectContaining({ amount: 230 }),
    ]);
    expect(await readWallet()).toBe(0);

    currentTimeMs = EDIT_MS;

    const editRevision = (
      file: Record<string, unknown>,
      expectedVersion: number,
      updateId: number,
    ) =>
      postPrivate("revision-requests", {
        update_id: updateId,
        action: "edit-revision-request",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        revision_request_id: revision.id,
        content_version: expectedVersion,
        file,
      });

    const invalidFile = await editRevision(
      {
        file_id: INVALID_FILE_ID,
        file_unique_id: "unique-invalid",
        file_name: "revision.docx",
        mime_type: DOCX_MIME,
        file_size: INVALID_BYTES.byteLength,
      },
      1,
      812_020,
    );
    expect(invalidFile.status).toBe(422);
    expect(invalidFile.body.outcome).toBe("invalid_request");

    const oversizedFile = await editRevision(
      {
        file_id: OVERSIZED_FILE_ID,
        file_unique_id: "unique-oversized",
        file_name: "revision.docx",
        mime_type: DOCX_MIME,
        file_size: MAX_SOURCE_FILE_BYTES + 1,
      },
      1,
      812_021,
    );
    expect(oversizedFile.status).toBe(422);
    expect(oversizedFile.body.outcome).toBe("invalid_request");

    // Rejected files neither change the content version nor release the hold.
    const afterRejectedEdits = await readCustomerOrder();
    expect(afterRejectedEdits.revision_requests).toHaveLength(1);
    expect(afterRejectedEdits.revision_requests[0]).toMatchObject({
      id: revision.id,
      content_version: 1,
      content: REVISION_TEXT,
      submitted_at: new Date(SUBMIT_MS).toISOString(),
      fee_stars: 350,
    });
    expect(await readWallet()).toBe(0);

    const edited = await editRevision(
      {
        file_id: VALID_DOCX_FILE_ID,
        file_unique_id: "unique-valid",
        file_name: "revision.docx",
        mime_type: DOCX_MIME,
        file_size: DOCX_BYTES.byteLength,
      },
      1,
      812_022,
    );
    expect(edited.status).toBe(200);
    expect(edited.body.outcome).toBe("revision_request_edited");
    const editedRevision = edited.body.revision_request as Record<string, any>;
    expect(editedRevision).toMatchObject({
      id: revision.id,
      order_id: ORDER_ID,
      status: "open",
      content_version: 2,
      kind: "paid",
      fee_stars: 350,
      submitted_at: new Date(SUBMIT_MS).toISOString(),
      payment_status: "unpaid",
    });
    expect(editedRevision.file).toMatchObject({
      content_type: DOCX_MIME,
      byte_length: DOCX_BYTES.byteLength,
    });
    expect(typeof editedRevision.file.id).toBe("string");
    expect(editedRevision.file.id.length).toBeGreaterThan(0);
    const serializedEdit = JSON.stringify(edited.body);
    expect(serializedEdit).not.toContain(VALID_DOCX_FILE_ID);
    expect(serializedEdit).not.toContain(`documents/${VALID_DOCX_FILE_ID}.bin`);

    const detailAfterEdit = await readCustomerOrder();
    expect(detailAfterEdit.revision_requests).toHaveLength(1);
    expect(detailAfterEdit.revision_requests[0]).toMatchObject({
      id: revision.id,
      content_version: 2,
      kind: "paid",
      fee_stars: 350,
      submitted_at: new Date(SUBMIT_MS).toISOString(),
      payment_status: "unpaid",
      confirmed_at: null,
      due_at: null,
    });
    expect(detailAfterEdit.revision_requests[0].file).toMatchObject({
      id: editedRevision.file.id,
      content_type: DOCX_MIME,
      byte_length: DOCX_BYTES.byteLength,
    });

    // The edit invalidates the active attempt and releases its Wallet hold.
    expect(await readWallet()).toBe(120);

    const fulfilmentAtEdit = await signInManager("manager-fulfilment");
    const staleConfirm = await postRevisionAction(
      fulfilmentAtEdit,
      revision.id,
      "confirm",
      { content_version: "1" },
    );
    expect(staleConfirm.status).toBe(409);
    const staleReview = await postRevisionAction(
      fulfilmentAtEdit,
      revision.id,
      "review",
      { content_version: "1" },
    );
    expect(staleReview.status).toBe(409);
    const unreviewedVersionTwo = await postRevisionAction(
      fulfilmentAtEdit,
      revision.id,
      "confirm",
      { content_version: "2" },
    );
    expect(unreviewedVersionTwo.status).toBe(409);
    expect(parseBody(await unreviewedVersionTwo.text()).outcome).toBe(
      "review_required",
    );

    const staleCheckout = await postPrivate("payments/checkout", {
      update_id: 812_023,
      action: "propose-checkout",
      actor: { telegram_id: OWNER_ACTOR },
      chat: { id: OWNER_ACTOR, type: "private" },
      revision_request_id: revision.id,
      version: 1,
      funding: "wallet",
    });
    expect(staleCheckout.status).toBe(409);
    expect(staleCheckout.body.split).toBeUndefined();
    expect(staleCheckout.body.invoice).toBeUndefined();

    const currentUnreviewedCheckout = await postPrivate("payments/checkout", {
      update_id: 812_024,
      action: "propose-checkout",
      actor: { telegram_id: OWNER_ACTOR },
      chat: { id: OWNER_ACTOR, type: "private" },
      revision_request_id: revision.id,
      version: 2,
      funding: "wallet",
    });
    expect(currentUnreviewedCheckout.status).toBe(409);
    expect(currentUnreviewedCheckout.body.outcome).toBe("review_required");

    // A verified charge for the invalidated old attempt is compensated rather
    // than applied to the revised request or consuming the released hold.
    const lateCharge = await postPrivate(
      "payments/events",
      {
        update_id: 812_025,
        action: "ingest-payment-event",
        kind: "successful_payment",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        payment: {
          currency: "XTR",
          total_amount: 230,
          invoice_payload: oldInvoice.payload,
          telegram_payment_charge_id: "charge-s05-t02-stale-edit-attempt",
          provider_payment_charge_id: "",
        },
      },
      "812025:successful_payment",
    );
    expect(lateCharge.status).toBe(200);
    expect(lateCharge.body.outcome).toBe("compensation_recorded");
    expect(await readWallet()).toBe(120);
    const detailAfterLateCharge = await readCustomerOrder();
    expect(detailAfterLateCharge.revision_requests[0]).toMatchObject({
      id: revision.id,
      content_version: 2,
      payment_status: "unpaid",
      submitted_at: new Date(SUBMIT_MS).toISOString(),
      fee_stars: 350,
    });

    // Managers can access the validated DOCX only through the owning Revision
    // Request route; unrelated roles, routes, revisions, and files are denied.
    const filePath = `/managers/revision-requests/${revision.id}/files/${editedRevision.file.id}`;
    const managerFile = await handleDashboardRequest(
      new Request(`https://shop.example${filePath}`, {
        method: "GET",
        headers: { Cookie: fulfilmentAtEdit.cookie },
      }),
    );
    expect(managerFile.status).toBe(200);
    expect(managerFile.headers.get("content-type")).toBe(DOCX_MIME);
    expect(new Uint8Array(await managerFile.arrayBuffer())).toEqual(
      DOCX_BYTES,
    );

    const commerceAtEdit = await signInManager("manager-commerce");
    const commerceFile = await handleDashboardRequest(
      new Request(`https://shop.example${filePath}`, {
        method: "GET",
        headers: { Cookie: commerceAtEdit.cookie },
      }),
    );
    expect(commerceFile.status).toBe(403);

    const wrongOwnerFile = await handleDashboardRequest(
      new Request(
        `https://shop.example/managers/revision-requests/revision-other/files/${editedRevision.file.id}`,
        {
          method: "GET",
          headers: { Cookie: fulfilmentAtEdit.cookie },
        },
      ),
    );
    expect(wrongOwnerFile.status).toBe(404);

    for (const path of [
      `/files/${editedRevision.file.id}`,
      `/managers/files/${editedRevision.file.id}`,
    ]) {
      const publicFile = await handleDashboardRequest(
        new Request(`https://shop.example${path}`, {
          method: "GET",
          headers: { Cookie: fulfilmentAtEdit.cookie },
        }),
      );
      expect(publicFile.status).toBe(404);
    }
  } finally {
    await database.close();
  }
}, 30_000);
