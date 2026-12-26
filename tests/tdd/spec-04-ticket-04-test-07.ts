import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NOW_MS = Date.parse("2026-02-23T10:00:00.000Z");
const MINUTE_MS = 60_000;
const CUSTOMER_ACTOR = 557_424_007;
const CUSTOMER_PHONE = "+989121242407";
const DEPOSIT = 400;
const FINAL_PAYMENT = 401;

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("when publishing queue work fails, settling the locked Final Payment still commits with exactly one durable sweepable pending delivery of the frozen selected Deliverable version, and payment and checkout replays neither add another pending delivery nor re-publish it", async () => {
  const database = new PGlite();

  try {
    const attemptedWorkIds: string[] = [];
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(NOW_MS),
      enqueueWork: async (workId) => {
        attemptedWorkIds.push(workId);
        throw new Error("queue publish failed");
      },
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
      now: () => new Date(NOW_MS),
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
        update_id: 704_001,
        action: "verify-contact",
        actor: { telegram_id: CUSTOMER_ACTOR },
        chat: { id: CUSTOMER_ACTOR, type: "private" },
        contact: { user_id: CUSTOMER_ACTOR, phone_number: CUSTOMER_PHONE },
      },
      "704001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const orderId = "order-s04-t04-07-queue-failure";
    const draftId = "draft-s04-t04-07-queue-failure";
    const quote = {
      draft_id: draftId,
      draft_version: 1,
      service: "article-writing",
      degree: "all",
      option: "standard",
      total: DEPOSIT + FINAL_PAYMENT,
      delivery_days: 7,
      deposit_amount: DEPOSIT,
      final_payment_amount: FINAL_PAYMENT,
      catalog_version: 1,
    };
    await database.query(
      "insert into orders (id, customer_id, draft_id, service, status, version, quote, intake, created_at, accepted_at, due_at) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)",
      [
        orderId,
        customerId,
        draftId,
        "article-writing",
        "awaiting_final_payment",
        3,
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
        `${orderId}-deposit`,
        orderId,
        DEPOSIT,
        new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
      ],
    );
    await database.query(
      "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
      [
        `${orderId}-final`,
        orderId,
        FINAL_PAYMENT,
        new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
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
    expect(sessionCookie).not.toBe("");

    const readManagerOrder = async () => {
      const response = await handleDashboardRequest(
        new Request(`https://shop.example/managers/orders/${orderId}`, {
          method: "GET",
          headers: { Cookie: sessionCookie },
        }),
      );
      const text = await response.text();
      expect(response.status).toBe(200);
      return parseBody(text).order as Record<string, any>;
    };

    // Initial Order detail read establishes the fulfilment schema.
    const beforeSelection = await readManagerOrder();
    expect(beforeSelection.selected_deliverable_version).toBeNull();

    // Register two Deliverable versions and freeze version 1 as selected.
    for (const version of [1, 2]) {
      await database.query(
        "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        [
          `deliverable-s04-t04-07-v${version}`,
          orderId,
          version,
          "paper.zip",
          `checksum-s04-t04-07-v${version}`,
          -1001987654327,
          94_700 + version,
          `archive-file-s04-t04-07-v${version}`,
          new Date(NOW_MS - 30 * MINUTE_MS).toISOString(),
        ],
      );
    }
    await database.query(
      "update orders set selected_deliverable_version = 1 where id = $1",
      [orderId],
    );
    const beforePayment = await readManagerOrder();
    expect(beforePayment.status).toBe("awaiting_final_payment");
    expect(beforePayment.selected_deliverable_version).toBe(1);

    const readDueDeliveryWork = async () => {
      const response = await postPrivate("work/sweep", {
        action: "sweep-due-work",
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("due_work_swept");
      const dueWork = Array.isArray(response.body.due_work)
        ? (response.body.due_work as Array<Record<string, any>>)
        : [];
      return dueWork.filter(
        (item) => item.kind === "delivery" && item.order_id === orderId,
      );
    };

    const readCustomerOrder = async () => {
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

    expect(await readDueDeliveryWork()).toEqual([]);

    const commitUpdateId = 704_100;
    const commitBody = {
      update_id: commitUpdateId,
      action: "commit-checkout",
      actor: { telegram_id: CUSTOMER_ACTOR },
      chat: { id: CUSTOMER_ACTOR, type: "private" },
      order_id: orderId,
      version: 3,
      funding: "xtr",
      expected_split: {
        wallet_amount: 0,
        xtr_amount: FINAL_PAYMENT,
      },
    };
    const commit = await postPrivate(
      "payments/checkout",
      commitBody,
      `${commitUpdateId}:commit-checkout`,
    );
    expect(commit.status).toBe(200);
    expect(commit.body.outcome).toBe("invoice_issued");
    expect(commit.body.invoice).toMatchObject({
      currency: "XTR",
      provider_token: "",
      prices: [{ amount: FINAL_PAYMENT }],
    });
    const payload = String(commit.body.invoice?.payload ?? "");
    expect(payload.length).toBeGreaterThan(0);
    expect(attemptedWorkIds).toEqual([]);
    expect(await readDueDeliveryWork()).toEqual([]);
    const awaiting = await readCustomerOrder();
    expect(awaiting.status).toBe("awaiting_final_payment");
    expect(awaiting.installments).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "outstanding", amount: FINAL_PAYMENT },
    ]);

    const eventUpdateId = 704_101;
    const chargeId = "tg-charge-s04-t04-07-queue-failure";
    const paymentBody = {
      update_id: eventUpdateId,
      action: "ingest-payment-event",
      kind: "successful_payment",
      actor: { telegram_id: CUSTOMER_ACTOR },
      chat: { id: CUSTOMER_ACTOR, type: "private" },
      payment: {
        currency: "XTR",
        total_amount: FINAL_PAYMENT,
        invoice_payload: payload,
        telegram_payment_charge_id: chargeId,
        provider_payment_charge_id: "",
      },
    };
    const settled = await postPrivate(
      "payments/events",
      paymentBody,
      `${eventUpdateId}:successful_payment`,
    );
    expect(settled.status).toBe(200);
    expect(settled.body.outcome).toBe("settled");
    expect(settled.body.order?.status).toBe("awaiting_delivery");

    const pendingDelivery = await readDueDeliveryWork();
    expect(pendingDelivery).toHaveLength(1);
    expect(pendingDelivery[0]).toMatchObject({
      kind: "delivery",
      order_id: orderId,
      customer_id: customerId,
    });
    expect(typeof pendingDelivery[0]?.id).toBe("string");

    // The failed queue publish is visible to the caller, but settlement
    // committed and left exactly that one pending delivery durable for sweep.
    expect(attemptedWorkIds).toEqual([pendingDelivery[0]?.id]);
    expect(await readDueDeliveryWork()).toEqual(pendingDelivery);

    const managerAfterSettlement = await readManagerOrder();
    expect(managerAfterSettlement.status).toBe("awaiting_delivery");
    expect(managerAfterSettlement.selected_deliverable_version).toBe(1);

    const settledOrder = await readCustomerOrder();
    expect(settledOrder.status).toBe("awaiting_delivery");
    expect(settledOrder.installments).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "settled", amount: FINAL_PAYMENT },
    ]);
    expect(settledOrder.first_delivered_at ?? null).toBeNull();

    const history = await postPrivate("orders/history", {
      action: "read-order-history",
      actor: { telegram_id: CUSTOMER_ACTOR },
      chat: { id: CUSTOMER_ACTOR, type: "private" },
    });
    expect(history.status).toBe(200);
    expect(history.body.outcome).toBe("order_history_read");
    const historyOrder = (history.body.orders as Array<Record<string, any>>).find(
      (item) => item.id === orderId,
    );
    expect(historyOrder).toBeDefined();
    expect(historyOrder?.status).toBe("awaiting_delivery");
    expect(historyOrder?.installments).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "settled", amount: FINAL_PAYMENT },
    ]);
    expect(historyOrder?.first_delivered_at ?? null).toBeNull();

    // Replaying the payment event does not create or re-publish a second
    // pending delivery.
    const paymentReplay = await postPrivate(
      "payments/events",
      paymentBody,
      `${eventUpdateId}:successful_payment`,
    );
    expect(paymentReplay.status).toBe(200);
    expect(paymentReplay.body.outcome).toBe("duplicate");
    const afterPaymentReplay = await readDueDeliveryWork();
    expect(afterPaymentReplay).toHaveLength(1);
    expect(afterPaymentReplay[0]?.id).toBe(pendingDelivery[0]?.id);
    expect(attemptedWorkIds).toEqual([pendingDelivery[0]?.id]);

    // Replaying the checkout commit also neither settles again nor creates or
    // re-publishes another pending delivery.
    const commitReplay = await postPrivate(
      "payments/checkout",
      commitBody,
      `${commitUpdateId}:commit-checkout`,
    );
    expect(commitReplay.status).toBe(200);
    expect(commitReplay.body.outcome).toBe("invoice_issued");
    const afterCommitReplay = await readDueDeliveryWork();
    expect(afterCommitReplay).toHaveLength(1);
    expect(afterCommitReplay[0]?.id).toBe(pendingDelivery[0]?.id);
    expect(attemptedWorkIds).toEqual([pendingDelivery[0]?.id]);

    const finalOrder = await readCustomerOrder();
    expect(finalOrder.status).toBe("awaiting_delivery");
    expect(finalOrder.installments).toEqual([
      { kind: "deposit", status: "settled", amount: DEPOSIT },
      { kind: "final_payment", status: "settled", amount: FINAL_PAYMENT },
    ]);
    expect(finalOrder.first_delivered_at ?? null).toBeNull();
  } finally {
    await database.close();
  }
}, 30_000);
