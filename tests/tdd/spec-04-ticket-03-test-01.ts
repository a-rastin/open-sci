import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-01-04T09:00:00.000Z");
const CUSTOMER_ACTOR = 557_404_001;
const CUSTOMER_PHONE = "+989121240501";
const ARCHIVE_CHAT_ID = -1001987654321;
const SOURCE_FILE_ID = "s04-t03-confirmed-source-file";

type DrfResponse = {
  status: number;
  body: Record<string, any>;
};

type ArchiveUpload = {
  chatId: string;
  bytes: Uint8Array;
  fileName: string;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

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

test("a confirmed attachment is transferred from restricted staging to the private Telegram archive after Deposit settlement, and a failed registration retains staging until a retry registers durably", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
    const archiveFailuresRemaining = { count: 1 };
    const archiveUploads: ArchiveUpload[] = [];
    const telegramMethods: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);

        if (url.pathname.endsWith("/getFile")) {
          telegramMethods.push("getFile");
          const body = parseBody(await request.clone().text());
          return Response.json({
            ok: true,
            result: {
              file_id: body.file_id ?? SOURCE_FILE_ID,
              file_unique_id: "s04-t03-source-unique",
              file_size: PDF_BYTE_LENGTH,
              file_path: "documents/s04-t03-source.pdf",
            },
          });
        }

        if (url.pathname.includes("/file/bot")) {
          telegramMethods.push("downloadFile");
          return new Response(PDF_BYTES, {
            status: 200,
            headers: {
              "Content-Type": "application/pdf",
              "Content-Length": String(PDF_BYTE_LENGTH),
            },
          });
        }

        if (url.pathname.endsWith("/sendDocument")) {
          telegramMethods.push("sendDocument");
          const form = await request.clone().formData();
          const chatId = String(form.get("chat_id") ?? "");
          const documentValue = form.get("document");
          let bytes = new Uint8Array();
          let fileName = "";
          if (documentValue instanceof Blob) {
            bytes = new Uint8Array(await documentValue.arrayBuffer());
            fileName =
              typeof (documentValue as File).name === "string"
                ? (documentValue as File).name
                : "";
          } else if (typeof documentValue === "string") {
            fileName = documentValue;
          }
          archiveUploads.push({ chatId, bytes, fileName });
          if (archiveFailuresRemaining.count > 0) {
            archiveFailuresRemaining.count -= 1;
            return Response.json(
              {
                ok: false,
                error_code: 500,
                description: "Internal Server Error",
              },
              { status: 500 },
            );
          }
          return Response.json({
            ok: true,
            result: {
              message_id: 90_000 + archiveUploads.length,
              chat: { id: Number(chatId), type: "channel" },
              date: Math.floor(currentTime / 1000),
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

    const stagedRowsForDraft = async (draftId: string) => {
      const rows = await database.query<{ id: string; byte_length: number }>(
        "select id, byte_length from staged_files where draft_id = $1",
        [draftId],
      );
      return rows.rows;
    };

    let nextUpdateId = 504_000;
    const nextUpdate = () => nextUpdateId++;

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: nextUpdate(),
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "504000:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'topup', 800, $3)",
      ["grant-s04-t03-customer", customerId, new Date(currentTime).toISOString()],
    );

    const startUpdateId = nextUpdate();
    const started = await postPrivate(
      "intake",
      {
        update_id: startUpdateId,
        action: "start-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        service: "article-writing",
      },
      `${startUpdateId}:start-intake`,
    );
    expect(started.status).toBe(200);
    expect(started.body.outcome).toBe("draft_started");
    let draft = started.body.draft as {
      id: string;
      version: number;
      step: string;
    };
    expect(draft.step).toBe("source_document");

    const uploadUpdateId = nextUpdate();
    const uploaded = await postPrivate(
      "intake",
      {
        update_id: uploadUpdateId,
        action: "answer-intake",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        field: "source_document",
        file: {
          file_id: SOURCE_FILE_ID,
          file_unique_id: "s04-t03-source-unique",
          file_name: "article-source.pdf",
          mime_type: "application/pdf",
          file_size: PDF_BYTE_LENGTH,
        },
      },
      `${uploadUpdateId}:answer-intake`,
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.outcome).toBe("answer_accepted");
    draft = uploaded.body.draft as typeof draft;
    expect(draft.step).toBe("extra_details");
    expect(await stagedRowsForDraft(draft.id)).toHaveLength(1);

    for (const optionalStep of ["extra_details", "gift_code"]) {
      const skipUpdateId = nextUpdate();
      const skipped = await postPrivate(
        "intake",
        {
          update_id: skipUpdateId,
          action: "answer-intake",
          actor: { telegram_id: CUSTOMER_ACTOR },
          chat: { id: CUSTOMER_ACTOR, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          field: optionalStep,
          skip: true,
        },
        `${skipUpdateId}:answer-intake`,
      );
      expect(skipped.status).toBe(200);
      expect(skipped.body.outcome).toBe("answer_accepted");
      draft = skipped.body.draft as typeof draft;
    }
    expect(draft.step).toBe("price_offer");

    const selectUpdateId = nextUpdate();
    const selected = await postPrivate(
      "intake",
      {
        update_id: selectUpdateId,
        action: "select-offer",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      },
      `${selectUpdateId}:select-offer`,
    );
    expect(selected.status).toBe(200);
    expect(selected.body.outcome).toBe("quote_locked");
    expect(selected.body.quote).toMatchObject({
      total: 800,
      deposit_amount: 400,
      final_payment_amount: 400,
    });

    const commitUpdateId = nextUpdate();
    const committed = await postPrivate(
      "payments/checkout",
      {
        update_id: commitUpdateId,
        action: "commit-checkout",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        funding: "wallet",
        expected_split: { wallet_amount: 400, xtr_amount: 0 },
      },
      `${commitUpdateId}:commit-checkout`,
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

    // Settlement confirms the Order and leaves the confirmed attachment in
    // restricted staging for post-confirmation archive registration.
    expect(await stagedRowsForDraft(draft.id)).toHaveLength(1);
    expect(archiveUploads).toHaveLength(0);

    const firstSweep = await postPrivate("work/sweep", {
      action: "sweep-due-work",
    });
    expect(firstSweep.status).toBe(200);
    expect(firstSweep.body.outcome).toBe("due_work_swept");
    const firstDueWork = Array.isArray(firstSweep.body.due_work)
      ? (firstSweep.body.due_work as Array<Record<string, any>>)
      : [];
    const archiveWork = firstDueWork.find(
      (item) =>
        item.kind === "order_archive" &&
        (item.draft_id === draft.id || item.customer_id === customerId),
    );
    expect(archiveWork?.id).toBeTruthy();
    expect(archiveWork?.draft_id).toBe(draft.id);
    // A sweep while archive registration is still pending must retain the
    // confirmed staging copy instead of treating it as an abandoned draft.
    expect(await stagedRowsForDraft(draft.id)).toHaveLength(1);

    const archiveWorkId = String(archiveWork?.id);

    // The first controlled Telegram failure leaves the archive registration
    // pending and preserves staging so it can be retried.
    const failedRegistration = await postPrivate("work/process", {
      action: "process-work",
      work_id: archiveWorkId,
    });
    expect(failedRegistration.status).toBe(503);
    expect(failedRegistration.body.outcome).toBe("dependency_unavailable");
    expect(archiveUploads).toHaveLength(1);
    expect(archiveUploads[0]?.chatId).toBe(String(ARCHIVE_CHAT_ID));
    expect(Array.from(archiveUploads[0]?.bytes ?? [])).toEqual(
      Array.from(PDF_BYTES),
    );
    expect(await stagedRowsForDraft(draft.id)).toHaveLength(1);

    const sweepAfterFailure = await postPrivate("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweepAfterFailure.status).toBe(200);
    const pendingAfterFailure = (
      Array.isArray(sweepAfterFailure.body.due_work)
        ? (sweepAfterFailure.body.due_work as Array<Record<string, any>>)
        : []
    ).find((item) => item.id === archiveWorkId);
    expect(pendingAfterFailure?.kind).toBe("order_archive");
    expect(await stagedRowsForDraft(draft.id)).toHaveLength(1);

    // Retrying registers the same confirmed bytes in the private archive and
    // removes staging only after that registration succeeds.
    const retriedRegistration = await postPrivate("work/process", {
      action: "process-work",
      work_id: archiveWorkId,
    });
    expect(retriedRegistration.status).toBe(200);
    expect(retriedRegistration.body.outcome).toBe("archive_registered");
    expect(archiveUploads).toHaveLength(2);
    expect(archiveUploads[1]?.chatId).toBe(String(ARCHIVE_CHAT_ID));
    expect(Array.from(archiveUploads[1]?.bytes ?? [])).toEqual(
      Array.from(PDF_BYTES),
    );
    expect(await stagedRowsForDraft(draft.id)).toHaveLength(0);

    // Registration is durable: restarting the handler and sweeping or
    // replaying the same work ID neither forgets the registered archive copy
    // nor uploads it again.
    const restartedHandler = createPrivateDrfHandler(drfOptions);
    const restartedSweepResponse = await restartedHandler(
      new Request("https://django.internal/private/v1/work/sweep", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
        },
        body: JSON.stringify({ action: "sweep-due-work" }),
      }),
    );
    expect(restartedSweepResponse.status).toBe(200);
    const restartedSweepBody = parseBody(await restartedSweepResponse.text());
    expect(restartedSweepBody.outcome).toBe("due_work_swept");
    const restartedPending = (
      Array.isArray(restartedSweepBody.due_work)
        ? (restartedSweepBody.due_work as Array<Record<string, any>>)
        : []
    ).filter(
      (item) =>
        item.id === archiveWorkId ||
        (item.kind === "order_archive" &&
          (item.draft_id === draft.id || item.customer_id === customerId)),
    );
    expect(restartedPending).toHaveLength(0);

    const replayResponse = await restartedHandler(
      new Request("https://django.internal/private/v1/work/process", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
        },
        body: JSON.stringify({
          action: "process-work",
          work_id: archiveWorkId,
        }),
      }),
    );
    expect(replayResponse.status).not.toBe(500);
    expect(archiveUploads).toHaveLength(2);
    expect(await stagedRowsForDraft(draft.id)).toHaveLength(0);
    expect(telegramMethods).not.toContain("copyMessage");
  } finally {
    await database.close();
  }
}, 30_000);
