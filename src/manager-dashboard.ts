import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { PGlite } from "@electric-sql/pglite";

import { ensurePriceCatalog, readCatalog } from "./price-catalog";
import {
  addOneTehranMonth,
  completeXtrRefund,
  createPrivateDrfHandler,
  grantReferralReward,
  prepareRevisionClosureRefund,
  DOCX_MIME,
  MAX_SOURCE_FILE_BYTES,
  validateSourceFile,
} from "./private-drf";

type ManagerAccount = {
  name: string;
  password: string;
  totpSecret: string;
  permissions?: string[];
};

type PriceEntry = {
  service: string;
  degree: string;
  basePrice: number;
};

type FileRecord = {
  id: string;
  orderId?: string;
  revisionRequestId?: string;
  content: string;
};

type ManagerDashboardOptions = {
  managers: ManagerAccount[];
  prices?: PriceEntry[];
  files?: FileRecord[];
  database?: PGlite;
  now: () => Date;
  botToken?: string;
  archiveChatId?: number;
};

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const decodeBase32 = (input: string): Buffer => {
  const cleaned = input.toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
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

const generateTotp = (secret: string, timeMs: number): string => {
  const counter = Math.floor(timeMs / 1000 / 30);
  const key = decodeBase32(secret);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

const safeEqual = (left: string, right: string): boolean => {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
};

const readCookie = (request: Request, name: string): string | null => {
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      return rest.join("=") || null;
    }
  }
  return null;
};

const IDLE_TIMEOUT_MS = 30 * 60_000;
const ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60_000;

const RECOVERY_SCHEMA = `
  create table if not exists audit_entries (
    id serial primary key,
    manager text not null,
    role text not null,
    target text not null,
    reason text not null,
    created_at timestamptz not null default now()
  );
  alter table pending_transfers add column if not exists version integer not null default 1;
`;

const GIFT_CODE_SCHEMA = `
  create table if not exists audit_entries (
    id serial primary key,
    manager text not null,
    role text not null,
    target text not null,
    reason text not null,
    created_at timestamptz not null default now()
  );
  create table if not exists gift_codes (
    code text primary key,
    amount integer not null,
    expires_at timestamptz,
    redeemed_by text,
    redeemed_at timestamptz,
    created_at timestamptz not null default now()
  );
`;

const REFUND_SCHEMA = `
  create table if not exists audit_entries (
    id serial primary key,
    manager text not null,
    role text not null,
    target text not null,
    reason text not null,
    created_at timestamptz not null default now()
  );
  alter table orders add column if not exists version integer not null default 1;
  create table if not exists refund_requests (
    id text primary key,
    order_id text not null references orders(id),
    status text not null,
    created_at timestamptz not null default now()
  );
  create table if not exists refund_attempts (
    id text primary key,
    refund_request_id text not null references refund_requests(id),
    telegram_charge_id text not null,
    payer_telegram_id bigint not null,
    amount integer not null,
    status text not null,
    evidence jsonb,
    created_at timestamptz not null default now()
  );
  create table if not exists wallet_refund_allocations (
    id text primary key,
    refund_request_id text not null references refund_requests(id),
    order_id text not null references orders(id),
    spend_id text not null references wallet_spends(id),
    grant_id text not null references wallet_grants(id),
    amount integer not null,
    created_at timestamptz not null default now()
  );
`;

const RECONCILIATION_SCHEMA = `
  create table if not exists reconciliation_review_items (
    id text primary key,
    kind text not null,
    status text not null,
    evidence jsonb,
    created_at timestamptz not null default now()
  );
`;

const ORDER_ACCESS_SCHEMA = `
  create table if not exists audit_entries (
    id serial primary key,
    manager text not null,
    role text not null,
    target text not null,
    reason text not null,
    created_at timestamptz not null default now()
  );
  alter table orders add column if not exists intake jsonb not null default '{}'::jsonb;
  alter table orders add column if not exists accepted_at timestamptz;
  alter table orders add column if not exists due_at timestamptz;
  alter table orders add column if not exists selected_deliverable_version integer;
  alter table orders add column if not exists cancellation_support_request text;
  alter table orders add column if not exists cancellation_decision text;
  alter table orders add column if not exists cancellation_reason text;
  alter table orders add column if not exists cancellation_decided_at timestamptz;
  create table if not exists work_items (
    id text primary key,
    kind text not null,
    draft_id text,
    customer_id text,
    order_id text,
    status text not null default 'pending',
    created_at timestamptz not null default now()
  );
  alter table work_items add column if not exists order_id text;
  alter table work_items add column if not exists revision_request_id text;
  alter table wallet_spends add column if not exists revision_request_id text;
  create table if not exists order_files (
    id text primary key,
    order_id text not null,
    draft_id text not null,
    content_type text not null,
    byte_length integer not null,
    telegram_file_id text not null,
    created_at timestamptz not null default now()
  );
  create table if not exists deliverables (
    id text primary key,
    order_id text not null references orders(id),
    version integer not null,
    package_name text not null,
    checksum_sha256 text not null,
    archive_chat_id bigint not null,
    archive_message_id bigint not null,
    archive_file_id text not null,
    created_at timestamptz not null default now(),
    unique (order_id, version)
  );
  alter table deliverables add column if not exists revision_request_id text;
  create table if not exists delivery_attempts (
    id text primary key,
    work_id text not null references work_items(id),
    customer_id text not null references customers(id),
    destination_chat_id bigint not null,
    archive_file_id text not null,
    status text not null,
    telegram_message_id bigint,
    evidence jsonb,
    created_at timestamptz not null default now()
  );
  create table if not exists revision_requests (
    id text primary key,
    order_id text not null references orders(id),
    status text not null default 'open',
    content text not null,
    content_version integer not null default 1,
    submitted_at timestamptz not null,
    created_at timestamptz not null default now()
  );
  create unique index if not exists revision_requests_open_unique on revision_requests(order_id) where status = 'open';
  alter table revision_requests add column if not exists kind text not null default 'free';
  create unique index if not exists revision_requests_free_unique on revision_requests(order_id) where kind = 'free' and status not in ('declined', 'withdrawn');
  alter table revision_requests add column if not exists fee_stars integer not null default 0;
  alter table revision_requests add column if not exists reviewed_content_version integer;
  alter table revision_requests add column if not exists payment_status text not null default 'unpaid';
  alter table revision_requests add column if not exists confirmed_at timestamptz;
  alter table revision_requests add column if not exists due_at timestamptz;
  alter table revision_requests add column if not exists reason text;
  alter table revision_requests add column if not exists delivered_at timestamptz;
  create table if not exists revision_files (
    id text primary key,
    revision_request_id text not null references revision_requests(id),
    content_type text not null,
    byte_length integer not null,
    telegram_file_id text not null,
    created_at timestamptz not null default now()
  );
`;

const DELIVERABLE_PACKAGES: Record<string, { packageName: string; members: string[] }> = {
  "thesis-proposal-writing": {
    packageName: "proposal.zip",
    members: ["proposal.pdf", "proposal.docx", "slides.pdf", "slides.html"],
  },
  "research-project-proposal-writing": {
    packageName: "proposal.zip",
    members: ["proposal.pdf", "proposal.docx", "slides.pdf", "slides.html"],
  },
  "proposal-editing": {
    packageName: "proposal.zip",
    members: ["proposal.pdf", "proposal.docx", "slides.pdf", "slides.html"],
  },
  "thesis-writing": {
    packageName: "thesis.zip",
    members: ["thesis.pdf", "thesis.docx", "slides.pdf", "slides.html"],
  },
  "thesis-editing": {
    packageName: "thesis.zip",
    members: ["thesis.pdf", "thesis.docx", "slides.pdf", "slides.html"],
  },
  "article-writing": {
    packageName: "paper.zip",
    members: ["paper.pdf", "paper.docx"],
  },
};

const readZipU16 = (bytes: Uint8Array, offset: number): number =>
  bytes[offset] | (bytes[offset + 1] << 8);

const readZipU32 = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)) >>>
  0;

const readDeliverableZip = (
  bytes: Uint8Array,
): Map<string, Uint8Array> | null => {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_SOURCE_FILE_BYTES ||
    bytes.byteLength < 22
  ) {
    return null;
  }
  let eocd = -1;
  const minEocd = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let offset = bytes.byteLength - 22; offset >= minEocd; offset -= 1) {
    if (readZipU32(bytes, offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) {
    return null;
  }
  const entryCount = readZipU16(bytes, eocd + 10);
  const directorySize = readZipU32(bytes, eocd + 12);
  const directoryOffset = readZipU32(bytes, eocd + 16);
  if (
    entryCount === 0 ||
    entryCount > 16 ||
    directoryOffset + directorySize > eocd ||
    directoryOffset + directorySize > bytes.byteLength
  ) {
    return null;
  }
  const entries = new Map<string, Uint8Array>();
  const maxTotalExpanded = MAX_SOURCE_FILE_BYTES * 4;
  let totalExpanded = 0;
  let cursor = directoryOffset;
  try {
    for (let index = 0; index < entryCount; index += 1) {
      if (
        cursor + 46 > directoryOffset + directorySize ||
        readZipU32(bytes, cursor) !== 0x02014b50
      ) {
        return null;
      }
      const versionMadeBy = readZipU16(bytes, cursor + 4);
      const flags = readZipU16(bytes, cursor + 8);
      const method = readZipU16(bytes, cursor + 10);
      const compressedSize = readZipU32(bytes, cursor + 20);
      const uncompressedSize = readZipU32(bytes, cursor + 24);
      const nameLength = readZipU16(bytes, cursor + 28);
      const extraLength = readZipU16(bytes, cursor + 30);
      const commentLength = readZipU16(bytes, cursor + 32);
      const externalAttributes = readZipU32(bytes, cursor + 38);
      const localOffset = readZipU32(bytes, cursor + 42);
      const nameStart = cursor + 46;
      const nextCursor = nameStart + nameLength + extraLength + commentLength;
      if (nextCursor > directoryOffset + directorySize) {
        return null;
      }
      const name = new TextDecoder(flags & 0x800 ? "utf-8" : "latin1").decode(
        bytes.subarray(nameStart, nameStart + nameLength),
      );
      if (
        name.length === 0 ||
        name.startsWith("/") ||
        name.includes("\\") ||
        name.includes("\0") ||
        name.split("/").includes("..")
      ) {
        return null;
      }
      const os = versionMadeBy >>> 8;
      const unixMode = externalAttributes >>> 16;
      if (os === 3 && (unixMode & 0xf000) === 0xa000) {
        return null;
      }
      if (
        entries.has(name) ||
        (flags & 0x1) !== 0 ||
        (flags & 0x40) !== 0 ||
        (method !== 0 && method !== 8)
      ) {
        return null;
      }
      if (
        uncompressedSize > MAX_SOURCE_FILE_BYTES ||
        uncompressedSize > maxTotalExpanded - totalExpanded
      ) {
        return null;
      }
      if (
        localOffset + 30 > bytes.byteLength ||
        readZipU32(bytes, localOffset) !== 0x04034b50
      ) {
        return null;
      }
      if ((readZipU16(bytes, localOffset + 6) & 0x1) !== 0) {
        return null;
      }
      const dataStart =
        localOffset +
        30 +
        readZipU16(bytes, localOffset + 26) +
        readZipU16(bytes, localOffset + 28);
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.byteLength) {
        return null;
      }
      const payload = bytes.subarray(dataStart, dataEnd);
      const expanded =
        method === 0
          ? payload
          : inflateRawSync(payload, {
              maxOutputLength: MAX_SOURCE_FILE_BYTES,
            });
      if (
        expanded.byteLength > MAX_SOURCE_FILE_BYTES ||
        expanded.byteLength !== uncompressedSize
      ) {
        return null;
      }
      totalExpanded += expanded.byteLength;
      if (totalExpanded > maxTotalExpanded) {
        return null;
      }
      entries.set(name, new Uint8Array(expanded));
      cursor = nextCursor;
    }
  } catch {
    return null;
  }
  return entries;
};

const validateDeliverablePackage = (
  service: string,
  fileName: string,
  bytes: Uint8Array,
): string | null => {
  const spec = DELIVERABLE_PACKAGES[service];
  if (!spec || fileName !== spec.packageName) {
    return null;
  }
  const entries = readDeliverableZip(bytes);
  if (!entries || entries.size !== spec.members.length) {
    return null;
  }
  for (const member of spec.members) {
    const content = entries.get(member);
    if (!content) {
      return null;
    }
    if (member.endsWith(".pdf")) {
      if (validateSourceFile(content, []) !== "application/pdf") {
        return null;
      }
    } else if (member.endsWith(".docx")) {
      if (validateSourceFile(content, []) !== DOCX_MIME) {
        return null;
      }
    } else if (member.endsWith(".html")) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(content);
      } catch {
        return null;
      }
      if (!/<html[\s>]/i.test(text) || !/<\/html>/i.test(text)) {
        return null;
      }
    } else {
      return null;
    }
  }
  return spec.packageName;
};

