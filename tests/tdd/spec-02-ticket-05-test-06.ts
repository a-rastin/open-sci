import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");
const HOUR_MS = 3_600_000;

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  idempotencyKey: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

type DraftView = {
  id?: string;
  customer_id?: string;
  service?: string;
  version?: number;
  step?: string;
  started_at?: string;
  expires_at?: string;
  answers?: Record<string, unknown>;
};

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  customer?: { id?: string };
};

type DueWorkItem = {
  id?: string;
  kind?: string;
  draft_id?: string;
  customer_id?: string;
  [key: string]: unknown;
};

type SweepResponse = {
  outcome?: string;
  due_work?: DueWorkItem[];
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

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
const PDF_BYTE_LENGTH = new TextEncoder().encode(PDF_CONTENT).byteLength;

const retainsFileOrIntake = (item: DueWorkItem): boolean => {
  const serialized = JSON.stringify(item);
  return (
    serialized.includes("source_document") ||
    serialized.includes("staged_id") ||
    serialized.includes("PDF") ||
    Object.prototype.hasOwnProperty.call(item, "answers") ||
    Object.prototype.hasOwnProperty.call(item, "bytes")
  );
};

test("discarding or expiring a draft with a staged source document immediately revokes the staged file and durably schedules cleanup despite queue failure without deleting the Customer's original Telegram message", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = START_MS;
    let enqueueAttempts = 0;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
      botToken: "test-bot-token",
      enqueueWork: () => {
        enqueueAttempts += 1;
        throw new Error("queue unavailable");
      },
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const contentType = request.headers.get("content-type") ?? "";
          const rawText = await request.clone().text();
          const requestBody = contentType.includes("application/json")
            ? parseBody(rawText)
            : { raw_length: rawText.length };
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            authorization: request.headers.get("authorization"),
            idempotencyKey: request.headers.get("idempotency-key"),
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
        }

        const urlObject = new URL(url);
        const method = urlObject.pathname.split("/").pop() ?? "";
        if (urlObject.pathname.includes("/file/bot")) {
          telegramCalls.push({ url, method: "downloadFile", body: {} });
          return new Response(PDF_CONTENT, {
            status: 200,
            headers: {
              "Content-Type": "application/pdf",
              "Content-Length": String(PDF_BYTE_LENGTH),
            },
          });
        }

        const body = parseBody(await request.clone().text());
        telegramCalls.push({ url, method, body });

        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: { id: body.user_id, is_bot: false, first_name: "Customer" },
            },
          });
        }
        if (method === "getFile") {
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id,
              file_unique_id: `unique-${String(body.file_id)}`,
              file_size: PDF_BYTE_LENGTH,
              file_path: "documents/article-source.pdf",
            },
          });
        }
        return Response.json({
          ok: true,
          result: { message_id: telegramCalls.length },
        });
      }),
    );

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const postPrivate = async <T = IntakeResponse>(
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
      return {
        status: response.status,
        body: parseBody(text) as T,
      };
    };

    const postUpdate = async (update: Record<string, unknown>) => {
      const drfStart = drfCalls.length;
      const telegramStart = telegramCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );
      expect(response.status).toBe(200);
      return {
        drf: drfCalls.slice(drfStart),
        messages: telegramCalls
          .slice(telegramStart)
          .filter((call) => call.method === "sendMessage")
          .map((call) => call.body),
      };
    };

    const callbackUpdate = (updateId: number, actorId: number, data: string) => ({
      update_id: updateId,
      callback_query: {
        id: `callback-${updateId}`,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        message: {
          message_id: updateId,
          chat: { id: actorId, type: "private" },
          date: 1_700_000_000 + updateId,
        },
        chat_instance: "private-chat",
        data,
      },
    });

    const messageUpdate = (updateId: number, actorId: number, text: string) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        text,
      },
    });

    const documentUpdate = (
      updateId: number,
      actorId: number,
      fileId: string,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: actorId, is_bot: false, first_name: "Customer" },
        chat: { id: actorId, type: "private" },
        date: 1_700_000_000 + updateId,
        document: {
          file_id: fileId,
          file_unique_id: `unique-${fileId}`,
          file_name: "thesis.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
      },
    });

    const actor = { telegram_id: 555 };
    const chat = { id: 555, type: "private" };

    const readDraft = async () => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor,
        chat,
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      return result.body.draft as DraftView;
    };

    const stagedRows = async (draftId: string) => {
      const rows = await database.query<{
        content_type: string;
        byte_length: number | string;
        stored_bytes: number | string;
      }>(
        "select content_type, byte_length, octet_length(bytes)::int as stored_bytes from staged_files where draft_id = $1",
        [draftId],
      );
      return rows.rows;
    };

    const startAndUploadSource = async (
      startUpdateId: number,
      uploadUpdateId: number,
      fileId: string,
    ) => {
      const startStep = await postUpdate(
        callbackUpdate(startUpdateId, 555, "service:article-writing"),
      );
      expect(
        startStep.messages.some((message) =>
          String(message.text ?? "").includes(
            "فایل پایان‌نامه خود را بارگذاری کنید",
          ),
        ),
      ).toBe(true);
      const initial = await readDraft();
      expect(initial.service).toBe("article-writing");
      expect(initial.step).toBe("source_document");
      const draftId = String(initial.id ?? "");
      expect(draftId.length).toBeGreaterThan(0);

      const uploadStep = await postUpdate(
        documentUpdate(uploadUpdateId, 555, fileId),
      );
      expect(
        uploadStep.messages.some((message) =>
          String(message.text ?? "").includes(
            "توضیحات اضافه خود را وارد کنید",
          ),
        ),
      ).toBe(true);
      const stagedDraft = await readDraft();
      expect(stagedDraft.id).toBe(draftId);
      expect(stagedDraft.version).toBe(2);
      expect(stagedDraft.step).toBe("extra_details");
      expect(stagedDraft.answers?.source_document).toBeTruthy();
      const staged = await stagedRows(draftId);
      expect(staged).toHaveLength(1);
      expect(staged[0]?.content_type).toBe("application/pdf");
      expect(Number(staged[0]?.byte_length)).toBe(PDF_BYTE_LENGTH);
      expect(Number(staged[0]?.stored_bytes)).toBe(PDF_BYTE_LENGTH);
      return { draftId, originalMessageId: uploadUpdateId };
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 80101,
        action: "verify-contact",
        actor,
        chat,
        contact: { user_id: 555, phone_number: PHONE },
      },
      "80101:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");
    const customerId = String(verifyContact.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // Seed an active article-writing draft with an uploaded, validly staged
    // source document and record its original Telegram message identifier.
    const first = await startAndUploadSource(
      80102,
      80103,
      "staged-source-file-discard",
    );

    // An explicit /price command discards the draft before showing prices.
    // Publishing cleanup to the queue fails, so durable work must remain.
    const discardStep = await postUpdate(messageUpdate(80104, 555, "/price"));
    const discardCalls = discardStep.drf.filter(
      (call) =>
        call.url === "https://django.internal/private/v1/intake" &&
        call.body.action === "discard-intake",
    );
    expect(discardCalls).toHaveLength(1);
    expect(discardCalls[0]?.status).toBe(200);
    expect(JSON.parse(discardCalls[0]?.responseText ?? "{}").outcome).toBe(
      "draft_discarded",
    );
    expect(enqueueAttempts).toBeGreaterThan(0);

    // The staged file must no longer be present/usable immediately after
    // discard, even though the publish failed and cleanup work is pending.
    expect(await stagedRows(first.draftId)).toHaveLength(0);
    const discardedRead = await postPrivate("intake/read", {
      action: "read-intake",
      actor,
      chat,
    });
    expect(discardedRead.status).toBe(404);
    expect(discardedRead.body.outcome).toBe("not_found");

    const sweepAfterDiscard = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweepAfterDiscard.status).toBe(200);
    expect(sweepAfterDiscard.body.outcome).toBe("due_work_swept");
    const discardedCleanup = (sweepAfterDiscard.body.due_work ?? []).find(
      (item) => item.draft_id === first.draftId,
    );
    expect(discardedCleanup).toBeDefined();
    expect(discardedCleanup?.id).toBeTruthy();
    expect(discardedCleanup?.customer_id).toBe(customerId);
    expect(String(discardedCleanup?.kind)).toMatch(/cleanup/i);
    expect(retainsFileOrIntake(discardedCleanup ?? {})).toBe(false);

    // Queue loss leaves the durable cleanup work findable by later sweeps and
    // never makes the discarded staged file usable again.
    const sweepAfterDiscardAgain = await postPrivate<SweepResponse>(
      "work/sweep",
      { action: "sweep-due-work" },
    );
    expect(sweepAfterDiscardAgain.status).toBe(200);
    expect(
      (sweepAfterDiscardAgain.body.due_work ?? []).some(
        (item) => item.id === discardedCleanup?.id,
      ),
    ).toBe(true);
    expect(await stagedRows(first.draftId)).toHaveLength(0);

    // A second draft stages another valid source, then reaches its exact
    // one-hour cutoff. Before the sweep runs, the draft is already invalid.
    const second = await startAndUploadSource(
      80110,
      80111,
      "staged-source-file-expiry",
    );
    currentTimeMs = START_MS + HOUR_MS;

    const expiredRead = await postPrivate("intake/read", {
      action: "read-intake",
      actor,
      chat,
    });
    expect(expiredRead.status).toBe(409);
    expect(expiredRead.body.outcome).toBe("draft_expired");
    expect(expiredRead.body.draft).toBeUndefined();

    const staleAnswer = await postPrivate(
      "intake",
      {
        update_id: 80112,
        action: "answer-intake",
        actor,
        chat,
        draft_id: second.draftId,
        version: 2,
        field: "extra_details",
        value: "پاسخ پس از انقضا",
      },
      "80112:answer-intake",
    );
    expect(staleAnswer.status).toBe(409);
    expect(staleAnswer.body.outcome).toBe("draft_expired");
    expect(staleAnswer.body.draft).toBeUndefined();

    // The expiry sweep revokes the staged file and durably schedules physical
    // cleanup in the same transaction; repeated sweeps retain pending work.
    const sweepExpired = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweepExpired.status).toBe(200);
    expect(sweepExpired.body.outcome).toBe("due_work_swept");
    const expiryCleanup = (sweepExpired.body.due_work ?? []).find(
      (item) => item.draft_id === second.draftId,
    );
    expect(expiryCleanup).toBeDefined();
    expect(expiryCleanup?.id).toBeTruthy();
    expect(expiryCleanup?.customer_id).toBe(customerId);
    expect(String(expiryCleanup?.kind)).toMatch(/cleanup/i);
    expect(retainsFileOrIntake(expiryCleanup ?? {})).toBe(false);
    expect(await stagedRows(second.draftId)).toHaveLength(0);

    const draftsAfterExpiry = await database.query<{ count: number | string }>(
      "select count(*)::int as count from order_drafts where customer_id = $1",
      [customerId],
    );
    expect(Number(draftsAfterExpiry.rows[0]?.count ?? 0)).toBe(0);

    const sweepExpiredAgain = await postPrivate<SweepResponse>("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweepExpiredAgain.status).toBe(200);
    expect(
      (sweepExpiredAgain.body.due_work ?? []).some(
        (item) => item.id === expiryCleanup?.id,
      ),
    ).toBe(true);
    expect(
      (sweepExpiredAgain.body.due_work ?? []).some(
        (item) => item.id === discardedCleanup?.id,
      ),
    ).toBe(true);
    expect(await stagedRows(second.draftId)).toHaveLength(0);

    // The Customer's original uploaded Telegram messages are never deleted by
    // discard or expiry cleanup.
    expect(telegramCalls.some((call) => call.method === "deleteMessage")).toBe(
      false,
    );
  } finally {
    await database.close();
  }
}, 30_000);
