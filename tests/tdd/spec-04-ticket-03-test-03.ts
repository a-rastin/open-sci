import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const NOW_MS = Date.parse("2026-01-04T10:00:00.000Z");
const CUSTOMER_ACTOR = 557_413_001;
const CUSTOMER_PHONE = "+989121241301";
const OTHER_ACTOR = 557_413_002;
const OTHER_PHONE = "+989121241302";
const ORIGINAL_TITLE = "عنوان اولیه پروپوزال";
const FIRST_EDITED_TITLE = "عنوان اصلاح‌شده اول پروپوزال";
const SECOND_EDITED_TITLE = "عنوان اصلاح‌شده دوم پروپوزال";
const STALE_TITLE = "عنوان کهنه نباید ذخیره شود";

type DrfResponse = {
  status: number;
  body: Record<string, any>;
};

const parseBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

test("the owning Customer can edit the validated thesis-proposal title only on thesis-proposal-writing Orders awaiting acceptance, and each edit advances the Order version so a stale edit cannot overwrite", async () => {
  const database = new PGlite();

  try {
    const currentTime = NOW_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTime),
    });

    let nextUpdateId = 560_000;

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

    const verifyContact = async (actorId: number, phone: string) => {
      const updateId = nextUpdateId++;
      const response = await postPrivate(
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
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("customer_active");
      return String(response.body.customer?.id ?? "");
    };

    const customerId = await verifyContact(CUSTOMER_ACTOR, CUSTOMER_PHONE);
    const otherCustomerId = await verifyContact(OTHER_ACTOR, OTHER_PHONE);
    expect(customerId.length).toBeGreaterThan(0);
    expect(otherCustomerId.length).toBeGreaterThan(0);

    const insertOrder = async (input: {
      id: string;
      customerId: string;
      service: string;
      status: string;
      title: string;
    }) => {
      const deposit = 400;
      const quote = {
        draft_id: `draft-${input.id}`,
        draft_version: 1,
        service: input.service,
        degree: "all",
        option: "standard",
        total: 800,
        delivery_days: 7,
        deposit_amount: deposit,
        final_payment_amount: 400,
        catalog_version: 1,
      };
      await database.query(
        "insert into orders (id, customer_id, draft_id, service, status, quote, intake, created_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)",
        [
          input.id,
          input.customerId,
          quote.draft_id,
          input.service,
          input.status,
          JSON.stringify(quote),
          JSON.stringify({ title: input.title }),
          new Date(currentTime).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
        [`${input.id}-deposit`, input.id, deposit, new Date(currentTime).toISOString()],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
        [`${input.id}-final`, input.id, 400, new Date(currentTime).toISOString()],
      );
    };

    const editableOrderId = "order-s04-t03-title-editable";
    const wrongServiceOrderId = "order-s04-t03-title-wrong-service";
    const wrongStateOrderId = "order-s04-t03-title-wrong-state";
    const otherCustomerOrderId = "order-s04-t03-title-other-customer";

    await insertOrder({
      id: editableOrderId,
      customerId,
      service: "thesis-proposal-writing",
      status: "awaiting_manager_acceptance",
      title: ORIGINAL_TITLE,
    });
    await insertOrder({
      id: wrongServiceOrderId,
      customerId,
      service: "research-project-proposal-writing",
      status: "awaiting_manager_acceptance",
      title: ORIGINAL_TITLE,
    });
    await insertOrder({
      id: wrongStateOrderId,
      customerId,
      service: "thesis-proposal-writing",
      status: "in_progress",
      title: ORIGINAL_TITLE,
    });
    await insertOrder({
      id: otherCustomerOrderId,
      customerId: otherCustomerId,
      service: "thesis-proposal-writing",
      status: "awaiting_manager_acceptance",
      title: ORIGINAL_TITLE,
    });

    const editTitle = async (input: {
      actorId: number;
      chatId?: number;
      orderId: string;
      version: number;
      title: unknown;
    }): Promise<DrfResponse> => {
      const updateId = nextUpdateId++;
      return postPrivate(
        "orders/title",
        {
          update_id: updateId,
          action: "edit-order-title",
          actor: { telegram_id: input.actorId },
          chat: { id: input.chatId ?? input.actorId, type: "private" },
          order_id: input.orderId,
          version: input.version,
          title: input.title,
        },
        `${updateId}:edit-order-title`,
      );
    };

    const readOrderDetail = async (
      actorId: number,
      orderId: string,
    ): Promise<DrfResponse> =>
      postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
        order_id: orderId,
      });

    // The owning Customer edits the current title with the current version.
    const firstEdit = await editTitle({
      actorId: CUSTOMER_ACTOR,
      orderId: editableOrderId,
      version: 1,
      title: FIRST_EDITED_TITLE,
    });
    expect(firstEdit.status).toBe(200);
    expect(firstEdit.body.outcome).toBe("order_title_updated");

    const afterFirstEdit = await readOrderDetail(CUSTOMER_ACTOR, editableOrderId);
    expect(afterFirstEdit.status).toBe(200);
    expect(afterFirstEdit.body.outcome).toBe("order_detail_read");
    expect(afterFirstEdit.body.order.version).toBe(2);
    expect(afterFirstEdit.body.order.intake?.title).toBe(FIRST_EDITED_TITLE);

    // A stale edit against the previous version is rejected and cannot
    // silently overwrite the advanced title.
    const staleEdit = await editTitle({
      actorId: CUSTOMER_ACTOR,
      orderId: editableOrderId,
      version: 1,
      title: STALE_TITLE,
    });
    expect(staleEdit.status).toBe(409);
    expect(staleEdit.body.outcome).toBe("stale_version");
    const afterStaleEdit = await readOrderDetail(CUSTOMER_ACTOR, editableOrderId);
    expect(afterStaleEdit.status).toBe(200);
    expect(afterStaleEdit.body.order.version).toBe(2);
    expect(afterStaleEdit.body.order.intake?.title).toBe(FIRST_EDITED_TITLE);

    // Editing again with the advanced version succeeds and advances again.
    const secondEdit = await editTitle({
      actorId: CUSTOMER_ACTOR,
      orderId: editableOrderId,
      version: 2,
      title: SECOND_EDITED_TITLE,
    });
    expect(secondEdit.status).toBe(200);
    expect(secondEdit.body.outcome).toBe("order_title_updated");
    const afterSecondEdit = await readOrderDetail(CUSTOMER_ACTOR, editableOrderId);
    expect(afterSecondEdit.status).toBe(200);
    expect(afterSecondEdit.body.order.version).toBe(3);
    expect(afterSecondEdit.body.order.intake?.title).toBe(SECOND_EDITED_TITLE);

    // Empty and non-text titles are rejected without changing the title or
    // advancing the version.
    for (const invalidTitle of ["   ", "", 42]) {
      const invalidEdit = await editTitle({
        actorId: CUSTOMER_ACTOR,
        orderId: editableOrderId,
        version: 3,
        title: invalidTitle,
      });
      expect(invalidEdit.status).toBe(422);
    }
    const afterInvalidEdits = await readOrderDetail(CUSTOMER_ACTOR, editableOrderId);
    expect(afterInvalidEdits.status).toBe(200);
    expect(afterInvalidEdits.body.order.version).toBe(3);
    expect(afterInvalidEdits.body.order.intake?.title).toBe(SECOND_EDITED_TITLE);

    // Orders for another Research Service cannot use the thesis-proposal title edit.
    const wrongServiceEdit = await editTitle({
      actorId: CUSTOMER_ACTOR,
      orderId: wrongServiceOrderId,
      version: 1,
      title: FIRST_EDITED_TITLE,
    });
    expect(wrongServiceEdit.status).toBe(422);
    const afterWrongService = await readOrderDetail(
      CUSTOMER_ACTOR,
      wrongServiceOrderId,
    );
    expect(afterWrongService.status).toBe(200);
    expect(afterWrongService.body.order.version).toBe(1);
    expect(afterWrongService.body.order.intake?.title).toBe(ORIGINAL_TITLE);

    // The title is frozen once the Order is no longer awaiting acceptance.
    const wrongStateEdit = await editTitle({
      actorId: CUSTOMER_ACTOR,
      orderId: wrongStateOrderId,
      version: 1,
      title: FIRST_EDITED_TITLE,
    });
    expect(wrongStateEdit.status).toBe(409);
    const afterWrongState = await readOrderDetail(
      CUSTOMER_ACTOR,
      wrongStateOrderId,
    );
    expect(afterWrongState.status).toBe(200);
    expect(afterWrongState.body.order.version).toBe(1);
    expect(afterWrongState.body.order.intake?.title).toBe(ORIGINAL_TITLE);

    // A non-owning Customer cannot edit or even distinguish another Customer's Order.
    const nonOwnerEdit = await editTitle({
      actorId: CUSTOMER_ACTOR,
      orderId: otherCustomerOrderId,
      version: 1,
      title: FIRST_EDITED_TITLE,
    });
    expect(nonOwnerEdit.status).toBe(404);
    const ownerRead = await readOrderDetail(OTHER_ACTOR, otherCustomerOrderId);
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.body.order.version).toBe(1);
    expect(ownerRead.body.order.intake?.title).toBe(ORIGINAL_TITLE);
    const nonOwnerRead = await readOrderDetail(CUSTOMER_ACTOR, otherCustomerOrderId);
    expect(nonOwnerRead.status).toBe(404);
  } finally {
    await database.close();
  }
}, 30_000);