export const createManagerDashboard = ({ managers, prices = [], files = [], database, now, botToken, archiveChatId }: ManagerDashboardOptions) => {
  const sessions = new Map<string, { name: string; signedInAt: number; lastActivityAt: number }>();
  const failedSignIns = new Map<string, number>();
  const offboarded = new Set<string>();
  const priceEntries = prices.map((entry) => ({ ...entry }));
  let recoverySchemaReady: Promise<unknown> | undefined;
  const ensureRecoverySchema = () =>
    (recoverySchemaReady ??= database!.exec(RECOVERY_SCHEMA));
  let giftCodeSchemaReady: Promise<unknown> | undefined;
  const ensureGiftCodeSchema = () =>
    (giftCodeSchemaReady ??= database!.exec(GIFT_CODE_SCHEMA));
  let refundSchemaReady: Promise<unknown> | undefined;
  const ensureRefundSchema = () =>
    (refundSchemaReady ??= database!.exec(REFUND_SCHEMA));
  let reconciliationSchemaReady: Promise<unknown> | undefined;
  const ensureReconciliationSchema = () =>
    (reconciliationSchemaReady ??= database!.exec(RECONCILIATION_SCHEMA));
  let orderAccessSchemaReady: Promise<unknown> | undefined;
  const ensureOrderAccessSchema = () =>
    (orderAccessSchemaReady ??= database!.exec(ORDER_ACCESS_SCHEMA));

  const authorizeRead = (
    request: Request,
    permission: string,
  ): { manager: ManagerAccount } | Response => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
        currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session
      ? managers.find((candidate) => candidate.name === session.name)
      : undefined;
    if (!manager || !session) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;
    if (!manager.permissions?.includes(permission)) {
      return new Response(null, { status: 403 });
    }
    return { manager };
  };

  const appendAudit = async (
    manager: string,
    role: string,
    target: string,
    reason: string,
  ) => {
    await database!.query(
      "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
      [manager, role, target, reason, now()],
    );
  };

  const signIn = async (request: Request): Promise<Response> => {
    let name = "";
    let password = "";
    let totp = "";
    try {
      const form = await request.formData();
      name = String(form.get("name") ?? "");
      password = String(form.get("password") ?? "");
      totp = String(form.get("totp") ?? "");
    } catch {
      return new Response(null, { status: 400 });
    }

    if ((failedSignIns.get(name) ?? 0) >= 10) {
      return new Response(null, { status: 429 });
    }

    const manager = managers.find((candidate) => candidate.name === name);
    const passwordMatches = manager ? safeEqual(password, manager.password) : false;
    const totpMatches = manager ? safeEqual(totp, generateTotp(manager.totpSecret, now().getTime())) : false;

    if (!manager || offboarded.has(manager.name) || !passwordMatches || !totpMatches) {
      failedSignIns.set(name, (failedSignIns.get(name) ?? 0) + 1);
      return new Response(null, { status: 401 });
    }

    failedSignIns.delete(name);

    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const signedInAt = now().getTime();
    sessions.set(token, { name: manager.name, signedInAt, lastActivityAt: signedInAt });
    const headers = new Headers();
    headers.append("set-cookie", `manager_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    headers.append("set-cookie", `manager_csrf=${csrfToken}; Path=/; Secure; SameSite=Lax`);
    return new Response(null, { status: 204, headers });
  };

  const handlePrices = async (request: Request): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    if (session) {
      session.lastActivityAt = currentTime;
    }

    if (!manager.permissions?.includes("prices")) {
      return new Response(null, { status: 403 });
    }

    if (database) {
      if (request.method === "GET") {
        return Response.json(await readCatalog(database));
      }

      if (request.method !== "POST") {
        return new Response(null, { status: 404 });
      }

      const csrfCookie = readCookie(request, "manager_csrf");
      const csrfHeader = request.headers.get("x-csrf-token");
      if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
        return new Response(null, { status: 403 });
      }

      if (!manager.permissions?.includes("prices")) {
        return new Response(null, { status: 403 });
      }

      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        return new Response(null, { status: 400 });
      }

      const totp = String(form.get("totp") ?? "");
      if (!safeEqual(totp, generateTotp(manager.totpSecret, currentTime))) {
        return new Response(null, { status: 403 });
      }

      const parseInteger = (raw: FormDataEntryValue | null): number | null => {
        const text = typeof raw === "string" ? raw : "";
        if (!/^-?\d+$/.test(text)) {
          return null;
        }
        const value = Number(text);
        return Number.isSafeInteger(value) ? value : null;
      };

      const service = String(form.get("service") ?? "");
      const rawDegree = String(form.get("degree") ?? "");
      const basePrice = parseInteger(form.get("basePrice"));
      const degree = rawDegree || (basePrice !== null ? "all" : "");
      const standardDays = parseInteger(form.get("standardDays"));
      const rushDays = parseInteger(form.get("rushDays"));
      const rushSurcharge = parseInteger(form.get("rushSurcharge"));
      const version = parseInteger(form.get("version"));
      const maxInvoiceableStars = 1_000_000;

      if (
        !service ||
        (basePrice === null && rawDegree !== "") ||
        standardDays === null ||
        rushDays === null ||
        rushSurcharge === null ||
        version === null ||
        (basePrice !== null &&
          (basePrice < 2 ||
            basePrice > maxInvoiceableStars ||
            basePrice + rushSurcharge > maxInvoiceableStars)) ||
        standardDays <= 0 ||
        rushDays <= 0 ||
        rushDays >= standardDays ||
        rushSurcharge <= 0
      ) {
        return new Response(null, { status: 422 });
      }

      try {
        await ensurePriceCatalog(database);
        const status = await database.transaction(async (tx) => {
          const services = await tx.query<{ version: number }>(
            "select version from catalog_services where service = $1",
            [service],
          );
          if (services.rows.length === 0) {
            return 404;
          }
          if (Number(services.rows[0].version) !== version) {
            return 409;
          }
          if (basePrice !== null) {
            const degreeRow = await tx.query(
              "select 1 from catalog_prices where service = $1 and degree = $2",
              [service, degree],
            );
            if (degreeRow.rows.length === 0) {
              return 404;
            }
          }
          await tx.query(
            "update catalog_services set standard_days = $2, rush_days = $3, rush_surcharge = $4, version = version + 1 where service = $1",
            [service, standardDays, rushDays, rushSurcharge],
          );
          if (basePrice !== null) {
            await tx.query(
              "update catalog_prices set base_price = $3 where service = $1 and degree = $2",
              [service, degree, basePrice],
            );
          }
          await tx.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [
              manager.name,
              "prices",
              degree ? `${service}:${degree}` : service,
              `standardDays=${standardDays}; rushDays=${rushDays}; rushSurcharge=${rushSurcharge}${basePrice !== null ? `; basePrice=${basePrice}` : ""}`,
              now(),
            ],
          );
          return 204;
        });
        return new Response(null, { status });
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    if (request.method === "GET") {
      return Response.json(priceEntries);
    }

    if (request.method !== "POST") {
      return new Response(null, { status: 404 });
    }

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("prices")) {
      return new Response(null, { status: 403 });
    }

    let service = "";
    let degree = "";
    let basePrice = Number.NaN;
    try {
      const form = await request.formData();
      service = String(form.get("service") ?? "");
      degree = String(form.get("degree") ?? "");
      basePrice = Number(form.get("basePrice"));
    } catch {
      return new Response(null, { status: 400 });
    }

    const entry = priceEntries.find((candidate) => candidate.service === service && candidate.degree === degree);
    if (!entry) {
      return new Response(null, { status: 404 });
    }

    if (!Number.isFinite(basePrice)) {
      return new Response(null, { status: 400 });
    }

    entry.basePrice = basePrice;
    return new Response(null, { status: 204 });
  };

  const handleDecision = async (request: Request, permission: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes(permission)) {
      return new Response(null, { status: 403 });
    }

    let totp = "";
    try {
      const form = await request.formData();
      totp = String(form.get("totp") ?? "");
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!safeEqual(totp, generateTotp(manager.totpSecret, currentTime))) {
      return new Response(null, { status: 403 });
    }

    return new Response(null, { status: 204 });
  };

  const handleRecovery = async (request: Request): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("customer-access-recovery")) {
      return new Response(null, { status: 403 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const totp = String(form.get("totp") ?? "");
    if (!safeEqual(totp, generateTotp(manager.totpSecret, currentTime))) {
      return new Response(null, { status: 403 });
    }

    const customerId = String(form.get("customerId") ?? "");
    const action = String(form.get("action") ?? "");
    const pendingAssociationId = String(form.get("pendingAssociationId") ?? "");
    const version = Number(form.get("version") ?? "");
    const reason = String(form.get("reason") ?? "");
    const corroboration = String(form.get("corroboration") ?? "");
    if (
      action !== "approve-transfer" ||
      !customerId ||
      !pendingAssociationId ||
      !Number.isSafeInteger(version) ||
      !reason ||
      corroboration.trim().length === 0
    ) {
      return new Response(null, { status: 422 });
    }

    try {
      await ensureRecoverySchema();
      const outcome = await database!.transaction(async (tx) => {
        const pending = await tx.query<{
          status: string;
          version: number;
          incumbent_telegram_id: string;
          new_telegram_id: string;
          expires_at: Date | string;
        }>(
          "select status, version, incumbent_telegram_id, new_telegram_id, expires_at from pending_transfers where approval_token = $1 and customer_id = $2",
          [pendingAssociationId, customerId],
        );
        if (pending.rows.length === 0) {
          return 404;
        }
        const row = pending.rows[0];
        if (row.status !== "pending") {
          return 409;
        }
        if (new Date(row.expires_at).getTime() <= now().getTime()) {
          return 404;
        }
        if (Number(row.version) !== version) {
          return 409;
        }
        const linkedElsewhere = await tx.query(
          "select 1 from customer_associations where telegram_id = $1 and active = true and customer_id <> $2",
          [row.new_telegram_id, customerId],
        );
        if (linkedElsewhere.rows.length > 0) {
          return 409;
        }
        const claimed = await tx.query(
          "update pending_transfers set status = 'used', version = version + 1 where approval_token = $1 and status = 'pending' and version = $2 returning approval_token",
          [pendingAssociationId, version],
        );
        if (claimed.rows.length === 0) {
          return 409;
        }
        await tx.query(
          "update customer_associations set active = false where telegram_id = $1",
          [row.incumbent_telegram_id],
        );
        await tx.query(
          "insert into customer_associations (telegram_id, customer_id, active) values ($1, $2, true) on conflict (telegram_id) do update set customer_id = excluded.customer_id, active = true",
          [row.new_telegram_id, customerId],
        );
        await tx.query(
          "update commerce_attempts set status = 'ineligible' where status = 'unpaid' and customer_id = $1 and payer_telegram_id = $2",
          [customerId, row.incumbent_telegram_id],
        );
        await tx.query(
          "update wallet_holds set status = 'released' where status = 'active' and attempt_id in (select id from settlement_attempts where customer_id = $1 and payer_telegram_id = $2 and status = 'active')",
          [customerId, row.incumbent_telegram_id],
        );
        await tx.query(
          "update settlement_attempts set status = 'invalidated' where customer_id = $1 and payer_telegram_id = $2 and status = 'active'",
          [customerId, row.incumbent_telegram_id],
        );
        await tx.query(
          "update pending_transfers set status = 'invalidated' where status = 'pending' and customer_id = $2 and incumbent_telegram_id = $3 and approval_token <> $1",
          [pendingAssociationId, customerId, row.incumbent_telegram_id],
        );
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "manager", customerId, reason, now()],
        );
        return 204;
      });
      return new Response(null, { status: outcome });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleGiftCodes = async (request: Request): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    if (request.method === "GET") {
      if (!manager.permissions?.includes("commerce")) {
        return new Response(null, { status: 403 });
      }
      try {
        await ensureGiftCodeSchema();
        const rows = await database!.query<{
          amount: number | string;
          expires_at: Date | string | null;
          redeemed_at: Date | string | null;
        }>(
          "select amount, expires_at, redeemed_at from gift_codes order by created_at, code",
        );
        await appendAudit(
          manager.name,
          "commerce",
          "gift_codes",
          "gift_codes_view_read",
        );
        return Response.json({
          outcome: "gift_codes_view_read",
          gift_codes: rows.rows.map((row) => ({
            amount: Number(row.amount),
            expires_at:
              row.expires_at == null
                ? null
                : new Date(row.expires_at).toISOString(),
            redeemed_at:
              row.redeemed_at == null
                ? null
                : new Date(row.redeemed_at).toISOString(),
          })),
        });
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    if (!manager.permissions?.includes("commerce")) {
      return new Response(null, { status: 403 });
    }

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    for (const key of form.keys()) {
      if (key !== "amount" && key !== "expiresAt") {
        return new Response(null, { status: 422 });
      }
    }

    const amountText = String(form.get("amount") ?? "");
    const amount = /^[1-9]\d*$/.test(amountText) ? Number(amountText) : Number.NaN;
    if (!Number.isSafeInteger(amount)) {
      return new Response(null, { status: 422 });
    }

    const rawExpiry = form.get("expiresAt");
    const expiryText = typeof rawExpiry === "string" ? rawExpiry.trim() : "";
    let expiresAt: Date | null = null;
    if (expiryText.length > 0) {
      const parsed = new Date(expiryText);
      if (Number.isNaN(parsed.getTime())) {
        return new Response(null, { status: 422 });
      }
      expiresAt = parsed;
    }
    const expiresAtIso = expiresAt ? expiresAt.toISOString() : null;
    const code = randomBytes(16).toString("base64url");

    try {
      await ensureGiftCodeSchema();
      await database!.transaction(async (tx) => {
        await tx.query(
          "insert into gift_codes (code, amount, expires_at) values ($1, $2, $3)",
          [code, amount, expiresAt],
        );
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [
            manager.name,
            "commerce",
            "gift_code",
            `amount=${amount}; expiresAt=${expiresAtIso ?? "none"}`,
            now(),
          ],
        );
      });
    } catch {
      return new Response(null, { status: 503 });
    }

    return Response.json(
      {
        outcome: "gift_code_issued",
        gift_code: { code, amount, expires_at: expiresAtIso },
      },
      { status: 201 },
    );
  };

  const handleOrderDetail = async (request: Request, orderId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }
    if (!database) {
      return new Response(null, { status: 503 });
    }

    try {
      await ensureOrderAccessSchema();
      await ensureRefundSchema();
      const orderRows = await database.query<{
        id: string;
        service: string;
        status: string;
        version: number | string;
        quote: unknown;
        intake: unknown;
        due_at: Date | string | null;
        customer_id: string;
        selected_deliverable_version: number | string | null;
        cancellation_support_request: string | null;
        cancellation_decision: string | null;
        cancellation_reason: string | null;
        cancellation_decided_at: Date | string | null;
      }>("select id, service, status, version, quote, intake, due_at, customer_id, selected_deliverable_version, cancellation_support_request, cancellation_decision, cancellation_reason, cancellation_decided_at from orders where id = $1", [orderId]);
      const order = orderRows.rows[0];
      if (!order) {
        return new Response(null, { status: 404 });
      }
      const fileRows = await database.query<{
        id: string;
        content_type: string;
        byte_length: number;
      }>("select id, content_type, byte_length from order_files where order_id = $1 order by created_at, id", [orderId]);
      const deliverableRows = await database.query<{
        version: number | string;
        package_name: string;
      }>(
        "select version, package_name from deliverables where order_id = $1 order by version, id",
        [orderId],
      );
      const attemptRows = await database.query<{
        id: string;
        work_id: string;
        destination_chat_id: number | string;
        status: string;
        telegram_message_id: number | string | null;
        created_at: Date | string;
      }>(
        "select da.id, da.work_id, da.destination_chat_id, da.status, da.telegram_message_id, da.created_at from delivery_attempts da join work_items wi on wi.id = da.work_id where wi.order_id = $1 order by da.created_at, da.id",
        [orderId],
      );
      const referralRewardRows = await database.query<{
        amount: number | string;
        referrer_customer_id: string;
        delivered_at: Date | string;
      }>(
        "select amount, referrer_customer_id, delivered_at from referral_rewards where order_id = $1",
        [orderId],
      );
      const deliveryProblems: Array<{ reason: string }> = [];
      if (order.status === "awaiting_delivery" && order.selected_deliverable_version != null) {
        const installmentRows = await database.query<{ kind: string; status: string }>(
          "select kind, status from installment_payments where order_id = $1",
          [orderId],
        );
        const settledKinds = new Set(
          installmentRows.rows.filter((row) => row.status === "settled").map((row) => row.kind),
        );
        if (settledKinds.has("deposit") && settledKinds.has("final_payment")) {
          const deliverableRows = await database.query<{ archive_file_id: string | null }>(
            "select archive_file_id from deliverables where order_id = $1 and version = $2",
            [orderId, Number(order.selected_deliverable_version)],
          );
          if (!deliverableRows.rows[0]?.archive_file_id) {
            deliveryProblems.push({ reason: "archive_unavailable" });
          }
          const destinationRows = await database.query(
            "select 1 from customer_associations where customer_id = $1 and active = true limit 1",
            [order.customer_id],
          );
          if (destinationRows.rows.length === 0) {
            deliveryProblems.push({ reason: "destination_unavailable" });
          }
        }
      }
      const paymentRows = await database.query<{
        kind: string;
        status: string;
        amount: number | string;
      }>("select kind, status, amount from installment_payments where order_id = $1 order by created_at, id", [orderId]);
      const refundRequestRows = await database.query<{ id: string; status: string }>(
        "select id, status from refund_requests where order_id = $1 order by created_at, id",
        [orderId],
      );
      const refundAttemptRows = await database.query<{
        id: string;
        refund_request_id: string;
        status: string;
        amount: number | string;
      }>(
        "select id, refund_request_id, status, amount from refund_attempts where refund_request_id in (select id from refund_requests where order_id = $1) order by created_at, id",
        [orderId],
      );
      const revisionRows = await database.query<{
        id: string;
        order_id: string;
        status: string;
        content: string;
        content_version: number | string;
        submitted_at: Date | string;
        kind: string;
        fee_stars: number | string;
        payment_status: string;
        confirmed_at: Date | string | null;
        due_at: Date | string | null;
        reason: string | null;
        file_id: string | null;
        file_content_type: string | null;
        file_byte_length: number | string | null;
      }>(
        "select rr.id, rr.order_id, rr.status, rr.content, rr.content_version, rr.submitted_at, rr.kind, rr.fee_stars, rr.payment_status, rr.confirmed_at, rr.due_at, rr.reason, rf.id as file_id, rf.content_type as file_content_type, rf.byte_length as file_byte_length from revision_requests rr left join revision_files rf on rf.revision_request_id = rr.id where rr.order_id = $1 order by rr.submitted_at, rr.id",
        [orderId],
      );
      await database.query(
        "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
        [manager.name, "fulfilment", `order_detail:${orderId}`, "order_detail_read", now()],
      );
      return Response.json({
        outcome: "order_detail_read",
        order: {
          id: order.id,
          service: order.service,
          status: order.status,
          version: Number(order.version),
          selected_deliverable_version:
            order.selected_deliverable_version == null
              ? null
              : Number(order.selected_deliverable_version),
          overdue:
            order.due_at != null &&
            new Date(order.due_at).getTime() < now().getTime(),
          quote: order.quote,
          payments: paymentRows.rows.map((payment) => ({
            kind: payment.kind,
            status: payment.status,
            amount: Number(payment.amount),
          })),
          refund_requests: refundRequestRows.rows.map((refundRequest) => ({
            id: refundRequest.id,
            status: refundRequest.status,
            attempts: refundAttemptRows.rows
              .filter((attempt) => attempt.refund_request_id === refundRequest.id)
              .map((attempt) => ({
                id: attempt.id,
                status: attempt.status,
                amount: Number(attempt.amount),
              })),
          })),
          files: fileRows.rows.map((file) => ({
            id: file.id,
            content_type: file.content_type,
            byte_length: Number(file.byte_length),
          })),
          deliverables: deliverableRows.rows.map((deliverable) => ({
            version: Number(deliverable.version),
            package_name: deliverable.package_name,
          })),
          referral_reward: referralRewardRows.rows[0]
            ? {
                amount: Number(referralRewardRows.rows[0].amount),
                referrer_customer_id:
                  referralRewardRows.rows[0].referrer_customer_id,
                delivered_at: new Date(
                  referralRewardRows.rows[0].delivered_at,
                ).toISOString(),
              }
            : null,
          delivery_attempts: attemptRows.rows.map((attempt) => ({
            id: attempt.id,
            work_id: attempt.work_id,
            destination_chat_id: Number(attempt.destination_chat_id),
            status: attempt.status,
            telegram_message_id:
              attempt.telegram_message_id == null
                ? null
                : Number(attempt.telegram_message_id),
            created_at: new Date(attempt.created_at).toISOString(),
          })),
          delivery_problems: deliveryProblems,
          revision_requests: revisionRows.rows.map((revision) => ({
            id: revision.id,
            order_id: revision.order_id,
            status: revision.status,
            content: revision.content,
            content_version: Number(revision.content_version),
            submitted_at: new Date(revision.submitted_at).toISOString(),
            kind: revision.kind,
            fee_stars: Number(revision.fee_stars),
            payment_status: revision.payment_status,
            confirmed_at:
              revision.confirmed_at == null
                ? null
                : new Date(revision.confirmed_at).toISOString(),
            due_at:
              revision.due_at == null
                ? null
                : new Date(revision.due_at).toISOString(),
            reason: revision.reason ?? null,
            ...(revision.file_id != null
              ? {
                  file: {
                    id: revision.file_id,
                    content_type: revision.file_content_type,
                    byte_length: Number(revision.file_byte_length),
                  },
                }
              : {}),
          })),
          cancellation: order.cancellation_decision
            ? {
                support_request: order.cancellation_support_request,
                decision: order.cancellation_decision,
                reason: order.cancellation_reason,
                decided_at: order.cancellation_decided_at
                  ? new Date(order.cancellation_decided_at).toISOString()
                  : null,
              }
            : null,
        },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const collectStagedIds = (value: unknown, out: string[]): string[] => {
    if (Array.isArray(value)) {
      for (const item of value) {
        collectStagedIds(item, out);
      }
    } else if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        if (key === "staged_id" && typeof nested === "string" && nested.length > 0) {
          out.push(nested);
        } else {
          collectStagedIds(nested, out);
        }
      }
    }
    return out;
  };

  const handleAcceptOrder = async (request: Request, orderId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    for (const key of form.keys()) {
      if (key !== "version") {
        return new Response(null, { status: 422 });
      }
    }
    const rawVersion = String(form.get("version") ?? "");
    const expectedVersion = /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : Number.NaN;
    if (!Number.isSafeInteger(expectedVersion)) {
      return new Response(null, { status: 422 });
    }

    try {
      await ensureOrderAccessSchema();
      const status = await database!.transaction(async (tx) => {
        const orderRows = await tx.query<{
          status: string;
          version: number;
          quote: unknown;
          intake: unknown;
        }>(
          "select status, version, quote, intake from orders where id = $1 for update",
          [orderId],
        );
        if (orderRows.rows.length === 0) {
          return 404;
        }
        const order = orderRows.rows[0];
        if (Number(order.version) !== expectedVersion) {
          return 409;
        }
        if (order.status !== "awaiting_manager_acceptance") {
          return 409;
        }
        const intake =
          typeof order.intake === "string" ? JSON.parse(order.intake) : order.intake;
        const stagedIds = [...new Set(collectStagedIds(intake, []))];
        if (stagedIds.length > 0) {
          const missing = await tx.query(
            "select 1 from unnest($2::text[]) as required(id) where not exists (select 1 from order_files f where f.order_id = $1 and f.id = required.id)",
            [orderId, stagedIds],
          );
          if (missing.rows.length > 0) {
            return 409;
          }
        }
        const quote =
          typeof order.quote === "string" ? JSON.parse(order.quote) : order.quote;
        const deliveryDays = Number((quote as { delivery_days?: unknown } | null)?.delivery_days);
        if (!Number.isFinite(deliveryDays) || deliveryDays <= 0) {
          return 409;
        }
        const acceptedAt = now();
        const dueAt = new Date(acceptedAt.getTime() + deliveryDays * 24 * 60 * 60 * 1000);
        const updated = await tx.query(
          "update orders set status = 'in_progress', version = version + 1, accepted_at = $3, due_at = $4 where id = $1 and status = 'awaiting_manager_acceptance' and version = $2 returning id",
          [orderId, expectedVersion, acceptedAt, dueAt],
        );
        if (updated.rows.length === 0) {
          return 409;
        }
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "fulfilment", orderId, "order_accepted", acceptedAt],
        );
        return 204;
      });
      return new Response(null, { status });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleRejectOrder = async (request: Request, orderId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("refund-decisions")) {
      return new Response(null, { status: 403 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const totp = String(form.get("totp") ?? "");
    if (!totp || !safeEqual(totp, generateTotp(manager.totpSecret, currentTime))) {
      return new Response(null, { status: 403 });
    }
    const rawVersion = String(form.get("version") ?? "");
    const expectedVersion = /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : Number.NaN;
    const reason = String(form.get("reason") ?? "").trim();
    if (!Number.isSafeInteger(expectedVersion) || !reason) {
      return new Response(null, { status: 422 });
    }
    if (!botToken) {
      return new Response(null, { status: 422 });
    }

    type PendingRefund =
      | { kind: "wallet"; requestId: string }
      | {
          kind: "xtr";
          requestId: string;
          attemptId: string;
          chargeId: string;
          payerTelegramId: number;
        };

    let pending: PendingRefund | number;
    try {
      await ensureRefundSchema();
      pending = await database!.transaction(async (tx): Promise<PendingRefund | number> => {
        const orderRows = await tx.query<{ status: string; version: number; customer_id: string }>(
          "select status, version, customer_id from orders where id = $1 for update",
          [orderId],
        );
        if (orderRows.rows.length === 0) {
          return 404;
        }
        const order = orderRows.rows[0]!;
        if (Number(order.version) !== expectedVersion) {
          return 409;
        }
        if (order.status !== "awaiting_manager_acceptance") {
          return 409;
        }
        const chargeRows = await tx.query<{
          telegram_charge_id: string;
          payer_telegram_id: number | string;
          amount: number | string;
        }>(
          `select pe.telegram_charge_id, pe.payer_telegram_id,
                  coalesce(sa.amount, ip.amount) as amount
           from payment_events pe
           join orders o on o.id = pe.order_id
           join installment_payments ip on ip.order_id = o.id and ip.kind = 'deposit' and ip.status = 'settled'
           left join settlement_attempts sa on sa.draft_id = o.draft_id
             and sa.subject = 'deposit:' || o.draft_id
             and sa.payer_telegram_id = pe.payer_telegram_id
             and sa.status = 'settled'
           where pe.order_id = $1 and pe.kind = 'successful_payment' and pe.outcome = 'settled'
           order by pe.created_at
           limit 1`,
          [orderId],
        );
        const charge = chargeRows.rows[0];
        if (charge) {
          const existingAttempt = await tx.query(
            "select 1 from refund_attempts where telegram_charge_id = $1 limit 1",
            [charge.telegram_charge_id],
          );
          if (existingAttempt.rows.length > 0) {
            return 409;
          }
        }
        const spends = await tx.query<{
          id: string;
          grant_id: string;
          source: string;
          amount: number | string;
        }>(
          `select ws.id, ws.grant_id, wg.source, ws.amount
           from wallet_spends ws
           join wallet_grants wg on wg.id = ws.grant_id
           where ws.order_id = $1 and ws.customer_id = $2
           order by case when wg.source in ('gift_code', 'referral_reward') then 0 else 1 end desc, wg.created_at desc, wg.id desc
           for update of ws`,
          [orderId, order.customer_id],
        );
        const refundedRows = await tx.query<{ spend_id: string; amount: number | string }>(
          "select spend_id, coalesce(sum(amount), 0) as amount from wallet_refund_allocations where order_id = $1 group by spend_id",
          [orderId],
        );
        const refundedBySpend = new Map(
          refundedRows.rows.map((row) => [row.spend_id, Number(row.amount)]),
        );
        const remaining = spends.rows.map((row) => ({
          ...row,
          remaining: Number(row.amount) - (refundedBySpend.get(row.id) ?? 0),
        }));
        const totalRemaining = remaining.reduce(
          (sum, row) => sum + Math.max(0, row.remaining),
          0,
        );
        if (!charge && totalRemaining === 0) {
          return 409;
        }
        const requestId = randomUUID();
        const attemptId = charge ? randomUUID() : null;
        const payerTelegramId = charge ? Number(charge.payer_telegram_id) : 0;
        const amount = charge ? Number(charge.amount) : 0;
        const updated = await tx.query(
          "update orders set status = 'rejected', version = version + 1 where id = $1 and status = 'awaiting_manager_acceptance' and version = $2 returning id",
          [orderId, expectedVersion],
        );
        if (updated.rows.length === 0) {
          throw new Error("Order changed during rejection");
        }
        await tx.query(
          "insert into refund_requests (id, order_id, status) values ($1, $2, $3)",
          [requestId, orderId, charge ? "requested" : "confirmed"],
        );
        if (charge && attemptId) {
          await tx.query(
            "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status) values ($1, $2, $3, $4, $5, 'pending')",
            [attemptId, requestId, charge.telegram_charge_id, payerTelegramId, amount],
          );
        }
        let need = totalRemaining;
        for (const row of remaining) {
          if (need <= 0) {
            break;
          }
          const take = Math.min(Math.max(0, row.remaining), need);
          if (take <= 0) {
            continue;
          }
          const grantId = randomUUID();
          await tx.query(
            "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, $3, $4, $5)",
            [grantId, order.customer_id, row.source, take, now()],
          );
          await tx.query(
            "insert into wallet_refund_allocations (id, refund_request_id, order_id, spend_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
            [randomUUID(), requestId, orderId, row.id, grantId, take, now()],
          );
          need -= take;
        }
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "refund", orderId, `order_rejected: ${reason}`, now()],
        );
        return charge && attemptId
          ? {
              kind: "xtr",
              requestId,
              attemptId,
              chargeId: charge.telegram_charge_id,
              payerTelegramId,
            }
          : { kind: "wallet", requestId };
      });
    } catch {
      return new Response(null, { status: 503 });
    }
    if (typeof pending === "number") {
      return new Response(null, { status: pending });
    }
    if (pending.kind === "wallet") {
      return Response.json(
        {
          outcome: "order_rejected",
          refund_request: { id: pending.requestId, status: "confirmed" },
        },
        { status: 200 },
      );
    }

    let telegramResult: unknown;
    let confirmed = false;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${botToken}/refundStarPayment`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            user_id: pending.payerTelegramId,
            telegram_payment_charge_id: pending.chargeId,
          }),
        },
      );
      telegramResult = await response.json();
      confirmed = response.ok && (telegramResult as { ok?: unknown })?.ok === true;
    } catch (error) {
      const evidence = {
        error: error instanceof Error ? error.message : String(error),
        ambiguous: true,
      };
      try {
        await database!.transaction(async (tx) => {
          await tx.query(
            "update refund_requests set status = 'in_review' where id = $1",
            [pending.requestId],
          );
          await tx.query(
            "update refund_attempts set status = 'in_review', evidence = $2::jsonb where id = $1",
            [pending.attemptId, JSON.stringify(evidence)],
          );
        });
      } catch {
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 503 });
    }

    if (!confirmed) {
      try {
        await database!.transaction(async (tx) => {
          await tx.query(
            "update refund_requests set status = 'failed' where id = $1",
            [pending.requestId],
          );
          await tx.query(
            "update refund_attempts set status = 'failed', evidence = $2::jsonb where id = $1",
            [pending.attemptId, JSON.stringify(telegramResult ?? null)],
          );
        });
      } catch {
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 502 });
    }

    try {
      await database!.transaction(async (tx) => {
        await tx.query(
          "update refund_requests set status = 'confirmed' where id = $1",
          [pending.requestId],
        );
        await tx.query(
          "update refund_attempts set status = 'confirmed', evidence = $2::jsonb where id = $1",
          [pending.attemptId, JSON.stringify(telegramResult)],
        );
      });
    } catch {
      return new Response(null, { status: 503 });
    }

    return Response.json(
      {
        outcome: "order_rejected",
        refund_request: { id: pending.requestId, status: "confirmed" },
      },
      { status: 200 },
    );
  };
  const handleFile = async (request: Request, owner: "orderId" | "revisionRequestId", ownerId: string, fileId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }

    const file = files.find((candidate) => candidate.id === fileId && candidate[owner] === ownerId);
    if (file) {
      if (database) {
        try {
          await database.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [
              manager.name,
              "fulfilment",
              `${ownerId}:${fileId}`,
              owner === "orderId" ? "order_file_access" : "revision_file_access",
              now(),
            ],
          );
        } catch {
          return new Response(null, { status: 503 });
        }
      }
      return new Response(file.content, { status: 200 });
    }
    if (!database) {
      return new Response(null, { status: 404 });
    }

    try {
      await ensureOrderAccessSchema();
      const fileRows = owner === "orderId"
        ? await database.query<{
            id: string;
            content_type: string;
            telegram_file_id: string;
          }>("select id, content_type, telegram_file_id from order_files where id = $1 and order_id = $2", [fileId, ownerId])
        : await database.query<{
            id: string;
            content_type: string;
            telegram_file_id: string;
          }>("select id, content_type, telegram_file_id from revision_files where id = $1 and revision_request_id = $2", [fileId, ownerId]);
      const fileRecord = fileRows.rows[0];
      if (!fileRecord) {
        return new Response(null, { status: 404 });
      }
      if (!botToken) {
        return new Response(null, { status: 503 });
      }
      const getFileResponse = await fetch(
        `https://api.telegram.org/bot${botToken}/getFile`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ file_id: fileRecord.telegram_file_id }),
        },
      );
      if (!getFileResponse.ok) {
        return new Response(null, { status: 503 });
      }
      const fileBody = (await getFileResponse.json()) as {
        ok?: boolean;
        result?: { file_path?: unknown };
      };
      const filePath = fileBody.result?.file_path;
      if (!fileBody.ok || typeof filePath !== "string" || filePath.length === 0) {
        return new Response(null, { status: 503 });
      }
      const download = await fetch(
        `https://api.telegram.org/file/bot${botToken}/${filePath}`,
      );
      if (!download.ok) {
        return new Response(null, { status: 503 });
      }
      const bytes = await download.arrayBuffer();
      await database.query(
        "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
        [
          manager.name,
          "fulfilment",
          `${ownerId}:${fileId}`,
          owner === "orderId" ? "order_file_access" : "revision_file_access",
          now(),
        ],
      );
      return new Response(bytes, {
        status: 200,
        headers: { "Content-Type": fileRecord.content_type },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleRefundDecision = async (request: Request): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("refund-decisions")) {
      return new Response(null, { status: 403 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const totp = String(form.get("totp") ?? "");
    if (!safeEqual(totp, generateTotp(manager.totpSecret, currentTime))) {
      return new Response(null, { status: 403 });
    }

    const orderId = String(form.get("orderId") ?? "");
    const action = String(form.get("action") ?? "");
    const version = Number(form.get("version") ?? "");
    const reason = String(form.get("reason") ?? "");
    if (!orderId || !Number.isSafeInteger(version) || !reason) {
      return new Response(null, { status: 422 });
    }

    if (action === "refund-wallet") {
      const amountText = String(form.get("amount") ?? "");
      const amount = /^[1-9]\d*$/.test(amountText) ? Number(amountText) : Number.NaN;
      if (!Number.isSafeInteger(amount)) {
        return new Response(null, { status: 422 });
      }

      try {
        await ensureRefundSchema();
        const refunded = await database!.transaction(async (tx) => {
          const orderRows = await tx.query<{ version: number; customer_id: string }>(
            "select version, customer_id from orders where id = $1 for update",
            [orderId],
          );
          if (orderRows.rows.length === 0) {
            return 404;
          }
          if (Number(orderRows.rows[0].version) !== version) {
            return 409;
          }
          const spends = await tx.query<{
            id: string;
            grant_id: string;
            source: string;
            amount: number | string;
          }>(
            `select ws.id, ws.grant_id, wg.source, ws.amount
             from wallet_spends ws
             join wallet_grants wg on wg.id = ws.grant_id
             where ws.order_id = $1 and ws.customer_id = $2
             order by case when wg.source in ('gift_code', 'referral_reward') then 0 else 1 end desc, wg.created_at desc, wg.id desc
             for update of ws`,
            [orderId, orderRows.rows[0].customer_id],
          );
          const refundedRows = await tx.query<{ spend_id: string; amount: number | string }>(
            "select spend_id, coalesce(sum(amount), 0) as amount from wallet_refund_allocations where order_id = $1 group by spend_id",
            [orderId],
          );
          const refundedBySpend = new Map(
            refundedRows.rows.map((row) => [row.spend_id, Number(row.amount)]),
          );
          const remaining = spends.rows.map((row) => ({
            ...row,
            remaining: Number(row.amount) - (refundedBySpend.get(row.id) ?? 0),
          }));
          const totalRemaining = remaining.reduce(
            (sum, row) => sum + Math.max(0, row.remaining),
            0,
          );
          if (amount > totalRemaining) {
            return 409;
          }
          const requestId = randomUUID();
          await tx.query(
            "insert into refund_requests (id, order_id, status) values ($1, $2, 'requested')",
            [requestId, orderId],
          );
          let need = amount;
          for (const row of remaining) {
            if (need <= 0) {
              break;
            }
            const take = Math.min(Math.max(0, row.remaining), need);
            if (take <= 0) {
              continue;
            }
            const grantId = randomUUID();
            await tx.query(
              "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, $3, $4, $5)",
              [grantId, orderRows.rows[0].customer_id, row.source, take, now()],
            );
            await tx.query(
              "insert into wallet_refund_allocations (id, refund_request_id, order_id, spend_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
              [randomUUID(), requestId, orderId, row.id, grantId, take, now()],
            );
            need -= take;
          }
          await tx.query(
            "update refund_requests set status = 'confirmed' where id = $1",
            [requestId],
          );
          await tx.query("update orders set version = version + 1 where id = $1", [
            orderId,
          ]);
          await tx.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [manager.name, "refund", orderId, reason, now()],
          );
          return { requestId };
        });
        if (typeof refunded === "number") {
          return new Response(null, { status: refunded });
        }
        return Response.json(
          {
            outcome: "refund_confirmed",
            refund_request: { id: refunded.requestId, status: "confirmed" },
          },
          { status: 200 },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    if (!botToken) {
      return new Response(null, { status: 422 });
    }

    type PendingRefund = {
      requestId: string;
      attemptId: string;
      chargeId: string;
      payerTelegramId: number;
    };

    const attemptRefund = async (pending: PendingRefund): Promise<Response> => {
      let telegramResult: unknown;
      let confirmed = false;
      try {
        const response = await fetch(
          `https://api.telegram.org/bot${botToken}/refundStarPayment`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              user_id: pending.payerTelegramId,
              telegram_payment_charge_id: pending.chargeId,
            }),
          },
        );
        telegramResult = await response.json();
        confirmed =
          response.ok && (telegramResult as { ok?: unknown })?.ok === true;
      } catch (error) {
        const evidence = {
          error: error instanceof Error ? error.message : String(error),
          ambiguous: true,
        };
        try {
          await database!.transaction(async (tx) => {
            await tx.query(
              "update refund_requests set status = 'in_review' where id = $1",
              [pending.requestId],
            );
            await tx.query(
              "update refund_attempts set status = 'in_review', evidence = $2::jsonb where id = $1",
              [pending.attemptId, JSON.stringify(evidence)],
            );
          });
        } catch {
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 503 });
      }

      if (!confirmed) {
        try {
          await database!.transaction(async (tx) => {
            await tx.query(
              "update refund_requests set status = 'failed' where id = $1",
              [pending.requestId],
            );
            await tx.query(
              "update refund_attempts set status = 'failed', evidence = $2::jsonb where id = $1",
              [pending.attemptId, JSON.stringify(telegramResult ?? null)],
            );
          });
        } catch {
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 502 });
      }

      try {
        await database!.transaction(async (tx) => {
          await tx.query(
            "update refund_requests set status = 'confirmed' where id = $1",
            [pending.requestId],
          );
          await tx.query(
            "update refund_attempts set status = 'confirmed', evidence = $2::jsonb where id = $1",
            [pending.attemptId, JSON.stringify(telegramResult)],
          );
        });
      } catch {
        return new Response(null, { status: 503 });
      }

      return Response.json(
        {
          outcome: "refund_confirmed",
          refund_request: { id: pending.requestId, status: "confirmed" },
        },
        { status: 200 },
      );
    };

    if (action === "retry-refund") {
      const refundRequestId = String(form.get("refundRequestId") ?? "");
      if (!refundRequestId) {
        return new Response(null, { status: 422 });
      }
      let pending: PendingRefund | number;
      try {
        await ensureRefundSchema();
        pending = await database!.transaction(
          async (tx): Promise<PendingRefund | number> => {
            const orderRows = await tx.query<{ version: number }>(
              "select version from orders where id = $1 for update",
              [orderId],
            );
            if (orderRows.rows.length === 0) {
              return 404;
            }
            if (Number(orderRows.rows[0].version) !== version) {
              return 409;
            }
            const requestRows = await tx.query<{ status: string }>(
              "select status from refund_requests where id = $1 and order_id = $2 for update",
              [refundRequestId, orderId],
            );
            if (requestRows.rows.length === 0) {
              return 404;
            }
            if (requestRows.rows[0].status !== "failed") {
              return 409;
            }
            const previousRows = await tx.query<{
              telegram_charge_id: string;
              payer_telegram_id: number | string;
              amount: number | string;
            }>(
              "select telegram_charge_id, payer_telegram_id, amount from refund_attempts where refund_request_id = $1 order by created_at desc, id desc limit 1",
              [refundRequestId],
            );
            const previous = previousRows.rows[0];
            if (!previous) {
              return 409;
            }
            const attemptId = randomUUID();
            await tx.query(
              "update refund_requests set status = 'requested' where id = $1",
              [refundRequestId],
            );
            await tx.query(
              "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status) values ($1, $2, $3, $4, $5, 'pending')",
              [
                attemptId,
                refundRequestId,
                previous.telegram_charge_id,
                Number(previous.payer_telegram_id),
                Number(previous.amount),
              ],
            );
            await tx.query(
              "update orders set version = version + 1 where id = $1",
              [orderId],
            );
            await tx.query(
              "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
              [manager.name, "refund", orderId, reason, now()],
            );
            return {
              requestId: refundRequestId,
              attemptId,
              chargeId: previous.telegram_charge_id,
              payerTelegramId: Number(previous.payer_telegram_id),
            };
          },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
      if (typeof pending === "number") {
        return new Response(null, { status: pending });
      }
      return attemptRefund(pending);
    }

    if (action === "resolve-refund") {
      const refundRequestId = String(form.get("refundRequestId") ?? "");
      const resolution = String(form.get("resolution") ?? "");
      if (
        !refundRequestId ||
        (resolution !== "failed" && resolution !== "confirmed")
      ) {
        return new Response(null, { status: 422 });
      }
      try {
        await ensureRefundSchema();
        const resolved = await database!.transaction(
          async (
            tx,
          ): Promise<number | { id: string; status: string }> => {
            const orderRows = await tx.query<{ version: number }>(
              "select version from orders where id = $1 for update",
              [orderId],
            );
            if (orderRows.rows.length === 0) {
              return 404;
            }
            if (Number(orderRows.rows[0].version) !== version) {
              return 409;
            }
            const requestRows = await tx.query<{ status: string }>(
              "select status from refund_requests where id = $1 and order_id = $2 for update",
              [refundRequestId, orderId],
            );
            if (requestRows.rows.length === 0) {
              return 404;
            }
            if (requestRows.rows[0].status !== "in_review") {
              return 409;
            }
            await tx.query(
              "update refund_requests set status = $2 where id = $1",
              [refundRequestId, resolution],
            );
            await tx.query(
              "update refund_attempts set status = $2 where refund_request_id = $1 and status = 'in_review'",
              [refundRequestId, resolution],
            );
            await tx.query(
              "update orders set version = version + 1 where id = $1",
              [orderId],
            );
            await tx.query(
              "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
              [manager.name, "refund", orderId, reason, now()],
            );
            return { id: refundRequestId, status: resolution };
          },
        );
        if (typeof resolved === "number") {
          return new Response(null, { status: resolved });
        }
        return Response.json(
          { outcome: "refund_resolved", refund_request: resolved },
          { status: 200 },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    if (action !== "refund-deposit") {
      return new Response(null, { status: 422 });
    }
    try {
      await ensureRefundSchema();
    } catch {
      return new Response(null, { status: 503 });
    }
    if (String(form.get("amount") ?? "") !== "") {
      return new Response(null, { status: 422 });
    }

    let pending: PendingRefund | number;
    try {
      pending = await database!.transaction(async (tx): Promise<PendingRefund | number> => {
        const orderRows = await tx.query<{ version: number }>(
          "select version from orders where id = $1 for update",
          [orderId],
        );
        if (orderRows.rows.length === 0) {
          return 404;
        }
        if (Number(orderRows.rows[0].version) !== version) {
          return 409;
        }
        const chargeRows = await tx.query<{
          telegram_charge_id: string;
          payer_telegram_id: number | string;
          amount: number | string;
        }>(
          `select pe.telegram_charge_id, pe.payer_telegram_id,
                  coalesce(sa.amount, ip.amount) as amount
           from payment_events pe
           join orders o on o.id = pe.order_id
           join installment_payments ip on ip.order_id = o.id and ip.kind = 'deposit' and ip.status = 'settled'
           left join settlement_attempts sa on sa.draft_id = o.draft_id
             and sa.subject = 'deposit:' || o.draft_id
             and sa.payer_telegram_id = pe.payer_telegram_id
             and sa.status = 'settled'
           where pe.order_id = $1 and pe.kind = 'successful_payment' and pe.outcome = 'settled'
           order by pe.created_at
           limit 1`,
          [orderId],
        );
        const charge = chargeRows.rows[0];
        if (!charge) {
          return 409;
        }
        const existingAttempt = await tx.query(
          "select 1 from refund_attempts where telegram_charge_id = $1 limit 1",
          [charge.telegram_charge_id],
        );
        if (existingAttempt.rows.length > 0) {
          return 409;
        }
        const requestId = randomUUID();
        const attemptId = randomUUID();
        const payerTelegramId = Number(charge.payer_telegram_id);
        const amount = Number(charge.amount);
        await tx.query(
          "insert into refund_requests (id, order_id, status) values ($1, $2, 'requested')",
          [requestId, orderId],
        );
        await tx.query(
          "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status) values ($1, $2, $3, $4, $5, 'pending')",
          [attemptId, requestId, charge.telegram_charge_id, payerTelegramId, amount],
        );
        await tx.query("update orders set version = version + 1 where id = $1", [orderId]);
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "refund", orderId, reason, now()],
        );
        return {
          requestId,
          attemptId,
          chargeId: charge.telegram_charge_id,
          payerTelegramId,
        };
      });
    } catch {
      return new Response(null, { status: 503 });
    }
    if (typeof pending === "number") {
      return new Response(null, { status: pending });
    }

    return attemptRefund(pending);
  };

  const handlePaymentReconciliation = async (request: Request): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
        currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session
      ? managers.find((candidate) => candidate.name === session.name)
      : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    if (request.method === "GET") {
      if (!manager.permissions?.includes("commerce")) {
        return new Response(null, { status: 403 });
      }
      try {
        await ensureReconciliationSchema();
        const chargeAttempts = await database!.query<{ id: string }>(
          "select id from settlement_attempts where status = 'active'",
        );
        const mismatchedPayments = await database!.query<{
          evidence: unknown;
        }>(
          "select evidence from payment_events where outcome = 'review_recorded'",
        );
        const mismatchedRefunds = await database!.query<{
          evidence: unknown;
        }>(
          "select evidence from reconciliation_review_items where kind = 'refund_mismatch'",
        );
        const ambiguousRefunds = await database!.query<{
          evidence: unknown;
        }>("select evidence from refund_attempts where status = 'in_review'");
        const reviewItems = [
          ...chargeAttempts.rows.map(() => ({
            kind: "charge_unconfirmed",
            status: "in_review",
            evidence: null,
          })),
          ...mismatchedPayments.rows.map((row) => ({
            kind: "payment_mismatch",
            status: "in_review",
            evidence: row.evidence ?? { recorded: true },
          })),
          ...mismatchedRefunds.rows.map((row) => ({
            kind: "refund_mismatch",
            status: "in_review",
            evidence: row.evidence ?? { recorded: true },
          })),
          ...ambiguousRefunds.rows.map((row) => ({
            kind: "refund_ambiguous",
            status: "in_review",
            evidence: row.evidence ?? { recorded: true },
          })),
        ];
        return Response.json(
          {
            outcome: "reconciliation_review_read",
            review_items: reviewItems,
          },
          { status: 200 },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("commerce")) {
      return new Response(null, { status: 403 });
    }

    if (!botToken) {
      return new Response(null, { status: 503 });
    }
    try {
      await ensureReconciliationSchema();
    } catch {
      return new Response(null, { status: 503 });
    }

    const pageLimit = 100;
    const transactions: unknown[] = [];
    for (let offset = 0; ; offset += pageLimit) {
      try {
        const response = await fetch(
          `https://api.telegram.org/bot${botToken}/getStarTransactions?offset=${offset}&limit=${pageLimit}`,
          { method: "GET" },
        );
        const payload = (await response.json()) as {
          ok?: unknown;
          result?: { transactions?: unknown };
        };
        if (
          !response.ok ||
          payload?.ok !== true ||
          !Array.isArray(payload.result?.transactions)
        ) {
          return Response.json(
            { outcome: "reconciliation_unavailable" },
            { status: 502 },
          );
        }
        const page = payload.result.transactions;
        transactions.push(...page);
        if (page.length < pageLimit) {
          break;
        }
      } catch {
        return Response.json(
          { outcome: "reconciliation_unavailable" },
          { status: 502 },
        );
      }
    }

    const privateHandler = createPrivateDrfHandler({
      workloadCredential: "reconciliation",
      database: database!,
      now,
    });

    for (const transaction of transactions) {
      if (!transaction || typeof transaction !== "object") {
        continue;
      }
      const entry = transaction as {
        id?: unknown;
        amount?: unknown;
        source?: {
          type?: unknown;
          user?: { id?: unknown };
          invoice_payload?: unknown;
        };
        receiver?: {
          type?: unknown;
          user?: { id?: unknown };
        };
      };
      const refundPayerId = entry.receiver?.user?.id;
      if (
        entry.source === undefined &&
        entry.receiver?.type === "user" &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        typeof entry.amount === "number" &&
        Number.isSafeInteger(entry.amount) &&
        entry.amount > 0 &&
        typeof refundPayerId === "number" &&
        Number.isSafeInteger(refundPayerId)
      ) {
        try {
          await ensureRefundSchema();
          await database!.transaction(async (tx) => {
            const matches = await tx.query<{
              id: string;
              refund_request_id: string;
            }>(
              `select ra.id, ra.refund_request_id
               from refund_attempts ra
               join refund_requests rr on rr.id = ra.refund_request_id
               where ra.telegram_charge_id = $1
                 and ra.payer_telegram_id = $2
                 and ra.amount = $3
                 and ra.status = 'in_review'
                 and rr.status = 'in_review'`,
              [entry.id, refundPayerId, entry.amount],
            );
            if (matches.rows.length === 1) {
              const match = matches.rows[0]!;
              const evidence = {
                source: "star_transactions",
                amount: entry.amount,
                matched: true,
              };
              await tx.query(
                "update refund_attempts set status = 'confirmed', evidence = $2::jsonb where id = $1",
                [match.id, JSON.stringify(evidence)],
              );
              await tx.query(
                "update refund_requests set status = 'confirmed' where id = $1",
                [match.refund_request_id],
              );
              return;
            }
            const mismatches = await tx.query<{ amount: number | string }>(
              "select amount from refund_attempts where telegram_charge_id = $1 and payer_telegram_id = $2 and amount <> $3 limit 1",
              [entry.id, refundPayerId, entry.amount],
            );
            if (mismatches.rows.length === 0) {
              return;
            }
            const evidence = {
              source: "star_transactions",
              telegram_charge_id: entry.id,
              amount: entry.amount,
              expected_amount: Number(mismatches.rows[0]!.amount),
              payer_telegram_id: refundPayerId,
            };
            await tx.query(
              "insert into reconciliation_review_items (id, kind, status, evidence) values ($1, 'refund_mismatch', 'in_review', $2::jsonb) on conflict (id) do update set status = 'in_review', evidence = excluded.evidence",
              [`refund_mismatch:${entry.id}`, JSON.stringify(evidence)],
            );
          });
        } catch {
          return Response.json(
            { outcome: "reconciliation_unavailable" },
            { status: 503 },
          );
        }
        continue;
      }
      const payerId = entry.source?.user?.id;
      const payloadToken = entry.source?.invoice_payload;
      if (
        entry.source?.type !== "user" ||
        typeof entry.id !== "string" ||
        entry.id.length === 0 ||
        typeof payerId !== "number" ||
        !Number.isSafeInteger(payerId) ||
        typeof payloadToken !== "string" ||
        payloadToken.length === 0 ||
        typeof entry.amount !== "number" ||
        !Number.isSafeInteger(entry.amount) ||
        entry.amount <= 0
      ) {
        continue;
      }
      try {
        const result = await privateHandler(
          new Request("https://django.internal/private/v1/payments/events", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer reconciliation",
              "Idempotency-Key": "0:successful_payment",
            },
            body: JSON.stringify({
              update_id: 0,
              action: "ingest-payment-event",
              reconciliation: true,
              kind: "successful_payment",
              actor: { telegram_id: payerId },
              chat: { id: payerId, type: "private" },
              payment: {
                currency: "XTR",
                total_amount: entry.amount,
                invoice_payload: payloadToken,
                telegram_payment_charge_id: entry.id,
                provider_payment_charge_id: "",
              },
            }),
          }),
        );
        if (!result.ok) {
          return Response.json(
            { outcome: "reconciliation_unavailable" },
            { status: 503 },
          );
        }
      } catch {
        return Response.json(
          { outcome: "reconciliation_unavailable" },
          { status: 503 },
        );
      }
    }

    return Response.json(
      { outcome: "reconciliation_completed" },
      { status: 200 },
    );
  };

  const handleRefundsRead = async (request: Request): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
        currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session
      ? managers.find((candidate) => candidate.name === session.name)
      : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    if (!manager.permissions?.includes("refund-decisions")) {
      return new Response(null, { status: 403 });
    }

    const orderId = new URL(request.url).searchParams.get("orderId") ?? "";
    if (!orderId) {
      return new Response(null, { status: 422 });
    }

    try {
      await ensureRefundSchema();
      const orderRows = await database!.query<{ id: string; status: string }>(
        "select id, status from orders where id = $1",
        [orderId],
      );
      if (orderRows.rows.length === 0) {
        return new Response(null, { status: 404 });
      }
      const requestRows = await database!.query<{
        id: string;
        status: string;
      }>(
        "select id, status from refund_requests where order_id = $1 order by created_at, id",
        [orderId],
      );
      const refundRequests = [];
      for (const row of requestRows.rows) {
        const attemptRows = await database!.query<{
          id: string;
          status: string;
          evidence: unknown;
        }>(
          "select id, status, evidence from refund_attempts where refund_request_id = $1 order by created_at, id",
          [row.id],
        );
        refundRequests.push({
          id: row.id,
          status: row.status,
          attempts: attemptRows.rows,
        });
      }
      return Response.json({
        outcome: "refunds_read",
        order: orderRows.rows[0],
        refund_requests: refundRequests,
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleReadyOrder = async (request: Request, orderId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const rawVersion = String(form.get("version") ?? "");
    const expectedVersion = /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : Number.NaN;
    const rawDeliverableVersion = String(form.get("deliverable_version") ?? "");
    const deliverableVersion = /^[1-9]\d*$/.test(rawDeliverableVersion)
      ? Number(rawDeliverableVersion)
      : Number.NaN;
    if (!Number.isSafeInteger(expectedVersion) || !Number.isSafeInteger(deliverableVersion)) {
      return new Response(null, { status: 422 });
    }

    try {
      await ensureOrderAccessSchema();
      const result = await database!.transaction(async (tx) => {
        const orderRows = await tx.query<{
          status: string;
          version: number | string;
          customer_id: string;
        }>(
          "select status, version, customer_id from orders where id = $1 for update",
          [orderId],
        );
        const order = orderRows.rows[0];
        if (!order) {
          return 404;
        }
        if (order.status !== "in_progress" || Number(order.version) !== expectedVersion) {
          return 409;
        }
        const deliverableRows = await tx.query<{ package_name: string }>(
          "select package_name from deliverables where order_id = $1 and version = $2",
          [orderId, deliverableVersion],
        );
        const deliverable = deliverableRows.rows[0];
        if (!deliverable) {
          return 422;
        }
        const notice =
          deliverable.package_name === "paper.zip"
            ? "مقاله شما آماده است!"
            : deliverable.package_name === "thesis.zip"
              ? "پایان‌نامه شما آماده است!"
              : deliverable.package_name === "proposal.zip"
                ? "پروپوزال شما آماده است!"
                : null;
        if (!notice) {
          return 422;
        }
        const updated = await tx.query(
          "update orders set status = 'awaiting_final_payment', selected_deliverable_version = $3, version = version + 1 where id = $1 and status = 'in_progress' and version = $2 returning id",
          [orderId, expectedVersion, deliverableVersion],
        );
        if (updated.rows.length === 0) {
          return 409;
        }
        await tx.query(
          "insert into work_items (id, kind, customer_id, order_id) values ($1, 'readiness_notice', $2, $3)",
          [randomUUID(), order.customer_id, orderId],
        );
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "fulfilment", orderId, `order_ready:${deliverable.package_name}:v${deliverableVersion}`, now()],
        );
        return 200;
      });
      if (result !== 200) {
        return new Response(null, { status: result });
      }
      return Response.json(
        { outcome: "order_ready", deliverable_version: deliverableVersion },
        { status: 200 },
      );
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleRegisterDeliverable = async (request: Request, orderId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }
    if (!database) {
      return new Response(null, { status: 503 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const rawVersion = String(form.get("version") ?? "");
    const expectedVersion = /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : Number.NaN;
    const fileValue = form.get("file");
    if (!Number.isSafeInteger(expectedVersion) || !fileValue || typeof fileValue === "string") {
      return new Response(null, { status: 422 });
    }
    const fileName = typeof (fileValue as File).name === "string" ? (fileValue as File).name : "";
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await (fileValue as Blob).arrayBuffer());
    } catch {
      return new Response(null, { status: 422 });
    }

    try {
      await ensureOrderAccessSchema();
      const orderRows = await database.query<{
        service: string;
        status: string;
        version: number | string;
      }>("select service, status, version from orders where id = $1", [orderId]);
      const order = orderRows.rows[0];
      if (!order) {
        return new Response(null, { status: 404 });
      }
      const packageName = validateDeliverablePackage(order.service, fileName, bytes);
      if (!packageName) {
        return new Response(null, { status: 422 });
      }
      if (order.status !== "in_progress" || Number(order.version) !== expectedVersion) {
        return new Response(null, { status: 409 });
      }
      if (!botToken || typeof archiveChatId !== "number") {
        return new Response(null, { status: 503 });
      }

      const checksum = createHash("sha256").update(bytes).digest("hex");
      const uploadForm = new FormData();
      uploadForm.append("chat_id", String(archiveChatId));
      uploadForm.append(
        "document",
        new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
        packageName,
      );
      let uploadResponse: Response;
      try {
        uploadResponse = await fetch(
          `https://api.telegram.org/bot${botToken}/sendDocument`,
          { method: "POST", body: uploadForm },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
      let uploadResult: {
        ok?: boolean;
        result?: {
          message_id?: unknown;
          chat?: { id?: unknown };
          document?: { file_id?: unknown };
        };
      } | null = null;
      try {
        const parsed = (await uploadResponse.json()) as {
          ok?: boolean;
          result?: {
            message_id?: unknown;
            chat?: { id?: unknown };
            document?: { file_id?: unknown };
          };
        };
        uploadResult = parsed;
      } catch {
        uploadResult = null;
      }
      const messageId = Number(uploadResult?.result?.message_id);
      const chatId = Number(uploadResult?.result?.chat?.id);
      const fileId = uploadResult?.result?.document?.file_id;
      if (
        !uploadResponse.ok ||
        uploadResult?.ok !== true ||
        !Number.isSafeInteger(messageId) ||
        chatId !== archiveChatId ||
        typeof fileId !== "string" ||
        fileId.length === 0
      ) {
        return new Response(null, { status: 503 });
      }

      const registered = await database.transaction(async (tx) => {
        const locked = await tx.query<{ status: string; version: number | string }>(
          "select status, version from orders where id = $1 for update",
          [orderId],
        );
        const current = locked.rows[0];
        if (!current) {
          return 404;
        }
        if (current.status !== "in_progress" || Number(current.version) !== expectedVersion) {
          return 409;
        }
        const versionRows = await tx.query<{ next_version: number | string }>(
          "select coalesce(max(version), 0) + 1 as next_version from deliverables where order_id = $1",
          [orderId],
        );
        const version = Number(versionRows.rows[0]?.next_version ?? 1);
        await tx.query(
          "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
          [randomUUID(), orderId, version, packageName, checksum, chatId, messageId, fileId, now()],
        );
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "fulfilment", orderId, `deliverable_registered:${packageName}:v${version}`, now()],
        );
        return { version };
      });
      if (typeof registered === "number") {
        return new Response(null, { status: registered });
      }
      return Response.json(
        {
          outcome: "deliverable_registered",
          deliverable: {
            version: registered.version,
            package_name: packageName,
            checksum_sha256: checksum,
            archive: {
              chat_id: chatId,
              message_id: messageId,
              file_id: fileId,
            },
          },
        },
        { status: 201 },
      );
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleDeliveryRecovery = async (request: Request, orderId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }
    if (!database) {
      return new Response(null, { status: 503 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const action = String(form.get("action") ?? "");
    const rawVersion = String(form.get("version") ?? "");
    const expectedVersion = /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : Number.NaN;
    const reason = String(form.get("reason") ?? "").trim();
    const totp = String(form.get("totp") ?? "");
    if (
      !["retry", "repair-archive", "resolve-ambiguous"].includes(action) ||
      !Number.isSafeInteger(expectedVersion) ||
      reason.length === 0
    ) {
      return new Response(null, { status: 422 });
    }
    if (!safeEqual(totp, generateTotp(manager.totpSecret, currentTime))) {
      return new Response(null, { status: 403 });
    }

    try {
      await ensureOrderAccessSchema();
      if (action === "repair-archive") {
        const fileValue = form.get("file");
        if (!fileValue || typeof fileValue === "string") {
          return new Response(null, { status: 422 });
        }
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await (fileValue as Blob).arrayBuffer());
        } catch {
          return new Response(null, { status: 422 });
        }
        const targetRows = await database.query<{
          status: string;
          version: number | string;
          selected_deliverable_version: number | string | null;
          package_name: string | null;
          checksum_sha256: string | null;
        }>(
          "select o.status, o.version, o.selected_deliverable_version, d.package_name, d.checksum_sha256 from orders o left join deliverables d on d.order_id = o.id and d.version = o.selected_deliverable_version where o.id = $1",
          [orderId],
        );
        const target = targetRows.rows[0];
        if (!target) {
          return new Response(null, { status: 404 });
        }
        if (Number(target.version) !== expectedVersion) {
          return new Response(null, { status: 409 });
        }
        if (
          target.selected_deliverable_version == null ||
          !target.package_name ||
          !target.checksum_sha256
        ) {
          return new Response(null, { status: 422 });
        }
        const checksum = createHash("sha256").update(bytes).digest("hex");
        if (checksum !== target.checksum_sha256) {
          return new Response(null, { status: 422 });
        }
        if (!botToken || typeof archiveChatId !== "number") {
          return new Response(null, { status: 503 });
        }
        const uploadForm = new FormData();
        uploadForm.append("chat_id", String(archiveChatId));
        uploadForm.append(
          "document",
          new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
          target.package_name,
        );
        let uploadResponse: Response;
        try {
          uploadResponse = await fetch(
            `https://api.telegram.org/bot${botToken}/sendDocument`,
            { method: "POST", body: uploadForm },
          );
        } catch {
          return new Response(null, { status: 503 });
        }
        let uploadResult: {
          ok?: boolean;
          result?: {
            message_id?: unknown;
            chat?: { id?: unknown };
            document?: { file_id?: unknown };
          };
        } | null = null;
        try {
          uploadResult = (await uploadResponse.json()) as typeof uploadResult;
        } catch {
          uploadResult = null;
        }
        const messageId = Number(uploadResult?.result?.message_id);
        const chatId = Number(uploadResult?.result?.chat?.id);
        const fileId = uploadResult?.result?.document?.file_id;
        if (
          !uploadResponse.ok ||
          uploadResult?.ok !== true ||
          !Number.isSafeInteger(messageId) ||
          chatId !== archiveChatId ||
          typeof fileId !== "string" ||
          fileId.length === 0
        ) {
          return new Response(null, { status: 503 });
        }
        const selectedVersion = Number(target.selected_deliverable_version);
        const repaired = await database.transaction(async (tx) => {
          const locked = await tx.query<{ version: number | string }>(
            "select version from orders where id = $1 for update",
            [orderId],
          );
          const current = locked.rows[0];
          if (!current) {
            return 404;
          }
          if (Number(current.version) !== expectedVersion) {
            return 409;
          }
          await tx.query(
            "update deliverables set archive_file_id = $3, archive_message_id = $4, archive_chat_id = $5 where order_id = $1 and version = $2",
            [orderId, selectedVersion, fileId, messageId, chatId],
          );
          await tx.query(
            "update orders set version = version + 1 where id = $1 and version = $2",
            [orderId, expectedVersion],
          );
          await tx.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [manager.name, "fulfilment", orderId, `deliverable_repaired:${target.package_name}:v${selectedVersion}:${reason}`, now()],
          );
          return 200;
        });
        if (repaired !== 200) {
          return new Response(null, { status: repaired });
        }
        return Response.json({ outcome: "deliverable_repaired" }, { status: 200 });
      }

      if (action === "retry") {
        const scheduled = await database.transaction(async (tx) => {
          const orderRows = await tx.query<{
            status: string;
            version: number | string;
            customer_id: string;
            selected_deliverable_version: number | string | null;
          }>(
            "select status, version, customer_id, selected_deliverable_version from orders where id = $1 for update",
            [orderId],
          );
          const order = orderRows.rows[0];
          if (!order) {
            return { status: 404, workId: "" };
          }
          if (Number(order.version) !== expectedVersion) {
            return { status: 409, workId: "" };
          }
          const revisionRows = await tx.query<{
            id: string;
            archive_file_id: string | null;
          }>(
            "select rr.id, d.archive_file_id from revision_requests rr join deliverables d on d.order_id = rr.order_id and d.revision_request_id = rr.id where rr.order_id = $1 and rr.status = 'confirmed' order by d.version desc limit 1",
            [orderId],
          );
          const revision = revisionRows.rows[0];
          if (revision) {
            if (!revision.archive_file_id) {
              return { status: 409, workId: "" };
            }
          } else {
            if (order.status !== "awaiting_delivery" || order.selected_deliverable_version == null) {
              return { status: 409, workId: "" };
            }
            const installmentRows = await tx.query<{ kind: string; status: string }>(
              "select kind, status from installment_payments where order_id = $1",
              [orderId],
            );
            const settledKinds = new Set(
              installmentRows.rows.filter((row) => row.status === "settled").map((row) => row.kind),
            );
            if (!settledKinds.has("deposit") || !settledKinds.has("final_payment")) {
              return { status: 409, workId: "" };
            }
            const deliverableRows = await tx.query<{ id: string }>(
              "select id from deliverables where order_id = $1 and version = $2 and coalesce(archive_file_id, '') <> ''",
              [orderId, order.selected_deliverable_version],
            );
            if (deliverableRows.rows.length === 0) {
              return { status: 409, workId: "" };
            }
          }
          const associationRows = await tx.query<{ telegram_id: number | string }>(
            "select telegram_id from customer_associations where customer_id = $1 and active = true limit 1",
            [order.customer_id],
          );
          const destination = Number(associationRows.rows[0]?.telegram_id);
          if (!Number.isSafeInteger(destination)) {
            return { status: 409, workId: "" };
          }
          const blockingRows = await tx.query<{ id: string }>(
            "select id from work_items where order_id = $1 and kind in ('delivery', 'revision_delivery') and status in ('pending', 'in_progress', 'review') limit 1",
            [orderId],
          );
          if (blockingRows.rows.length > 0) {
            return { status: 409, workId: "" };
          }
          const workId = randomUUID();
          if (revision) {
            await tx.query(
              "insert into work_items (id, kind, customer_id, order_id, revision_request_id) values ($1, 'revision_delivery', $2, $3, $4)",
              [workId, order.customer_id, orderId, revision.id],
            );
          } else {
            await tx.query(
              "insert into work_items (id, kind, customer_id, order_id) values ($1, 'delivery', $2, $3)",
              [workId, order.customer_id, orderId],
            );
          }
          await tx.query(
            "update orders set version = version + 1 where id = $1 and version = $2",
            [orderId, expectedVersion],
          );
          await tx.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [manager.name, "fulfilment", orderId, `delivery_retry_scheduled:${reason}`, now()],
          );
          return { status: 200, workId };
        });
        if (scheduled.status !== 200) {
          return new Response(null, { status: scheduled.status });
        }
        return Response.json(
          { outcome: "delivery_retry_scheduled", work_id: scheduled.workId },
          { status: 200 },
        );
      }

      const resolution = String(form.get("resolution") ?? "");
      if (resolution !== "not_delivered" && resolution !== "delivered") {
        return new Response(null, { status: 422 });
      }
      let deliveredEvidence: Record<string, any> | null = null;
      if (resolution === "delivered") {
        try {
          const parsed = JSON.parse(String(form.get("telegram_evidence") ?? ""));
          const messageId = Number(parsed?.message_id);
          const chatId = Number(parsed?.chat?.id);
          const fileId = parsed?.document?.file_id;
          if (
            !parsed ||
            typeof parsed !== "object" ||
            !Number.isSafeInteger(messageId) ||
            !Number.isSafeInteger(chatId) ||
            parsed.chat?.type !== "private" ||
            typeof fileId !== "string" ||
            fileId.length === 0
          ) {
            return new Response(null, { status: 422 });
          }
          deliveredEvidence = parsed;
        } catch {
          return new Response(null, { status: 422 });
        }
      }
      const resolved = await database.transaction(async (tx) => {
        const orderRows = await tx.query<{ version: number | string; status: string }>(
          "select version, status from orders where id = $1 for update",
          [orderId],
        );
        const order = orderRows.rows[0];
        if (!order) {
          return 404;
        }
        if (Number(order.version) !== expectedVersion) {
          return 409;
        }
        const ambiguousWork = await tx.query<{
          id: string;
          kind: string;
          revision_request_id: string | null;
        }>(
          "select id, kind, revision_request_id from work_items where order_id = $1 and kind in ('delivery', 'revision_delivery') and status in ('review', 'in_progress')",
          [orderId],
        );
        if (ambiguousWork.rows.length === 0) {
          if (deliveredEvidence) {
            const duplicateRows = await tx.query<{ id: string }>(
              "select da.id from delivery_attempts da join work_items wi on wi.id = da.work_id where wi.order_id = $1 and da.status = 'succeeded' and da.destination_chat_id = $2 and da.archive_file_id = $3 and da.telegram_message_id = $4 limit 1",
              [
                orderId,
                Number(deliveredEvidence.chat.id),
                deliveredEvidence.document.file_id,
                Number(deliveredEvidence.message_id),
              ],
            );
            if (duplicateRows.rows.length > 0) {
              return 200;
            }
          }
          return 409;
        }
        const revisionWork = ambiguousWork.rows.find(
          (row) => row.kind === "revision_delivery",
        );
        if (deliveredEvidence) {
          if (!revisionWork && order.status !== "awaiting_delivery") {
            return 409;
          }
          const attemptRows = await tx.query<{
            id: string;
            destination_chat_id: number | string;
            archive_file_id: string;
          }>(
            "select id, destination_chat_id, archive_file_id from delivery_attempts where status in ('review', 'in_flight') and work_id in (select id from work_items where order_id = $1 and kind in ('delivery', 'revision_delivery') and status in ('review', 'in_progress'))",
            [orderId],
          );
          const attempt = attemptRows.rows[0];
          if (!attempt) {
            return 409;
          }
          if (
            Number(deliveredEvidence.chat.id) !== Number(attempt.destination_chat_id) ||
            deliveredEvidence.document.file_id !== attempt.archive_file_id
          ) {
            return 422;
          }
          await tx.query(
            "update delivery_attempts set status = 'succeeded', telegram_message_id = $2, evidence = $3::jsonb where status in ('review', 'in_flight') and work_id in (select id from work_items where order_id = $1 and kind in ('delivery', 'revision_delivery') and status in ('review', 'in_progress'))",
            [orderId, Number(deliveredEvidence.message_id), JSON.stringify(deliveredEvidence)],
          );
          await tx.query(
            "update work_items set status = 'completed' where order_id = $1 and kind in ('delivery', 'revision_delivery') and status in ('review', 'in_progress')",
            [orderId],
          );
          if (revisionWork) {
            if (!revisionWork.revision_request_id) {
              return 409;
            }
            const updatedRevision = await tx.query<{ id: string }>(
              "update revision_requests set status = 'delivered', delivered_at = coalesce(delivered_at, $3) where id = $1 and order_id = $2 and status = 'confirmed' returning id",
              [revisionWork.revision_request_id, orderId, now()],
            );
            if (updatedRevision.rows.length === 0) {
              return 409;
            }
            await tx.query(
              "update orders set version = version + 1 where id = $1 and version = $2",
              [orderId, expectedVersion],
            );
          } else {
            const deliveredAt = now();
            const closesAt = addOneTehranMonth(deliveredAt);
            await tx.query(
              "update orders set status = 'delivered', version = version + 1, first_delivered_at = coalesce(first_delivered_at, $2), free_revision_closes_at = coalesce(free_revision_closes_at, $3) where id = $1 and version = $4",
              [orderId, deliveredAt, closesAt, expectedVersion],
            );
            await grantReferralReward(tx, orderId, deliveredAt);
          }
        } else {
          await tx.query(
            "update delivery_attempts set status = 'failed' where status in ('review', 'in_flight') and work_id in (select id from work_items where order_id = $1 and kind in ('delivery', 'revision_delivery') and status in ('review', 'in_progress'))",
            [orderId],
          );
          await tx.query(
            "update work_items set status = 'failed' where order_id = $1 and kind in ('delivery', 'revision_delivery') and status in ('review', 'in_progress')",
            [orderId],
          );
          await tx.query(
            "update orders set version = version + 1 where id = $1 and version = $2",
            [orderId, expectedVersion],
          );
        }
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "fulfilment", orderId, `ambiguous_delivery_resolved:${resolution}:${reason}`, now()],
        );
        return 200;
      });
      if (resolved !== 200) {
        return new Response(null, { status: resolved });
      }
      return Response.json({ outcome: "ambiguous_delivery_resolved" }, { status: 200 });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleCancellation = async (request: Request, orderId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("refund-decisions")) {
      return new Response(null, { status: 403 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const totp = String(form.get("totp") ?? "");
    if (!totp || !safeEqual(totp, generateTotp(manager.totpSecret, currentTime))) {
      return new Response(null, { status: 403 });
    }
    const rawVersion = String(form.get("version") ?? "");
    const expectedVersion = /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : Number.NaN;
    const supportRequest = String(form.get("support_request") ?? "").trim();
    const decision = String(form.get("decision") ?? "").trim();
    const reason = String(form.get("reason") ?? "").trim();
    if (
      !Number.isSafeInteger(expectedVersion) ||
      !supportRequest ||
      (decision !== "declined" && decision !== "approved") ||
      !reason
    ) {
      return new Response(null, { status: 422 });
    }

    if (decision === "declined") {
      try {
        await ensureOrderAccessSchema();
        const recorded = await database!.transaction(async (tx) => {
          const orderRows = await tx.query<{ status: string; version: number | string }>(
            "select status, version from orders where id = $1 for update",
            [orderId],
          );
          const order = orderRows.rows[0];
          if (!order) {
            return 404;
          }
          if (Number(order.version) !== expectedVersion) {
            return 409;
          }
          if (
            order.status === "delivered" ||
            order.status === "cancelled" ||
            order.status === "rejected"
          ) {
            return 409;
          }
          const decidedAt = now();
          await tx.query(
            "update orders set version = version + 1, cancellation_support_request = $2, cancellation_decision = $3, cancellation_reason = $4, cancellation_decided_at = $5 where id = $1",
            [orderId, supportRequest, decision, reason, decidedAt],
          );
          await tx.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [manager.name, "refund", orderId, `customer_cancellation_declined: ${reason}`, decidedAt],
          );
          return {
            order: {
              id: orderId,
              status: order.status,
              version: Number(order.version) + 1,
            },
            cancellation: {
              support_request: supportRequest,
              decision,
              reason,
              decided_at: decidedAt.toISOString(),
            },
          };
        });
        if (typeof recorded === "number") {
          return new Response(null, { status: recorded });
        }
        return Response.json(
          {
            outcome: "customer_cancellation_declined",
            order: recorded.order,
            cancellation: recorded.cancellation,
          },
          { status: 200 },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    const selectedChargeIds = [
      ...new Set(
        form
          .getAll("refund_xtr_charge_id")
          .map((value) => String(value).trim())
          .filter((value) => value.length > 0),
      ),
    ];
    const rawWalletRefund = String(form.get("refund_wallet_amount") ?? "").trim();
    const walletRefundAmount =
      rawWalletRefund === ""
        ? 0
        : /^\d+$/.test(rawWalletRefund)
          ? Number(rawWalletRefund)
          : Number.NaN;
    if (!Number.isSafeInteger(walletRefundAmount) || walletRefundAmount < 0) {
      return new Response(null, { status: 422 });
    }

    type PendingCancellationRefund = {
      requestId: string;
      attemptId: string;
      chargeId: string;
      payerTelegramId: number;
    };

    let pending: { order: Record<string, unknown>; cancellation: Record<string, unknown>; refunds: PendingCancellationRefund[] } | number;
    try {
      await ensureOrderAccessSchema();
      if (selectedChargeIds.length > 0 || walletRefundAmount > 0) {
        await ensureRefundSchema();
      }
      pending = await database!.transaction(async (tx) => {
        const orderRows = await tx.query<{
          status: string;
          version: number | string;
          customer_id: string;
          draft_id: string;
        }>(
          "select status, version, customer_id, draft_id from orders where id = $1 for update",
          [orderId],
        );
        const order = orderRows.rows[0];
        if (!order) {
          return 404;
        }
        if (Number(order.version) !== expectedVersion) {
          return 409;
        }
        if (order.status === "delivered" || order.status === "cancelled" || order.status === "rejected") {
          return 409;
        }
        const blockingDelivery = await tx.query(
          `select 1 from (
             select 1 from work_items
             where order_id = $1 and kind = 'delivery'
               and status in ('in_progress', 'review')
             union all
             select 1 from delivery_attempts da
             join work_items wi on wi.id = da.work_id
             where wi.order_id = $1 and da.status in ('in_flight', 'review')
           ) blocking limit 1`,
          [orderId],
        );
        if (blockingDelivery.rows.length > 0) {
          return 409;
        }

        const paymentRows = selectedChargeIds.length > 0
          ? await tx.query<{
              telegram_charge_id: string;
              payer_telegram_id: number | string;
            }>(
              `select telegram_charge_id, payer_telegram_id
               from payment_events
               where order_id = $1 and kind = 'successful_payment' and outcome = 'settled'
               order by created_at, telegram_charge_id`,
              [orderId],
            )
          : { rows: [] };
        const settledAttemptRows = selectedChargeIds.length > 0
          ? await tx.query<{ amount: number | string }>(
              `select amount
               from settlement_attempts
               where customer_id = $1 and status = 'settled'
                 and (subject = $2 or subject = $3)
               order by created_at, id`,
              [order.customer_id, `deposit:${order.draft_id}`, `final_payment:${orderId}`],
            )
          : { rows: [] };
        const amountByCharge = new Map<string, number>();
        paymentRows.rows.forEach((row, index) => {
          const attempt = settledAttemptRows.rows[index];
          if (attempt) {
            amountByCharge.set(row.telegram_charge_id, Number(attempt.amount));
          }
        });
        const selectedSet = new Set(selectedChargeIds);
        const chargeRows = {
          rows: paymentRows.rows
            .filter(
              (row) =>
                selectedSet.has(row.telegram_charge_id) &&
                amountByCharge.has(row.telegram_charge_id),
            )
            .map((row) => ({
              telegram_charge_id: row.telegram_charge_id,
              payer_telegram_id: row.payer_telegram_id,
              amount: amountByCharge.get(row.telegram_charge_id) as number,
            })),
        };
        if (chargeRows.rows.length !== selectedChargeIds.length) {
          return 422;
        }
        for (const charge of chargeRows.rows) {
          const existingAttempt = await tx.query(
            "select 1 from refund_attempts where telegram_charge_id = $1 limit 1",
            [charge.telegram_charge_id],
          );
          if (existingAttempt.rows.length > 0) {
            return 409;
          }
        }

        const walletAllocationPlan: Array<{
          spendId: string;
          source: string;
          amount: number;
        }> = [];
        if (walletRefundAmount > 0) {
          const spends = await tx.query<{
            id: string;
            grant_id: string;
            source: string;
            amount: number | string;
          }>(
            `select ws.id, ws.grant_id, wg.source, ws.amount
             from wallet_spends ws
             join wallet_grants wg on wg.id = ws.grant_id
             where ws.order_id = $1 and ws.customer_id = $2
             order by case when wg.source in ('gift_code', 'referral_reward') then 0 else 1 end desc, wg.created_at desc, wg.id desc
             for update of ws`,
            [orderId, order.customer_id],
          );
          const refundedRows = await tx.query<{
            spend_id: string;
            amount: number | string;
          }>(
            "select spend_id, coalesce(sum(amount), 0) as amount from wallet_refund_allocations where order_id = $1 group by spend_id",
            [orderId],
          );
          const refundedBySpend = new Map(
            refundedRows.rows.map((row) => [row.spend_id, Number(row.amount)]),
          );
          const remaining = spends.rows.map((row) => ({
            ...row,
            remaining: Number(row.amount) - (refundedBySpend.get(row.id) ?? 0),
          }));
          const totalRemaining = remaining.reduce(
            (sum, row) => sum + Math.max(0, row.remaining),
            0,
          );
          if (walletRefundAmount > totalRemaining) {
            return 409;
          }
          let need = walletRefundAmount;
          for (const row of remaining) {
            if (need <= 0) {
              break;
            }
            const take = Math.min(Math.max(0, row.remaining), need);
            if (take <= 0) {
              continue;
            }
            walletAllocationPlan.push({
              spendId: row.id,
              source: row.source,
              amount: take,
            });
            need -= take;
          }
        }

        const activeAttempts = await tx.query<{ id: string }>(
          "select id from settlement_attempts where customer_id = $1 and status = 'active' and (subject = $2 or draft_id = $3) for update",
          [order.customer_id, `final_payment:${orderId}`, order.draft_id],
        );
        const activeAttemptIds = activeAttempts.rows.map((row) => row.id);
        if (activeAttemptIds.length > 0) {
          await tx.query(
            "update settlement_attempts set status = 'invalidated' where id = any($1::text[])",
            [activeAttemptIds],
          );
          await tx.query(
            "update wallet_holds set status = 'released' where customer_id = $1 and status = 'active' and attempt_id = any($2::text[])",
            [order.customer_id, activeAttemptIds],
          );
        }
        await tx.query(
          "update work_items set status = 'failed' where order_id = $1 and status = 'pending'",
          [orderId],
        );

        const decidedAt = now();
        await tx.query(
          "update orders set status = 'cancelled', version = version + 1, cancellation_support_request = $2, cancellation_decision = $3, cancellation_reason = $4, cancellation_decided_at = $5 where id = $1",
          [orderId, supportRequest, decision, reason, decidedAt],
        );

        const refunds: PendingCancellationRefund[] = [];
        for (const charge of chargeRows.rows) {
          const requestId = randomUUID();
          const attemptId = randomUUID();
          await tx.query(
            "insert into refund_requests (id, order_id, status) values ($1, $2, 'requested')",
            [requestId, orderId],
          );
          await tx.query(
            "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status) values ($1, $2, $3, $4, $5, 'pending')",
            [
              attemptId,
              requestId,
              charge.telegram_charge_id,
              Number(charge.payer_telegram_id),
              Number(charge.amount),
            ],
          );
          refunds.push({
            requestId,
            attemptId,
            chargeId: charge.telegram_charge_id,
            payerTelegramId: Number(charge.payer_telegram_id),
          });
        }
        if (walletAllocationPlan.length > 0) {
          const walletRequestId = randomUUID();
          await tx.query(
            "insert into refund_requests (id, order_id, status) values ($1, $2, 'confirmed')",
            [walletRequestId, orderId],
          );
          for (const allocation of walletAllocationPlan) {
            const grantId = randomUUID();
            await tx.query(
              "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, $3, $4, $5)",
              [grantId, order.customer_id, allocation.source, allocation.amount, decidedAt],
            );
            await tx.query(
              "insert into wallet_refund_allocations (id, refund_request_id, order_id, spend_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
              [
                randomUUID(),
                walletRequestId,
                orderId,
                allocation.spendId,
                grantId,
                allocation.amount,
                decidedAt,
              ],
            );
          }
        }
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [manager.name, "refund", orderId, `customer_cancellation_approved: ${reason}`, decidedAt],
        );
        return {
          order: {
            id: orderId,
            status: "cancelled",
            version: Number(order.version) + 1,
          },
          cancellation: {
            support_request: supportRequest,
            decision,
            reason,
            decided_at: decidedAt.toISOString(),
          },
          refunds,
        };
      });
    } catch {
      return new Response(null, { status: 503 });
    }
    if (typeof pending === "number") {
      return new Response(null, { status: pending });
    }

    for (const refund of pending.refunds) {
      if (!botToken) {
        return new Response(null, { status: 422 });
      }
      let telegramResult: unknown;
      let confirmed = false;
      try {
        const response = await fetch(
          `https://api.telegram.org/bot${botToken}/refundStarPayment`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              user_id: refund.payerTelegramId,
              telegram_payment_charge_id: refund.chargeId,
            }),
          },
        );
        telegramResult = await response.json();
        confirmed = response.ok && (telegramResult as { ok?: unknown })?.ok === true;
      } catch (error) {
        const evidence = {
          error: error instanceof Error ? error.message : String(error),
          ambiguous: true,
        };
        try {
          await database!.transaction(async (tx) => {
            await tx.query("update refund_requests set status = 'in_review' where id = $1", [refund.requestId]);
            await tx.query(
              "update refund_attempts set status = 'in_review', evidence = $2::jsonb where id = $1",
              [refund.attemptId, JSON.stringify(evidence)],
            );
          });
        } catch {
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 503 });
      }
      if (!confirmed) {
        try {
          await database!.transaction(async (tx) => {
            await tx.query("update refund_requests set status = 'failed' where id = $1", [refund.requestId]);
            await tx.query(
              "update refund_attempts set status = 'failed', evidence = $2::jsonb where id = $1",
              [refund.attemptId, JSON.stringify(telegramResult ?? null)],
            );
          });
        } catch {
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 502 });
      }
      try {
        await database!.transaction(async (tx) => {
          await tx.query("update refund_requests set status = 'confirmed' where id = $1", [refund.requestId]);
          await tx.query(
            "update refund_attempts set status = 'confirmed', evidence = $2::jsonb where id = $1",
            [refund.attemptId, JSON.stringify(telegramResult)],
          );
        });
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    return Response.json(
      {
        outcome: "customer_cancellation_approved",
        order: pending.order,
        cancellation: pending.cancellation,
      },
      { status: 200 },
    );
  };

  const handleRevisionRelease = async (
    request: Request,
    revisionRequestId: string,
  ): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
        currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session
      ? managers.find((candidate) => candidate.name === session.name)
      : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }
    if (!database) {
      return new Response(null, { status: 503 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const rawVersion = String(form.get("content_version") ?? "");
    const contentVersion = /^[1-9]\d*$/.test(rawVersion)
      ? Number(rawVersion)
      : Number.NaN;
    const fileValue = form.get("file");
    if (
      !Number.isSafeInteger(contentVersion) ||
      !fileValue ||
      typeof fileValue === "string"
    ) {
      return new Response(null, { status: 422 });
    }
    const fileName =
      typeof (fileValue as File).name === "string"
        ? (fileValue as File).name
        : "";
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await (fileValue as Blob).arrayBuffer());
    } catch {
      return new Response(null, { status: 422 });
    }

    try {
      await ensureOrderAccessSchema();
      const revisionRows = await database.query<{
        id: string;
        order_id: string;
        status: string;
        content_version: number | string;
        service: string;
        customer_id: string;
      }>(
        "select rr.id, rr.order_id, rr.status, rr.content_version, o.service, o.customer_id from revision_requests rr join orders o on o.id = rr.order_id where rr.id = $1",
        [revisionRequestId],
      );
      const revision = revisionRows.rows[0];
      if (!revision) {
        return new Response(null, { status: 404 });
      }
      const packageName = validateDeliverablePackage(
        revision.service,
        fileName,
        bytes,
      );
      if (!packageName) {
        return new Response(null, { status: 422 });
      }
      if (
        revision.status !== "confirmed" ||
        Number(revision.content_version) !== contentVersion
      ) {
        return new Response(null, { status: 409 });
      }
      const destinationRows = await database.query(
        "select 1 from customer_associations where customer_id = $1 and active = true limit 1",
        [revision.customer_id],
      );
      if (destinationRows.rows.length === 0) {
        return new Response(null, { status: 409 });
      }
      if (!botToken || typeof archiveChatId !== "number") {
        return new Response(null, { status: 503 });
      }

      const checksum = createHash("sha256").update(bytes).digest("hex");
      const uploadForm = new FormData();
      uploadForm.append("chat_id", String(archiveChatId));
      uploadForm.append(
        "document",
        new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
        packageName,
      );
      let uploadResponse: Response;
      try {
        uploadResponse = await fetch(
          `https://api.telegram.org/bot${botToken}/sendDocument`,
          { method: "POST", body: uploadForm },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
      let uploadResult: {
        ok?: boolean;
        result?: {
          message_id?: unknown;
          chat?: { id?: unknown };
          document?: { file_id?: unknown };
        };
      } | null = null;
      try {
        uploadResult = (await uploadResponse.json()) as typeof uploadResult;
      } catch {
        uploadResult = null;
      }
      const messageId = Number(uploadResult?.result?.message_id);
      const chatId = Number(uploadResult?.result?.chat?.id);
      const fileId = uploadResult?.result?.document?.file_id;
      if (
        !uploadResponse.ok ||
        uploadResult?.ok !== true ||
        !Number.isSafeInteger(messageId) ||
        chatId !== archiveChatId ||
        typeof fileId !== "string" ||
        fileId.length === 0
      ) {
        return new Response(null, { status: 503 });
      }

      const registered = await database.transaction(async (tx) => {
        const lockedRows = await tx.query<{
          id: string;
          order_id: string;
          status: string;
          content_version: number | string;
          service: string;
          customer_id: string;
        }>(
          "select rr.id, rr.order_id, rr.status, rr.content_version, o.service, o.customer_id from revision_requests rr join orders o on o.id = rr.order_id where rr.id = $1 for update of rr",
          [revisionRequestId],
        );
        const current = lockedRows.rows[0];
        if (!current) {
          return { status: 404 };
        }
        if (
          current.status !== "confirmed" ||
          Number(current.content_version) !== contentVersion
        ) {
          return { status: 409 };
        }
        const destinationRows = await tx.query(
          "select 1 from customer_associations where customer_id = $1 and active = true limit 1",
          [current.customer_id],
        );
        if (destinationRows.rows.length === 0) {
          return { status: 409 };
        }
        const versionRows = await tx.query<{ next_version: number | string }>(
          "select coalesce(max(version), 0) + 1 as next_version from deliverables where order_id = $1",
          [current.order_id],
        );
        const version = Number(versionRows.rows[0]?.next_version ?? 1);
        await tx.query(
          "insert into deliverables (id, order_id, version, package_name, checksum_sha256, archive_chat_id, archive_message_id, archive_file_id, created_at, revision_request_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
          [
            randomUUID(),
            current.order_id,
            version,
            packageName,
            checksum,
            chatId,
            messageId,
            fileId,
            now(),
            revisionRequestId,
          ],
        );
        const workId = randomUUID();
        await tx.query(
          "insert into work_items (id, kind, customer_id, order_id, revision_request_id) values ($1, 'revision_delivery', $2, $3, $4)",
          [workId, current.customer_id, current.order_id, revisionRequestId],
        );
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [
            manager.name,
            "fulfilment",
            `revision_release:${revisionRequestId}`,
            `revision_deliverable_released:${packageName}:v${version}`,
            now(),
          ],
        );
        return { status: 200, workId };
      });
      if (registered.status !== 200) {
        return new Response(null, { status: registered.status });
      }
      return Response.json(
        {
          outcome: "revision_deliverable_released",
          work_id: registered.workId,
        },
        { status: 200 },
      );
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleRevisionRequestAction = async (
    request: Request,
    revisionRequestId: string,
    action: "review" | "confirm" | "decline",
  ): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
        currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session
      ? managers.find((candidate) => candidate.name === session.name)
      : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    const csrfCookie = readCookie(request, "manager_csrf");
    const csrfHeader = request.headers.get("x-csrf-token");
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      return new Response(null, { status: 403 });
    }

    if (!manager.permissions?.includes("fulfilment")) {
      return new Response(null, { status: 403 });
    }
    if (!database) {
      return new Response(null, { status: 503 });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const rawVersion = String(form.get("content_version") ?? "");
    const contentVersion = /^[1-9]\d*$/.test(rawVersion)
      ? Number(rawVersion)
      : Number.NaN;
    if (!Number.isSafeInteger(contentVersion)) {
      return new Response(null, { status: 422 });
    }
    const declineReason = String(form.get("reason") ?? "").trim();
    if (action === "decline" && declineReason.length === 0) {
      return new Response(null, { status: 422 });
    }

    try {
      await ensureOrderAccessSchema();
      if (action === "decline") {
        await ensureRefundSchema();
      }
      const result = await database.transaction(async (tx) => {
        const rows = await tx.query<{
          id: string;
          order_id: string;
          status: string;
          content_version: number | string;
          kind: string;
          reviewed_content_version: number | string | null;
          payment_status: string;
          customer_id: string;
        }>(
          "select rr.id, rr.order_id, rr.status, rr.content_version, rr.kind, rr.reviewed_content_version, rr.payment_status, o.customer_id from revision_requests rr join orders o on o.id = rr.order_id where rr.id = $1 for update of rr",
          [revisionRequestId],
        );
        const revision = rows.rows[0];
        if (!revision) {
          return { status: 404 };
        }
        if (revision.status !== "open") {
          return { status: 409 };
        }
        if (Number(revision.content_version) !== contentVersion) {
          return { status: 409 };
        }
        if (action === "decline") {
          await tx.query(
            "update revision_requests set status = 'declined', reason = $2, confirmed_at = null, due_at = null where id = $1",
            [revisionRequestId, declineReason],
          );
          const attempts = await tx.query<{ id: string }>(
            "select id from settlement_attempts where subject = $1 and status = 'active' for update",
            [`paid_revision:${revisionRequestId}`],
          );
          for (const attempt of attempts.rows) {
            await tx.query(
              "update wallet_holds set status = 'released' where attempt_id = $1 and status = 'active'",
              [attempt.id],
            );
            await tx.query(
              "update settlement_attempts set status = 'invalidated' where id = $1",
              [attempt.id],
            );
          }
          await tx.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [
              manager.name,
              "fulfilment",
              `revision_decline:${revisionRequestId}`,
              `revision_request_declined: ${declineReason}`,
              now(),
            ],
          );
          const refund = await prepareRevisionClosureRefund(tx, {
            orderId: revision.order_id,
            revisionId: revisionRequestId,
            customerId: revision.customer_id,
            now: now(),
          });
          return {
            status: 200,
            outcome: "revision_request_declined",
            ...(refund ? { refund } : {}),
          };
        }
        if (action === "review") {
          await tx.query(
            "update revision_requests set reviewed_content_version = $2 where id = $1",
            [revisionRequestId, contentVersion],
          );
          await tx.query(
            "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
            [
              manager.name,
              "fulfilment",
              `revision_review:${revisionRequestId}`,
              "revision_request_reviewed",
              now(),
            ],
          );
          return { status: 200, outcome: "revision_request_reviewed" };
        }
        if (
          revision.reviewed_content_version == null ||
          Number(revision.reviewed_content_version) !==
            Number(revision.content_version)
        ) {
          return { status: 409, outcome: "review_required" };
        }
        if (revision.kind === "paid" && revision.payment_status !== "settled") {
          return { status: 409, outcome: "payment_required" };
        }
        const confirmedAt = now();
        const dueAt = new Date(confirmedAt.getTime() + 96 * 60 * 60_000);
        await tx.query(
          "update revision_requests set status = 'confirmed', confirmed_at = $2, due_at = $3 where id = $1",
          [revisionRequestId, confirmedAt, dueAt],
        );
        await tx.query(
          "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
          [
            manager.name,
            "fulfilment",
            `revision_confirm:${revisionRequestId}`,
            "revision_request_confirmed",
            confirmedAt,
          ],
        );
        return { status: 200, outcome: "revision_request_confirmed" };
      });
      if (result.status !== 200) {
        return "outcome" in result && result.outcome
          ? Response.json(
              { outcome: result.outcome },
              { status: result.status },
            )
          : new Response(null, { status: result.status });
      }
      if ("refund" in result && result.refund) {
        if (!botToken) {
          return new Response(null, { status: 503 });
        }
        const refundStatus = await completeXtrRefund(
          database!,
          result.refund,
          botToken,
        );
        if (refundStatus !== 200) {
          return new Response(null, { status: refundStatus });
        }
      }
      return Response.json(
        { outcome: "outcome" in result ? result.outcome : undefined },
        { status: 200 },
      );
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleWalletView = async (
    request: Request,
    customerId: string,
  ): Promise<Response> => {
    const auth = authorizeRead(request, "commerce");
    if (auth instanceof Response) return auth;
    if (!database) return new Response(null, { status: 503 });
    try {
      await ensureOrderAccessSchema();
      const customerRows = await database.query(
        "select id from customers where id = $1",
        [customerId],
      );
      if (customerRows.rows.length === 0) {
        return new Response(null, { status: 404 });
      }
      const grantRows = await database.query<{
        id: string;
        source: string;
        amount: number | string;
        created_at: Date | string;
      }>(
        "select id, source, amount, created_at from wallet_grants where customer_id = $1 order by created_at, id",
        [customerId],
      );
      const spendRows = await database.query<{
        id: string;
        order_id: string | null;
        grant_id: string;
        amount: number | string;
        created_at: Date | string;
      }>(
        "select id, order_id, grant_id, amount, created_at from wallet_spends where customer_id = $1 order by created_at, id",
        [customerId],
      );
      const holdRows = await database.query<{
        id: string;
        attempt_id: string;
        grant_id: string;
        amount: number | string;
        status: string;
        created_at: Date | string;
      }>(
        "select id, attempt_id, grant_id, amount, status, created_at from wallet_holds where customer_id = $1 order by created_at, id",
        [customerId],
      );
      const grants = grantRows.rows.map((row) => ({
        id: row.id,
        source: row.source,
        amount: Number(row.amount),
        created_at: new Date(row.created_at).toISOString(),
      }));
      const spends = spendRows.rows.map((row) => ({
        id: row.id,
        order_id: row.order_id,
        grant_id: row.grant_id,
        amount: Number(row.amount),
        created_at: new Date(row.created_at).toISOString(),
      }));
      const holds = holdRows.rows.map((row) => ({
        id: row.id,
        attempt_id: row.attempt_id,
        grant_id: row.grant_id,
        amount: Number(row.amount),
        status: row.status,
        created_at: new Date(row.created_at).toISOString(),
      }));
      const spendableStars =
        grants.reduce((total, grant) => total + grant.amount, 0) -
        spends.reduce((total, spend) => total + spend.amount, 0) -
        holds
          .filter((hold) => hold.status === "active")
          .reduce((total, hold) => total + hold.amount, 0);
      await appendAudit(
        auth.manager.name,
        "commerce",
        `customer_wallet:${customerId}`,
        "wallet_view_read",
      );
      return Response.json({
        outcome: "wallet_view_read",
        wallet: {
          spendable_stars: spendableStars,
          grants,
          spends,
          holds,
        },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleReferralView = async (
    request: Request,
    customerId: string,
  ): Promise<Response> => {
    const auth = authorizeRead(request, "commerce");
    if (auth instanceof Response) return auth;
    if (!database) return new Response(null, { status: 503 });
    try {
      await ensureOrderAccessSchema();
      const customerRows = await database.query(
        "select id from customers where id = $1",
        [customerId],
      );
      if (customerRows.rows.length === 0) {
        return new Response(null, { status: 404 });
      }
      const summaryRows = await database.query<{
        invited_customers: number | string;
        qualifying_purchases: number | string;
        earned_stars: number | string;
      }>(
        "select (select count(*) from referrals where referrer_customer_id = $1) as invited_customers, (select count(*) from referral_rewards where referrer_customer_id = $1) as qualifying_purchases, (select coalesce(sum(amount), 0) from referral_rewards where referrer_customer_id = $1) as earned_stars",
        [customerId],
      );
      const summary = summaryRows.rows[0];
      await appendAudit(
        auth.manager.name,
        "commerce",
        `customer_referrals:${customerId}`,
        "referral_view_read",
      );
      return Response.json({
        outcome: "referral_view_read",
        referrals: {
          invited_customers: Number(summary.invited_customers),
          qualifying_purchases: Number(summary.qualifying_purchases),
          earned_stars: Number(summary.earned_stars),
        },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handlePaymentsView = async (request: Request): Promise<Response> => {
    const auth = authorizeRead(request, "commerce");
    if (auth instanceof Response) return auth;
    if (!database) return new Response(null, { status: 503 });
    const orderId = new URL(request.url).searchParams.get("orderId") ?? "";
    if (!orderId) {
      return new Response(null, { status: 422 });
    }
    try {
      await ensureOrderAccessSchema();
      const orderRows = await database.query<{
        id: string;
        status: string;
        draft_id: string;
      }>("select id, status, draft_id from orders where id = $1", [orderId]);
      const order = orderRows.rows[0];
      if (!order) {
        return new Response(null, { status: 404 });
      }
      const paymentRows = await database.query<{
        kind: string;
        status: string;
        amount: number | string;
      }>(
        "select kind, status, amount from installment_payments where order_id = $1 order by created_at, id",
        [orderId],
      );
      const attemptRows = await database.query<{
        id: string;
        status: string;
        funding: string;
        amount: number | string;
      }>(
        "select id, status, funding, amount from settlement_attempts where draft_id = $1 order by created_at, id",
        [order.draft_id],
      );
      await appendAudit(
        auth.manager.name,
        "commerce",
        `order_payments:${orderId}`,
        "payments_view_read",
      );
      return Response.json({
        outcome: "payments_view_read",
        order: { id: order.id, status: order.status },
        payments: paymentRows.rows.map((payment) => ({
          kind: payment.kind,
          status: payment.status,
          amount: Number(payment.amount),
        })),
        settlement_attempts: attemptRows.rows.map((attempt) => ({
          id: attempt.id,
          status: attempt.status,
          funding: attempt.funding,
          amount: Number(attempt.amount),
        })),
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleDeliveryView = async (
    request: Request,
    orderId: string,
  ): Promise<Response> => {
    const auth = authorizeRead(request, "fulfilment");
    if (auth instanceof Response) return auth;
    if (!database) return new Response(null, { status: 503 });
    try {
      await ensureOrderAccessSchema();
      const orderRows = await database.query<{ id: string; status: string }>(
        "select id, status from orders where id = $1",
        [orderId],
      );
      if (orderRows.rows.length === 0) {
        return new Response(null, { status: 404 });
      }
      const deliverableRows = await database.query<{
        id: string;
        version: number | string;
        package_name: string;
      }>(
        "select id, version, package_name from deliverables where order_id = $1 order by version, id",
        [orderId],
      );
      const attemptRows = await database.query<{
        id: string;
        status: string;
      }>(
        "select da.id, da.status from delivery_attempts da join work_items wi on wi.id = da.work_id where wi.order_id = $1 order by da.created_at, da.id",
        [orderId],
      );
      await appendAudit(
        auth.manager.name,
        "fulfilment",
        `order_delivery:${orderId}`,
        "package_delivery_view_read",
      );
      return Response.json({
        outcome: "package_delivery_view_read",
        order: {
          id: orderRows.rows[0].id,
          status: orderRows.rows[0].status,
        },
        deliverables: deliverableRows.rows.map((row) => ({
          id: row.id,
          version: Number(row.version),
          package_name: row.package_name,
        })),
        delivery_attempts: attemptRows.rows.map((row) => ({
          id: row.id,
          status: row.status,
        })),
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleRevisionView = async (
    request: Request,
    revisionRequestId: string,
  ): Promise<Response> => {
    const auth = authorizeRead(request, "fulfilment");
    if (auth instanceof Response) return auth;
    if (!database) return new Response(null, { status: 503 });
    try {
      await ensureOrderAccessSchema();
      const revisionRows = await database.query<{
        id: string;
        order_id: string;
        status: string;
        content_version: number | string;
        submitted_at: Date | string;
        kind: string;
        fee_stars: number | string;
        payment_status: string;
        confirmed_at: Date | string | null;
        due_at: Date | string | null;
        reason: string | null;
      }>(
        "select id, order_id, status, content_version, submitted_at, kind, fee_stars, payment_status, confirmed_at, due_at, reason from revision_requests where id = $1",
        [revisionRequestId],
      );
      const revision = revisionRows.rows[0];
      if (!revision) {
        return new Response(null, { status: 404 });
      }
      const fileRows = await database.query<{
        id: string;
        content_type: string;
        byte_length: number | string;
      }>(
        "select id, content_type, byte_length from revision_files where revision_request_id = $1 order by created_at, id",
        [revisionRequestId],
      );
      await appendAudit(
        auth.manager.name,
        "fulfilment",
        `revision_request:${revisionRequestId}`,
        "revision_request_view_read",
      );
      return Response.json({
        outcome: "revision_request_view_read",
        revision_request: {
          id: revision.id,
          order_id: revision.order_id,
          status: revision.status,
          content_version: Number(revision.content_version),
          submitted_at: new Date(revision.submitted_at).toISOString(),
          kind: revision.kind,
          fee_stars: Number(revision.fee_stars),
          payment_status: revision.payment_status,
          confirmed_at:
            revision.confirmed_at == null
              ? null
              : new Date(revision.confirmed_at).toISOString(),
          due_at:
            revision.due_at == null
              ? null
              : new Date(revision.due_at).toISOString(),
          reason: revision.reason,
          files: fileRows.rows.map((row) => ({
            id: row.id,
            content_type: row.content_type,
            byte_length: Number(row.byte_length),
          })),
        },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleCustomerView = async (request: Request, customerId: string): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    if (!manager.permissions?.includes("customer-access")) {
      return new Response(null, { status: 403 });
    }
    if (!database) {
      return new Response(null, { status: 503 });
    }

    try {
      await ensureOrderAccessSchema();
      const customerRows = await database.query<{ id: string }>(
        "select id from customers where id = $1",
        [customerId],
      );
      if (customerRows.rows.length === 0) {
        return new Response(null, { status: 404 });
      }
      const orderRows = await database.query<{ id: string; status: string }>(
        "select id, status from orders where customer_id = $1 order by created_at, id",
        [customerId],
      );
      await database.query(
        "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
        [manager.name, "customer-access", `customer:${customerId}`, "customer_view_read", now()],
      );
      return Response.json({
        outcome: "customer_view_read",
        customer: {
          id: customerId,
          orders: orderRows.rows.map((order) => ({
            id: order.id,
            status: order.status,
          })),
        },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleAuditView = async (request: Request): Promise<Response> => {
    const token = readCookie(request, "manager_session");
    const session = token ? sessions.get(token) : undefined;
    const currentTime = now().getTime();
    if (
      session &&
      (currentTime - session.lastActivityAt >= IDLE_TIMEOUT_MS || currentTime - session.signedInAt >= ABSOLUTE_TIMEOUT_MS)
    ) {
      if (token) sessions.delete(token);
      return new Response(null, { status: 401 });
    }
    const manager = session ? managers.find((candidate) => candidate.name === session.name) : undefined;
    if (!manager) {
      return new Response(null, { status: 401 });
    }
    session.lastActivityAt = currentTime;

    if (!manager.permissions?.includes("audit")) {
      return new Response(null, { status: 403 });
    }
    if (!database) {
      return new Response(null, { status: 503 });
    }

    try {
      await ensureOrderAccessSchema();
      await database.query(
        "insert into audit_entries (manager, role, target, reason, created_at) values ($1, $2, $3, $4, $5)",
        [manager.name, "audit", "audit_view", "audit_view_read", now()],
      );
      const rows = await database.query<{
        manager: string;
        role: string;
        target: string;
        reason: string;
        created_at: Date | string;
      }>("select manager, role, target, reason, created_at from audit_entries order by id");
      return Response.json({
        outcome: "audit_view_read",
        entries: rows.rows.map((row) => ({
          manager: row.manager,
          role: row.role,
          target: row.target,
          reason: row.reason,
          created_at: new Date(row.created_at).toISOString(),
        })),
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const parseReportPeriod = (
    request: Request,
  ): { from: Date; to: Date; fromIso: string; toIso: string } | null => {
    const params = new URL(request.url).searchParams;
    const fromRaw = params.get("from");
    const toRaw = params.get("to");
    if (!fromRaw || !toRaw) {
      return null;
    }
    const from = new Date(fromRaw);
    const to = new Date(toRaw);
    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime()) ||
      from.getTime() >= to.getTime()
    ) {
      return null;
    }
    return { from, to, fromIso: from.toISOString(), toIso: to.toISOString() };
  };

  const sortAdjustments = (
    entries: Array<{ source: string; amount: number; adjusted_at: string }>,
  ) =>
    [...entries].sort((left, right) =>
      left.adjusted_at === right.adjusted_at
        ? left.source.localeCompare(right.source)
        : left.adjusted_at.localeCompare(right.adjusted_at),
    );

  const loadConfirmedRefundAttempts = async (from: Date, to: Date) => {
    const rows = await database!.query<{
      amount: number | string;
      created_at: Date | string;
      subject: string | null;
      order_id: string | null;
    }>(
      `select ra.amount, ra.created_at,
              (select sa.subject from payment_events pe
                 join settlement_attempts sa on sa.id = pe.evidence->>'attempt_id'
                where pe.telegram_charge_id = ra.telegram_charge_id limit 1) as subject,
              rr.order_id
         from refund_attempts ra
         join refund_requests rr on rr.id = ra.refund_request_id
        where ra.status = 'confirmed'
          and ra.created_at >= $1 and ra.created_at < $2`,
      [from, to],
    );
    return rows.rows.map((row) => ({
      source:
        row.subject?.startsWith("topup:") ||
        (row.subject === null && row.order_id === null)
          ? "top_up"
          : "direct_xtr",
      amount: Number(row.amount),
      adjusted_at: new Date(row.created_at).toISOString(),
    }));
  };

  const handleXtrReceiptsReport = async (request: Request): Promise<Response> => {
    const auth = authorizeRead(request, "commerce");
    if (auth instanceof Response) return auth;
    if (!database) return new Response(null, { status: 503 });
    const period = parseReportPeriod(request);
    if (!period) return new Response(null, { status: 422 });
    try {
      await ensureOrderAccessSchema();
      await ensureRefundSchema();
      const receiptRows = await database.query<{
        category: string;
        total: number | string;
      }>(
        `select case when sa.subject like 'topup:%' then 'top_up' else 'direct_xtr' end as category,
                coalesce(sum(sa.amount), 0) as total
           from payment_events pe
           join settlement_attempts sa on sa.id = pe.evidence->>'attempt_id'
          where pe.kind = 'successful_payment'
            and pe.outcome = 'settled'
            and sa.funding = 'xtr'
            and pe.created_at >= $1 and pe.created_at < $2
          group by 1`,
        [period.from, period.to],
      );
      let directReceipts = 0;
      let topUpReceipts = 0;
      for (const row of receiptRows.rows) {
        if (row.category === "top_up") {
          topUpReceipts = Number(row.total);
        } else {
          directReceipts = Number(row.total);
        }
      }
      const refunds = await loadConfirmedRefundAttempts(
        period.from,
        period.to,
      );
      let directRefunds = 0;
      let topUpRefunds = 0;
      for (const refund of refunds) {
        if (refund.source === "top_up") {
          topUpRefunds += refund.amount;
        } else {
          directRefunds += refund.amount;
        }
      }
      return Response.json({
        outcome: "xtr_receipts_report_read",
        from: period.fromIso,
        to: period.toIso,
        direct_xtr: {
          receipts: directReceipts,
          confirmed_refunds: directRefunds,
          net: directReceipts - directRefunds,
        },
        top_ups: {
          receipts: topUpReceipts,
          confirmed_refunds: topUpRefunds,
          net: topUpReceipts - topUpRefunds,
        },
        refund_adjustments: sortAdjustments(refunds),
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleSalesReport = async (request: Request): Promise<Response> => {
    const auth = authorizeRead(request, "commerce");
    if (auth instanceof Response) return auth;
    if (!database) return new Response(null, { status: 503 });
    const period = parseReportPeriod(request);
    if (!period) return new Response(null, { status: 422 });
    try {
      await ensureOrderAccessSchema();
      await ensureRefundSchema();
      const orderRows = await database.query<{
        id: string;
        delivered_at: Date | string;
        direct_xtr: number | string;
        top_up_credit: number | string;
        promotional_credit: number | string;
      }>(
        `with delivered_order_evidence as (
           select o.id, o.draft_id,
                  coalesce(o.first_delivered_at, min(da.created_at)) as delivered_at
             from orders o
             join work_items wi on wi.order_id = o.id and wi.kind = 'delivery'
             join delivery_attempts da on da.work_id = wi.id and da.status = 'succeeded'
            group by o.id, o.draft_id, o.first_delivered_at
         ),
         delivered_orders as (
           select * from delivered_order_evidence
            where delivered_at >= $1 and delivered_at < $2
         ),
         order_xtr as (
           select d.id, coalesce(sum(sa.amount), 0) as direct_xtr
             from delivered_orders d
             join settlement_attempts sa
               on sa.status = 'settled' and sa.funding = 'xtr'
              and (sa.subject = 'deposit:' || d.draft_id
                   or sa.subject = 'final_payment:' || d.id)
            where exists (
              select 1 from payment_events pe
               where pe.evidence->>'attempt_id' = sa.id
                 and pe.kind = 'successful_payment'
                 and pe.outcome = 'settled'
            )
            group by d.id
         ),
         order_wallet as (
           select d.id,
                  coalesce(sum(ws.amount) filter (where wg.source = 'top_up'), 0) as top_up_credit,
                  coalesce(sum(ws.amount) filter (where wg.source <> 'top_up'), 0) as promotional_credit
             from delivered_orders d
             join wallet_spends ws on ws.order_id = d.id and ws.revision_request_id is null
             join wallet_grants wg on wg.id = ws.grant_id
            group by d.id
         )
         select d.id, d.delivered_at,
                coalesce(ox.direct_xtr, 0) as direct_xtr,
                coalesce(ow.top_up_credit, 0) as top_up_credit,
                coalesce(ow.promotional_credit, 0) as promotional_credit
           from delivered_orders d
           left join order_xtr ox on ox.id = d.id
           left join order_wallet ow on ow.id = d.id`,
        [period.from, period.to],
      );
      const revisionRows = await database.query<{
        id: string;
        delivered_at: Date | string;
        direct_xtr: number | string;
        top_up_credit: number | string;
        promotional_credit: number | string;
      }>(
        `with delivered_revision_evidence as (
           select rr.id,
                  coalesce(rr.delivered_at, min(da.created_at)) as delivered_at
             from revision_requests rr
             join work_items wi on wi.revision_request_id = rr.id and wi.kind = 'revision_delivery'
             join delivery_attempts da on da.work_id = wi.id and da.status = 'succeeded'
            group by rr.id, rr.delivered_at
         ),
         delivered_revisions as (
           select * from delivered_revision_evidence
            where delivered_at >= $1 and delivered_at < $2
         ),
         revision_wallet as (
           select ws.revision_request_id as id,
                  coalesce(sum(ws.amount) filter (where wg.source = 'top_up'), 0) as top_up_credit,
                  coalesce(sum(ws.amount) filter (where wg.source <> 'top_up'), 0) as promotional_credit
             from delivered_revisions dr
             join wallet_spends ws on ws.revision_request_id = dr.id
             join wallet_grants wg on wg.id = ws.grant_id
            group by ws.revision_request_id
         )
         select dr.id, dr.delivered_at, coalesce(sum(sa.amount), 0) as direct_xtr,
                coalesce(max(rw.top_up_credit), 0) as top_up_credit,
                coalesce(max(rw.promotional_credit), 0) as promotional_credit
           from delivered_revisions dr
           left join settlement_attempts sa
             on sa.status = 'settled' and sa.funding = 'xtr'
            and sa.subject = 'paid_revision:' || dr.id
            and exists (
              select 1 from payment_events pe
               where pe.evidence->>'attempt_id' = sa.id
                 and pe.kind = 'successful_payment'
                 and pe.outcome = 'settled'
            )
           left join revision_wallet rw on rw.id = dr.id
          group by dr.id, dr.delivered_at`,
        [period.from, period.to],
      );
      const sales = [
        ...orderRows.rows.map((row) => {
          const direct = Number(row.direct_xtr);
          const topUp = Number(row.top_up_credit);
          const promotional = Number(row.promotional_credit);
          return {
            id: row.id,
            kind: "order",
            delivered_at: new Date(row.delivered_at).toISOString(),
            direct_xtr: direct,
            top_up_credit: topUp,
            promotional_credit: promotional,
            total: direct + topUp + promotional,
          };
        }),
        ...revisionRows.rows.map((row) => {
          const direct = Number(row.direct_xtr);
          const topUp = Number(row.top_up_credit);
          const promotional = Number(row.promotional_credit);
          return {
            id: row.id,
            kind: "revision_request",
            delivered_at: new Date(row.delivered_at).toISOString(),
            direct_xtr: direct,
            top_up_credit: topUp,
            promotional_credit: promotional,
            total: direct + topUp + promotional,
          };
        }),
      ]
        .filter((sale) => sale.total > 0)
        .sort((left, right) =>
          left.delivered_at === right.delivered_at
            ? left.id.localeCompare(right.id)
            : left.delivered_at.localeCompare(right.delivered_at),
        );
      const totals = sales.reduce(
        (accumulator, sale) => ({
          direct_xtr: accumulator.direct_xtr + sale.direct_xtr,
          top_up_credit: accumulator.top_up_credit + sale.top_up_credit,
          promotional_credit:
            accumulator.promotional_credit + sale.promotional_credit,
          total: accumulator.total + sale.total,
        }),
        { direct_xtr: 0, top_up_credit: 0, promotional_credit: 0, total: 0 },
      );
      const confirmedRefundRows = await loadConfirmedRefundAttempts(
        period.from,
        period.to,
      );
      const walletRefundRows = await database.query<{
        amount: number | string;
        created_at: Date | string;
        source: string;
      }>(
        `select wra.amount, wra.created_at, wg.source
           from wallet_refund_allocations wra
           join refund_requests rr on rr.id = wra.refund_request_id
           join wallet_grants wg on wg.id = wra.grant_id
          where rr.status = 'confirmed'
            and wra.created_at >= $1 and wra.created_at < $2`,
        [period.from, period.to],
      );
      const refundAdjustments = sortAdjustments([
        ...confirmedRefundRows.filter(
          (refund) => refund.source === "direct_xtr",
        ),
        ...walletRefundRows.rows.map((row) => ({
          source:
            row.source === "top_up" ? "top_up_credit" : "promotional_credit",
          amount: Number(row.amount),
          adjusted_at: new Date(row.created_at).toISOString(),
        })),
      ]);
      return Response.json({
        outcome: "sales_report_read",
        from: period.fromIso,
        to: period.toIso,
        totals,
        sales,
        refund_adjustments: refundAdjustments,
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  };

  const handleDashboardRequest = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    const customerWallet = url.pathname.match(/^\/managers\/customers\/([^/]+)\/wallet$/);
    if (request.method === "GET" && customerWallet) {
      return handleWalletView(request, decodeURIComponent(customerWallet[1]));
    }

    const customerReferrals = url.pathname.match(/^\/managers\/customers\/([^/]+)\/referrals$/);
    if (request.method === "GET" && customerReferrals) {
      return handleReferralView(request, decodeURIComponent(customerReferrals[1]));
    }

    const customerView = url.pathname.match(/^\/managers\/customers\/([^/]+)$/);
    if (request.method === "GET" && customerView) {
      return database ? handleCustomerView(request, decodeURIComponent(customerView[1])) : new Response(null, { status: 503 });
    }

    const orderFile = url.pathname.match(/^\/managers\/orders\/([^/]+)\/files\/([^/]+)$/);
    if (request.method === "GET" && orderFile) {
      return handleFile(request, "orderId", decodeURIComponent(orderFile[1]), decodeURIComponent(orderFile[2]));
    }

    const orderAccept = url.pathname.match(/^\/managers\/orders\/([^/]+)\/accept$/);
    if (request.method === "POST" && orderAccept) {
      return database ? handleAcceptOrder(request, decodeURIComponent(orderAccept[1])) : new Response(null, { status: 503 });
    }

    const orderReject = url.pathname.match(/^\/managers\/orders\/([^/]+)\/reject$/);
    if (request.method === "POST" && orderReject) {
      return database ? handleRejectOrder(request, decodeURIComponent(orderReject[1])) : new Response(null, { status: 503 });
    }

    const orderDeliverables = url.pathname.match(/^\/managers\/orders\/([^/]+)\/deliverables$/);
    if (request.method === "POST" && orderDeliverables) {
      return database ? handleRegisterDeliverable(request, decodeURIComponent(orderDeliverables[1])) : new Response(null, { status: 503 });
    }

    const orderReady = url.pathname.match(/^\/managers\/orders\/([^/]+)\/ready$/);
    if (request.method === "POST" && orderReady) {
      return database ? handleReadyOrder(request, decodeURIComponent(orderReady[1])) : new Response(null, { status: 503 });
    }

    const orderDeliveryRecovery = url.pathname.match(/^\/managers\/orders\/([^/]+)\/delivery-recovery$/);
    if (request.method === "POST" && orderDeliveryRecovery) {
      return database ? handleDeliveryRecovery(request, decodeURIComponent(orderDeliveryRecovery[1])) : new Response(null, { status: 503 });
    }

    const orderCancellation = url.pathname.match(/^\/managers\/orders\/([^/]+)\/cancellation$/);
    if (request.method === "POST" && orderCancellation) {
      return database ? handleCancellation(request, decodeURIComponent(orderCancellation[1])) : new Response(null, { status: 503 });
    }

    const orderDelivery = url.pathname.match(/^\/managers\/orders\/([^/]+)\/delivery$/);
    if (request.method === "GET" && orderDelivery) {
      return handleDeliveryView(request, decodeURIComponent(orderDelivery[1]));
    }

    const orderDetail = url.pathname.match(/^\/managers\/orders\/([^/]+)$/);
    if (request.method === "GET" && orderDetail) {
      return database ? handleOrderDetail(request, decodeURIComponent(orderDetail[1])) : new Response(null, { status: 503 });
    }

    const revisionAction = url.pathname.match(/^\/managers\/revision-requests\/([^/]+)\/(review|confirm|decline)$/);
    if (request.method === "POST" && revisionAction) {
      return database
        ? handleRevisionRequestAction(
            request,
            decodeURIComponent(revisionAction[1]),
            revisionAction[2] as "review" | "confirm" | "decline",
          )
        : new Response(null, { status: 503 });
    }

    const revisionRelease = url.pathname.match(/^\/managers\/revision-requests\/([^/]+)\/release$/);
    if (request.method === "POST" && revisionRelease) {
      return database
        ? handleRevisionRelease(request, decodeURIComponent(revisionRelease[1]))
        : new Response(null, { status: 503 });
    }

    const revisionFile = url.pathname.match(/^\/managers\/revision-requests\/([^/]+)\/files\/([^/]+)$/);
    if (request.method === "GET" && revisionFile) {
      return handleFile(request, "revisionRequestId", decodeURIComponent(revisionFile[1]), decodeURIComponent(revisionFile[2]));
    }

    const revisionView = url.pathname.match(/^\/managers\/revision-requests\/([^/]+)$/);
    if (request.method === "GET" && revisionView) {
      return handleRevisionView(request, decodeURIComponent(revisionView[1]));
    }

    if (request.method === "POST" && url.pathname === "/managers/sign-in") {
      return signIn(request);
    }

    if (url.pathname === "/managers/prices") {
      return handlePrices(request);
    }

    if (request.method === "POST" && url.pathname === "/managers/customer-access-recovery") {
      return database ? handleRecovery(request) : handleDecision(request, "customer-access-recovery");
    }

    if (request.method === "GET" && url.pathname === "/managers/payments") {
      return handlePaymentsView(request);
    }

    if (request.method === "GET" && url.pathname === "/managers/refunds") {
      return database ? handleRefundsRead(request) : new Response(null, { status: 503 });
    }

    if (request.method === "POST" && url.pathname === "/managers/refund-decisions") {
      return database ? handleRefundDecision(request) : handleDecision(request, "refund-decisions");
    }

    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/managers/gift-codes") {
      return database ? handleGiftCodes(request) : new Response(null, { status: 503 });
    }

    if (request.method === "GET" && url.pathname === "/managers/audit") {
      return database ? handleAuditView(request) : new Response(null, { status: 503 });
    }

    if (
      (request.method === "GET" || request.method === "POST") &&
      url.pathname === "/managers/payment-reconciliation"
    ) {
      return database ? handlePaymentReconciliation(request) : new Response(null, { status: 503 });
    }

    if (request.method === "GET" && url.pathname === "/managers/reports/xtr-receipts") {
      return database ? handleXtrReceiptsReport(request) : new Response(null, { status: 503 });
    }

    if (request.method === "GET" && url.pathname === "/managers/reports/sales") {
      return database ? handleSalesReport(request) : new Response(null, { status: 503 });
    }

    return new Response(null, { status: 404 });
  };

  const offboardManager = (name: string): void => {
    offboarded.add(name);
    for (const [token, session] of sessions) {
      if (session.name === name) {
        sessions.delete(token);
      }
    }
  };

  const recoverManagerMfa = (name: string, newTotpSecret: string): void => {
    const manager = managers.find((candidate) => candidate.name === name);
    if (manager) {
      manager.totpSecret = newTotpSecret;
    }
  };

  return Object.assign(handleDashboardRequest, { offboardManager, recoverManagerMfa });
};
