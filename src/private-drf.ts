import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";

type PrivateDrfHandlerOptions = {
  workloadCredential: string;
  database: PGlite;
};

type VerifyContactBody = {
  update_id?: unknown;
  action?: unknown;
  actor?: { telegram_id?: unknown; username?: unknown };
  chat?: { id?: unknown; type?: unknown };
  contact?: { user_id?: unknown; phone_number?: unknown };
  forwarded?: unknown;
  forward_origin?: unknown;
  username?: unknown;
  intake?: unknown;
};

const normalizePhone = (raw: unknown): string | null => {
  if (typeof raw !== "string") {
    return null;
  }
  let value = raw.trim().replace(/[\s().-]/g, "");
  if (value.startsWith("00")) {
    value = `+${value.slice(2)}`;
  } else if (value.startsWith("98")) {
    value = `+${value}`;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(value)) {
    return null;
  }
  return value;
};

const credentialsMatch = (authorization: string, expected: string): boolean => {
  if (!expected || !authorization.startsWith("Bearer ")) {
    return false;
  }
  const supplied = authorization.slice("Bearer ".length);
  const suppliedDigest = createHash("sha256").update(supplied).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
};

class ConflictError extends Error {}

const SCHEMA = `
  create table if not exists customers (
    id text primary key,
    phone text not null unique,
    created_at timestamptz not null default now()
  );
  create table if not exists customer_associations (
    telegram_id bigint primary key,
    customer_id text not null references customers(id),
    active boolean not null default true,
    created_at timestamptz not null default now()
  );
  create table if not exists idempotency_keys (
    idempotency_key text primary key,
    created_at timestamptz not null default now()
  );
`;

export function createPrivateDrfHandler({ workloadCredential, database }: PrivateDrfHandlerOptions) {
  let schemaReady: Promise<unknown> | undefined;
  const ensureSchema = () => (schemaReady ??= database.exec(SCHEMA));

  return async function handlePrivateRequest(request: Request): Promise<Response> {
    if (!credentialsMatch(request.headers.get("authorization") ?? "", workloadCredential)) {
      return new Response(null, { status: 401 });
    }

    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/private/v1/customer-identity/verify-contact") {
      return new Response(null, { status: 404 });
    }

    let body: VerifyContactBody;
    try {
      body = (await request.json()) as VerifyContactBody;
    } catch {
      return new Response(null, { status: 422 });
    }

    const actorId = body.actor?.telegram_id;
    const contactUserId = body.contact?.user_id;
    const phone = normalizePhone(body.contact?.phone_number);
    if (
      body.action !== "verify-contact" ||
      typeof actorId !== "number" ||
      !Number.isSafeInteger(actorId) ||
      body.chat?.type !== "private" ||
      contactUserId !== actorId ||
      body.forwarded === true ||
      body.forward_origin !== undefined ||
      body.actor?.username !== undefined ||
      body.username !== undefined ||
      body.intake !== undefined ||
      !phone
    ) {
      return Response.json({ outcome: "invalid_contact" }, { status: 422 });
    }

    await ensureSchema();

    const idempotencyKey = request.headers.get("idempotency-key");
    const result = await database
      .transaction(async (tx) => {
        if (idempotencyKey) {
          const reserved = await tx.query(
            "insert into idempotency_keys (idempotency_key) values ($1) on conflict (idempotency_key) do nothing returning idempotency_key",
            [idempotencyKey],
          );
          if (reserved.rows.length === 0) {
            throw new ConflictError();
          }
        }

        const association = await tx.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length > 0) {
          return { customerId: association.rows[0].customer_id, conflict: false };
        }

        const existingCustomer = await tx.query<{ id: string }>(
          "select id from customers where phone = $1",
          [phone],
        );
        if (existingCustomer.rows.length > 0) {
          throw new ConflictError();
        }

        const customerId = randomUUID();
        const insertedCustomer = await tx.query(
          "insert into customers (id, phone) values ($1, $2) on conflict (phone) do nothing returning id",
          [customerId, phone],
        );
        if (insertedCustomer.rows.length === 0) {
          throw new ConflictError();
        }
        const insertedAssociation = await tx.query(
          "insert into customer_associations (telegram_id, customer_id) values ($1, $2) on conflict (telegram_id) do nothing returning telegram_id",
          [actorId, customerId],
        );
        if (insertedAssociation.rows.length === 0) {
          throw new ConflictError();
        }
        return { customerId, conflict: false };
      })
      .catch((error: unknown) => {
        if (error instanceof ConflictError) {
          return { customerId: null, conflict: true };
        }
        throw error;
      });

    if (result.conflict || !result.customerId) {
      return Response.json({ outcome: "conflict" }, { status: 409 });
    }

    return Response.json(
      { outcome: "customer_active", customer: { id: result.customerId } },
      { status: 200 },
    );
  };
}
