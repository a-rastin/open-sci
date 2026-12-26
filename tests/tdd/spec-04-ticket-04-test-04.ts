import { createHmac } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-20T10:00:00.000Z");
const MINUTE_MS = 60_000;
const CUSTOMER_ACTOR = 557_444_004;
const CUSTOMER_PHONE = "+989121244404";
const PUBLIC_CHANNEL = "-1001234567890";
const WEBHOOK_SECRET = "configured-webhook-secret";
const BOT_TOKEN = "test-bot-token";
const ARCHIVE_CHAT_ID = -1001987654326;
const ARTICLE_READY_NOTICE = "مقاله شما آماده است!";

type Session = { cookie: string; csrfToken: string };

type ArchiveUpload = {
  chatId: string;
  bytes: Uint8Array;
  fileName: string;
};

type TelegramCall = {
  method: string;
  body: Record<string, any>;
};

type SentMessage = {
  chatId: string;
  text: string;
};

type DrfCall = {
  url: string;
  status: number;
  body: Record<string, any>;
  responseText: string;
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

type ZipEntry = {
  name: string;
  data: Uint8Array;
  method?: number;
};

// Build the fixture ZIP independently of production validation code.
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

test("settling the locked Final Payment for ready Orders across XTR, Wallet-only, and mixed funding commits settlement and one pending delivery of the frozen selected Deliverable version, while Customer history shows payment settled and delivery pending rather than delivered and payment replays do not add pending deliveries", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const archiveUploads: ArchiveUpload[] = [];
    const telegramCalls: TelegramCall[] = [];
    const sentMessages: SentMessage[] = [];
    const drfCalls: DrfCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.origin === "https://django.internal") {
          const requestBody = parseBody(await request.clone().text());
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url: request.url,
            status: response.status,
            body: requestBody,
            responseText,
          });
          return response;
        }

        const method = url.pathname.split("/").pop() ?? "";

        if (method === "sendDocument") {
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
          telegramCalls.push({ method, body: { chat_id: chatId, file_name: fileName } });
          return Response.json({
            ok: true,
            result: {
              message_id: 94_200 + archiveUploads.length,
              chat: { id: Number(chatId), type: "channel" },
              date: Math.floor(currentTime / 1000),
              document: {
                file_id: `s04-t04-04-archive-v${archiveUploads.length}`,
                file_unique_id: `s04-t04-04-archive-unique-v${archiveUploads.length}`,
                file_name: fileName,
                mime_type: "application/zip",
                file_size: bytes.byteLength,
              },
            },
          });
        }

        const payload = parseBody(await request.clone().text());
        telegramCalls.push({ method, body: payload });

        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: {
                id: Number(payload.user_id),
                is_bot: false,
                first_name: "Customer",
              },
            },
          });
        }

        if (method === "sendMessage") {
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

        if (method === "answerPreCheckoutQuery") {
          return Response.json({ ok: true, result: true });
        }

        throw new Error(`unexpected Telegram fetch ${request.url}`);
      }),
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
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
      ],
      database,
      now: () => new Date(currentTime),
      botToken: BOT_TOKEN,
      archiveChatId: ARCHIVE_CHAT_ID,
    } as Parameters<typeof createManagerDashboard>[0]);
    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: WEBHOOK_SECRET,
      botToken: BOT_TOKEN,
      publicChannelId: PUBLIC_CHANNEL,
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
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
      return { status: response.status, text, body: parseBody(text) };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
      const telegramStart = telegramCalls.length;
      const drfStart = drfCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify(update),
        }),
      );
      return {
        status: response.status,
        telegram: telegramCalls.slice(telegramStart),
        drf: drfCalls.slice(drfStart),
      };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 604_001,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: {
          user_id: CUSTOMER_ACTOR,
          phone_number: CUSTOMER_PHONE,
        },
      },
      "604001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // Initial Wallet Credit is enough for a mixed Final Payment portion but
    // not for any locked Final Payment in full.
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 150, $3)",
      [
        "grant-s04-t04-04-wallet-mixed",
        customerId,
        new Date(NOW_MS).toISOString(),
      ],
    );

    const insertOrder = async (input: {
      id: string;
      total: number;
      deposit: number;
      finalPayment: number;
    }) => {
      const draftId = `draft-${input.id}`;
      const quote = {
        draft_id: draftId,
        draft_version: 1,
        service: "article-writing",
        degree: "all",
        option: "standard",
        total: input.total,
        delivery_days: 7,
        deposit_amount: input.deposit,
        final_payment_amount: input.finalPayment,
        catalog_version: 1,
      };
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)",
        [
          input.id,
          customerId,
          draftId,
          "article-writing",
          "in_progress",
          2,
          JSON.stringify(quote),
          JSON.stringify({}),
          new Date(NOW_MS - 90 * MINUTE_MS).toISOString(),
          new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
          new Date(NOW_MS + 6 * 24 * 60 * MINUTE_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
        [
          `${input.id}-deposit`,
          input.id,
          input.deposit,
          new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
        [
          `${input.id}-final`,
          input.id,
          input.finalPayment,
          new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
        ],
      );
    };

    const xtrOrderId = "order-s04-t04-04-xtr";
    const mixedOrderId = "order-s04-t04-04-mixed";
    const walletOrderId = "order-s04-t04-04-wallet";
    await insertOrder({
      id: xtrOrderId,
      total: 800,
      deposit: 400,
      finalPayment: 400,
    });
    await insertOrder({
      id: mixedOrderId,
      total: 801,
      deposit: 400,
      finalPayment: 401,
    });
    await insertOrder({
      id: walletOrderId,
      total: 700,
      deposit: 350,
      finalPayment: 350,
    });

    const signIn = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-fulfilment",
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

    const session = await signIn();

    const postDeliverable = async (orderId: string, expectedVersion: number) => {
      const form = new FormData();
      form.append("version", String(expectedVersion));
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
      orderId: string,
      orderVersion: number,
      deliverableVersion: number,
    ) => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}/ready`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams({
            version: String(orderVersion),
            deliverable_version: String(deliverableVersion),
          }),
        }),
      );
      const text = await response.text();
      return { status: response.status, body: parseBody(text) };
    };

    // Register a selected frozen version on every ready Order. The XTR Order
    // also has a later unselected version so pending delivery must retain the
    // frozen version 1 rather than the newest archive upload.
    const xtrVersionOne = await postDeliverable(xtrOrderId, 2);
    expect(xtrVersionOne.status).toBe(201);
    expect(xtrVersionOne.body.deliverable?.version).toBe(1);
    const xtrVersionTwo = await postDeliverable(xtrOrderId, 2);
    expect(xtrVersionTwo.status).toBe(201);
    expect(xtrVersionTwo.body.deliverable?.version).toBe(2);
    const mixedVersionOne = await postDeliverable(mixedOrderId, 2);
    expect(mixedVersionOne.status).toBe(201);
    expect(mixedVersionOne.body.deliverable?.version).toBe(1);
    const walletVersionOne = await postDeliverable(walletOrderId, 2);
    expect(walletVersionOne.status).toBe(201);
    expect(walletVersionOne.body.deliverable?.version).toBe(1);
    expect(archiveUploads).toHaveLength(4);
    expect(
      archiveUploads.every((upload) => upload.chatId === String(ARCHIVE_CHAT_ID)),
    ).toBe(true);

    for (const orderId of [xtrOrderId, mixedOrderId, walletOrderId]) {
      const ready = await postReady(orderId, 2, 1);
      expect(ready.status).toBe(200);
      expect(ready.body.outcome).toBe("order_ready");
    }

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

    const readinessWork = (await sweepDueWork()).filter(
      (item) =>
        item.kind === "readiness_notice" &&
        [xtrOrderId, mixedOrderId, walletOrderId].includes(item.order_id),
    );
    expect(readinessWork).toHaveLength(3);
    for (const work of readinessWork) {
      const processed = await postPrivate("work/process", {
        action: "process-work",
        work_id: String(work.id),
      });
      expect(processed.status).toBe(200);
      expect(processed.body.outcome).toBe("notification_sent");
    }
    expect(sentMessages).toHaveLength(3);
    expect(
      sentMessages.every(
        (message) =>
          message.chatId === String(CUSTOMER_ACTOR) &&
          message.text === ARTICLE_READY_NOTICE,
      ),
    ).toBe(true);

    const readManagerOrder = async (orderId: string) => {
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

    const readWallet = async () => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return Number(response.body.wallet?.spendable_stars);
    };

    expect(await readWallet()).toBe(150);

    const expectNoWorkForOrder = async (orderId: string) => {
      const work = await sweepDueWork();
      expect(work.filter((item) => item.order_id === orderId)).toEqual([]);
    };

    const expectAwaitingFinalPayment = async (
      orderId: string,
      finalAmount: number,
    ) => {
      const order = await readCustomerOrder(orderId);
      expect(order.status).toBe("awaiting_final_payment");
      expect(order.installments).toEqual([
        { kind: "deposit", status: "settled", amount: order.quote.deposit_amount },
        { kind: "final_payment", status: "outstanding", amount: finalAmount },
      ]);
    };

    // Readiness enqueued only notices, and no Order has pending delivery or a
    // deliverable release before Final Payment settlement.
    for (const orderId of [xtrOrderId, mixedOrderId, walletOrderId]) {
      await expectNoWorkForOrder(orderId);
    }
    await expectAwaitingFinalPayment(xtrOrderId, 400);
    await expectAwaitingFinalPayment(mixedOrderId, 401);
    await expectAwaitingFinalPayment(walletOrderId, 350);

    let nextUpdateId = 604_100;
    const nextUpdate = () => nextUpdateId++;

    const postCommitCheckout = async (input: {
      orderId: string;
      funding: "xtr" | "wallet";
      walletAmount: number;
      xtrAmount: number;
      updateId?: number;
    }) => {
      const updateId = input.updateId ?? nextUpdate();
      return postPrivate(
        "payments/checkout",
        {
          update_id: updateId,
          action: "commit-checkout",
          actor: { telegram_id: CUSTOMER_ACTOR },
          chat: { id: CUSTOMER_ACTOR, type: "private" },
          order_id: input.orderId,
          version: 3,
          funding: input.funding,
          expected_split: {
            wallet_amount: input.walletAmount,
            xtr_amount: input.xtrAmount,
          },
        },
        `${updateId}:commit-checkout`,
      );
    };

    const paymentUpdate = (
      updateId: number,
      chargeId: string,
      payload: string,
      amount: number,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: CUSTOMER_ACTOR, is_bot: false, first_name: "Customer" },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        date: 1_767_258_400 + updateId,
        successful_payment: {
          currency: "XTR",
          total_amount: amount,
          invoice_payload: payload,
          telegram_payment_charge_id: chargeId,
          provider_payment_charge_id: "",
        },
      },
    });

    const preCheckout = async (
      queryId: string,
      payload: string,
      amount: number,
    ) => {
      const result = await postUpdate({
        update_id: nextUpdate(),
        pre_checkout_query: {
          id: queryId,
          from: {
            id: CUSTOMER_ACTOR,
            is_bot: false,
            first_name: "Customer",
          },
          currency: "XTR",
          total_amount: amount,
          invoice_payload: payload,
          chat_instance: "private-chat",
        },
      });
      expect(result.status).toBe(200);
      const answers = result.telegram.filter(
        (call) => call.method === "answerPreCheckoutQuery",
      );
      expect(answers).toHaveLength(1);
      expect(answers[0]?.body).toMatchObject({
        pre_checkout_query_id: queryId,
        ok: true,
      });
    };

    const expectSettledAwaitingDelivery = async (
      orderId: string,
      finalAmount: number,
    ) => {
      const order = await readCustomerOrder(orderId);
      expect(order.status).toBe("awaiting_delivery");
      expect(order.installments).toEqual([
        { kind: "deposit", status: "settled", amount: order.quote.deposit_amount },
        { kind: "final_payment", status: "settled", amount: finalAmount },
      ]);
      expect(order.first_delivered_at ?? null).toBeNull();
      const managerOrder = await readManagerOrder(orderId);
      expect(managerOrder.selected_deliverable_version).toBe(1);
      return order;
    };

    const pendingDeliveryWorkFor = async (orderId: string) => {
      const work = await sweepDueWork();
      return work.filter((item) => item.order_id === orderId);
    };

    // 1. XTR-only settlement: the invoice alone creates no pending delivery,
    // and the Telegram successful_payment commits settlement with pending
    // delivery atomically. Replaying the same or a delayed charge adds no
    // second pending delivery.
    currentTime = NOW_MS + 20 * MINUTE_MS;
    const xtrCommit = await postCommitCheckout({
      orderId: xtrOrderId,
      funding: "xtr",
      walletAmount: 0,
      xtrAmount: 400,
    });
    expect(xtrCommit.status).toBe(200);
    expect(xtrCommit.body.outcome).toBe("invoice_issued");
    const xtrPayload = String(xtrCommit.body.invoice?.payload ?? "");
    expect(xtrPayload.length).toBeGreaterThan(0);
    expect(xtrCommit.body.invoice).toMatchObject({
      currency: "XTR",
      provider_token: "",
      prices: [{ amount: 400 }],
    });
    await expectNoWorkForOrder(xtrOrderId);
    await expectAwaitingFinalPayment(xtrOrderId, 400);

    await preCheckout("pcq-s04-t04-04-xtr", xtrPayload, 400);
    const xtrChargeId = "tg-charge-s04-t04-04-xtr-0001";
    const xtrPaymentUpdate = paymentUpdate(
      nextUpdate(),
      xtrChargeId,
      xtrPayload,
      400,
    );
    const xtrSettled = await postUpdate(xtrPaymentUpdate);
    expect(xtrSettled.status).toBe(200);
    const xtrEventCall = xtrSettled.drf.find((call) =>
      call.url.endsWith("/private/v1/payments/events"),
    );
    expect(xtrEventCall?.status).toBe(200);
    expect(parseBody(xtrEventCall?.responseText ?? "").outcome).toBe("settled");

    await expectSettledAwaitingDelivery(xtrOrderId, 400);
    expect(await readWallet()).toBe(150);
    const xtrDeliveryWork = await pendingDeliveryWorkFor(xtrOrderId);
    expect(xtrDeliveryWork).toHaveLength(1);
    expect(xtrDeliveryWork[0]).toMatchObject({
      kind: "delivery",
      order_id: xtrOrderId,
      customer_id: customerId,
    });

    const xtrReplay = await postUpdate(xtrPaymentUpdate);
    expect(xtrReplay.status).toBe(200);
    const xtrDelayed = await postUpdate(
      paymentUpdate(nextUpdate(), xtrChargeId, xtrPayload, 400),
    );
    expect(xtrDelayed.status).toBe(200);
    const xtrAfterReplay = await pendingDeliveryWorkFor(xtrOrderId);
    expect(xtrAfterReplay).toHaveLength(1);
    expect(xtrAfterReplay[0]?.id).toBe(xtrDeliveryWork[0]?.id);
    await expectSettledAwaitingDelivery(xtrOrderId, 400);

    // 2. Mixed settlement: the held 150 Stars and 251-Star XTR remainder
    // settle only on successful_payment, consuming the hold as a spend and
    // committing one pending delivery without changing the frozen version.
    currentTime = NOW_MS + 21 * MINUTE_MS;
    const mixedCommit = await postCommitCheckout({
      orderId: mixedOrderId,
      funding: "wallet",
      walletAmount: 150,
      xtrAmount: 251,
    });
    expect(mixedCommit.status).toBe(200);
    expect(mixedCommit.body.outcome).toBe("invoice_issued");
    const mixedPayload = String(mixedCommit.body.invoice?.payload ?? "");
    expect(mixedPayload.length).toBeGreaterThan(0);
    expect(mixedCommit.body.invoice).toMatchObject({
      currency: "XTR",
      provider_token: "",
      prices: [{ amount: 251 }],
    });
    await expectNoWorkForOrder(mixedOrderId);
    await expectAwaitingFinalPayment(mixedOrderId, 401);

    await preCheckout("pcq-s04-t04-04-mixed", mixedPayload, 251);
    const mixedSettled = await postUpdate(
      paymentUpdate(
        nextUpdate(),
        "tg-charge-s04-t04-04-mixed-0002",
        mixedPayload,
        251,
      ),
    );
    expect(mixedSettled.status).toBe(200);
    const mixedEventCall = mixedSettled.drf.find((call) =>
      call.url.endsWith("/private/v1/payments/events"),
    );
    expect(mixedEventCall?.status).toBe(200);
    expect(parseBody(mixedEventCall?.responseText ?? "").outcome).toBe("settled");

    await expectSettledAwaitingDelivery(mixedOrderId, 401);
    expect(await readWallet()).toBe(0);
    const mixedDeliveryWork = await pendingDeliveryWorkFor(mixedOrderId);
    expect(mixedDeliveryWork).toHaveLength(1);
    expect(mixedDeliveryWork[0]).toMatchObject({
      kind: "delivery",
      order_id: mixedOrderId,
      customer_id: customerId,
    });

    // 3. Wallet-only settlement: with enough Wallet Credit, commit-checkout
    // settles the locked Final Payment without an XTR invoice, consumes only
    // the exact amount due, and commits one pending delivery. Replaying the
    // same checkout applies once and keeps one pending delivery.
    currentTime = NOW_MS + 22 * MINUTE_MS;
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', 500, $3)",
      [
        "grant-s04-t04-04-wallet-only",
        customerId,
        new Date(currentTime).toISOString(),
      ],
    );
    expect(await readWallet()).toBe(500);

    const walletCommitUpdateId = nextUpdate();
    const walletCommit = await postCommitCheckout({
      orderId: walletOrderId,
      funding: "wallet",
      walletAmount: 350,
      xtrAmount: 0,
      updateId: walletCommitUpdateId,
    });
    expect(walletCommit.status).toBe(200);
    expect(walletCommit.body.outcome).toBe("checkout_committed");
    expect(walletCommit.body.invoice).toBeUndefined();
    expect(walletCommit.text).not.toContain("api.telegram.org");
    expect(await readWallet()).toBe(150);
    await expectSettledAwaitingDelivery(walletOrderId, 350);
    const walletDeliveryWork = await pendingDeliveryWorkFor(walletOrderId);
    expect(walletDeliveryWork).toHaveLength(1);
    expect(walletDeliveryWork[0]).toMatchObject({
      kind: "delivery",
      order_id: walletOrderId,
      customer_id: customerId,
    });

    const walletReplay = await postCommitCheckout({
      orderId: walletOrderId,
      funding: "wallet",
      walletAmount: 350,
      xtrAmount: 0,
      updateId: walletCommitUpdateId,
    });
    expect(walletReplay.status).toBe(200);
    expect(walletReplay.body.outcome).toBe("checkout_committed");
    expect(await readWallet()).toBe(150);
    const walletAfterReplay = await pendingDeliveryWorkFor(walletOrderId);
    expect(walletAfterReplay).toHaveLength(1);
    expect(walletAfterReplay[0]?.id).toBe(walletDeliveryWork[0]?.id);

    // Customer history lists every settled Order as awaiting delivery, not
    // delivered, while each has exactly one durable pending delivery item.
    const history = await postPrivate("orders/history", {
      action: "read-order-history",
      actor: { telegram_id: CUSTOMER_ACTOR },
      chat: { id: CUSTOMER_ACTOR, type: "private" },
    });
    expect(history.status).toBe(200);
    expect(history.body.outcome).toBe("order_history_read");
    expect(history.body.total).toBe(3);
    const historyOrders = history.body.orders as Array<Record<string, any>>;
    expect(historyOrders).toHaveLength(3);
    for (const order of historyOrders) {
      expect(order.status).toBe("awaiting_delivery");
      expect(order.first_delivered_at ?? null).toBeNull();
      expect(
        order.installments.find(
          (item: { kind: string }) => item.kind === "final_payment",
        ),
      ).toMatchObject({ status: "settled" });
    }

    const allPendingWork = (await sweepDueWork()).filter((item) =>
      [xtrOrderId, mixedOrderId, walletOrderId].includes(item.order_id),
    );
    expect(allPendingWork).toHaveLength(3);
    expect(allPendingWork.map((item) => item.kind)).toEqual([
      "delivery",
      "delivery",
      "delivery",
    ]);
    expect(new Set(allPendingWork.map((item) => item.order_id)).size).toBe(3);

    // No Deliverable ZIP or delivery message was sent to the Customer; this
    // slice commits pending delivery only, and all archive uploads stayed in
    // the private archive.
    expect(
      archiveUploads.every((upload) => upload.chatId === String(ARCHIVE_CHAT_ID)),
    ).toBe(true);
    expect(
      telegramCalls.filter((call) => call.method === "sendDocument"),
    ).toHaveLength(4);
    expect(
      telegramCalls.filter(
        (call) => call.method === "sendDocument" && call.body.chat_id === String(CUSTOMER_ACTOR),
      ),
    ).toHaveLength(0);
    expect(
      telegramCalls.filter((call) => call.method === "sendMessage"),
    ).toHaveLength(3);
  } finally {
    await database.close();
  }
}, 30_000);
