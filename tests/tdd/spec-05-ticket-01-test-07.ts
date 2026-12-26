import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const DELIVERED_AT_MS = Date.parse("2026-01-31T10:00:00.000Z");
const CUTOFF_MS = Date.parse("2026-02-28T10:00:00.000Z");
const OWNER_ACTOR = 561_056_001;
const OWNER_PHONE = "+989121256001";
const HOUR_MS = 60 * 60_000;
const REVISION_TEXT = "Please revise chapter two and correct the citations.";

const SEEDED_FEES: Array<{ service: string; fee: number }> = [
  { service: "thesis-proposal-writing", fee: 100 },
  { service: "research-project-proposal-writing", fee: 100 },
  { service: "proposal-editing", fee: 100 },
  { service: "thesis-writing", fee: 350 },
  { service: "thesis-editing", fee: 350 },
  { service: "article-writing", fee: 350 },
];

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("every seeded Research Service locks its submission-time Paid Revision fee (100 or 350 Stars), and a later Manager Base Price change does not alter the shown fee or the amount settled for an already submitted request", async () => {
  const database = new PGlite();

  try {
    const currentTimeMs = CUTOFF_MS;
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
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
      now: () => new Date(currentTimeMs),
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
      return { status: response.status, body: parseBody(text) };
    };

    const verified = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 811_001,
        action: "verify-contact",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        contact: { user_id: OWNER_ACTOR, phone_number: OWNER_PHONE },
      },
      "811001:verify-contact",
    );
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const orderIdFor = (service: string) => `order-s05-t01-fee-${service}`;
    const seedDeliveredOrder = async (service: string) => {
      const orderId = orderIdFor(service);
      const quote = {
        draft_id: `draft-${orderId}`,
        draft_version: 1,
        service,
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
          orderId,
          customerId,
          quote.draft_id,
          service,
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
          `${orderId}-deposit`,
          orderId,
          new Date(DELIVERED_AT_MS - 2 * 24 * HOUR_MS).toISOString(),
        ],
      );
      await database.query(
        "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'settled', 400, $3)",
        [
          `${orderId}-final`,
          orderId,
          new Date(DELIVERED_AT_MS - HOUR_MS).toISOString(),
        ],
      );
    };

    for (const { service } of SEEDED_FEES) {
      await seedDeliveredOrder(service);
    }

    const submitRevision = async (service: string, updateId: number) => {
      const orderId = orderIdFor(service);
      const response = await postPrivate(
        "revision-requests",
        {
          update_id: updateId,
          action: "submit-revision-request",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          order_id: orderId,
          content: REVISION_TEXT,
        },
        `${updateId}:submit-revision-request`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("revision_request_submitted");
      return response.body.revision_request as Record<string, any>;
    };

    const readCustomerOrder = async (service: string) => {
      const response = await postPrivate("orders/history", {
        action: "read-order-detail",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        order_id: orderIdFor(service),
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

    const readManagerOrder = async (session: Session, service: string) => {
      const response = await handleDashboardRequest(
        new Request(
          `https://shop.example/managers/orders/${orderIdFor(service)}`,
          {
            method: "GET",
            headers: { Cookie: session.cookie },
          },
        ),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, any>;
      expect(body.outcome).toBe("order_detail_read");
      return body.order as Record<string, any>;
    };

    const submitted = new Map<string, Record<string, any>>();
    let updateId = 811_010;
    for (const { service, fee } of SEEDED_FEES) {
      const revision = await submitRevision(service, updateId++);
      expect(revision).toMatchObject({
        order_id: orderIdFor(service),
        status: "open",
        content: REVISION_TEXT,
        content_version: 1,
        kind: "paid",
        fee_stars: fee,
        submitted_at: new Date(CUTOFF_MS).toISOString(),
      });
      submitted.set(service, revision);
    }

    for (const { service, fee } of SEEDED_FEES) {
      const detail = await readCustomerOrder(service);
      expect(detail.revision_requests).toHaveLength(1);
      expect(detail.revision_requests[0]).toMatchObject({
        id: submitted.get(service)?.id,
        order_id: orderIdFor(service),
        kind: "paid",
        fee_stars: fee,
      });
    }

    // A Manager changes Base Prices in the catalog after those requests were
    // submitted. The seeded revision fees are not derived from those prices.
    const pricesManager = await signInManager("manager-prices");
    const readPricesResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        method: "GET",
        headers: { Cookie: pricesManager.cookie },
      }),
    );
    expect(readPricesResponse.status).toBe(200);
    const catalog = (await readPricesResponse.json()) as Array<
      Record<string, any>
    >;

    const changeBasePrice = async (service: string, newBasePrice: number) => {
      const entry = catalog.find((candidate) => candidate.service === service);
      expect(entry, service).toBeDefined();
      const degree = String(entry?.base_prices?.[0]?.degree ?? "");
      const previous = Number(entry?.base_prices?.[0]?.base_price ?? NaN);
      expect(Number.isFinite(previous)).toBe(true);
      expect(newBasePrice).not.toBe(previous);
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/prices", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: pricesManager.cookie,
            "X-CSRF-Token": pricesManager.csrfToken,
          },
          body: new URLSearchParams({
            service,
            degree,
            basePrice: String(newBasePrice),
            standardDays: String(entry?.standard_days),
            rushDays: String(entry?.rush_days),
            rushSurcharge: String(entry?.rush_surcharge),
            version: String(entry?.version),
          }),
        }),
      );
      expect(response.status).toBe(204);
    };

    await changeBasePrice("thesis-proposal-writing", 2500);
    await changeBasePrice("thesis-writing", 6000);

    const pricesAfterChange = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        method: "GET",
        headers: { Cookie: pricesManager.cookie },
      }),
    );
    expect(pricesAfterChange.status).toBe(200);
    const changedCatalog = (await pricesAfterChange.json()) as Array<
      Record<string, any>
    >;
    expect(
      changedCatalog.find(
        (candidate) => candidate.service === "thesis-proposal-writing",
      )?.base_prices?.[0]?.base_price,
    ).toBe(2500);
    expect(
      changedCatalog.find((candidate) => candidate.service === "thesis-writing")
        ?.base_prices?.[0]?.base_price,
    ).toBe(6000);

    const fulfilmentManager = await signInManager("manager-fulfilment");

    for (const { service, fee } of SEEDED_FEES) {
      const customerDetail = await readCustomerOrder(service);
      expect(customerDetail.revision_requests).toHaveLength(1);
      expect(customerDetail.revision_requests[0]).toMatchObject({
        id: submitted.get(service)?.id,
        kind: "paid",
        fee_stars: fee,
        payment_status: "unpaid",
      });

      const managerDetail = await readManagerOrder(fulfilmentManager, service);
      expect(managerDetail.revision_requests).toHaveLength(1);
      expect(managerDetail.revision_requests[0]).toMatchObject({
        id: submitted.get(service)?.id,
        kind: "paid",
        fee_stars: fee,
        payment_status: "unpaid",
      });
    }

    const reviewRevision = (service: string) => {
      const revision = submitted.get(service) as Record<string, any>;
      return handleDashboardRequest(
        new Request(
          `https://shop.example/managers/revision-requests/${revision.id}/review`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: fulfilmentManager.cookie,
              "X-CSRF-Token": fulfilmentManager.csrfToken,
            },
            body: new URLSearchParams({ content_version: "1" }),
          },
        ),
      );
    };

    const proposeCheckout = (
      service: string,
      updateId: number,
    ) => {
      const revision = submitted.get(service) as Record<string, any>;
      return postPrivate("payments/checkout", {
        update_id: updateId,
        action: "propose-checkout",
        actor: { telegram_id: OWNER_ACTOR },
        chat: { id: OWNER_ACTOR, type: "private" },
        revision_request_id: revision.id,
        version: 1,
        funding: "xtr",
      });
    };

    const commitCheckout = (
      service: string,
      expectedSplit: { wallet_amount: number; xtr_amount: number },
      updateId: number,
    ) => {
      const revision = submitted.get(service) as Record<string, any>;
      return postPrivate(
        "payments/checkout",
        {
          update_id: updateId,
          action: "commit-checkout",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          revision_request_id: revision.id,
          version: 1,
          funding: "xtr",
          expected_split: expectedSplit,
        },
        `${updateId}:commit-checkout`,
      );
    };

    const settleWithXtr = async (
      service: string,
      fee: number,
      baseUpdateId: number,
    ) => {
      const reviewed = await reviewRevision(service);
      expect(reviewed.status).toBe(200);
      expect(parseBody(await reviewed.text()).outcome).toBe(
        "revision_request_reviewed",
      );

      const proposed = await proposeCheckout(service, baseUpdateId);
      expect(proposed.status).toBe(200);
      expect(proposed.body.outcome).toBe("checkout_proposed");
      expect(proposed.body.split).toMatchObject({
        revision_request_id: submitted.get(service)?.id,
        funding: "xtr",
        amount_due: fee,
        wallet_amount: 0,
        xtr_amount: fee,
      });

      const committed = await commitCheckout(
        service,
        { wallet_amount: 0, xtr_amount: fee },
        baseUpdateId + 1,
      );
      expect(committed.status).toBe(200);
      expect(committed.body.outcome).toBe("invoice_issued");
      const invoice = committed.body.invoice as Record<string, any>;
      expect(invoice.currency).toBe("XTR");
      expect(invoice.prices).toEqual([
        expect.objectContaining({ amount: fee }),
      ]);

      const charged = await postPrivate(
        "payments/events",
        {
          update_id: baseUpdateId + 2,
          action: "ingest-payment-event",
          kind: "successful_payment",
          actor: { telegram_id: OWNER_ACTOR },
          chat: { id: OWNER_ACTOR, type: "private" },
          payment: {
            currency: "XTR",
            total_amount: fee,
            invoice_payload: invoice.payload,
            telegram_payment_charge_id: `charge-s05-t01-fee-${service}`,
            provider_payment_charge_id: "",
          },
        },
        `${baseUpdateId + 2}:successful_payment`,
      );
      expect(charged.status).toBe(200);
      expect(charged.body.outcome).toBe("settled");

      const customerDetail = await readCustomerOrder(service);
      expect(customerDetail.revision_requests[0]).toMatchObject({
        id: submitted.get(service)?.id,
        kind: "paid",
        fee_stars: fee,
        payment_status: "settled",
      });
      const managerDetail = await readManagerOrder(fulfilmentManager, service);
      expect(managerDetail.revision_requests[0]).toMatchObject({
        id: submitted.get(service)?.id,
        kind: "paid",
        fee_stars: fee,
        payment_status: "settled",
      });
    };

    await settleWithXtr("thesis-proposal-writing", 100, 811_100);
    await settleWithXtr("thesis-writing", 350, 811_200);
  } finally {
    await database.close();
  }
}, 30_000);
