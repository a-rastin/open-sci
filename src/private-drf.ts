import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { PGlite } from "@electric-sql/pglite";

import { DEGREE_LABELS, SERVICE_LABELS, STUDY_TYPES, ensurePriceCatalog, readCatalog } from "./price-catalog";

type GiftCodeRedemptionRequest = {
  actorTelegramId: number;
  code: string;
};

type GiftCodeRedemptionResult =
  | { outcome: "redeemed"; creditedStars: number }
  | { outcome: "rejected" };

type PrivateDrfHandlerOptions = {
  workloadCredential: string;
  database: PGlite;
  ingressLimit?: { limit: number; windowMs: number };
  now?: () => Date;
  enqueueWork?: (workId: string) => void | Promise<void>;
  botToken?: string;
  archiveChatId?: number;
  redeemGiftCode?: (
    request: GiftCodeRedemptionRequest,
  ) => Promise<GiftCodeRedemptionResult>;
  topUpLimits?: { min?: number; max?: number };
};

type VerifyContactBody = {
  update_id?: unknown;
  action?: unknown;
  actor?: { telegram_id?: unknown; username?: unknown };
  chat?: { id?: unknown; type?: unknown };
  contact?: { user_id?: unknown; phone_number?: unknown };
  approval_token?: unknown;
  attempt_id?: unknown;
  query_id?: unknown;
  member?: unknown;
  currency?: unknown;
  total_amount?: unknown;
  forwarded?: unknown;
  forward_origin?: unknown;
  username?: unknown;
  intake?: unknown;
  customer_id?: unknown;
  order_id?: unknown;
  page?: unknown;
  referrer_telegram_id?: unknown;
  kind?: unknown;
  charge_id?: unknown;
  archive_ref?: unknown;
  work_id?: unknown;
  service?: unknown;
  draft_id?: unknown;
  version?: unknown;
  field?: unknown;
  value?: unknown;
  skip?: unknown;
  option?: unknown;
  funding?: unknown;
  expected_split?: unknown;
  revision_request_id?: unknown;
  amount?: unknown;
  file?: {
    file_id?: unknown;
    file_unique_id?: unknown;
    file_name?: unknown;
    mime_type?: unknown;
    file_size?: unknown;
  };
};

type MutationResult = {
  status: number;
  outcome: string;
  customerId: string | null;
  approvalToken?: string;
};

type StoredIdempotencyRow = {
  request_hash: string | null;
  status: number | null;
  outcome: string | null;
  customer_id: string | null;
  approval_token: string | null;
  attempt_id: string | null;
  draft_id: string | null;
};

type OrderDraftRow = {
  id: string;
  customer_id: string;
  service: string;
  version: number | string;
  step: string;
  started_at: Date | string;
  expires_at: Date | string;
  answers: Record<string, unknown> | string | null;
  offer?: unknown;
  quote?: unknown;
};

const parseJsonValue = (value: unknown): unknown => {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? JSON.parse(value) : value;
};

const draftView = (row: OrderDraftRow) => {
  const offer = parseJsonValue(row.offer);
  const quote = parseJsonValue(row.quote);
  return {
    id: row.id,
    customer_id: row.customer_id,
    service: row.service,
    version: Number(row.version),
    step: row.step,
    started_at: new Date(row.started_at).toISOString(),
    expires_at: new Date(row.expires_at).toISOString(),
    answers:
      typeof row.answers === "string"
        ? (JSON.parse(row.answers) as Record<string, unknown>)
        : (row.answers ?? {}),
    ...(offer != null ? { offer } : {}),
    ...(quote != null ? { quote } : {}),
  };
};

type OfferTerms = {
  standard: { total: number; delivery_days: number };
  rush: { total: number; delivery_days: number };
  catalog_version: number;
  degree: string;
};

const readOfferTerms = async (
  tx: Tx,
  service: string,
  degree: unknown,
): Promise<OfferTerms | null> => {
  const degreeKey =
    typeof degree === "string" && degree.length > 0 ? degree : "all";
  const serviceRow = await tx.query<{
    standard_days: number | string;
    rush_days: number | string;
    rush_surcharge: number | string;
    version: number | string;
  }>(
    "select standard_days, rush_days, rush_surcharge, version from catalog_services where service = $1",
    [service],
  );
  if (serviceRow.rows.length === 0) {
    return null;
  }
  const priceRow = await tx.query<{ base_price: number | string }>(
    "select base_price from catalog_prices where service = $1 and degree = $2",
    [service, degreeKey],
  );
  if (priceRow.rows.length === 0) {
    return null;
  }
  const basePrice = Number(priceRow.rows[0].base_price);
  const row = serviceRow.rows[0];
  const rushSurcharge = Number(row.rush_surcharge);
  return {
    standard: { total: basePrice, delivery_days: Number(row.standard_days) },
    rush: { total: basePrice + rushSurcharge, delivery_days: Number(row.rush_days) },
    catalog_version: Number(row.version),
    degree: degreeKey,
  };
};

const offerView = (
  draftId: string,
  draftVersion: number,
  service: string,
  terms: OfferTerms,
) => ({
  draft_id: draftId,
  draft_version: draftVersion,
  service,
  degree: terms.degree,
  alternatives: {
    standard: terms.standard,
    rush: terms.rush,
  },
});

const THESIS_PROPOSAL_STEPS = [
  "university",
  "degree",
  "major",
  "title",
  "study_type",
  "student",
  "supervisor",
  "advisor",
  "extra_details",
  "gift_code",
  "price_offer",
] as const;

const RESEARCH_PROJECT_PROPOSAL_STEPS = [
  "university",
  "title",
  "study_type",
  "lead_researcher",
  "other_researchers",
  "extra_details",
  "gift_code",
  "price_offer",
] as const;

const ARTICLE_WRITING_STEPS = [
  "source_document",
  "extra_details",
  "gift_code",
  "price_offer",
] as const;

const EDITING_STEPS = [
  "source_document",
  "comments",
  "extra_details",
  "gift_code",
  "price_offer",
] as const;

const THESIS_WRITING_STEPS = [
  "university",
  "degree",
  "major",
  "proposal",
  "findings_chapter",
  "findings_chapter_file",
  "study_data_available",
  "study_data_file",
  "synthetic_data",
  "price_offer",
] as const;

const SERVICE_STEPS: Record<string, readonly string[]> = {
  "thesis-proposal-writing": THESIS_PROPOSAL_STEPS,
  "research-project-proposal-writing": RESEARCH_PROJECT_PROPOSAL_STEPS,
  "proposal-editing": EDITING_STEPS,
  "thesis-editing": EDITING_STEPS,
  "article-writing": ARTICLE_WRITING_STEPS,
  "thesis-writing": THESIS_WRITING_STEPS,
};

const FILE_ANSWER_STEPS = new Set([
  "source_document",
  "comments",
  "proposal",
  "findings_chapter_file",
  "study_data_file",
]);

export const MAX_SOURCE_FILE_BYTES = 20 * 1024 * 1024;
const NON_DEPOSIT_APPROVAL_WINDOW_MS = 15 * 60 * 1000;
const NON_DEPOSIT_SETTLEMENT_GRACE_MS = 5 * 60 * 1000;
export const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const SAV_MIME = "application/x-spss-sav";
const DOCUMENT_CONTENT_TYPES = new Set(["application/pdf", DOCX_MIME]);
const STUDY_DATA_CONTENT_TYPES = new Set(["text/csv", XLSX_MIME, SAV_MIME]);

const validateCsv = (bytes: Uint8Array): boolean => {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    return false;
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (field.length > 0) {
        return false;
      }
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    return false;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length < 2) {
    return false;
  }
  const width = rows[0].length;
  if (width < 2) {
    return false;
  }
  return rows.every((cells) => cells.length === width);
};

export const validateSourceFile = (
  bytes: Uint8Array,
  declaredLengths: unknown[],
): string | null => {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SOURCE_FILE_BYTES) {
    return null;
  }
  for (const declared of declaredLengths) {
    if (declared === undefined || declared === null) {
      continue;
    }
    if (
      typeof declared !== "number" ||
      !Number.isSafeInteger(declared) ||
      declared < 0 ||
      declared > MAX_SOURCE_FILE_BYTES
    ) {
      return null;
    }
  }
  const text = new TextDecoder("latin1").decode(bytes);
  if (text.startsWith("%PDF-")) {
    if (text.includes("/Encrypt")) {
      return null;
    }
    const startxref = text.match(/startxref\s+(\d+)\s+%%EOF\s*$/);
    if (!startxref) {
      return null;
    }
    const xrefOffset = Number(startxref[1]);
    if (
      !text.startsWith("xref", xrefOffset) ||
      !text.includes("trailer") ||
      !/\d+\s+\d+\s+obj\b/.test(text)
    ) {
      return null;
    }
    return "application/pdf";
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    if (isValidOoxmlPackage(bytes, "word/document.xml")) {
      return DOCX_MIME;
    }
    return isValidOoxmlPackage(bytes, "xl/workbook.xml") ? XLSX_MIME : null;
  }
  if (
    bytes.byteLength >= 176 &&
    bytes[0] === 0x24 &&
    bytes[1] === 0x46 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x32
  ) {
    return isValidSav(bytes) ? SAV_MIME : null;
  }
  return validateCsv(bytes) ? "text/csv" : null;
};

const isValidSav = (bytes: Uint8Array): boolean => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const littleLayout = view.getInt32(64, true);
  const bigLayout = view.getInt32(64, false);
  let littleEndian: boolean;
  if (littleLayout === 2 || littleLayout === 3) {
    littleEndian = true;
  } else if (bigLayout === 2 || bigLayout === 3) {
    littleEndian = false;
  } else {
    return false;
  }
  const compression = view.getInt32(72, littleEndian);
  const nominalCaseSize = view.getInt32(68, littleEndian);
  if (
    nominalCaseSize <= 0 ||
    compression < 0 ||
    compression > 3 ||
    bytes.byteLength <= 176 ||
    view.getInt32(176, littleEndian) !== 2
  ) {
    return false;
  }
  let offset = 176;
  let variables = 0;
  while (offset + 4 <= bytes.byteLength) {
    const recordType = view.getInt32(offset, littleEndian);
    if (recordType === 999) {
      return variables > 0 && offset + 8 <= bytes.byteLength;
    }
    if (recordType === 7) {
      if (offset + 16 > bytes.byteLength) {
        return false;
      }
      const size = view.getInt32(offset + 8, littleEndian);
      const count = view.getInt32(offset + 12, littleEndian);
      if (size < 0 || count < 0) {
        return false;
      }
      offset += 16 + size * count;
      if (offset > bytes.byteLength) {
        return false;
      }
      continue;
    }
    if (recordType === 6) {
      if (offset + 8 > bytes.byteLength) {
        return false;
      }
      const lineCount = view.getInt32(offset + 4, littleEndian);
      if (lineCount < 0) {
        return false;
      }
      offset += 8 + lineCount * 80;
      if (offset > bytes.byteLength) {
        return false;
      }
      continue;
    }
    if (recordType !== 2 || offset + 32 > bytes.byteLength) {
      return false;
    }
    const variableType = view.getInt32(offset + 4, littleEndian);
    const hasLabel = view.getInt32(offset + 8, littleEndian);
    const missingValues = view.getInt32(offset + 12, littleEndian);
    if (
      variableType < -1 ||
      (hasLabel !== 0 && hasLabel !== 1) ||
      missingValues < 0 ||
      missingValues > 3
    ) {
      return false;
    }
    offset += 32;
    if (hasLabel === 1) {
      if (offset + 4 > bytes.byteLength) {
        return false;
      }
      const labelLength = view.getInt32(offset, littleEndian);
      if (labelLength < 0) {
        return false;
      }
      offset += 4 + ((labelLength + 3) & ~3);
      if (offset > bytes.byteLength) {
        return false;
      }
    }
    if (missingValues > 0) {
      offset += missingValues * 8;
      if (offset > bytes.byteLength) {
        return false;
      }
    }
    variables += 1;
  }
  return false;
};

const readZipU16 = (bytes: Uint8Array, offset: number): number =>
  bytes[offset] | (bytes[offset + 1] << 8);

const readZipU32 = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)) >>>
  0;

const MAX_DOCX_EXPANDED_BYTES = 4 * MAX_SOURCE_FILE_BYTES;

const isValidOoxmlPackage = (bytes: Uint8Array, mainPart: string): boolean => {
  if (bytes.byteLength < 22) {
    return false;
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
    return false;
  }
  const entryCount = readZipU16(bytes, eocd + 10);
  const directorySize = readZipU32(bytes, eocd + 12);
  const directoryOffset = readZipU32(bytes, eocd + 16);
  if (
    directoryOffset + directorySize > eocd ||
    directoryOffset + directorySize > bytes.byteLength
  ) {
    return false;
  }
  const names = new Set<string>();
  let cursor = directoryOffset;
  let totalExpanded = 0;
  try {
    for (let index = 0; index < entryCount; index += 1) {
      if (
        cursor + 46 > directoryOffset + directorySize ||
        readZipU32(bytes, cursor) !== 0x02014b50
      ) {
        return false;
      }
      const flags = readZipU16(bytes, cursor + 8);
      const method = readZipU16(bytes, cursor + 10);
      const compressedSize = readZipU32(bytes, cursor + 20);
      const uncompressedSize = readZipU32(bytes, cursor + 24);
      const nameLength = readZipU16(bytes, cursor + 28);
      const extraLength = readZipU16(bytes, cursor + 30);
      const commentLength = readZipU16(bytes, cursor + 32);
      const localOffset = readZipU32(bytes, cursor + 42);
      const nameStart = cursor + 46;
      const nextCursor = nameStart + nameLength + extraLength + commentLength;
      if (nextCursor > directoryOffset + directorySize) {
        return false;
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
        return false;
      }
      if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) {
        return false;
      }
      if (uncompressedSize > MAX_DOCX_EXPANDED_BYTES - totalExpanded) {
        return false;
      }
      if (localOffset + 30 > bytes.byteLength || readZipU32(bytes, localOffset) !== 0x04034b50) {
        return false;
      }
      const dataStart =
        localOffset + 30 + readZipU16(bytes, localOffset + 26) + readZipU16(bytes, localOffset + 28);
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.byteLength) {
        return false;
      }
      const payload = bytes.subarray(dataStart, dataEnd);
      const expanded =
        method === 0
          ? payload
          : inflateRawSync(payload, {
              maxOutputLength: MAX_DOCX_EXPANDED_BYTES - totalExpanded,
            });
      totalExpanded += expanded.byteLength;
      if (totalExpanded > MAX_DOCX_EXPANDED_BYTES) {
        return false;
      }
      names.add(name);
      cursor = nextCursor;
    }
  } catch {
    return false;
  }
  return names.has("[Content_Types].xml") && names.has(mainPart);
};

const downloadTelegramFile = async (
  botToken: string,
  fileId: string,
): Promise<{ bytes: Uint8Array; declaredSize: unknown }> => {
  const fileResponse = await fetch(
    `https://api.telegram.org/bot${botToken}/getFile`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_id: fileId }),
    },
  );
  if (!fileResponse.ok) {
    throw new Error("telegram_file_unavailable");
  }
  const fileBody = (await fileResponse.json()) as {
    ok?: boolean;
    result?: { file_path?: unknown; file_size?: unknown };
  };
  const filePath = fileBody.result?.file_path;
  if (!fileBody.ok || typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("telegram_file_unavailable");
  }
  const download = await fetch(
    `https://api.telegram.org/file/bot${botToken}/${filePath}`,
  );
  if (!download.ok) {
    throw new Error("telegram_file_unavailable");
  }
  return {
    bytes: await readResponseBounded(download),
    declaredSize: fileBody.result?.file_size,
  };
};

const readResponseBounded = async (response: Response): Promise<Uint8Array> => {
  const reader = response.body?.getReader();
  if (!reader) {
    return new Uint8Array(await response.arrayBuffer());
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(value);
    total += value.byteLength;
    if (total > MAX_SOURCE_FILE_BYTES) {
      await reader.cancel();
      break;
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const OPTIONAL_ANSWER_STEPS = new Set([
  "advisor",
  "other_researchers",
  "extra_details",
  "gift_code",
]);

const validateAnswer = (
  step: string,
  value: string,
  skip: boolean,
): { valid: boolean; stored: string | null } => {
  if (skip) {
    return OPTIONAL_ANSWER_STEPS.has(step)
      ? { valid: true, stored: null }
      : { valid: false, stored: null };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { valid: false, stored: null };
  }
  if (FILE_ANSWER_STEPS.has(step) && step !== "comments") {
    return { valid: false, stored: null };
  }
  if (step === "findings_chapter" || step === "study_data_available") {
    return {
      valid: value === "yes" || value === "no",
      stored: value,
    };
  }
  if (step === "synthetic_data") {
    return { valid: value === "yes", stored: value };
  }
  if (step === "degree") {
    return { valid: Object.hasOwn(DEGREE_LABELS, value), stored: value };
  }
  if (step === "study_type") {
    return { valid: (STUDY_TYPES as readonly string[]).includes(value), stored: value };
  }
  if (step === "extra_details") {
    const words = trimmed.split(/\s+/).filter(Boolean).length;
    return { valid: words <= 500, stored: value };
  }
  return { valid: true, stored: value };
};

type CommerceAttemptRow = {
  id: string;
  status: string;
  customer_id: string;
  payer_telegram_id: number | string;
  destination_chat_id: number | string;
};

const attemptView = (row: CommerceAttemptRow) => ({
  id: row.id,
  status: row.status,
  customer_id: row.customer_id,
  payer_telegram_id: Number(row.payer_telegram_id),
  destination_chat_id: Number(row.destination_chat_id),
});

type Tx = {
  query<T>(query: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

type WalletAllocation = { grant_id: string; amount: number };

const allocateWalletCredit = async (
  tx: Tx,
  customerId: string,
  amount: number,
): Promise<WalletAllocation[] | null> => {
  const grants = await tx.query<{ id: string; amount: number | string }>(
    "select id, amount from wallet_grants where customer_id = $1 order by case when source in ('gift_code', 'referral_reward') then 0 else 1 end, created_at, id for update",
    [customerId],
  );
  const usedRows = await tx.query<{ grant_id: string; used: number | string }>(
    "select grant_id, coalesce(sum(amount), 0) as used from (select grant_id, amount from wallet_spends where customer_id = $1 union all select grant_id, amount from wallet_holds where customer_id = $1 and status = 'active') used group by grant_id",
    [customerId],
  );
  const usedByGrant = new Map(
    usedRows.rows.map((row) => [row.grant_id, Number(row.used)]),
  );
  const allocations: WalletAllocation[] = [];
  let remaining = amount;
  for (const grant of grants.rows) {
    if (remaining <= 0) {
      break;
    }
    const available =
      Number(grant.amount) - (usedByGrant.get(grant.id) ?? 0);
    if (available <= 0) {
      continue;
    }
    const take = Math.min(available, remaining);
    allocations.push({ grant_id: grant.id, amount: take });
    remaining -= take;
  }
  return remaining === 0 ? allocations : null;
};

const settleFinalPayment = async (
  tx: Tx,
  input: {
    orderId: string;
    customerId: string;
    allocations: WalletAllocation[];
    now: Date;
  },
): Promise<string | null> => {
  const transitioned = await tx.query<{ id: string }>(
    "update orders set status = 'awaiting_delivery', version = version + 1 where id = $1 and customer_id = $2 and status = 'awaiting_final_payment' returning id",
    [input.orderId, input.customerId],
  );
  if (transitioned.rows.length === 0) {
    return null;
  }
  for (const allocation of input.allocations) {
    await tx.query(
      "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
      [
        randomUUID(),
        input.customerId,
        input.orderId,
        allocation.grant_id,
        allocation.amount,
        input.now,
      ],
    );
  }
  await tx.query(
    "update installment_payments set status = 'settled' where order_id = $1 and kind = 'final_payment' and status = 'outstanding'",
    [input.orderId],
  );
  const workId = randomUUID();
  await tx.query(
    "insert into work_items (id, kind, customer_id, order_id) values ($1, 'delivery', $2, $3)",
    [workId, input.customerId, input.orderId],
  );
  return workId;
};

const resolveReferrerCustomerId = async (
  tx: Tx,
  actorTelegramId: number,
  customerId: string,
): Promise<string | null> => {
  const referrer = await tx.query<{ referrer_customer_id: string }>(
    "select referrer_customer_id from referrals where referred_telegram_id = $1 and referred_customer_id = $2",
    [actorTelegramId, customerId],
  );
  return referrer.rows[0]?.referrer_customer_id ?? null;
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

const REVISION_SERVICE_FEES: Record<string, number> = {
  "thesis-proposal-writing": 100,
  "research-project-proposal-writing": 100,
  "proposal-editing": 100,
  "thesis-writing": 350,
  "thesis-editing": 350,
  "article-writing": 350,
};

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
  create table if not exists referrals (
    referred_telegram_id bigint primary key,
    referrer_customer_id text not null references customers(id),
    referred_customer_id text references customers(id),
    created_at timestamptz not null default now()
  );
  create table if not exists idempotency_keys (
    idempotency_key text primary key,
    request_hash text,
    status integer,
    outcome text,
    customer_id text,
    approval_token text,
    created_at timestamptz not null default now()
  );
  alter table idempotency_keys add column if not exists request_hash text;
  alter table idempotency_keys add column if not exists status integer;
  alter table idempotency_keys add column if not exists outcome text;
  alter table idempotency_keys add column if not exists customer_id text;
  alter table idempotency_keys add column if not exists approval_token text;
  alter table idempotency_keys add column if not exists attempt_id text;
  alter table idempotency_keys add column if not exists draft_id text;
  create table if not exists order_drafts (
    id text primary key,
    customer_id text not null references customers(id),
    service text not null,
    version integer not null default 1,
    step text not null,
    started_at timestamptz not null,
    expires_at timestamptz not null,
    answers jsonb not null default '{}'::jsonb,
    offer jsonb,
    quote jsonb,
    created_at timestamptz not null default now()
  );
  alter table order_drafts add column if not exists answers jsonb not null default '{}'::jsonb;
  alter table order_drafts add column if not exists offer jsonb;
  alter table order_drafts add column if not exists quote jsonb;
  create unique index if not exists order_drafts_customer_unique on order_drafts(customer_id);
  create table if not exists commerce_attempts (
    id text primary key,
    customer_id text not null references customers(id),
    payer_telegram_id bigint not null,
    destination_chat_id bigint not null,
    status text not null default 'unpaid',
    created_at timestamptz not null default now()
  );
  create table if not exists pending_transfers (
    approval_token text primary key,
    customer_id text not null references customers(id),
    incumbent_telegram_id bigint not null,
    new_telegram_id bigint not null,
    status text not null default 'pending',
    expires_at timestamptz not null,
    created_at timestamptz not null default now()
  );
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
  create table if not exists staged_files (
    id text primary key,
    draft_id text not null,
    customer_id text not null,
    content_type text not null,
    byte_length integer not null,
    bytes bytea not null,
    created_at timestamptz not null default now()
  );
  create table if not exists settlement_attempts (
    id text primary key,
    customer_id text not null references customers(id),
    draft_id text not null,
    subject text not null,
    payer_telegram_id bigint not null,
    funding text not null,
    amount integer not null,
    payload_token text not null unique,
    status text not null default 'active',
    invoice jsonb not null,
    created_at timestamptz not null default now()
  );
  create unique index if not exists settlement_attempts_active_subject on settlement_attempts(subject) where status = 'active';
  create table if not exists pre_checkout_decisions (
    query_id text primary key,
    attempt_id text not null,
    approved boolean not null,
    created_at timestamptz not null default now()
  );
  create unique index if not exists pre_checkout_decisions_approved_attempt on pre_checkout_decisions(attempt_id) where approved = true;
  create table if not exists orders (
    id text primary key,
    customer_id text not null references customers(id),
    draft_id text not null,
    service text not null,
    status text not null,
    quote jsonb not null,
    referrer_customer_id text references customers(id),
    created_at timestamptz not null default now()
  );
  alter table orders add column if not exists referrer_customer_id text references customers(id);
  alter table orders add column if not exists intake jsonb not null default '{}'::jsonb;
  alter table orders add column if not exists version integer not null default 1;
  alter table orders add column if not exists accepted_at timestamptz;
  alter table orders add column if not exists due_at timestamptz;
  alter table orders add column if not exists first_delivered_at timestamptz;
  alter table orders add column if not exists free_revision_closes_at timestamptz;
  create table if not exists order_files (
    id text primary key,
    order_id text not null references orders(id),
    draft_id text not null,
    content_type text not null,
    byte_length integer not null,
    telegram_file_id text not null,
    created_at timestamptz not null default now()
  );
  create table if not exists installment_payments (
    id text primary key,
    order_id text not null references orders(id),
    kind text not null,
    status text not null,
    amount integer not null,
    created_at timestamptz not null default now()
  );
  create table if not exists payment_events (
    telegram_charge_id text primary key,
    kind text not null,
    outcome text not null,
    order_id text,
    payer_telegram_id bigint not null,
    evidence jsonb,
    created_at timestamptz not null default now()
  );
  alter table payment_events add column if not exists evidence jsonb;
  create table if not exists gift_codes (
    code text primary key,
    amount integer not null,
    expires_at timestamptz,
    redeemed_by text,
    redeemed_at timestamptz,
    created_at timestamptz not null default now()
  );
  create table if not exists wallet_grants (
    id text primary key,
    customer_id text not null references customers(id),
    source text not null,
    amount integer not null,
    created_at timestamptz not null default now()
  );
  create table if not exists wallet_spends (
    id text primary key,
    customer_id text not null references customers(id),
    order_id text,
    grant_id text not null references wallet_grants(id),
    amount integer not null,
    created_at timestamptz not null default now()
  );
  alter table wallet_spends add column if not exists order_id text;
  alter table wallet_spends add column if not exists revision_request_id text;
  create table if not exists wallet_holds (
    id text primary key,
    customer_id text not null references customers(id),
    attempt_id text not null,
    grant_id text not null references wallet_grants(id),
    amount integer not null,
    status text not null default 'active',
    created_at timestamptz not null default now()
  );
  create table if not exists refund_requests (
    id text primary key,
    order_id text,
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
  alter table refund_requests alter column order_id drop not null;
  create table if not exists wallet_refund_allocations (
    id text primary key,
    refund_request_id text not null references refund_requests(id),
    order_id text not null references orders(id),
    spend_id text not null references wallet_spends(id),
    grant_id text not null references wallet_grants(id),
    amount integer not null,
    created_at timestamptz not null default now()
  );
  create table if not exists referral_rewards (
    order_id text primary key references orders(id),
    referrer_customer_id text not null references customers(id),
    referred_customer_id text not null references customers(id),
    amount integer not null,
    grant_id text not null references wallet_grants(id),
    delivered_at timestamptz not null,
    created_at timestamptz not null default now()
  );
  create table if not exists revision_requests (
    id text primary key,
    order_id text not null references orders(id),
    status text not null default 'open',
    content text not null,
    content_version integer not null default 1,
    submitted_at timestamptz not null,
    kind text not null default 'free',
    fee_stars integer not null default 0,
    created_at timestamptz not null default now()
  );
  alter table revision_requests add column if not exists kind text not null default 'free';
  alter table revision_requests add column if not exists fee_stars integer not null default 0;
  alter table revision_requests add column if not exists reviewed_content_version integer;
  alter table revision_requests add column if not exists payment_status text not null default 'unpaid';
  alter table revision_requests add column if not exists confirmed_at timestamptz;
  alter table revision_requests add column if not exists due_at timestamptz;
  alter table revision_requests add column if not exists reason text;
  alter table revision_requests add column if not exists delivered_at timestamptz;
  create unique index if not exists revision_requests_open_unique on revision_requests(order_id) where status = 'open';
  create unique index if not exists revision_requests_free_unique on revision_requests(order_id) where kind = 'free' and status not in ('declined', 'withdrawn');
  create table if not exists revision_files (
    id text primary key,
    revision_request_id text not null references revision_requests(id),
    content_type text not null,
    byte_length integer not null,
    telegram_file_id text not null,
    created_at timestamptz not null default now()
  );
`;

export const addOneTehranMonth = (instant: Date): Date => {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(instant);
  const part = (type: string) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  const year = part("year");
  const month = part("month");
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const day = Math.min(
    part("day"),
    new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate(),
  );
  const milliseconds = instant.getUTCMilliseconds();
  const offsetMs =
    Date.UTC(
      year,
      month - 1,
      part("day"),
      part("hour"),
      part("minute"),
      part("second"),
      milliseconds,
    ) - instant.getTime();
  return new Date(
    Date.UTC(
      nextYear,
      nextMonth - 1,
      day,
      part("hour"),
      part("minute"),
      part("second"),
      milliseconds,
    ) - offsetMs,
  );
};

export const grantReferralReward = async (
  tx: Tx,
  orderId: string,
  deliveredAt: Date,
): Promise<void> => {
  const orderRows = await tx.query<{
    customer_id: string;
    referrer_customer_id: string | null;
    draft_id: string;
  }>(
    "select customer_id, referrer_customer_id, draft_id from orders where id = $1",
    [orderId],
  );
  const order = orderRows.rows[0];
  if (
    !order?.referrer_customer_id ||
    order.referrer_customer_id === order.customer_id
  ) {
    return;
  }
  const installments = await tx.query<{ settled: number | string }>(
    "select count(*)::int as settled from installment_payments where order_id = $1 and kind in ('deposit', 'final_payment') and status = 'settled'",
    [orderId],
  );
  if (Number(installments.rows[0]?.settled ?? 0) !== 2) {
    return;
  }
  const directRows = await tx.query<{ amount: number | string }>(
    `select coalesce(sum(
       case when pe.evidence ? 'amount' and (pe.evidence->>'amount') ~ '^[0-9]+$'
         then (pe.evidence->>'amount')::int else 0 end
     ), 0)::int as amount
     from payment_events pe
     where pe.order_id = $1 and pe.kind = 'successful_payment' and pe.outcome = 'settled'`,
    [orderId],
  );
  let directXtr = Number(directRows.rows[0]?.amount ?? 0);
  if (directXtr === 0) {
    const attemptRows = await tx.query<{ amount: number | string }>(
      `select coalesce(sum(amount), 0)::int as amount from settlement_attempts
       where customer_id = $1 and status = 'settled' and funding = 'xtr'
         and subject in ('deposit:' || $2, 'final_payment:' || $3)`,
      [order.customer_id, order.draft_id, orderId],
    );
    directXtr = Number(attemptRows.rows[0]?.amount ?? 0);
  }
  const xtrRefundRows = await tx.query<{ amount: number | string }>(
    `select coalesce(sum(ra.amount), 0)::int as amount
     from refund_attempts ra
     join refund_requests rr on rr.id = ra.refund_request_id
     where rr.order_id = $1 and ra.status = 'confirmed'
       and ra.telegram_charge_id in (
         select telegram_charge_id from payment_events
         where order_id = $1 and kind = 'successful_payment'
           and outcome in ('settled', 'refund_recorded')
       )`,
    [orderId],
  );
  directXtr -= Number(xtrRefundRows.rows[0]?.amount ?? 0);
  const topUpRows = await tx.query<{
    consumed: number | string;
    refunded: number | string;
  }>(
    `select
       coalesce((select sum(ws.amount) from wallet_spends ws
         join wallet_grants wg on wg.id = ws.grant_id
         where ws.order_id = $1 and wg.source = 'top_up'), 0)::int as consumed,
       coalesce((select sum(wra.amount) from wallet_refund_allocations wra
         join refund_requests rr on rr.id = wra.refund_request_id
         join wallet_spends ws on ws.id = wra.spend_id
         join wallet_grants wg on wg.id = ws.grant_id
         where wra.order_id = $1 and rr.status = 'confirmed' and wg.source = 'top_up'), 0)::int as refunded`,
    [orderId],
  );
  const topUpNet =
    Number(topUpRows.rows[0]?.consumed ?? 0) -
    Number(topUpRows.rows[0]?.refunded ?? 0);
  if (directXtr <= 0 && topUpNet <= 0) {
    return;
  }
  const existingReward = await tx.query(
    "select 1 from referral_rewards where order_id = $1",
    [orderId],
  );
  if (existingReward.rows.length > 0) {
    return;
  }
  const grantId = randomUUID();
  await tx.query(
    "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'referral_reward', $3, $4)",
    [grantId, order.referrer_customer_id, 100, deliveredAt],
  );
  await tx.query(
    "insert into referral_rewards (order_id, referrer_customer_id, referred_customer_id, amount, grant_id, delivered_at) values ($1, $2, $3, $4, $5, $6)",
    [
      orderId,
      order.referrer_customer_id,
      order.customer_id,
      100,
      grantId,
      deliveredAt,
    ],
  );
};

export type RevisionClosureRefundPending = {
  requestId: string;
  attemptId: string;
  chargeId: string;
  payerTelegramId: number;
};

export const prepareRevisionClosureRefund = async (
  tx: Tx,
  params: {
    orderId: string;
    revisionId: string;
    customerId: string;
    now: Date;
  },
): Promise<RevisionClosureRefundPending | null> => {
  const { orderId, revisionId, customerId, now: at } = params;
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
    [orderId, customerId],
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

  const settledAttempts = await tx.query<{
    id: string;
    amount: number | string;
    payer_telegram_id: number | string;
  }>(
    "select id, amount, payer_telegram_id from settlement_attempts where subject = $1 and status = 'settled' and funding = 'xtr' order by created_at desc, id desc limit 1",
    [`paid_revision:${revisionId}`],
  );
  const settledAttempt = settledAttempts.rows[0];
  let charge:
    | {
        telegram_charge_id: string;
        payer_telegram_id: number | string;
        amount: number | string;
      }
    | undefined;
  if (settledAttempt) {
    const chargeRows = await tx.query<{
      telegram_charge_id: string;
      payer_telegram_id: number | string;
    }>(
      `select pe.telegram_charge_id, pe.payer_telegram_id
       from payment_events pe
       where pe.kind = 'successful_payment' and pe.outcome = 'settled'
         and pe.evidence->>'attempt_id' = $1
       order by pe.created_at desc, pe.telegram_charge_id desc
       limit 1`,
      [settledAttempt.id],
    );
    const found = chargeRows.rows[0];
    if (found) {
      charge = {
        telegram_charge_id: found.telegram_charge_id,
        payer_telegram_id: found.payer_telegram_id,
        amount: settledAttempt.amount,
      };
    }
  }
  if (charge) {
    const existingAttempt = await tx.query(
      "select 1 from refund_attempts where telegram_charge_id = $1 limit 1",
      [charge.telegram_charge_id],
    );
    if (existingAttempt.rows.length > 0) {
      charge = undefined;
    }
  }
  if (!charge && totalRemaining === 0) {
    return null;
  }

  const requestId = randomUUID();
  const attemptId = charge ? randomUUID() : null;
  await tx.query(
    "insert into refund_requests (id, order_id, status) values ($1, $2, $3)",
    [requestId, orderId, charge ? "requested" : "confirmed"],
  );
  if (charge && attemptId) {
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
      [grantId, customerId, row.source, take, at],
    );
    await tx.query(
      "insert into wallet_refund_allocations (id, refund_request_id, order_id, spend_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
      [randomUUID(), requestId, orderId, row.id, grantId, take, at],
    );
    need -= take;
  }
  return charge && attemptId
    ? {
        requestId,
        attemptId,
        chargeId: charge.telegram_charge_id,
        payerTelegramId: Number(charge.payer_telegram_id),
      }
    : null;
};

export const completeXtrRefund = async (
  database: PGlite,
  pending: RevisionClosureRefundPending,
  botToken: string,
): Promise<number> => {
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
      await database.transaction(async (tx) => {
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
      return 503;
    }
    return 503;
  }
  if (!confirmed) {
    try {
      await database.transaction(async (tx) => {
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
      return 503;
    }
    return 502;
  }
  try {
    await database.transaction(async (tx) => {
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
    return 503;
  }
  return 200;
};

const conflictResult: MutationResult = {
  status: 409,
  outcome: "conflict",
  customerId: null,
};

export function createPrivateDrfHandler({
  workloadCredential,
  database,
  ingressLimit,
  now = () => new Date(),
  enqueueWork,
  botToken,
  archiveChatId,
  redeemGiftCode,
  topUpLimits,
}: PrivateDrfHandlerOptions) {
  let schemaReady: Promise<unknown> | undefined;
  const windows = new Map<number, { start: number; count: number }>();
  const ensureSchema = () => (schemaReady ??= database.exec(SCHEMA));

  const recordDraftCleanup = async (tx: Tx, draftId: string, customerId: string) => {
    const workId = randomUUID();
    await tx.query(
      "insert into work_items (id, kind, draft_id, customer_id) values ($1, 'draft_cleanup', $2, $3)",
      [workId, draftId, customerId],
    );
    return workId;
  };

  const sameRequest = (stored: StoredIdempotencyRow, hash: string) =>
    stored.request_hash === hash;

  const redeemGiftCodeInTransaction = async (
    tx: Tx,
    customerId: string,
    code: string,
  ): Promise<GiftCodeRedemptionResult> => {
    const gift = await tx.query<{
      amount: number | string;
      expires_at: Date | string | null;
      redeemed_at: Date | string | null;
    }>(
      "select amount, expires_at, redeemed_at from gift_codes where code = $1 for update",
      [code],
    );
    const row = gift.rows[0];
    if (!row || row.redeemed_at !== null) {
      return { outcome: "rejected" };
    }
    if (
      row.expires_at !== null &&
      now().getTime() >= new Date(row.expires_at).getTime()
    ) {
      return { outcome: "rejected" };
    }
    const amount = Number(row.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return { outcome: "rejected" };
    }
    await tx.query(
      "select id from customers where id = $1 for update",
      [customerId],
    );
    await tx.query(
      "update gift_codes set redeemed_by = $2, redeemed_at = $3 where code = $1 and redeemed_at is null",
      [code, customerId, now()],
    );
    await tx.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', $3, $4)",
      [randomUUID(), customerId, amount, now()],
    );
    return { outcome: "redeemed", creditedStars: amount };
  };

  const storedResult = (stored: StoredIdempotencyRow): MutationResult => ({
    status: stored.status ?? 409,
    outcome: stored.outcome ?? "conflict",
    customerId: stored.customer_id,
    approvalToken: stored.approval_token ?? undefined,
  });

  const performMutation = async (
    tx: Tx,
    actorId: number,
    phone: string,
  ): Promise<MutationResult> => {
    const association = await tx.query<{ customer_id: string }>(
      "select customer_id from customer_associations where telegram_id = $1 and active = true",
      [actorId],
    );
    if (association.rows.length > 0) {
      return {
        status: 200,
        outcome: "customer_active",
        customerId: association.rows[0].customer_id,
      };
    }

    const existingCustomer = await tx.query<{ id: string }>(
      "select id from customers where phone = $1",
      [phone],
    );
    if (existingCustomer.rows.length > 0) {
      const customerId = existingCustomer.rows[0].id;
      const incumbent = await tx.query<{ telegram_id: string }>(
        "select telegram_id from customer_associations where customer_id = $1 and active = true limit 1",
        [customerId],
      );
      if (incumbent.rows.length > 0) {
        const approvalToken = randomBytes(24).toString("base64url");
        const expiresAt = new Date(now().getTime() + 15 * 60 * 1000);
        await tx.query(
          "insert into pending_transfers (approval_token, customer_id, incumbent_telegram_id, new_telegram_id, expires_at) values ($1, $2, $3, $4, $5)",
          [approvalToken, customerId, incumbent.rows[0].telegram_id, actorId, expiresAt],
        );
        return {
          status: 202,
          outcome: "transfer_pending",
          customerId: null,
          approvalToken,
        };
      }
      return { status: 202, outcome: "transfer_pending", customerId: null };
    }

    const customerId = randomUUID();
    const insertedCustomer = await tx.query(
      "insert into customers (id, phone) values ($1, $2) on conflict (phone) do nothing returning id",
      [customerId, phone],
    );
    if (insertedCustomer.rows.length === 0) {
      return conflictResult;
    }
    const insertedAssociation = await tx.query(
      "insert into customer_associations (telegram_id, customer_id, active) values ($1, $2, true) on conflict (telegram_id) do update set customer_id = excluded.customer_id, active = true returning telegram_id",
      [actorId, customerId],
    );
    if (insertedAssociation.rows.length === 0) {
      return conflictResult;
    }
    await tx.query(
      "update referrals set referred_customer_id = $2 where referred_telegram_id = $1 and referred_customer_id is null and referrer_customer_id <> $2",
      [actorId, customerId],
    );
    return { status: 200, outcome: "customer_active", customerId };
  };

  const respond = (result: MutationResult): Response => {
    if (result.outcome === "transfer_pending") {
      return Response.json(
        result.approvalToken
          ? { outcome: "transfer_pending", approval_token: result.approvalToken }
          : { outcome: "transfer_pending" },
        { status: 202 },
      );
    }
    if (result.status === 409 || !result.customerId) {
      return Response.json({ outcome: "conflict" }, { status: 409 });
    }
    return Response.json(
      { outcome: result.outcome, customer: { id: result.customerId } },
      { status: result.status },
    );
  };

  return async function handlePrivateRequest(request: Request): Promise<Response> {
    if (!credentialsMatch(request.headers.get("authorization") ?? "", workloadCredential)) {
      return new Response(null, { status: 401 });
    }

    const url = new URL(request.url);
    if (
      request.method !== "POST" ||
      (url.pathname !== "/private/v1/catalog/prices" &&
        url.pathname !== "/private/v1/intake" &&
        url.pathname !== "/private/v1/intake/read" &&
        url.pathname !== "/private/v1/customer-identity/verify-contact" &&
        url.pathname !== "/private/v1/customer-identity/authorize" &&
        url.pathname !== "/private/v1/customer-identity/approve-transfer" &&
        url.pathname !== "/private/v1/customer-identity/open-commerce-attempt" &&
        url.pathname !== "/private/v1/customer-identity/read-commerce-attempt" &&
        url.pathname !== "/private/v1/customer-identity/resolve-destination" &&
        url.pathname !== "/private/v1/customer-identity/pre-checkout-eligibility" &&
        url.pathname !== "/private/v1/payments/start-settlement" &&
        url.pathname !== "/private/v1/payments/checkout" &&
        url.pathname !== "/private/v1/payments/events" &&
        url.pathname !== "/private/v1/orders/status" &&
        url.pathname !== "/private/v1/orders/history" &&
        url.pathname !== "/private/v1/orders/title" &&
        url.pathname !== "/private/v1/revision-requests" &&
        url.pathname !== "/private/v1/wallet" &&
        url.pathname !== "/private/v1/referrals" &&
        url.pathname !== "/private/v1/work/sweep" &&
        url.pathname !== "/private/v1/work/process")
    ) {
      return new Response(null, { status: 404 });
    }

    if (url.pathname === "/private/v1/work/sweep") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (body.action !== "sweep-due-work") {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const dueWork = await database.transaction(async (tx) => {
          const expired = await tx.query<{ id: string; customer_id: string }>(
            "select id, customer_id from order_drafts where expires_at <= $1",
            [now()],
          );
          for (const row of expired.rows) {
            await recordDraftCleanup(tx, row.id, row.customer_id);
            await tx.query(
              "update wallet_holds set status = 'released' where customer_id = $1 and status = 'active' and attempt_id in (select id from settlement_attempts where draft_id = $2)",
              [row.customer_id, row.id],
            );
            await tx.query(
              "update settlement_attempts set status = 'invalidated' where draft_id = $1 and status = 'active'",
              [row.id],
            );
            await tx.query("delete from staged_files where draft_id = $1", [row.id]);
            await tx.query("delete from order_drafts where id = $1", [row.id]);
          }
          const orphans = await tx.query<{
            id: string;
            draft_id: string;
            customer_id: string;
          }>(
            "select s.id, s.draft_id, s.customer_id from staged_files s left join order_drafts d on d.id = s.draft_id where (d.id is null and not exists (select 1 from orders o where o.draft_id = s.draft_id)) or (d.id is not null and coalesce(d.answers->'source_document'->>'staged_id', '') <> s.id and coalesce(d.answers->'comments'->>'staged_id', '') <> s.id and coalesce(d.answers->'proposal'->>'staged_id', '') <> s.id and coalesce(d.answers->'findings_chapter_file'->>'staged_id', '') <> s.id and coalesce(d.answers->'study_data_file'->>'staged_id', '') <> s.id)",
          );
          for (const row of orphans.rows) {
            const workId = randomUUID();
            await tx.query(
              "insert into work_items (id, kind, draft_id, customer_id) values ($1, 'staged_file_cleanup', $2, $3)",
              [workId, row.draft_id, row.customer_id],
            );
            await tx.query("delete from staged_files where id = $1", [row.id]);
          }
          const work = await tx.query<{
            id: string;
            kind: string;
            draft_id: string | null;
            customer_id: string | null;
            order_id: string | null;
          }>(
            "select id, kind, draft_id, customer_id, order_id from work_items where status = 'pending' order by created_at, id",
          );
          return work.rows.map((row) => ({
            id: row.id,
            kind: row.kind,
            draft_id: row.draft_id,
            customer_id: row.customer_id,
            order_id: row.order_id,
          }));
        });
        return Response.json(
          { outcome: "due_work_swept", due_work: dueWork },
          { status: 200 },
        );
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/work/process") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (
        body.action !== "process-work" ||
        typeof body.work_id !== "string" ||
        body.work_id.length === 0
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const workRows = await database.query<{
          id: string;
          kind: string;
          draft_id: string | null;
          customer_id: string | null;
          order_id: string | null;
          revision_request_id: string | null;
          status: string;
        }>(
          "select id, kind, draft_id, customer_id, order_id, revision_request_id, status from work_items where id = $1",
          [body.work_id],
        );
        const work = workRows.rows[0];
        if (!work) {
          return Response.json({ outcome: "not_found" }, { status: 404 });
        }
        if (work.status !== "pending") {
          return Response.json({ outcome: "already_processed" }, { status: 200 });
        }
        if (work.kind === "readiness_notice") {
          if (!botToken) {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          if (!work.order_id || !work.customer_id) {
            return Response.json(
              { outcome: "unsupported_work" },
              { status: 422 },
            );
          }
          const orderRows = await database.query<{
            status: string;
            package_name: string | null;
          }>(
            "select o.status, d.package_name from orders o left join deliverables d on d.order_id = o.id and d.version = o.selected_deliverable_version where o.id = $1",
            [work.order_id],
          );
          const orderStatus = orderRows.rows[0]?.status;
          if (
            orderStatus &&
            orderStatus !== "awaiting_final_payment" &&
            orderStatus !== "awaiting_delivery"
          ) {
            await database.query(
              "update work_items set status = 'failed' where id = $1 and status = 'pending'",
              [body.work_id],
            );
            return Response.json(
              { outcome: "notification_blocked" },
              { status: 409 },
            );
          }
          const packageName = orderRows.rows[0]?.package_name;
          const notice =
            packageName === "paper.zip"
              ? "مقاله شما آماده است!"
              : packageName === "thesis.zip"
                ? "پایان‌نامه شما آماده است!"
                : packageName === "proposal.zip"
                  ? "پروپوزال شما آماده است!"
                  : null;
          if (!notice) {
            return Response.json(
              { outcome: "unsupported_work" },
              { status: 422 },
            );
          }
          const associationRows = await database.query<{
            telegram_id: number | string;
          }>(
            "select telegram_id from customer_associations where customer_id = $1 and active = true limit 1",
            [work.customer_id],
          );
          const telegramId = Number(associationRows.rows[0]?.telegram_id);
          if (!Number.isSafeInteger(telegramId)) {
            return Response.json(
              { outcome: "unsupported_work" },
              { status: 422 },
            );
          }
          let messageResponse: Response;
          try {
            messageResponse = await fetch(
              `https://api.telegram.org/bot${botToken}/sendMessage`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ chat_id: telegramId, text: notice }),
              },
            );
          } catch {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          let messageResult: { ok?: boolean } | null = null;
          try {
            messageResult = (await messageResponse.json()) as typeof messageResult;
          } catch {
            messageResult = null;
          }
          if (!messageResponse.ok || messageResult?.ok !== true) {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          const completed = await database.transaction(async (tx) => {
            const updated = await tx.query<{ id: string }>(
              "update work_items set status = 'completed' where id = $1 and status = 'pending' returning id",
              [body.work_id],
            );
            return updated.rows.length > 0;
          });
          return Response.json(
            {
              outcome: completed ? "notification_sent" : "already_processed",
            },
            { status: 200 },
          );
        }
        if (work.kind === "delivery" || work.kind === "revision_delivery") {
          const isRevisionDelivery = work.kind === "revision_delivery";
          if (!botToken) {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          if (
            !work.order_id ||
            !work.customer_id ||
            (isRevisionDelivery && !work.revision_request_id)
          ) {
            return Response.json(
              { outcome: "unsupported_work" },
              { status: 422 },
            );
          }
          const orderId = work.order_id;
          const customerId = work.customer_id;
          const revisionRequestId = work.revision_request_id;
          const readDeliveryTarget = async (): Promise<
            | { response: Response }
            | {
                order: { archive_file_id: string };
                destination: number;
              }
          > => {
            let archiveFileId: string | null | undefined;
            if (isRevisionDelivery) {
              const revisionRows = await database.query<{
                revision_status: string;
                archive_file_id: string | null;
              }>(
                "select rr.status as revision_status, d.archive_file_id from revision_requests rr join orders o on o.id = rr.order_id left join deliverables d on d.order_id = o.id and d.revision_request_id = rr.id where rr.id = $1 and rr.order_id = $2 and o.customer_id = $3 order by d.version desc limit 1",
                [revisionRequestId, orderId, customerId],
              );
              const revision = revisionRows.rows[0];
              if (!revision || revision.revision_status !== "confirmed") {
                return {
                  response: Response.json(
                    { outcome: "delivery_blocked" },
                    { status: 409 },
                  ),
                };
              }
              archiveFileId = revision.archive_file_id;
            } else {
              const orderRows = await database.query<{
                status: string;
                selected_deliverable_version: number | string | null;
                archive_file_id: string | null;
              }>(
                "select o.status, o.selected_deliverable_version, d.archive_file_id from orders o left join deliverables d on d.order_id = o.id and d.version = o.selected_deliverable_version where o.id = $1 and o.customer_id = $2",
                [orderId, customerId],
              );
              const order = orderRows.rows[0];
              if (!order || order.selected_deliverable_version == null) {
                return {
                  response: Response.json(
                    { outcome: "unsupported_work" },
                    { status: 422 },
                  ),
                };
              }
              if (!order.archive_file_id) {
                return {
                  response: Response.json(
                    { outcome: "delivery_blocked" },
                    { status: 409 },
                  ),
                };
              }
              const installmentRows = await database.query<{
                kind: string;
                status: string;
              }>(
                "select kind, status from installment_payments where order_id = $1",
                [orderId],
              );
              const settledKinds = new Set(
                installmentRows.rows
                  .filter((row) => row.status === "settled")
                  .map((row) => row.kind),
              );
              if (
                order.status !== "awaiting_delivery" ||
                !settledKinds.has("deposit") ||
                !settledKinds.has("final_payment")
              ) {
                return {
                  response: Response.json(
                    { outcome: "delivery_blocked" },
                    { status: 409 },
                  ),
                };
              }
              archiveFileId = order.archive_file_id;
            }
            if (!archiveFileId) {
              return {
                response: Response.json(
                  { outcome: "delivery_blocked" },
                  { status: 409 },
                ),
              };
            }
            const associationRows = await database.query<{
              telegram_id: number | string;
            }>(
              "select telegram_id from customer_associations where customer_id = $1 and active = true limit 1",
              [customerId],
            );
            const destination = Number(associationRows.rows[0]?.telegram_id);
            if (!Number.isSafeInteger(destination)) {
              return {
                response: Response.json(
                  { outcome: "delivery_blocked" },
                  { status: 409 },
                ),
              };
            }
            return {
              order: { archive_file_id: archiveFileId },
              destination,
            };
          };
          const blockWork = async (response: Response): Promise<Response> => {
            await database.query(
              "update work_items set status = 'failed' where id = $1 and status in ('pending', 'in_progress')",
              [body.work_id],
            );
            return response;
          };
          const initialTarget = await readDeliveryTarget();
          if ("response" in initialTarget) {
            return blockWork(initialTarget.response);
          }
          const claimed = await database.query<{ id: string }>(
            "update work_items set status = 'in_progress' where id = $1 and status = 'pending' returning id",
            [body.work_id],
          );
          if (claimed.rows.length === 0) {
            return Response.json({ outcome: "already_processed" }, { status: 200 });
          }
          const target = await readDeliveryTarget();
          if ("response" in target) {
            return blockWork(target.response);
          }
          const { order, destination } = target;
          const attemptId = randomUUID();
          await database.query(
            "insert into delivery_attempts (id, work_id, customer_id, destination_chat_id, archive_file_id, status) values ($1, $2, $3, $4, $5, 'in_flight')",
            [
              attemptId,
              body.work_id,
              customerId,
              destination,
              order.archive_file_id,
            ],
          );
          let response: Response;
          try {
            response = await fetch(
              `https://api.telegram.org/bot${botToken}/sendDocument`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  chat_id: destination,
                  document: order.archive_file_id,
                }),
              },
            );
          } catch {
            await database.query(
              "update work_items set status = 'review' where id = $1 and status = 'in_progress' returning id",
              [body.work_id],
            );
            await database.query(
              "update delivery_attempts set status = 'review' where id = $1 and status = 'in_flight' returning id",
              [attemptId],
            );
            return Response.json(
              { outcome: "delivery_review" },
              { status: 503 },
            );
          }
          let result: {
            ok?: boolean;
            result?: {
              message_id?: unknown;
              chat?: { id?: unknown; type?: unknown };
              document?: { file_id?: unknown };
            };
          } | null = null;
          try {
            result = (await response.json()) as typeof result;
          } catch {
            result = null;
          }
          if (response.status === 504 || response.status === 408) {
            await database.query(
              "update work_items set status = 'review' where id = $1 and status = 'in_progress' returning id",
              [body.work_id],
            );
            await database.query(
              "update delivery_attempts set status = 'review' where id = $1 and status = 'in_flight' returning id",
              [attemptId],
            );
            return Response.json(
              { outcome: "delivery_review" },
              { status: 503 },
            );
          }
          if (result?.ok === false) {
            await database.query(
              "update work_items set status = 'failed' where id = $1 and status = 'in_progress' returning id",
              [body.work_id],
            );
            await database.query(
              "update delivery_attempts set status = 'failed' where id = $1 and status = 'in_flight' returning id",
              [attemptId],
            );
            return Response.json(
              { outcome: "delivery_failed" },
              { status: 502 },
            );
          }
          if (!response.ok || result?.ok !== true) {
            await database.query(
              "update work_items set status = 'review' where id = $1 and status = 'in_progress' returning id",
              [body.work_id],
            );
            await database.query(
              "update delivery_attempts set status = 'review' where id = $1 and status = 'in_flight' returning id",
              [attemptId],
            );
            return Response.json(
              { outcome: "delivery_review" },
              { status: 503 },
            );
          }
          if (
            Number(result.result?.chat?.id) !== destination ||
            result.result?.chat?.type !== "private" ||
            result.result?.document?.file_id !== order.archive_file_id
          ) {
            await database.query(
              "update work_items set status = 'review' where id = $1 and status = 'in_progress' returning id",
              [body.work_id],
            );
            await database.query(
              "update delivery_attempts set status = 'review' where id = $1 and status = 'in_flight' returning id",
              [attemptId],
            );
            return Response.json(
              { outcome: "delivery_review" },
              { status: 409 },
            );
          }
          const deliveredAt = now();
          const closesAt = addOneTehranMonth(deliveredAt);
          const completed = await database.transaction(async (tx) => {
            const updatedWork = await tx.query<{ id: string }>(
              "update work_items set status = 'completed' where id = $1 and status = 'in_progress' returning id",
              [body.work_id],
            );
            if (updatedWork.rows.length === 0) {
              return false;
            }
            await tx.query(
              "update delivery_attempts set status = 'succeeded', telegram_message_id = $2, evidence = $3::jsonb where id = $1 and status = 'in_flight' returning id",
              [attemptId, Number(result.result?.message_id), JSON.stringify(result.result)],
            );
            if (isRevisionDelivery) {
              const updatedRevision = await tx.query<{ id: string }>(
                "update revision_requests set status = 'delivered', delivered_at = coalesce(delivered_at, $3) where id = $1 and order_id = $2 and status = 'confirmed' returning id",
                [revisionRequestId, work.order_id, deliveredAt],
              );
              if (updatedRevision.rows.length === 0) {
                throw new Error("revision_request_not_confirmed");
              }
              return true;
            }
            const updatedOrder = await tx.query<{ id: string }>(
              "update orders set status = 'delivered', version = version + 1, first_delivered_at = coalesce(first_delivered_at, $2), free_revision_closes_at = coalesce(free_revision_closes_at, $3) where id = $1 and status = 'awaiting_delivery' returning id",
              [work.order_id, deliveredAt, closesAt],
            );
            if (updatedOrder.rows.length === 0) {
              throw new Error("order_not_awaiting_delivery");
            }
            await grantReferralReward(tx, work.order_id, deliveredAt);
            return true;
          });
          return Response.json(
            {
              outcome: completed
                ? isRevisionDelivery
                  ? "revision_delivered"
                  : "deliverable_delivered"
                : "already_processed",
            },
            { status: 200 },
          );
        }
        if (work.kind !== "order_archive") {
          return Response.json({ outcome: "unsupported_work" }, { status: 422 });
        }
        if (!botToken || typeof archiveChatId !== "number") {
          return Response.json(
            { outcome: "dependency_unavailable" },
            { status: 503 },
          );
        }
        const stagedRows = await database.query<{
          id: string;
          content_type: string;
          byte_length: number;
          bytes: Uint8Array;
        }>(
          "select id, content_type, byte_length, bytes from staged_files where draft_id = $1 order by created_at, id",
          [work.draft_id],
        );
        const extensionByType: Record<string, string> = {
          "application/pdf": "pdf",
          [DOCX_MIME]: "docx",
          [XLSX_MIME]: "xlsx",
          [SAV_MIME]: "sav",
          "text/csv": "csv",
        };
        const registrations: Array<{
          id: string;
          content_type: string;
          byte_length: number;
          telegram_file_id: string;
        }> = [];
        for (const staged of stagedRows.rows) {
          const form = new FormData();
          form.append("chat_id", String(archiveChatId));
          form.append(
            "document",
            new Blob([new Uint8Array(staged.bytes)], {
              type: staged.content_type,
            }),
            `${staged.id}.${extensionByType[staged.content_type] ?? "bin"}`,
          );
          let response: Response;
          try {
            response = await fetch(
              `https://api.telegram.org/bot${botToken}/sendDocument`,
              { method: "POST", body: form },
            );
          } catch {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          let result: {
            ok?: boolean;
            result?: { document?: { file_id?: unknown } };
          } | null = null;
          try {
            result = (await response.json()) as typeof result;
          } catch {
            result = null;
          }
          if (!response.ok || !result?.ok) {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          const telegramFileId = result.result?.document?.file_id;
          if (typeof telegramFileId === "string" && telegramFileId.length > 0) {
            registrations.push({
              id: staged.id,
              content_type: staged.content_type,
              byte_length: Number(staged.byte_length),
              telegram_file_id: telegramFileId,
            });
          }
        }
        const completed = await database.transaction(async (tx) => {
          const updated = await tx.query<{ id: string }>(
            "update work_items set status = 'completed' where id = $1 and status = 'pending' returning id",
            [body.work_id],
          );
          if (updated.rows.length === 0) {
            return false;
          }
          if (work.draft_id) {
            if (registrations.length > 0) {
              const orderRows = await tx.query<{ id: string }>(
                "select id from orders where draft_id = $1",
                [work.draft_id],
              );
              const orderId = orderRows.rows[0]?.id;
              if (!orderId) {
                throw new Error("order_not_found");
              }
              for (const registration of registrations) {
                await tx.query(
                  "insert into order_files (id, order_id, draft_id, content_type, byte_length, telegram_file_id, created_at) values ($1, $2, $3, $4, $5, $6, $7) on conflict (id) do nothing",
                  [
                    registration.id,
                    orderId,
                    work.draft_id,
                    registration.content_type,
                    registration.byte_length,
                    registration.telegram_file_id,
                    now(),
                  ],
                );
              }
            }
            await tx.query("delete from staged_files where draft_id = $1", [
              work.draft_id,
            ]);
          }
          return true;
        });
        return Response.json(
          { outcome: completed ? "archive_registered" : "already_processed" },
          { status: 200 },
        );
      } catch {
        return Response.json(
          { outcome: "dependency_unavailable" },
          { status: 503 },
        );
      }
    }

    if (url.pathname === "/private/v1/catalog/prices") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (body.action !== "read-prices") {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        const services = await readCatalog(database);
        return Response.json({ outcome: "prices_read", services }, { status: 200 });
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/wallet") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private"
      ) {
        return Response.json({ outcome: "invalid_context" }, { status: 422 });
      }
      if (body.chat?.id !== actorId) {
        return Response.json({ outcome: "forbidden" }, { status: 403 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length === 0) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        const customerId = association.rows[0].customer_id;
        if (body.action === "redeem-gift-code") {
          const code = typeof body.code === "string" ? body.code.trim() : "";
          if (
            typeof body.update_id !== "number" ||
            !Number.isSafeInteger(body.update_id) ||
            code.length === 0
          ) {
            return Response.json({ outcome: "invalid_request" }, { status: 422 });
          }
          const idempotencyKey = request.headers.get("idempotency-key");
          const expectedIdempotencyKey = `${body.update_id}:${body.action}`;
          if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
            return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
          }
          const requestHash = createHash("sha256")
            .update(
              JSON.stringify([
                body.update_id,
                body.action,
                actorId,
                body.chat?.id ?? null,
                body.chat?.type,
                code,
              ]),
            )
            .digest("hex");
          const redemption = await database.transaction(
            async (
              tx,
            ): Promise<
              | { outcome: "gift_code_rejected" }
              | { outcome: "gift_code_redeemed"; creditedStars: number }
              | { outcome: "conflict" }
            > => {
              const reserved = await tx.query(
                "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
                [idempotencyKey, requestHash],
              );
              if (reserved.rows.length === 0) {
                const existing = await tx.query<StoredIdempotencyRow>(
                  "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
                  [idempotencyKey],
                );
                const stored = existing.rows[0];
                if (!stored || !sameRequest(stored, requestHash)) {
                  return { outcome: "conflict" };
                }
                if (stored.outcome === "gift_code_redeemed") {
                  const amountRow = await tx.query<{ amount: number | string }>(
                    "select amount from gift_codes where code = $1",
                    [code],
                  );
                  return {
                    outcome: "gift_code_redeemed",
                    creditedStars: Number(amountRow.rows[0]?.amount ?? 0),
                  };
                }
                return { outcome: "gift_code_rejected" };
              }
              const reject = async () => {
                await tx.query(
                  "update idempotency_keys set status = $2, outcome = $3, customer_id = $4 where idempotency_key = $1",
                  [idempotencyKey, 422, "gift_code_rejected", customerId],
                );
                return { outcome: "gift_code_rejected" as const };
              };
              const gift = await redeemGiftCodeInTransaction(
                tx,
                customerId,
                code,
              );
              if (gift.outcome !== "redeemed") {
                return reject();
              }
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4 where idempotency_key = $1",
                [idempotencyKey, 200, "gift_code_redeemed", customerId],
              );
              return {
                outcome: "gift_code_redeemed",
                creditedStars: gift.creditedStars,
              };
            },
          );
          if (redemption.outcome === "gift_code_rejected") {
            return Response.json({ outcome: "gift_code_rejected" }, { status: 422 });
          }
          if (redemption.outcome !== "gift_code_redeemed") {
            return Response.json({ outcome: "conflict" }, { status: 409 });
          }
          return Response.json(
            {
              outcome: "gift_code_redeemed",
              credited_stars: redemption.creditedStars,
            },
            { status: 200 },
          );
        }
        if (body.action === "start-topup") {
          const amount = body.amount;
          const minimum = Math.max(1, topUpLimits?.min ?? 1);
          const maximum = Math.min(10_000, topUpLimits?.max ?? 10_000);
          if (
            typeof body.update_id !== "number" ||
            !Number.isSafeInteger(body.update_id) ||
            typeof amount !== "number" ||
            !Number.isSafeInteger(amount) ||
            amount <= 0
          ) {
            return Response.json({ outcome: "invalid_request" }, { status: 422 });
          }
          if (amount < minimum || amount > maximum) {
            return Response.json({ outcome: "invalid_amount" }, { status: 422 });
          }
          const idempotencyKey = request.headers.get("idempotency-key");
          const expectedIdempotencyKey = `${body.update_id}:${body.action}`;
          if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
            return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
          }
          const requestHash = createHash("sha256")
            .update(
              JSON.stringify([
                body.update_id,
                body.action,
                actorId,
                body.chat?.id ?? null,
                body.chat?.type,
                amount,
              ]),
            )
            .digest("hex");
          type TopUpResult = {
            status: number;
            outcome: string;
            invoice?: unknown;
          };
          const parseInvoice = (value: unknown) =>
            typeof value === "string" ? JSON.parse(value) : value;
          const result = await database.transaction(
            async (tx): Promise<TopUpResult> => {
              const reserved = await tx.query(
                "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
                [idempotencyKey, requestHash],
              );
              if (reserved.rows.length === 0) {
                const existing = await tx.query<StoredIdempotencyRow>(
                  "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
                  [idempotencyKey],
                );
                const stored = existing.rows[0];
                if (!stored || !sameRequest(stored, requestHash) || !stored.attempt_id) {
                  return { status: 409, outcome: "conflict" };
                }
                const attempt = await tx.query<{ invoice: unknown }>(
                  "select invoice from settlement_attempts where id = $1",
                  [stored.attempt_id],
                );
                if (attempt.rows.length === 0) {
                  return { status: 409, outcome: "conflict" };
                }
                return {
                  status: stored.status ?? 409,
                  outcome: stored.outcome ?? "conflict",
                  invoice: parseInvoice(attempt.rows[0].invoice),
                };
              }
              const blocking = await tx.query(
                "select 1 from settlement_attempts a join pre_checkout_decisions d on d.attempt_id = a.payload_token and d.approved = true where a.customer_id = $1 and a.status = 'active' and a.subject like 'topup:%' and $2::timestamptz <= a.created_at + ($3 * interval '1 millisecond') limit 1",
                [
                  customerId,
                  now(),
                  NON_DEPOSIT_APPROVAL_WINDOW_MS + NON_DEPOSIT_SETTLEMENT_GRACE_MS,
                ],
              );
              if (blocking.rows.length > 0) {
                await tx.query("delete from idempotency_keys where idempotency_key = $1", [
                  idempotencyKey,
                ]);
                return { status: 409, outcome: "conflict" };
              }
              const attemptId = randomUUID();
              const payloadToken = randomBytes(18).toString("base64url");
              const invoice = {
                title: "افزایش موجودی کیف پول",
                description: "شارژ کیف پول با ستاره تلگرام",
                payload: payloadToken,
                provider_token: "",
                currency: "XTR",
                prices: [{ label: "افزایش موجودی", amount }],
              };
              await tx.query(
                "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, invoice, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)",
                [
                  attemptId,
                  customerId,
                  "",
                  `topup:${attemptId}`,
                  actorId,
                  "xtr",
                  amount,
                  payloadToken,
                  JSON.stringify(invoice),
                  now(),
                ],
              );
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, attempt_id = $5 where idempotency_key = $1",
                [idempotencyKey, 200, "invoice_issued", customerId, attemptId],
              );
              return { status: 200, outcome: "invoice_issued", invoice };
            },
          );
          if (result.outcome === "invoice_issued") {
            return Response.json(
              { outcome: "invoice_issued", invoice: result.invoice },
              { status: 200 },
            );
          }
          return Response.json({ outcome: "conflict" }, { status: 409 });
        }
        const balance = await database.query<{ spendable: number | string }>(
          "select (coalesce((select sum(amount) from wallet_grants where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_spends where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_holds where customer_id = $1 and status = 'active'), 0))::int as spendable",
          [customerId],
        );
        return Response.json(
          {
            outcome: "wallet_read",
            wallet: { spendable_stars: Number(balance.rows[0]?.spendable ?? 0) },
          },
          { status: 200 },
        );
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/referrals") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private"
      ) {
        return Response.json({ outcome: "invalid_context" }, { status: 422 });
      }
      if (body.chat?.id !== actorId) {
        return Response.json({ outcome: "forbidden" }, { status: 403 });
      }
      if (body.action === "capture-referral") {
        const referrerId = body.referrer_telegram_id;
        if (
          typeof referrerId !== "number" ||
          !Number.isSafeInteger(referrerId) ||
          referrerId <= 0
        ) {
          return Response.json({ outcome: "invalid_request" }, { status: 422 });
        }
        if (referrerId === actorId) {
          return Response.json({ outcome: "referral_ignored" }, { status: 200 });
        }
        try {
          await ensureSchema();
          const referrer = await database.query<{ customer_id: string }>(
            "select customer_id from customer_associations where telegram_id = $1 and active = true",
            [referrerId],
          );
          if (referrer.rows.length === 0) {
            return Response.json({ outcome: "referral_ignored" }, { status: 200 });
          }
          const referrerCustomerId = referrer.rows[0].customer_id;
          const actor = await database.query<{ customer_id: string }>(
            "select customer_id from customer_associations where telegram_id = $1 and active = true",
            [actorId],
          );
          const actorCustomerId = actor.rows[0]?.customer_id ?? null;
          if (actorCustomerId === referrerCustomerId) {
            return Response.json({ outcome: "referral_ignored" }, { status: 200 });
          }
          await database.query(
            "insert into referrals (referred_telegram_id, referrer_customer_id, referred_customer_id) values ($1, $2, $3) on conflict (referred_telegram_id) do update set referrer_customer_id = excluded.referrer_customer_id, referred_customer_id = excluded.referred_customer_id",
            [actorId, referrerCustomerId, actorCustomerId],
          );
          return Response.json({ outcome: "referral_recorded" }, { status: 200 });
        } catch {
          return Response.json(
            { outcome: "dependency_unavailable" },
            { status: 503 },
          );
        }
      }
      if (body.action !== "read-referral-stats") {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length === 0) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        const customerId = association.rows[0].customer_id;
        const invited = await database.query<{
          invited: number | string;
          qualifying: number | string;
          earned: number | string;
        }>(
          `select
             (select count(*)::int from referrals where referrer_customer_id = $1 and referred_customer_id is not null) as invited,
             (select count(*)::int from referral_rewards where referrer_customer_id = $1) as qualifying,
             (select coalesce(sum(amount), 0)::int from referral_rewards where referrer_customer_id = $1) as earned`,
          [customerId],
        );
        return Response.json(
          {
            outcome: "referral_stats_read",
            stats: {
              invited_customers: Number(invited.rows[0]?.invited ?? 0),
              qualifying_purchases: Number(invited.rows[0]?.qualifying ?? 0),
              earned_stars: Number(invited.rows[0]?.earned ?? 0),
            },
          },
          { status: 200 },
        );
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/customer-identity/authorize") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private"
      ) {
        return Response.json({ outcome: "invalid_context" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length > 0) {
          return Response.json(
            { outcome: "customer_active", customer: { id: association.rows[0].customer_id } },
            { status: 200 },
          );
        }
        return Response.json({ outcome: "verification_required" }, { status: 200 });
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/customer-identity/approve-transfer") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      const approvalToken = body.approval_token;
      if (
        body.action !== "approve-transfer" ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        typeof approvalToken !== "string" ||
        approvalToken.length === 0
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (body.chat?.type !== "private" || body.chat?.id !== actorId) {
        return Response.json({ outcome: "forbidden" }, { status: 403 });
      }
      const idempotencyKey = request.headers.get("idempotency-key");
      const expectedIdempotencyKey =
        typeof body.update_id === "number" && Number.isSafeInteger(body.update_id)
          ? `${body.update_id}:${body.action}`
          : null;
      if (!idempotencyKey || !expectedIdempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
        return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
      }
      const requestHash = createHash("sha256")
        .update(
          JSON.stringify([
            body.update_id ?? null,
            body.action,
            actorId,
            body.chat?.id ?? null,
            body.chat?.type,
            approvalToken,
          ]),
        )
        .digest("hex");
      try {
        await ensureSchema();
        const result = await database.transaction(async (tx) => {
          const reserved = await tx.query(
            "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
            [idempotencyKey, requestHash],
          );
          if (reserved.rows.length === 0) {
            const existing = await tx.query<StoredIdempotencyRow>(
              "select request_hash, status, outcome, customer_id, approval_token from idempotency_keys where idempotency_key = $1",
              [idempotencyKey],
            );
            const stored = existing.rows[0];
            if (!stored || !sameRequest(stored, requestHash)) {
              return conflictResult;
            }
            return storedResult(stored);
          }
          const association = await tx.query<{ customer_id: string }>(
            "select customer_id from customer_associations where telegram_id = $1 and active = true",
            [actorId],
          );
          if (association.rows.length === 0) {
            await tx.query("delete from idempotency_keys where idempotency_key = $1", [
              idempotencyKey,
            ]);
            return { status: 403, outcome: "forbidden", customerId: null };
          }
          const customerId = association.rows[0].customer_id;
          const pending = await tx.query<{ new_telegram_id: string }>(
            "select new_telegram_id from pending_transfers where approval_token = $1 and status = 'pending' and customer_id = $2 and incumbent_telegram_id = $3 and expires_at > $4",
            [approvalToken, customerId, actorId, now()],
          );
          if (pending.rows.length === 0) {
            await tx.query("delete from idempotency_keys where idempotency_key = $1", [
              idempotencyKey,
            ]);
            return { status: 404, outcome: "not_found", customerId: null };
          }
          const linkedElsewhere = await tx.query(
            "select 1 from customer_associations where telegram_id = $1 and active = true and customer_id <> $2",
            [pending.rows[0].new_telegram_id, customerId],
          );
          if (linkedElsewhere.rows.length > 0) {
            await tx.query("delete from idempotency_keys where idempotency_key = $1", [
              idempotencyKey,
            ]);
            return conflictResult;
          }
          await tx.query(
            "update customer_associations set active = false where telegram_id = $1",
            [actorId],
          );
          await tx.query(
            "insert into customer_associations (telegram_id, customer_id, active) values ($1, $2, true) on conflict (telegram_id) do update set customer_id = excluded.customer_id, active = true",
            [pending.rows[0].new_telegram_id, customerId],
          );
          await tx.query(
            "update referrals set referred_customer_id = $2 where referred_telegram_id = $1 and referred_customer_id is null and referrer_customer_id <> $2",
            [pending.rows[0].new_telegram_id, customerId],
          );
          await tx.query(
            "update commerce_attempts set status = 'ineligible' where status = 'unpaid' and customer_id = $1 and payer_telegram_id = $2",
            [customerId, actorId],
          );
          await tx.query(
            "update wallet_holds set status = 'released' where status = 'active' and attempt_id in (select id from settlement_attempts where customer_id = $1 and payer_telegram_id = $2 and status = 'active')",
            [customerId, actorId],
          );
          await tx.query(
            "update settlement_attempts set status = 'invalidated' where customer_id = $1 and payer_telegram_id = $2 and status = 'active'",
            [customerId, actorId],
          );
          await tx.query(
            "update pending_transfers set status = 'invalidated' where status = 'pending' and customer_id = $2 and incumbent_telegram_id = $3 and approval_token <> $1",
            [approvalToken, customerId, actorId],
          );
          await tx.query(
            "update pending_transfers set status = 'used' where approval_token = $1",
            [approvalToken],
          );
          const mutation: MutationResult = {
            status: 200,
            outcome: "transfer_approved",
            customerId,
          };
          await tx.query(
            "update idempotency_keys set status = $2, outcome = $3, customer_id = $4 where idempotency_key = $1",
            [idempotencyKey, mutation.status, mutation.outcome, mutation.customerId],
          );
          return mutation;
        });
        if (result.outcome === "transfer_approved") {
          return Response.json({ outcome: "transfer_approved" }, { status: 200 });
        }
        if (result.status === 403) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        if (result.status === 404) {
          return Response.json({ outcome: "not_found" }, { status: 404 });
        }
        return Response.json({ outcome: "conflict" }, { status: 409 });
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/intake/read") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        body.action !== "read-intake" ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        body.chat?.id !== actorId
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const draft = await database.query<OrderDraftRow>(
          "select d.id, d.customer_id, d.service, d.version, d.step, d.started_at, d.expires_at, d.answers, d.offer, d.quote from order_drafts d join customer_associations ca on ca.customer_id = d.customer_id and ca.telegram_id = $1 and ca.active = true",
          [actorId],
        );
        if (draft.rows.length === 0) {
          return Response.json({ outcome: "not_found" }, { status: 404 });
        }
        if (now().getTime() >= new Date(draft.rows[0].expires_at).getTime()) {
          return Response.json({ outcome: "draft_expired" }, { status: 409 });
        }
        return Response.json(
          { outcome: "draft_read", draft: draftView(draft.rows[0]) },
          { status: 200 },
        );
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/intake") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;

      if (body.action === "select-offer") {
        const draftId = body.draft_id;
        const version = body.version;
        const option = body.option;
        if (
          typeof actorId !== "number" ||
          !Number.isSafeInteger(actorId) ||
          body.chat?.type !== "private" ||
          body.chat?.id !== actorId ||
          typeof body.update_id !== "number" ||
          !Number.isSafeInteger(body.update_id) ||
          typeof draftId !== "string" ||
          draftId.length === 0 ||
          typeof version !== "number" ||
          !Number.isSafeInteger(version) ||
          (option !== "standard" && option !== "rush")
        ) {
          return Response.json({ outcome: "invalid_request" }, { status: 422 });
        }
        const idempotencyKey = request.headers.get("idempotency-key");
        const expectedIdempotencyKey = `${body.update_id}:select-offer`;
        if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
          return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
        }
        const requestHash = createHash("sha256")
          .update(
            JSON.stringify([
              body.update_id,
              body.action,
              actorId,
              body.chat?.id ?? null,
              body.chat?.type,
              draftId,
              version,
              option,
            ]),
          )
          .digest("hex");
        type SelectResult = {
          status: number;
          outcome: string;
          draft?: ReturnType<typeof draftView>;
          quote?: unknown;
        };
        try {
          await ensureSchema();
          await ensurePriceCatalog(database);
          const result = await database.transaction(
            async (tx): Promise<SelectResult> => {
              const reserved = await tx.query(
                "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
                [idempotencyKey, requestHash],
              );
              if (reserved.rows.length === 0) {
                const existing = await tx.query<StoredIdempotencyRow>(
                  "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
                  [idempotencyKey],
                );
                const stored = existing.rows[0];
                if (!stored || !sameRequest(stored, requestHash)) {
                  return { status: 409, outcome: "conflict" };
                }
                const draft = stored.draft_id
                  ? await tx.query<OrderDraftRow>(
                      "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
                      [stored.draft_id],
                    )
                  : { rows: [] as OrderDraftRow[] };
                const view = draft.rows[0] ? draftView(draft.rows[0]) : undefined;
                return {
                  status: stored.status ?? 409,
                  outcome: stored.outcome ?? "conflict",
                  draft: view,
                  quote: view?.quote ?? undefined,
                };
              }
              const release = () =>
                tx.query("delete from idempotency_keys where idempotency_key = $1", [
                  idempotencyKey,
                ]);
              const association = await tx.query<{ customer_id: string }>(
                "select customer_id from customer_associations where telegram_id = $1 and active = true",
                [actorId],
              );
              if (association.rows.length === 0) {
                await release();
                return { status: 403, outcome: "forbidden" };
              }
              const customerId = association.rows[0].customer_id;
              const draft = await tx.query<OrderDraftRow>(
                "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
                [draftId],
              );
              const row = draft.rows[0];
              if (!row || row.customer_id !== customerId) {
                await release();
                return { status: 404, outcome: "not_found" };
              }
              if (now().getTime() >= new Date(row.expires_at).getTime()) {
                await release();
                return { status: 409, outcome: "draft_expired" };
              }
              if (Number(row.version) !== version) {
                await release();
                return { status: 409, outcome: "stale_version" };
              }
              const existingQuote = parseJsonValue(row.quote);
              if (existingQuote && typeof existingQuote === "object") {
                await tx.query(
                  "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                  [idempotencyKey, 200, "quote_locked", customerId, draftId],
                );
                return {
                  status: 200,
                  outcome: "quote_locked",
                  draft: draftView(row),
                  quote: existingQuote,
                };
              }
              const currentOffer = parseJsonValue(row.offer) as
                | {
                    alternatives?: {
                      standard?: { total?: number; delivery_days?: number };
                      rush?: { total?: number; delivery_days?: number };
                    };
                  }
                | null;
              if (row.step !== "price_offer" || !currentOffer?.alternatives) {
                await release();
                return { status: 422, outcome: "invalid_offer" };
              }
              const answers =
                typeof row.answers === "string"
                  ? (JSON.parse(row.answers) as Record<string, unknown>)
                  : (row.answers ?? {});
              const terms = await readOfferTerms(tx, row.service, answers.degree);
              if (!terms) {
                await release();
                return { status: 422, outcome: "invalid_offer" };
              }
              const displayed = currentOffer.alternatives;
              const changed =
                displayed.standard?.total !== terms.standard.total ||
                displayed.standard?.delivery_days !== terms.standard.delivery_days ||
                displayed.rush?.total !== terms.rush.total ||
                displayed.rush?.delivery_days !== terms.rush.delivery_days;
              if (changed) {
                const newVersion = Number(row.version) + 1;
                const refreshed = offerView(draftId, newVersion, row.service, terms);
                const updated = await tx.query<OrderDraftRow>(
                  "update order_drafts set version = version + 1, offer = $1::jsonb, quote = null where id = $2 returning id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote",
                  [JSON.stringify(refreshed), draftId],
                );
                await tx.query(
                  "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                  [idempotencyKey, 409, "stale_offer", customerId, draftId],
                );
                return {
                  status: 409,
                  outcome: "stale_offer",
                  draft: draftView(updated.rows[0]),
                };
              }
              const selected = option === "rush" ? terms.rush : terms.standard;
              const deposit = Math.floor(selected.total / 2);
              const quote = {
                draft_id: draftId,
                draft_version: Number(row.version),
                service: row.service,
                degree: terms.degree,
                option,
                total: selected.total,
                delivery_days: selected.delivery_days,
                deposit_amount: deposit,
                final_payment_amount: selected.total - deposit,
                catalog_version: terms.catalog_version,
              };
              const updated = await tx.query<OrderDraftRow>(
                "update order_drafts set quote = $1::jsonb where id = $2 returning id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote",
                [JSON.stringify(quote), draftId],
              );
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                [idempotencyKey, 200, "quote_locked", customerId, draftId],
              );
              return {
                status: 200,
                outcome: "quote_locked",
                draft: draftView(updated.rows[0]),
                quote,
              };
            },
          );
          if (result.outcome === "quote_locked") {
            return Response.json(
              { outcome: "quote_locked", quote: result.quote },
              { status: 200 },
            );
          }
          if (result.outcome === "stale_offer") {
            return Response.json(
              { outcome: "stale_offer", draft: result.draft },
              { status: 409 },
            );
          }
          if (result.outcome === "draft_expired") {
            return Response.json({ outcome: "draft_expired" }, { status: 409 });
          }
          if (result.status === 403) {
            return Response.json({ outcome: "forbidden" }, { status: 403 });
          }
          if (result.status === 404) {
            return Response.json({ outcome: "not_found" }, { status: 404 });
          }
          if (result.outcome === "stale_version") {
            return Response.json({ outcome: "stale_version" }, { status: 409 });
          }
          if (result.outcome === "invalid_offer") {
            return Response.json({ outcome: "invalid_offer" }, { status: 422 });
          }
          return Response.json({ outcome: "conflict" }, { status: 409 });
        } catch {
          return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
        }
      }

      if (body.action === "answer-intake") {
        const draftId = body.draft_id;
        const version = body.version;
        const field = body.field;
        const skip = body.skip === true;
        const fileId =
          typeof body.file?.file_id === "string" && body.file.file_id.length > 0
            ? body.file.file_id
            : null;
        const isFileAnswer = !skip && fileId !== null;
        if (
          typeof actorId !== "number" ||
          !Number.isSafeInteger(actorId) ||
          body.chat?.type !== "private" ||
          body.chat?.id !== actorId ||
          typeof body.update_id !== "number" ||
          !Number.isSafeInteger(body.update_id) ||
          typeof draftId !== "string" ||
          draftId.length === 0 ||
          typeof version !== "number" ||
          !Number.isSafeInteger(version) ||
          typeof field !== "string" ||
          field.length === 0 ||
          (!skip && typeof body.value !== "string" && !isFileAnswer)
        ) {
          return Response.json({ outcome: "invalid_request" }, { status: 422 });
        }
        const idempotencyKey = request.headers.get("idempotency-key");
        const expectedIdempotencyKey = `${body.update_id}:answer-intake`;
        if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
          return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
        }
        const value = skip ? null : ((body.value as string | undefined) ?? null);
        const requestHash = createHash("sha256")
          .update(
            JSON.stringify([
              body.update_id,
              body.action,
              actorId,
              body.chat?.id ?? null,
              body.chat?.type,
              draftId,
              version,
              field,
              skip,
              value,
              isFileAnswer
                ? [
                    fileId,
                    body.file?.file_unique_id ?? null,
                    body.file?.file_name ?? null,
                    body.file?.mime_type ?? null,
                    body.file?.file_size ?? null,
                  ]
                : null,
            ]),
          )
          .digest("hex");
        type AnswerResult = {
          status: number;
          outcome: string;
          draft?: ReturnType<typeof draftView>;
        };
        try {
          await ensureSchema();
          await ensurePriceCatalog(database);
          let staged: {
            id: string;
            bytes: Uint8Array;
            contentType: string;
            byteLength: number;
          } | null = null;
          if (isFileAnswer) {
            const association = await database.query<{ customer_id: string }>(
              "select customer_id from customer_associations where telegram_id = $1 and active = true",
              [actorId as number],
            );
            if (association.rows.length === 0) {
              return Response.json({ outcome: "forbidden" }, { status: 403 });
            }
            const customerId = association.rows[0].customer_id;
            const draft = await database.query<OrderDraftRow>(
              "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
              [draftId as string],
            );
            const row = draft.rows[0];
            if (!row || row.customer_id !== customerId) {
              return Response.json({ outcome: "not_found" }, { status: 404 });
            }
            if (now().getTime() >= new Date(row.expires_at).getTime()) {
              return Response.json({ outcome: "draft_expired" }, { status: 409 });
            }
            if (Number(row.version) !== version) {
              return Response.json({ outcome: "stale_version" }, { status: 409 });
            }
            if (row.step !== field || !FILE_ANSWER_STEPS.has(field)) {
              return Response.json({ outcome: "invalid_answer" }, { status: 422 });
            }
            if (!botToken) {
              return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
            }
            let downloaded: { bytes: Uint8Array; declaredSize: unknown };
            try {
              downloaded = await downloadTelegramFile(botToken, fileId as string);
            } catch {
              return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
            }
            const contentType = validateSourceFile(downloaded.bytes, [
              body.file?.file_size,
              downloaded.declaredSize,
            ]);
            const allowedContentTypes =
              field === "study_data_file"
                ? STUDY_DATA_CONTENT_TYPES
                : DOCUMENT_CONTENT_TYPES;
            if (!contentType || !allowedContentTypes.has(contentType)) {
              return Response.json({ outcome: "invalid_answer" }, { status: 422 });
            }
            staged = {
              id: randomUUID(),
              bytes: downloaded.bytes,
              contentType,
              byteLength: downloaded.bytes.byteLength,
            };
          }
          const result = await database.transaction(
            async (tx): Promise<AnswerResult> => {
              const reserved = await tx.query(
                "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
                [idempotencyKey, requestHash],
              );
              if (reserved.rows.length === 0) {
                const existing = await tx.query<StoredIdempotencyRow>(
                  "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
                  [idempotencyKey],
                );
                const stored = existing.rows[0];
                if (!stored || !sameRequest(stored, requestHash)) {
                  return { status: 409, outcome: "conflict" };
                }
                const draft = stored.draft_id
                  ? await tx.query<OrderDraftRow>(
                      "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
                      [stored.draft_id],
                    )
                  : { rows: [] as OrderDraftRow[] };
                return {
                  status: stored.status ?? 409,
                  outcome: stored.outcome ?? "conflict",
                  draft: draft.rows[0] ? draftView(draft.rows[0]) : undefined,
                };
              }
              const release = () =>
                tx.query("delete from idempotency_keys where idempotency_key = $1", [
                  idempotencyKey,
                ]);
              const association = await tx.query<{ customer_id: string }>(
                "select customer_id from customer_associations where telegram_id = $1 and active = true",
                [actorId],
              );
              if (association.rows.length === 0) {
                await release();
                return { status: 403, outcome: "forbidden" };
              }
              const customerId = association.rows[0].customer_id;
              const draft = await tx.query<OrderDraftRow>(
                "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
                [draftId],
              );
              const row = draft.rows[0];
              if (!row || row.customer_id !== customerId) {
                await release();
                return { status: 404, outcome: "not_found" };
              }
              if (now().getTime() >= new Date(row.expires_at).getTime()) {
                await release();
                return { status: 409, outcome: "draft_expired" };
              }
              if (Number(row.version) !== version) {
                await release();
                return { status: 409, outcome: "stale_version" };
              }
              if (row.step !== field) {
                await release();
                return { status: 422, outcome: "invalid_answer" };
              }
              let storedAnswer: unknown;
              if (staged) {
                if (!FILE_ANSWER_STEPS.has(field)) {
                  await release();
                  return { status: 422, outcome: "invalid_answer" };
                }
                await tx.query(
                  "insert into staged_files (id, draft_id, customer_id, content_type, byte_length, bytes) values ($1, $2, $3, $4, $5, $6)",
                  [
                    staged.id,
                    draftId,
                    customerId,
                    staged.contentType,
                    staged.byteLength,
                    staged.bytes,
                  ],
                );
                storedAnswer = {
                  staged_id: staged.id,
                  content_type: staged.contentType,
                  byte_length: staged.byteLength,
                  ...(value && value.trim().length > 0 ? { text: value } : {}),
                };
              } else {
                const check = validateAnswer(field, value ?? "", skip);
                if (!check.valid) {
                  await release();
                  return { status: 422, outcome: "invalid_answer" };
                }
                storedAnswer = check.stored;
                if (field === "gift_code" && !skip) {
                  const code = (value ?? "").trim();
                  const redemption = redeemGiftCode
                    ? await redeemGiftCode({
                        actorTelegramId: actorId,
                        code,
                      })
                    : await redeemGiftCodeInTransaction(tx, customerId, code);
                  if (redemption.outcome !== "redeemed") {
                    await tx.query(
                      "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                      [idempotencyKey, 422, "gift_code_rejected", customerId, draftId],
                    );
                    return { status: 422, outcome: "gift_code_rejected" };
                  }
                  storedAnswer = null;
                }
              }
              const steps = SERVICE_STEPS[row.service] ?? THESIS_PROPOSAL_STEPS;
              const stepIndex = steps.indexOf(field);
              const currentAnswers =
                typeof row.answers === "string"
                  ? (JSON.parse(row.answers) as Record<string, unknown>)
                  : (row.answers ?? {});
              const answers = { ...currentAnswers, [field]: storedAnswer };
              let nextStep = steps[stepIndex + 1];
              if (row.service === "thesis-writing") {
                if (field === "findings_chapter") {
                  nextStep =
                    answers.findings_chapter === "yes"
                      ? "findings_chapter_file"
                      : "study_data_available";
                } else if (field === "study_data_available") {
                  nextStep =
                    answers.study_data_available === "yes"
                      ? "study_data_file"
                      : "synthetic_data";
                } else if (
                  field === "findings_chapter_file" ||
                  field === "study_data_file" ||
                  field === "synthetic_data"
                ) {
                  nextStep = "price_offer";
                }
              }
              const newVersion = Number(row.version) + 1;
              let offerJson: string | null = null;
              if (nextStep === "price_offer") {
                const terms = await readOfferTerms(tx, row.service, answers.degree);
                if (!terms) {
                  await release();
                  return { status: 422, outcome: "invalid_answer" };
                }
                offerJson = JSON.stringify(
                  offerView(draftId, newVersion, row.service, terms),
                );
              }
              const updated = await tx.query<OrderDraftRow>(
                "update order_drafts set answers = $1::jsonb, version = version + 1, step = $2, offer = coalesce($4::jsonb, offer) where id = $3 returning id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote",
                [JSON.stringify(answers), nextStep, draftId, offerJson],
              );
              const view = draftView(updated.rows[0]);
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                [idempotencyKey, 200, "answer_accepted", customerId, draftId],
              );
              return { status: 200, outcome: "answer_accepted", draft: view };
            },
          );
          if (result.outcome === "answer_accepted") {
            return Response.json(
              { outcome: "answer_accepted", draft: result.draft },
              { status: 200 },
            );
          }
          if (result.status === 403) {
            return Response.json({ outcome: "forbidden" }, { status: 403 });
          }
          if (result.status === 404) {
            return Response.json({ outcome: "not_found" }, { status: 404 });
          }
          if (result.outcome === "draft_expired") {
            return Response.json({ outcome: "draft_expired" }, { status: 409 });
          }
          if (result.outcome === "stale_version") {
            return Response.json({ outcome: "stale_version" }, { status: 409 });
          }
          if (result.outcome === "invalid_answer") {
            return Response.json({ outcome: "invalid_answer" }, { status: 422 });
          }
          if (result.outcome === "gift_code_rejected") {
            return Response.json({ outcome: "gift_code_rejected" }, { status: 422 });
          }
          return Response.json({ outcome: "conflict" }, { status: 409 });
        } catch {
          return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
        }
      }

      if (body.action === "discard-intake") {
        if (
          typeof actorId !== "number" ||
          !Number.isSafeInteger(actorId) ||
          body.chat?.type !== "private" ||
          body.chat?.id !== actorId ||
          typeof body.update_id !== "number" ||
          !Number.isSafeInteger(body.update_id)
        ) {
          return Response.json({ outcome: "invalid_request" }, { status: 422 });
        }
        const idempotencyKey = request.headers.get("idempotency-key");
        const expectedIdempotencyKey = `${body.update_id}:discard-intake`;
        if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
          return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
        }
        const requestHash = createHash("sha256")
          .update(
            JSON.stringify([
              body.update_id,
              body.action,
              actorId,
              body.chat?.id ?? null,
              body.chat?.type,
            ]),
          )
          .digest("hex");
        type DiscardResult = { status: number; outcome: string; workId?: string };
        try {
          await ensureSchema();
          const result = await database.transaction(
            async (tx): Promise<DiscardResult> => {
              const reserved = await tx.query(
                "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
                [idempotencyKey, requestHash],
              );
              if (reserved.rows.length === 0) {
                const existing = await tx.query<StoredIdempotencyRow>(
                  "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
                  [idempotencyKey],
                );
                const stored = existing.rows[0];
                if (!stored || !sameRequest(stored, requestHash)) {
                  return { status: 409, outcome: "conflict" };
                }
                return {
                  status: stored.status ?? 409,
                  outcome: stored.outcome ?? "conflict",
                };
              }
              const association = await tx.query<{ customer_id: string }>(
                "select customer_id from customer_associations where telegram_id = $1 and active = true",
                [actorId],
              );
              if (association.rows.length === 0) {
                await tx.query("delete from idempotency_keys where idempotency_key = $1", [
                  idempotencyKey,
                ]);
                return { status: 403, outcome: "forbidden" };
              }
              const customerId = association.rows[0].customer_id;
              const existingDraft = await tx.query<{ id: string }>(
                "select id from order_drafts where customer_id = $1",
                [customerId],
              );
              const draftId = existingDraft.rows[0]?.id;
              const workId = draftId
                ? await recordDraftCleanup(tx, draftId, customerId)
                : undefined;
              if (draftId) {
                await tx.query("delete from staged_files where draft_id = $1", [draftId]);
                await tx.query(
                  "update wallet_holds set status = 'released' where customer_id = $1 and status = 'active' and attempt_id in (select id from settlement_attempts where draft_id = $2)",
                  [customerId, draftId],
                );
                await tx.query(
                  "update settlement_attempts set status = 'invalidated' where draft_id = $1 and status = 'active'",
                  [draftId],
                );
              }
              await tx.query("delete from order_drafts where customer_id = $1", [customerId]);
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4 where idempotency_key = $1",
                [idempotencyKey, 200, "draft_discarded", customerId],
              );
              return { status: 200, outcome: "draft_discarded", workId };
            },
          );
          if (result.workId && enqueueWork) {
            try {
              await enqueueWork(result.workId);
            } catch {
              // Durable work remains due for the periodic sweep.
            }
          }
          if (result.status === 403) {
            return Response.json({ outcome: "forbidden" }, { status: 403 });
          }
          if (result.outcome === "draft_discarded") {
            return Response.json({ outcome: "draft_discarded" }, { status: 200 });
          }
          return Response.json({ outcome: "conflict" }, { status: 409 });
        } catch {
          return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
        }
      }

      if (
        body.action !== "start-intake" ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        body.chat?.id !== actorId ||
        typeof body.update_id !== "number" ||
        !Number.isSafeInteger(body.update_id) ||
        typeof body.service !== "string" ||
        !(body.service in SERVICE_LABELS)
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const idempotencyKey = request.headers.get("idempotency-key");
      const expectedIdempotencyKey = `${body.update_id}:start-intake`;
      if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
        return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
      }
      const requestHash = createHash("sha256")
        .update(
          JSON.stringify([
            body.update_id,
            body.action,
            actorId,
            body.chat?.id ?? null,
            body.chat?.type,
            body.service,
          ]),
        )
        .digest("hex");
      type IntakeResult = {
        status: number;
        outcome: string;
        draft?: ReturnType<typeof draftView>;
      };
      try {
        await ensureSchema();
        const result = await database.transaction(async (tx): Promise<IntakeResult> => {
          const reserved = await tx.query(
            "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
            [idempotencyKey, requestHash],
          );
          if (reserved.rows.length === 0) {
            const existing = await tx.query<StoredIdempotencyRow>(
              "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
              [idempotencyKey],
            );
            const stored = existing.rows[0];
            if (!stored || !sameRequest(stored, requestHash)) {
              return { status: 409, outcome: "conflict" };
            }
            const draft = stored.draft_id
              ? await tx.query<OrderDraftRow>(
                  "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
                  [stored.draft_id],
                )
              : { rows: [] as OrderDraftRow[] };
            return {
              status: stored.status ?? 409,
              outcome: stored.outcome ?? "conflict",
              draft: draft.rows[0] ? draftView(draft.rows[0]) : undefined,
            };
          }
          const association = await tx.query<{ customer_id: string }>(
            "select customer_id from customer_associations where telegram_id = $1 and active = true",
            [actorId],
          );
          if (association.rows.length === 0) {
            await tx.query("delete from idempotency_keys where idempotency_key = $1", [
              idempotencyKey,
            ]);
            return { status: 403, outcome: "forbidden" };
          }
          const customerId = association.rows[0].customer_id;
          const startedAt = now();
          const existingLive = await tx.query(
            "select 1 from order_drafts where customer_id = $1 and expires_at > $2",
            [customerId, startedAt],
          );
          if (existingLive.rows.length > 0) {
            await tx.query("delete from idempotency_keys where idempotency_key = $1", [
              idempotencyKey,
            ]);
            return { status: 409, outcome: "conflict" };
          }
          const replaced = await tx.query<{ id: string }>(
            "select id from order_drafts where customer_id = $1",
            [customerId],
          );
          for (const row of replaced.rows) {
            await recordDraftCleanup(tx, row.id, customerId);
            await tx.query(
              "update wallet_holds set status = 'released' where customer_id = $1 and status = 'active' and attempt_id in (select id from settlement_attempts where draft_id = $2)",
              [customerId, row.id],
            );
            await tx.query(
              "update settlement_attempts set status = 'invalidated' where draft_id = $1 and status = 'active'",
              [row.id],
            );
            await tx.query("delete from staged_files where draft_id = $1", [row.id]);
          }
          await tx.query("delete from order_drafts where customer_id = $1", [customerId]);
          const expiresAt = new Date(startedAt.getTime() + 60 * 60 * 1000);
          const initialStep = SERVICE_STEPS[body.service]?.[0] ?? "university";
          const draft = await tx.query<OrderDraftRow>(
            "insert into order_drafts (id, customer_id, service, version, step, started_at, expires_at) values ($1, $2, $3, 1, $4, $5, $6) returning id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote",
            [randomUUID(), customerId, body.service, initialStep, startedAt, expiresAt],
          );
          const view = draftView(draft.rows[0]);
          await tx.query(
            "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
            [idempotencyKey, 200, "draft_started", customerId, view.id],
          );
          return { status: 200, outcome: "draft_started", draft: view };
        });
        if (result.outcome === "draft_started") {
          return Response.json(
            { outcome: "draft_started", draft: result.draft },
            { status: 200 },
          );
        }
        if (result.status === 403) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        return Response.json({ outcome: "conflict" }, { status: 409 });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return Response.json({ outcome: "conflict" }, { status: 409 });
        }
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/customer-identity/resolve-destination") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const customerId = body.customer_id;
      const kind = body.kind;
      const reference = kind === "receipt" ? body.charge_id : kind === "deliverable" ? body.archive_ref : null;
      if (
        body.action !== "resolve-destination" ||
        typeof customerId !== "string" ||
        customerId.length === 0 ||
        (kind !== "receipt" && kind !== "deliverable") ||
        typeof reference !== "string" ||
        reference.length === 0
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ telegram_id: number | string }>(
          "select telegram_id from customer_associations where customer_id = $1 and active = true limit 1",
          [customerId],
        );
        if (association.rows.length === 0) {
          return Response.json({ outcome: "destination_unavailable" }, { status: 200 });
        }
        return Response.json(
          {
            outcome: "destination_resolved",
            destination_chat_id: Number(association.rows[0].telegram_id),
          },
          { status: 200 },
        );
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/customer-identity/pre-checkout-eligibility") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        body.action !== "pre-checkout-eligibility" ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        typeof body.query_id !== "string" ||
        body.query_id.length === 0 ||
        typeof body.attempt_id !== "string" ||
        body.attempt_id.length === 0 ||
        body.currency !== "XTR" ||
        typeof body.total_amount !== "number" ||
        !Number.isSafeInteger(body.total_amount) ||
        body.total_amount <= 0
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const queryId = body.query_id;
      const payload = body.attempt_id;
      const amount = body.total_amount;
      const member = body.member === true;
      try {
        await ensureSchema();
        const approved = await database.transaction(async (tx) => {
          const existing = await tx.query<{ attempt_id: string; approved: boolean }>(
            "select attempt_id, approved from pre_checkout_decisions where query_id = $1",
            [queryId],
          );
          if (existing.rows.length > 0) {
            return existing.rows[0].attempt_id === payload && existing.rows[0].approved;
          }
          const alreadyApproved = await tx.query(
            "select 1 from pre_checkout_decisions where attempt_id = $1 and approved = true",
            [payload],
          );
          let eligible = false;
          if (member && alreadyApproved.rows.length === 0) {
            const settlement = await tx.query<{
              customer_id: string;
              draft_id: string;
              subject: string;
              payer_telegram_id: number | string;
              funding: string;
              amount: number | string;
              status: string;
              created_at: Date | string;
            }>(
              "select customer_id, draft_id, subject, payer_telegram_id, funding, amount, status, created_at from settlement_attempts where payload_token = $1",
              [payload],
            );
            if (settlement.rows.length > 0) {
              const row = settlement.rows[0];
              const nowMs = now().getTime();
              const createdAt = new Date(row.created_at).getTime();
              const association = await tx.query(
                "select 1 from customer_associations where customer_id = $1 and telegram_id = $2 and active = true",
                [row.customer_id, actorId],
              );
              const isDeposit = row.subject.startsWith("deposit:");
              const draft = isDeposit
                ? await tx.query<{ expires_at: Date | string }>(
                    "select expires_at from order_drafts where id = $1 and customer_id = $2",
                    [row.draft_id, row.customer_id],
                  )
                : null;
              eligible =
                row.status === "active" &&
                row.funding === "xtr" &&
                Number(row.payer_telegram_id) === actorId &&
                Number(row.amount) === amount &&
                association.rows.length > 0 &&
                nowMs <= createdAt + NON_DEPOSIT_APPROVAL_WINDOW_MS &&
                (isDeposit
                  ? draft !== null &&
                    draft.rows.length > 0 &&
                    nowMs < new Date(draft.rows[0].expires_at).getTime()
                  : true);
            } else {
              const commerce = await tx.query(
                "select 1 from commerce_attempts a join customer_associations ca on ca.customer_id = a.customer_id and ca.telegram_id = $2 and ca.active = true where a.id = $1 and a.status = 'unpaid' and a.payer_telegram_id = $2",
                [payload, actorId],
              );
              eligible = commerce.rows.length > 0;
            }
          }
          await tx.query(
            "insert into pre_checkout_decisions (query_id, attempt_id, approved, created_at) values ($1, $2, $3, $4)",
            [queryId, payload, eligible, now()],
          );
          return eligible;
        });
        return Response.json(
          { outcome: approved ? "eligible" : "ineligible" },
          { status: 200 },
        );
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/customer-identity/read-commerce-attempt") {
      let body: VerifyContactBody & { attempt_id?: unknown };
      try {
        body = (await request.json()) as VerifyContactBody & { attempt_id?: unknown };
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (
        body.action !== "read-commerce-attempt" ||
        typeof body.attempt_id !== "string" ||
        body.attempt_id.length === 0
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const attempt = await database.query<CommerceAttemptRow>(
          "select id, status, customer_id, payer_telegram_id, destination_chat_id from commerce_attempts where id = $1",
          [body.attempt_id],
        );
        if (attempt.rows.length === 0) {
          return Response.json({ outcome: "not_found" }, { status: 404 });
        }
        return Response.json(
          { outcome: "attempt_read", attempt: attemptView(attempt.rows[0]) },
          { status: 200 },
        );
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/customer-identity/open-commerce-attempt") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        body.action !== "open-commerce-attempt" ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        body.chat?.id !== actorId ||
        typeof body.update_id !== "number" ||
        !Number.isSafeInteger(body.update_id)
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const idempotencyKey = request.headers.get("idempotency-key");
      const expectedIdempotencyKey = `${body.update_id}:open-commerce-attempt`;
      if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
        return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
      }
      const requestHash = createHash("sha256")
        .update(JSON.stringify([body.update_id, body.action, actorId, body.chat?.id, body.chat?.type]))
        .digest("hex");
      type AttemptResult = {
        status: number;
        outcome: string;
        attempt?: ReturnType<typeof attemptView>;
      };
      try {
        await ensureSchema();
        const result = await database.transaction(
          async (tx): Promise<AttemptResult> => {
            const reserved = await tx.query(
              "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
              [idempotencyKey, requestHash],
            );
            if (reserved.rows.length === 0) {
              const existing = await tx.query<StoredIdempotencyRow>(
                "select request_hash, status, outcome, customer_id, approval_token, attempt_id from idempotency_keys where idempotency_key = $1",
                [idempotencyKey],
              );
              const stored = existing.rows[0];
              if (!stored || !sameRequest(stored, requestHash)) {
                return { status: 409, outcome: "conflict" };
              }
              if (!stored.attempt_id) {
                return conflictResult;
              }
              const replay = await tx.query<CommerceAttemptRow>(
                "select id, status, customer_id, payer_telegram_id, destination_chat_id from commerce_attempts where id = $1",
                [stored.attempt_id],
              );
              return {
                status: stored.status ?? 409,
                outcome: stored.outcome ?? "conflict",
                attempt: replay.rows[0] ? attemptView(replay.rows[0]) : undefined,
              };
            }
            const association = await tx.query<{ customer_id: string }>(
              "select customer_id from customer_associations where telegram_id = $1 and active = true",
              [actorId],
            );
            if (association.rows.length === 0) {
              await tx.query("delete from idempotency_keys where idempotency_key = $1", [
                idempotencyKey,
              ]);
              return { status: 403, outcome: "forbidden" };
            }
            const attemptId = randomUUID();
            const attempt = await tx.query<CommerceAttemptRow>(
              "insert into commerce_attempts (id, customer_id, payer_telegram_id, destination_chat_id, status) values ($1, $2, $3, $4, 'unpaid') returning id, status, customer_id, payer_telegram_id, destination_chat_id",
              [attemptId, association.rows[0].customer_id, actorId, body.chat?.id],
            );
            await tx.query(
              "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, attempt_id = $5 where idempotency_key = $1",
              [idempotencyKey, 200, "attempt_open", association.rows[0].customer_id, attemptId],
            );
            return { status: 200, outcome: "attempt_open", attempt: attemptView(attempt.rows[0]) };
          },
        );
        if (result.outcome === "attempt_open") {
          return Response.json(
            { outcome: "attempt_open", attempt: result.attempt },
            { status: 200 },
          );
        }
        if (result.status === 403) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        return Response.json({ outcome: "conflict" }, { status: 409 });
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/payments/checkout") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      const draftId = body.draft_id;
      const requestOrderId = body.order_id;
      const revisionRequestId = body.revision_request_id;
      const hasDraft = typeof draftId === "string" && draftId.length > 0;
      const hasOrder =
        typeof requestOrderId === "string" && requestOrderId.length > 0;
      const hasRevision =
        typeof revisionRequestId === "string" && revisionRequestId.length > 0;
      const version = body.version;
      const funding = body.funding;
      const expectedSplit =
        body.action === "commit-checkout"
          ? (body.expected_split as
              | { wallet_amount?: unknown; xtr_amount?: unknown }
              | null
              | undefined)
          : undefined;
      if (
        (body.action !== "propose-checkout" &&
          body.action !== "commit-checkout") ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        body.chat?.id !== actorId ||
        typeof body.update_id !== "number" ||
        !Number.isSafeInteger(body.update_id) ||
        [hasDraft, hasOrder, hasRevision].filter(Boolean).length !== 1 ||
        typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        (funding !== "xtr" && funding !== "wallet") ||
        (body.action === "commit-checkout" &&
          (typeof expectedSplit?.wallet_amount !== "number" ||
            !Number.isSafeInteger(expectedSplit.wallet_amount) ||
            expectedSplit.wallet_amount < 0 ||
            typeof expectedSplit?.xtr_amount !== "number" ||
            !Number.isSafeInteger(expectedSplit.xtr_amount) ||
            expectedSplit.xtr_amount < 0))
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const commitIdempotencyKey =
        body.action === "commit-checkout"
          ? request.headers.get("idempotency-key")
          : null;
      if (
        body.action === "commit-checkout" &&
        (!commitIdempotencyKey ||
          commitIdempotencyKey !== `${body.update_id}:commit-checkout`)
      ) {
        return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
      }
      const commitRequestHash = createHash("sha256")
        .update(
          JSON.stringify([
            body.update_id,
            body.action,
            actorId,
            body.chat?.id ?? null,
            body.chat?.type,
            draftId ?? null,
            requestOrderId ?? null,
            revisionRequestId ?? null,
            version,
            funding,
            expectedSplit?.wallet_amount ?? null,
            expectedSplit?.xtr_amount ?? null,
          ]),
        )
        .digest("hex");
      type CheckoutResult = {
        status: number;
        outcome: string;
        workId?: string;
        split?: {
          draft_id?: string;
          order_id?: string;
          revision_request_id?: string;
          funding: string;
          amount_due: number;
          spendable_stars: number;
          wallet_amount: number;
          xtr_amount: number;
        };
        invoice?: unknown;
      };
      try {
        await ensureSchema();
        const result = await database.transaction(
          async (tx): Promise<CheckoutResult> => {
          const releaseCommitKey = async () => {
            if (commitIdempotencyKey) {
              await tx.query(
                "delete from idempotency_keys where idempotency_key = $1",
                [commitIdempotencyKey],
              );
            }
          };
          if (commitIdempotencyKey) {
            const reserved = await tx.query(
              "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
              [commitIdempotencyKey, commitRequestHash],
            );
            if (reserved.rows.length === 0) {
              const existing = await tx.query<StoredIdempotencyRow>(
                "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
                [commitIdempotencyKey],
              );
              const stored = existing.rows[0];
              if (!stored || !sameRequest(stored, commitRequestHash)) {
                return { status: 409, outcome: "conflict" };
              }
              return {
                status: stored.status ?? 409,
                outcome: stored.outcome ?? "conflict",
              };
            }
          }
          const association = await tx.query<{ customer_id: string }>(
            "select customer_id from customer_associations where telegram_id = $1 and active = true",
            [actorId],
          );
          if (association.rows.length === 0) {
            await releaseCommitKey();
            return { status: 403, outcome: "forbidden" };
          }
          const customerId = association.rows[0].customer_id;
          if (hasRevision) {
            const revisionId = revisionRequestId as string;
            const revisionRows = await tx.query<{
              id: string;
              order_id: string;
              status: string;
              kind: string;
              fee_stars: number | string;
              content_version: number | string;
              reviewed_content_version: number | string | null;
              payment_status: string;
              customer_id: string;
              draft_id: string;
              service: string;
            }>(
              "select rr.id, rr.order_id, rr.status, rr.kind, rr.fee_stars, rr.content_version, rr.reviewed_content_version, rr.payment_status, o.customer_id, o.draft_id, o.service from revision_requests rr join orders o on o.id = rr.order_id where rr.id = $1 for update of rr",
              [revisionId],
            );
            const revision = revisionRows.rows[0];
            if (!revision || revision.customer_id !== customerId) {
              await releaseCommitKey();
              return { status: 404, outcome: "not_found" };
            }
            if (
              revision.status !== "open" ||
              revision.kind !== "paid" ||
              revision.payment_status === "settled"
            ) {
              await releaseCommitKey();
              return { status: 409, outcome: "conflict" };
            }
            if (Number(revision.content_version) !== version) {
              await releaseCommitKey();
              return { status: 409, outcome: "stale_version" };
            }
            if (
              revision.reviewed_content_version == null ||
              Number(revision.reviewed_content_version) !==
                Number(revision.content_version)
            ) {
              await releaseCommitKey();
              return { status: 409, outcome: "review_required" };
            }
            const fee = Number(revision.fee_stars);
            if (!Number.isSafeInteger(fee) || fee <= 0) {
              await releaseCommitKey();
              return { status: 422, outcome: "invalid_quote" };
            }
            const balance = await tx.query<{ spendable: number | string }>(
              "select (coalesce((select sum(amount) from wallet_grants where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_spends where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_holds where customer_id = $1 and status = 'active'), 0))::int as spendable",
              [customerId],
            );
            const spendable = Number(balance.rows[0]?.spendable ?? 0);
            const walletAmount =
              funding === "wallet" ? Math.min(spendable, fee) : 0;
            const split = {
              revision_request_id: revisionId,
              funding,
              amount_due: fee,
              spendable_stars: spendable,
              wallet_amount: walletAmount,
              xtr_amount: fee - walletAmount,
            };
            if (
              body.action === "commit-checkout" &&
              expectedSplit &&
              (expectedSplit.wallet_amount !== split.wallet_amount ||
                expectedSplit.xtr_amount !== split.xtr_amount)
            ) {
              await releaseCommitKey();
              return { status: 200, outcome: "checkout_split_changed", split };
            }
            if (body.action === "commit-checkout") {
              if (split.xtr_amount === 0) {
                const allocations = await allocateWalletCredit(
                  tx,
                  customerId,
                  split.wallet_amount,
                );
                if (!allocations) {
                  await releaseCommitKey();
                  return { status: 409, outcome: "conflict" };
                }
                for (const allocation of allocations) {
                  await tx.query(
                    "insert into wallet_spends (id, customer_id, order_id, revision_request_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
                    [
                      randomUUID(),
                      customerId,
                      revision.order_id,
                      revisionId,
                      allocation.grant_id,
                      allocation.amount,
                      now(),
                    ],
                  );
                }
                await tx.query(
                  "update revision_requests set payment_status = 'settled' where id = $1",
                  [revisionId],
                );
                if (commitIdempotencyKey) {
                  await tx.query(
                    "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                    [
                      commitIdempotencyKey,
                      200,
                      "checkout_committed",
                      customerId,
                      revision.draft_id,
                    ],
                  );
                }
                return { status: 200, outcome: "checkout_committed" };
              }
              const allocations =
                split.wallet_amount > 0
                  ? await allocateWalletCredit(
                      tx,
                      customerId,
                      split.wallet_amount,
                    )
                  : [];
              if (!allocations) {
                await releaseCommitKey();
                return { status: 409, outcome: "conflict" };
              }
              const attemptId = randomUUID();
              const payloadToken = randomBytes(18).toString("base64url");
              const invoice = {
                title: `پرداخت اصلاحیه ${SERVICE_LABELS[revision.service] ?? revision.service}`,
                description: "پرداخت هزینه اصلاحیه",
                payload: payloadToken,
                provider_token: "",
                currency: "XTR",
                prices: [{ label: "اصلاحیه", amount: split.xtr_amount }],
              };
              await tx.query(
                "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, invoice, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)",
                [
                  attemptId,
                  customerId,
                  revision.draft_id,
                  `paid_revision:${revisionId}`,
                  actorId,
                  "xtr",
                  split.xtr_amount,
                  payloadToken,
                  JSON.stringify(invoice),
                  now(),
                ],
              );
              for (const allocation of allocations) {
                await tx.query(
                  "insert into wallet_holds (id, customer_id, attempt_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
                  [
                    randomUUID(),
                    customerId,
                    attemptId,
                    allocation.grant_id,
                    allocation.amount,
                    now(),
                  ],
                );
              }
              if (commitIdempotencyKey) {
                await tx.query(
                  "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, attempt_id = $5, draft_id = $6 where idempotency_key = $1",
                  [
                    commitIdempotencyKey,
                    200,
                    "invoice_issued",
                    customerId,
                    attemptId,
                    revision.draft_id,
                  ],
                );
              }
              return { status: 200, outcome: "invoice_issued", invoice };
            }
            if (commitIdempotencyKey) {
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                [
                  commitIdempotencyKey,
                  200,
                  "checkout_proposed",
                  customerId,
                  revision.draft_id,
                ],
              );
            }
            return { status: 200, outcome: "checkout_proposed", split };
          }
          if (hasOrder) {
            const orderId = requestOrderId as string;
            if (body.action === "commit-checkout") {
              const activeApproved = await tx.query(
                "select 1 from settlement_attempts a join pre_checkout_decisions d on d.attempt_id = a.payload_token and d.approved = true where a.subject = $1 and a.customer_id = $2 and a.status = 'active' limit 1",
                [`final_payment:${orderId}`, customerId],
              );
              if (activeApproved.rows.length > 0) {
                await releaseCommitKey();
                return { status: 409, outcome: "conflict" };
              }
            }
            const orderRows = await tx.query<{
              id: string;
              customer_id: string;
              draft_id: string;
              service: string;
              status: string;
              version: number | string;
              quote: unknown;
            }>(
              "select id, customer_id, draft_id, service, status, version, quote from orders where id = $1",
              [orderId],
            );
            const order = orderRows.rows[0];
            if (!order || order.customer_id !== customerId) {
              await releaseCommitKey();
              return { status: 404, outcome: "not_found" };
            }
            if (order.status !== "awaiting_final_payment") {
              await releaseCommitKey();
              return { status: 409, outcome: "conflict" };
            }
            if (Number(order.version) !== version) {
              await releaseCommitKey();
              return { status: 409, outcome: "stale_version" };
            }
            const orderQuote = parseJsonValue(order.quote) as {
              final_payment_amount?: unknown;
            } | null;
            const finalPayment = orderQuote?.final_payment_amount;
            if (
              typeof finalPayment !== "number" ||
              !Number.isSafeInteger(finalPayment) ||
              finalPayment <= 0
            ) {
              await releaseCommitKey();
              return { status: 422, outcome: "invalid_quote" };
            }
            const balance = await tx.query<{ spendable: number | string }>(
              "select (coalesce((select sum(amount) from wallet_grants where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_spends where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_holds where customer_id = $1 and status = 'active'), 0))::int as spendable",
              [customerId],
            );
            const spendable = Number(balance.rows[0]?.spendable ?? 0);
            const walletAmount =
              funding === "wallet" ? Math.min(spendable, finalPayment) : 0;
            const split = {
              order_id: orderId,
              funding,
              amount_due: finalPayment,
              spendable_stars: spendable,
              wallet_amount: walletAmount,
              xtr_amount: finalPayment - walletAmount,
            };
            if (
              body.action === "commit-checkout" &&
              expectedSplit &&
              (expectedSplit.wallet_amount !== split.wallet_amount ||
                expectedSplit.xtr_amount !== split.xtr_amount)
            ) {
              await releaseCommitKey();
              return { status: 200, outcome: "checkout_split_changed", split };
            }
            if (body.action === "commit-checkout") {
              if (split.xtr_amount === 0) {
                const allocations = await allocateWalletCredit(
                  tx,
                  customerId,
                  split.wallet_amount,
                );
                const workId = allocations
                  ? await settleFinalPayment(tx, {
                      orderId,
                      customerId,
                      allocations,
                      now: now(),
                    })
                  : null;
                if (!workId) {
                  await releaseCommitKey();
                  return { status: 409, outcome: "conflict" };
                }
                if (commitIdempotencyKey) {
                  await tx.query(
                    "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                    [
                      commitIdempotencyKey,
                      200,
                      "checkout_committed",
                      customerId,
                      order.draft_id,
                    ],
                  );
                }
                return { status: 200, outcome: "checkout_committed", workId };
              }
              const allocations =
                split.wallet_amount > 0
                  ? await allocateWalletCredit(tx, customerId, split.wallet_amount)
                  : [];
              if (!allocations) {
                await releaseCommitKey();
                return { status: 409, outcome: "conflict" };
              }
              const attemptId = randomUUID();
              const payloadToken = randomBytes(18).toString("base64url");
              const invoice = {
                title: `پرداخت نهایی ${SERVICE_LABELS[order.service] ?? order.service}`,
                description: "پرداخت باقی‌مانده سفارش",
                payload: payloadToken,
                provider_token: "",
                currency: "XTR",
                prices: [{ label: "پرداخت نهایی", amount: split.xtr_amount }],
              };
              await tx.query(
                "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, invoice, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)",
                [
                  attemptId,
                  customerId,
                  order.draft_id,
                  `final_payment:${orderId}`,
                  actorId,
                  "xtr",
                  split.xtr_amount,
                  payloadToken,
                  JSON.stringify(invoice),
                  now(),
                ],
              );
              for (const allocation of allocations) {
                await tx.query(
                  "insert into wallet_holds (id, customer_id, attempt_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
                  [
                    randomUUID(),
                    customerId,
                    attemptId,
                    allocation.grant_id,
                    allocation.amount,
                    now(),
                  ],
                );
              }
              if (commitIdempotencyKey) {
                await tx.query(
                  "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, attempt_id = $5, draft_id = $6 where idempotency_key = $1",
                  [
                    commitIdempotencyKey,
                    200,
                    "invoice_issued",
                    customerId,
                    attemptId,
                    order.draft_id,
                  ],
                );
              }
              return { status: 200, outcome: "invoice_issued", invoice };
            }
            if (commitIdempotencyKey) {
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                [
                  commitIdempotencyKey,
                  200,
                  "checkout_proposed",
                  customerId,
                  order.draft_id,
                ],
              );
            }
            return { status: 200, outcome: "checkout_proposed", split };
          }
          const draft = await tx.query<OrderDraftRow>(
            "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
            [draftId],
          );
          const row = draft.rows[0];
          if (!row || row.customer_id !== customerId) {
            await releaseCommitKey();
            return { status: 404, outcome: "not_found" };
          }
          if (now().getTime() >= new Date(row.expires_at).getTime()) {
            await releaseCommitKey();
            return { status: 409, outcome: "draft_expired" };
          }
          if (Number(row.version) !== version) {
            await releaseCommitKey();
            return { status: 409, outcome: "stale_version" };
          }
          if (body.action === "commit-checkout") {
            const activeApprovedDeposit = await tx.query(
              "select 1 from settlement_attempts a join pre_checkout_decisions d on d.attempt_id = a.payload_token and d.approved = true where a.draft_id = $1 and a.customer_id = $2 and a.subject = $3 and a.status = 'active' limit 1",
              [draftId, customerId, `deposit:${draftId}`],
            );
            if (activeApprovedDeposit.rows.length > 0) {
              await releaseCommitKey();
              return { status: 409, outcome: "conflict" };
            }
          }
          const quote = parseJsonValue(row.quote) as {
            deposit_amount?: unknown;
            final_payment_amount?: unknown;
          } | null;
          const deposit = quote?.deposit_amount;
          if (
            typeof deposit !== "number" ||
            !Number.isSafeInteger(deposit) ||
            deposit <= 0
          ) {
            await releaseCommitKey();
            return { status: 422, outcome: "invalid_quote" };
          }
          const balance = await tx.query<{ spendable: number | string }>(
            "select (coalesce((select sum(amount) from wallet_grants where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_spends where customer_id = $1), 0) - coalesce((select sum(amount) from wallet_holds where customer_id = $1 and status = 'active'), 0))::int as spendable",
            [customerId],
          );
          const spendable = Number(balance.rows[0]?.spendable ?? 0);
          const walletAmount =
            funding === "wallet" ? Math.min(spendable, deposit) : 0;
          const split = {
            draft_id: draftId,
            funding,
            amount_due: deposit,
            spendable_stars: spendable,
            wallet_amount: walletAmount,
            xtr_amount: deposit - walletAmount,
          };
          if (
            body.action === "commit-checkout" &&
            expectedSplit &&
            (expectedSplit.wallet_amount !== split.wallet_amount ||
              expectedSplit.xtr_amount !== split.xtr_amount)
          ) {
            await releaseCommitKey();
            return { status: 200, outcome: "checkout_split_changed", split };
          }
          if (
            body.action === "commit-checkout" &&
            split.wallet_amount === deposit &&
            split.xtr_amount === 0
          ) {
            const finalPayment = quote?.final_payment_amount;
            if (
              typeof finalPayment !== "number" ||
              !Number.isSafeInteger(finalPayment) ||
              finalPayment < 0
            ) {
              await releaseCommitKey();
              return { status: 422, outcome: "invalid_quote" };
            }
            const allocations = await allocateWalletCredit(
              tx,
              customerId,
              split.wallet_amount,
            );
            if (!allocations) {
              await releaseCommitKey();
              return { status: 409, outcome: "conflict" };
            }
            const orderId = randomUUID();
            const referrerCustomerId = await resolveReferrerCustomerId(
              tx,
              actorId,
              customerId,
            );
            for (const allocation of allocations) {
              await tx.query(
                "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
                [
                  randomUUID(),
                  customerId,
                  orderId,
                  allocation.grant_id,
                  allocation.amount,
                  now(),
                ],
              );
            }
            await tx.query(
              "insert into orders (id, customer_id, draft_id, service, status, quote, referrer_customer_id, created_at, intake) values ($1, $2, $3, $4, 'awaiting_manager_acceptance', $5::jsonb, $6, $7, $8::jsonb)",
              [
                orderId,
                customerId,
                draftId,
                row.service,
                JSON.stringify(quote),
                referrerCustomerId,
                now(),
                JSON.stringify(parseJsonValue(row.answers) ?? {}),
              ],
            );
            await tx.query(
              "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
              [randomUUID(), orderId, deposit, now()],
            );
            await tx.query(
              "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
              [randomUUID(), orderId, finalPayment, now()],
            );
            await tx.query(
              "insert into work_items (id, kind, draft_id, customer_id) values ($1, 'order_archive', $2, $3)",
              [randomUUID(), draftId, customerId],
            );
            await tx.query("delete from order_drafts where id = $1", [draftId]);
            if (commitIdempotencyKey) {
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
                [
                  commitIdempotencyKey,
                  200,
                  "checkout_committed",
                  customerId,
                  draftId,
                ],
              );
            }
            return { status: 200, outcome: "checkout_committed" };
          }
          if (body.action === "commit-checkout" && split.xtr_amount > 0) {
            const allocations =
              split.wallet_amount > 0
                ? await allocateWalletCredit(tx, customerId, split.wallet_amount)
                : [];
            if (!allocations) {
              await releaseCommitKey();
              return { status: 409, outcome: "conflict" };
            }
            const attemptId = randomUUID();
            const payloadToken = randomBytes(18).toString("base64url");
            const invoice = {
              title: `پرداخت بیعانه ${SERVICE_LABELS[row.service] ?? row.service}`,
              description: "پرداخت بیعانه برای شروع سفارش",
              payload: payloadToken,
              provider_token: "",
              currency: "XTR",
              prices: [{ label: "بیعانه", amount: split.xtr_amount }],
            };
            await tx.query(
              "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, invoice, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)",
              [
                attemptId,
                customerId,
                draftId,
                `deposit:${draftId}`,
                actorId,
                "xtr",
                split.xtr_amount,
                payloadToken,
                JSON.stringify(invoice),
                now(),
              ],
            );
            for (const allocation of allocations) {
              await tx.query(
                "insert into wallet_holds (id, customer_id, attempt_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
                [
                  randomUUID(),
                  customerId,
                  attemptId,
                  allocation.grant_id,
                  allocation.amount,
                  now(),
                ],
              );
            }
            if (commitIdempotencyKey) {
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, attempt_id = $5, draft_id = $6 where idempotency_key = $1",
                [
                  commitIdempotencyKey,
                  200,
                  "invoice_issued",
                  customerId,
                  attemptId,
                  draftId,
                ],
              );
            }
            return { status: 200, outcome: "invoice_issued", invoice };
          }
          const outcome =
            body.action === "commit-checkout"
              ? "checkout_committed"
              : "checkout_proposed";
          if (commitIdempotencyKey) {
            await tx.query(
              "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, draft_id = $5 where idempotency_key = $1",
              [commitIdempotencyKey, 200, outcome, customerId, draftId],
            );
          }
          return { status: 200, outcome, split };
        },
        );
        if (result.workId && enqueueWork) {
          try {
            await enqueueWork(result.workId);
          } catch {
            // Durable work remains due for the periodic sweep.
          }
        }
        if ("split" in result && result.split) {
          return Response.json(
            { outcome: result.outcome, split: result.split },
            { status: 200 },
          );
        }
        if (result.outcome === "checkout_committed") {
          return Response.json({ outcome: "checkout_committed" }, { status: 200 });
        }
        if (result.outcome === "invoice_issued") {
          return Response.json(
            {
              outcome: "invoice_issued",
              ...(result.invoice !== undefined ? { invoice: result.invoice } : {}),
            },
            { status: 200 },
          );
        }
        if (result.status === 403) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        if (result.status === 404) {
          return Response.json({ outcome: "not_found" }, { status: 404 });
        }
        if (result.outcome === "draft_expired") {
          return Response.json({ outcome: "draft_expired" }, { status: 409 });
        }
        if (result.outcome === "stale_version") {
          return Response.json({ outcome: "stale_version" }, { status: 409 });
        }
        if (result.outcome === "review_required") {
          return Response.json({ outcome: "review_required" }, { status: 409 });
        }
        if (result.outcome === "invalid_quote") {
          return Response.json({ outcome: "invalid_quote" }, { status: 422 });
        }
        return Response.json({ outcome: "conflict" }, { status: 409 });
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/payments/start-settlement") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      const draftId = body.draft_id;
      const version = body.version;
      if (
        body.action !== "start-settlement" ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        body.chat?.id !== actorId ||
        typeof body.update_id !== "number" ||
        !Number.isSafeInteger(body.update_id) ||
        typeof draftId !== "string" ||
        draftId.length === 0 ||
        typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        body.funding !== "xtr"
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const idempotencyKey = request.headers.get("idempotency-key");
      const expectedIdempotencyKey = `${body.update_id}:start-settlement`;
      if (!idempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
        return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
      }
      const requestHash = createHash("sha256")
        .update(
          JSON.stringify([
            body.update_id,
            body.action,
            actorId,
            body.chat?.id ?? null,
            body.chat?.type,
            draftId,
            version,
            body.funding,
          ]),
        )
        .digest("hex");
      type SettlementResult = {
        status: number;
        outcome: string;
        invoice?: unknown;
      };
      type SettlementAttemptRow = {
        id: string;
        invoice: unknown;
        payload_token: string;
      };
      const parseInvoice = (value: unknown) =>
        typeof value === "string" ? JSON.parse(value) : value;
      try {
        await ensureSchema();
        const result = await database.transaction(
          async (tx): Promise<SettlementResult> => {
            const reserved = await tx.query(
              "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
              [idempotencyKey, requestHash],
            );
            if (reserved.rows.length === 0) {
              const existing = await tx.query<StoredIdempotencyRow>(
                "select request_hash, status, outcome, customer_id, approval_token, attempt_id, draft_id from idempotency_keys where idempotency_key = $1",
                [idempotencyKey],
              );
              const stored = existing.rows[0];
              if (!stored || !sameRequest(stored, requestHash) || !stored.attempt_id) {
                return { status: 409, outcome: "conflict" };
              }
              const attempt = await tx.query<SettlementAttemptRow>(
                "select id, invoice, payload_token from settlement_attempts where id = $1",
                [stored.attempt_id],
              );
              if (attempt.rows.length === 0) {
                return { status: 409, outcome: "conflict" };
              }
              return {
                status: stored.status ?? 409,
                outcome: stored.outcome ?? "conflict",
                invoice: parseInvoice(attempt.rows[0].invoice),
              };
            }
            const release = () =>
              tx.query("delete from idempotency_keys where idempotency_key = $1", [
                idempotencyKey,
              ]);
            const association = await tx.query<{ customer_id: string }>(
              "select customer_id from customer_associations where telegram_id = $1 and active = true",
              [actorId],
            );
            if (association.rows.length === 0) {
              await release();
              return { status: 403, outcome: "forbidden" };
            }
            const customerId = association.rows[0].customer_id;
            const draft = await tx.query<OrderDraftRow>(
              "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1",
              [draftId],
            );
            const row = draft.rows[0];
            if (!row || row.customer_id !== customerId) {
              await release();
              return { status: 404, outcome: "not_found" };
            }
            if (now().getTime() >= new Date(row.expires_at).getTime()) {
              await release();
              return { status: 409, outcome: "draft_expired" };
            }
            if (Number(row.version) !== version) {
              await release();
              return { status: 409, outcome: "stale_version" };
            }
            const quote = parseJsonValue(row.quote) as {
              deposit_amount?: unknown;
            } | null;
            const deposit = quote?.deposit_amount;
            if (
              typeof deposit !== "number" ||
              !Number.isSafeInteger(deposit) ||
              deposit <= 0
            ) {
              await release();
              return { status: 422, outcome: "invalid_quote" };
            }
            const subject = `deposit:${draftId}`;
            const existingAttempt = await tx.query<SettlementAttemptRow>(
              "select id, invoice, payload_token from settlement_attempts where subject = $1 and funding = $2 and status = 'active'",
              [subject, body.funding],
            );
            if (existingAttempt.rows.length > 0) {
              const attempt = existingAttempt.rows[0];
              await tx.query(
                "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, attempt_id = $5, draft_id = $6 where idempotency_key = $1",
                [idempotencyKey, 200, "invoice_issued", customerId, attempt.id, draftId],
              );
              return {
                status: 200,
                outcome: "invoice_issued",
                invoice: parseInvoice(attempt.invoice),
              };
            }
            const attemptId = randomUUID();
            const payloadToken = randomBytes(18).toString("base64url");
            const invoice = {
              title: `پرداخت بیعانه ${SERVICE_LABELS[row.service] ?? row.service}`,
              description: "پرداخت بیعانه برای شروع سفارش",
              payload: payloadToken,
              provider_token: "",
              currency: "XTR",
              prices: [{ label: "بیعانه", amount: deposit }],
            };
            await tx.query(
              "insert into settlement_attempts (id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, payload_token, invoice, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)",
              [
                attemptId,
                customerId,
                draftId,
                subject,
                actorId,
                body.funding,
                deposit,
                payloadToken,
                JSON.stringify(invoice),
                now(),
              ],
            );
            await tx.query(
              "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, attempt_id = $5, draft_id = $6 where idempotency_key = $1",
              [idempotencyKey, 200, "invoice_issued", customerId, attemptId, draftId],
            );
            return { status: 200, outcome: "invoice_issued", invoice };
          },
        );
        if (result.outcome === "invoice_issued") {
          return Response.json(
            { outcome: "invoice_issued", invoice: result.invoice },
            { status: 200 },
          );
        }
        if (result.status === 403) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        if (result.status === 404) {
          return Response.json({ outcome: "not_found" }, { status: 404 });
        }
        if (result.outcome === "draft_expired") {
          return Response.json({ outcome: "draft_expired" }, { status: 409 });
        }
        if (result.outcome === "stale_version") {
          return Response.json({ outcome: "stale_version" }, { status: 409 });
        }
        if (result.outcome === "invalid_quote") {
          return Response.json({ outcome: "invalid_quote" }, { status: 422 });
        }
        return Response.json({ outcome: "conflict" }, { status: 409 });
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/payments/events") {
      let body: VerifyContactBody & {
        payment?: Record<string, unknown>;
        reconciliation?: unknown;
      };
      try {
        body = (await request.json()) as VerifyContactBody & {
          payment?: Record<string, unknown>;
          reconciliation?: unknown;
        };
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      const kind = body.kind;
      const payment = body.payment;
      const chargeId = payment?.telegram_payment_charge_id;
      const payload = payment?.invoice_payload;
      const currency = payment?.currency;
      const totalAmount = payment?.total_amount;
      if (
        body.action !== "ingest-payment-event" ||
        (kind !== "successful_payment" && kind !== "refunded_payment") ||
        typeof body.update_id !== "number" ||
        !Number.isSafeInteger(body.update_id) ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        !payment ||
        typeof payment !== "object" ||
        typeof chargeId !== "string" ||
        chargeId.length === 0 ||
        typeof payload !== "string" ||
        payload.length === 0 ||
        currency !== "XTR" ||
        typeof totalAmount !== "number" ||
        !Number.isSafeInteger(totalAmount) ||
        totalAmount <= 0
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const idempotencyKey = request.headers.get("idempotency-key");
      if (idempotencyKey !== `${body.update_id}:${kind}`) {
        return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
      }
      type OrderView = {
        id: string;
        status: string;
        quote: unknown;
        installments: Array<{
          id: string;
          kind: string;
          status: string;
          amount: number;
        }>;
      };
      type PaymentEventResult = {
        status: number;
        outcome: string;
        workId?: string;
        order?: OrderView;
      };
      const loadOrder = async (
        tx: Tx,
        orderId: string,
      ): Promise<OrderView | undefined> => {
        const orderRows = await tx.query<{
          id: string;
          status: string;
          quote: unknown;
        }>("select id, status, quote from orders where id = $1", [orderId]);
        if (orderRows.rows.length === 0) {
          return undefined;
        }
        const installments = await tx.query<{
          id: string;
          kind: string;
          status: string;
          amount: number | string;
        }>(
          "select id, kind, status, amount from installment_payments where order_id = $1 order by case kind when 'deposit' then 0 when 'final_payment' then 1 else 2 end, created_at, id",
          [orderId],
        );
        return {
          id: orderRows.rows[0].id,
          status: orderRows.rows[0].status,
          quote: parseJsonValue(orderRows.rows[0].quote),
          installments: installments.rows.map((row) => ({
            id: row.id,
            kind: row.kind,
            status: row.status,
            amount: Number(row.amount),
          })),
        };
      };
      try {
        await ensureSchema();
        const result = await database.transaction(
          async (tx): Promise<PaymentEventResult> => {
            const recorded = await tx.query(
              "insert into payment_events (telegram_charge_id, kind, outcome, payer_telegram_id) values ($1, $2, 'recorded', $3) on conflict (telegram_charge_id) do nothing returning telegram_charge_id",
              [chargeId, kind, actorId],
            );
            if (recorded.rows.length === 0) {
              const existing = await tx.query<{
                outcome: string;
                order_id: string | null;
              }>(
                "select outcome, order_id from payment_events where telegram_charge_id = $1",
                [chargeId],
              );
              const event = existing.rows[0];
              if (!event) {
                return { status: 409, outcome: "conflict" };
              }
              if (kind === "refunded_payment") {
                await tx.query(
                  "update payment_events set outcome = 'refund_recorded' where telegram_charge_id = $1",
                  [chargeId],
                );
                return { status: 200, outcome: "refund_recorded" };
              }
              const order = event.order_id
                ? await loadOrder(tx, event.order_id)
                : undefined;
              return { status: 200, outcome: "duplicate", order };
            }
            if (kind !== "successful_payment") {
              await tx.query(
                "update payment_events set outcome = 'refund_recorded' where telegram_charge_id = $1",
                [chargeId],
              );
              return { status: 200, outcome: "refund_recorded" };
            }
            const attempts = await tx.query<{
              id: string;
              customer_id: string;
              draft_id: string;
              subject: string;
              payer_telegram_id: number | string;
              funding: string;
              amount: number | string;
              status: string;
              created_at: Date | string;
            }>(
              "select id, customer_id, draft_id, subject, payer_telegram_id, funding, amount, status, created_at from settlement_attempts where payload_token = $1 for update",
              [payload],
            );
            const attempt = attempts.rows[0];
            const markInapplicable = async () => {
              await tx.query(
                "update payment_events set outcome = 'not_applicable' where telegram_charge_id = $1",
                [chargeId],
              );
              return { status: 200, outcome: "not_applicable" };
            };
            const matchesCharge =
              attempt &&
              attempt.funding === "xtr" &&
              Number(attempt.payer_telegram_id) === actorId &&
              Number(attempt.amount) === totalAmount;
            const recordCompensation = async () => {
              let compensationOrderId: string | null = null;
              if (attempt?.subject.startsWith("final_payment:")) {
                compensationOrderId = attempt.subject.slice(
                  "final_payment:".length,
                );
              } else if (attempt?.subject.startsWith("paid_revision:")) {
                const revisionRows = await tx.query<{ order_id: string }>(
                  "select order_id from revision_requests where id = $1",
                  [attempt.subject.slice("paid_revision:".length)],
                );
                compensationOrderId = revisionRows.rows[0]?.order_id ?? null;
              }
              const requestId = randomUUID();
              await tx.query(
                "insert into refund_requests (id, order_id, status) values ($1, $2, 'requested')",
                [requestId, compensationOrderId],
              );
              await tx.query(
                "insert into refund_attempts (id, refund_request_id, telegram_charge_id, payer_telegram_id, amount, status) values ($1, $2, $3, $4, $5, 'pending')",
                [randomUUID(), requestId, chargeId, actorId, totalAmount],
              );
              await tx.query(
                "update payment_events set outcome = 'compensation_recorded' where telegram_charge_id = $1",
                [chargeId],
              );
              return { status: 200, outcome: "compensation_recorded" };
            };
            if (attempt && !matchesCharge) {
              await tx.query(
                "update payment_events set outcome = 'review_recorded', evidence = $2::jsonb where telegram_charge_id = $1",
                [
                  chargeId,
                  JSON.stringify({
                    telegram_charge_id: chargeId,
                    amount: totalAmount,
                    expected_amount: Number(attempt.amount),
                    payer_telegram_id: actorId,
                    expected_payer_telegram_id: Number(attempt.payer_telegram_id),
                  }),
                ],
              );
              return { status: 200, outcome: "review_recorded" };
            }
            if (
              attempt &&
              matchesCharge &&
              attempt.status !== "active"
            ) {
              return recordCompensation();
            }
            if (
              !attempt ||
              attempt.status !== "active" ||
              attempt.funding !== "xtr" ||
              Number(attempt.payer_telegram_id) !== actorId ||
              Number(attempt.amount) !== totalAmount
            ) {
              return markInapplicable();
            }
            if (!attempt.subject.startsWith("deposit:")) {
              const nowMs = now().getTime();
              const createdAt = new Date(attempt.created_at).getTime();
              const approved = await tx.query(
                "select 1 from pre_checkout_decisions where attempt_id = $1 and approved = true",
                [payload],
              );
              const association = await tx.query(
                "select 1 from customer_associations where customer_id = $1 and telegram_id = $2 and active = true",
                [attempt.customer_id, actorId],
              );
              const withinApprovalWindow =
                nowMs <= createdAt + NON_DEPOSIT_APPROVAL_WINDOW_MS;
              const withinGraceWindow =
                nowMs <=
                  createdAt +
                    NON_DEPOSIT_APPROVAL_WINDOW_MS +
                    NON_DEPOSIT_SETTLEMENT_GRACE_MS &&
                approved.rows.length > 0;
              if (
                association.rows.length === 0 ||
                (!withinApprovalWindow && !withinGraceWindow)
              ) {
                return body.reconciliation === true ||
                  attempt.subject.startsWith("final_payment:")
                  ? recordCompensation()
                  : markInapplicable();
              }
            }
            if (attempt.subject === `topup:${attempt.id}`) {
              await tx.query(
                "update settlement_attempts set status = 'settled' where id = $1",
                [attempt.id],
              );
              await tx.query(
                "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'top_up', $3, $4)",
                [randomUUID(), attempt.customer_id, totalAmount, now()],
              );
              await tx.query(
                "update payment_events set outcome = 'settled', evidence = $2::jsonb where telegram_charge_id = $1",
                [chargeId, JSON.stringify({ attempt_id: attempt.id })],
              );
              return { status: 200, outcome: "settled" };
            }
            if (attempt.subject.startsWith("final_payment:")) {
              const orderId = attempt.subject.slice("final_payment:".length);
              const holds = await tx.query<{
                grant_id: string;
                amount: number | string;
              }>(
                "select grant_id, amount from wallet_holds where attempt_id = $1 and customer_id = $2 and status = 'active' order by grant_id for update",
                [attempt.id, attempt.customer_id],
              );
              const workId = await settleFinalPayment(tx, {
                orderId,
                customerId: attempt.customer_id,
                allocations: holds.rows.map((hold) => ({
                  grant_id: hold.grant_id,
                  amount: Number(hold.amount),
                })),
                now: now(),
              });
              if (!workId) {
                return markInapplicable();
              }
              if (holds.rows.length > 0) {
                await tx.query(
                  "delete from wallet_holds where attempt_id = $1 and status = 'active'",
                  [attempt.id],
                );
              }
              await tx.query(
                "update settlement_attempts set status = 'settled' where id = $1",
                [attempt.id],
              );
              await tx.query(
                "update payment_events set outcome = 'settled', order_id = $2, evidence = $3::jsonb where telegram_charge_id = $1",
                [
                  chargeId,
                  orderId,
                  JSON.stringify({ attempt_id: attempt.id }),
                ],
              );
              return {
                status: 200,
                outcome: "settled",
                workId,
                order: await loadOrder(tx, orderId),
              };
            }
            if (attempt.subject.startsWith("paid_revision:")) {
              const revisionId = attempt.subject.slice(
                "paid_revision:".length,
              );
              const revisionRows = await tx.query<{ order_id: string }>(
                "select order_id from revision_requests where id = $1 for update",
                [revisionId],
              );
              const revision = revisionRows.rows[0];
              if (!revision) {
                return markInapplicable();
              }
              const holds = await tx.query<{
                grant_id: string;
                amount: number | string;
              }>(
                "select grant_id, amount from wallet_holds where attempt_id = $1 and customer_id = $2 and status = 'active' order by grant_id for update",
                [attempt.id, attempt.customer_id],
              );
              for (const hold of holds.rows) {
                await tx.query(
                  "insert into wallet_spends (id, customer_id, order_id, revision_request_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
                  [
                    randomUUID(),
                    attempt.customer_id,
                    revision.order_id,
                    revisionId,
                    hold.grant_id,
                    Number(hold.amount),
                    now(),
                  ],
                );
              }
              if (holds.rows.length > 0) {
                await tx.query(
                  "delete from wallet_holds where attempt_id = $1 and status = 'active'",
                  [attempt.id],
                );
              }
              await tx.query(
                "update settlement_attempts set status = 'settled' where id = $1",
                [attempt.id],
              );
              await tx.query(
                "update revision_requests set payment_status = 'settled' where id = $1",
                [revisionId],
              );
              await tx.query(
                "update payment_events set outcome = 'settled', order_id = $2, evidence = $3::jsonb where telegram_charge_id = $1",
                [
                  chargeId,
                  revision.order_id,
                  JSON.stringify({ attempt_id: attempt.id }),
                ],
              );
              return { status: 200, outcome: "settled" };
            }
            if (attempt.subject !== `deposit:${attempt.draft_id}`) {
              return markInapplicable();
            }
            const drafts = await tx.query<OrderDraftRow>(
              "select id, customer_id, service, version, step, started_at, expires_at, answers, offer, quote from order_drafts where id = $1 for update",
              [attempt.draft_id],
            );
            const draft = drafts.rows[0];
            if (!draft || draft.customer_id !== attempt.customer_id) {
              return markInapplicable();
            }
            const association = await tx.query(
              "select 1 from customer_associations where customer_id = $1 and telegram_id = $2 and active = true",
              [attempt.customer_id, actorId],
            );
            if (association.rows.length === 0) {
              return recordCompensation();
            }
            if (now().getTime() >= new Date(draft.expires_at).getTime()) {
              return recordCompensation();
            }
            const holds = await tx.query<{
              grant_id: string;
              amount: number | string;
            }>(
              "select grant_id, amount from wallet_holds where attempt_id = $1 and customer_id = $2 and status = 'active' order by grant_id for update",
              [attempt.id, attempt.customer_id],
            );
            const heldTotal = holds.rows.reduce(
              (sum, hold) => sum + Number(hold.amount),
              0,
            );
            const quote = parseJsonValue(draft.quote) as {
              deposit_amount?: unknown;
              final_payment_amount?: unknown;
            } | null;
            if (
              !quote ||
              typeof quote !== "object" ||
              typeof quote.deposit_amount !== "number" ||
              quote.deposit_amount !== totalAmount + heldTotal ||
              typeof quote.final_payment_amount !== "number" ||
              !Number.isSafeInteger(quote.final_payment_amount) ||
              quote.final_payment_amount < 0
            ) {
              return markInapplicable();
            }
            const orderId = randomUUID();
            const referrerCustomerId = await resolveReferrerCustomerId(
              tx,
              actorId,
              attempt.customer_id,
            );
            for (const hold of holds.rows) {
              await tx.query(
                "insert into wallet_spends (id, customer_id, order_id, grant_id, amount, created_at) values ($1, $2, $3, $4, $5, $6)",
                [
                  randomUUID(),
                  attempt.customer_id,
                  orderId,
                  hold.grant_id,
                  Number(hold.amount),
                  now(),
                ],
              );
            }
            if (holds.rows.length > 0) {
              await tx.query(
                "delete from wallet_holds where attempt_id = $1 and status = 'active'",
                [attempt.id],
              );
            }
            await tx.query(
              "insert into orders (id, customer_id, draft_id, service, status, quote, referrer_customer_id, created_at, intake) values ($1, $2, $3, $4, 'awaiting_manager_acceptance', $5::jsonb, $6, $7, $8::jsonb)",
              [
                orderId,
                attempt.customer_id,
                attempt.draft_id,
                draft.service,
                JSON.stringify(quote),
                referrerCustomerId,
                now(),
                JSON.stringify(parseJsonValue(draft.answers) ?? {}),
              ],
            );
            await tx.query(
              "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'deposit', 'settled', $3, $4)",
              [randomUUID(), orderId, quote.deposit_amount, now()],
            );
            await tx.query(
              "insert into installment_payments (id, order_id, kind, status, amount, created_at) values ($1, $2, 'final_payment', 'outstanding', $3, $4)",
              [randomUUID(), orderId, quote.final_payment_amount, now()],
            );
            await tx.query(
              "update settlement_attempts set status = 'settled' where id = $1",
              [attempt.id],
            );
            await tx.query(
              "insert into work_items (id, kind, draft_id, customer_id) values ($1, 'order_archive', $2, $3)",
              [randomUUID(), attempt.draft_id, attempt.customer_id],
            );
            await tx.query("delete from order_drafts where id = $1", [
              attempt.draft_id,
            ]);
            await tx.query(
              "update payment_events set outcome = 'settled', order_id = $2, evidence = $3::jsonb where telegram_charge_id = $1",
              [
                chargeId,
                orderId,
                JSON.stringify({ attempt_id: attempt.id }),
              ],
            );
            return {
              status: 200,
              outcome: "settled",
              order: await loadOrder(tx, orderId),
            };
          },
        );
        if (result.workId && enqueueWork) {
          try {
            await enqueueWork(result.workId);
          } catch {
            // Durable work remains due for the periodic sweep.
          }
        }
        if (result.outcome === "settled" || result.outcome === "duplicate") {
          return Response.json(
            { outcome: result.outcome, order: result.order },
            { status: 200 },
          );
        }
        if (
          result.outcome === "not_applicable" ||
          result.outcome === "review_recorded" ||
          result.outcome === "refund_recorded" ||
          result.outcome === "compensation_recorded"
        ) {
          return Response.json({ outcome: result.outcome }, { status: 200 });
        }
        return Response.json({ outcome: "conflict" }, { status: 409 });
      } catch {
        return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/private/v1/orders/title") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        body.action !== "edit-order-title" ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        typeof body.order_id !== "string" ||
        body.order_id.length === 0 ||
        typeof body.version !== "number" ||
        !Number.isSafeInteger(body.version) ||
        body.version < 1
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (body.chat?.id !== actorId) {
        return Response.json({ outcome: "forbidden" }, { status: 403 });
      }
      const title = body.title;
      if (typeof title !== "string" || title.trim().length === 0) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length === 0) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        const customerId = association.rows[0].customer_id;
        const result = await database.transaction(async (tx) => {
          const rows = await tx.query<{
            id: string;
            service: string;
            status: string;
            version: number | string;
          }>(
            "select id, service, status, version from orders where id = $1 and customer_id = $2 for update",
            [body.order_id, customerId],
          );
          const order = rows.rows[0];
          if (!order) {
            return { status: 404, outcome: "not_found" };
          }
          if (order.service !== "thesis-proposal-writing") {
            return { status: 422, outcome: "invalid_request" };
          }
          if (order.status !== "awaiting_manager_acceptance") {
            return { status: 409, outcome: "order_not_editable" };
          }
          if (Number(order.version) !== body.version) {
            return { status: 409, outcome: "stale_version" };
          }
          await tx.query(
            "update orders set intake = jsonb_set(case when jsonb_typeof(intake) = 'object' then intake else '{}'::jsonb end, '{title}', to_jsonb($1::text), true), version = version + 1 where id = $2",
            [title.trim(), order.id],
          );
          return { status: 200, outcome: "order_title_updated" };
        });
        return Response.json(
          { outcome: result.outcome },
          { status: result.status },
        );
      } catch {
        return Response.json(
          { outcome: "dependency_unavailable" },
          { status: 503 },
        );
      }
    }

    if (url.pathname === "/private/v1/revision-requests") {
      let body: VerifyContactBody & {
        content?: unknown;
        revision_request_id?: unknown;
        content_version?: unknown;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      const isSubmit = body.action === "submit-revision-request";
      const isEdit = body.action === "edit-revision-request";
      const isWithdraw = body.action === "withdraw-revision-request";
      const hasFile = body.file !== undefined && body.file !== null;
      const fileId =
        hasFile &&
        typeof body.file === "object" &&
        typeof body.file.file_id === "string" &&
        body.file.file_id.length > 0
          ? body.file.file_id
          : null;
      const hasContentField = body.content !== undefined;
      const contentText = typeof body.content === "string" ? body.content : "";
      if (
        (!isSubmit && !isEdit && !isWithdraw) ||
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        (hasFile && fileId === null) ||
        (hasContentField && typeof body.content !== "string") ||
        (isSubmit &&
          (typeof body.order_id !== "string" ||
            body.order_id.length === 0 ||
            (contentText.trim().length === 0 && !hasFile))) ||
        (isEdit &&
          (typeof body.revision_request_id !== "string" ||
            body.revision_request_id.length === 0 ||
            typeof body.content_version !== "number" ||
            !Number.isSafeInteger(body.content_version) ||
            body.content_version < 1 ||
            (contentText.trim().length === 0 && !hasFile))) ||
        (isWithdraw &&
          (typeof body.revision_request_id !== "string" ||
            body.revision_request_id.length === 0))
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (body.chat?.id !== actorId) {
        return Response.json({ outcome: "forbidden" }, { status: 403 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length === 0) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        const customerId = association.rows[0].customer_id;
        let validatedFile: { contentType: string; byteLength: number } | null =
          null;
        if (hasFile) {
          if (!botToken) {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          let downloaded: { bytes: Uint8Array; declaredSize: unknown };
          try {
            downloaded = await downloadTelegramFile(
              botToken,
              fileId as string,
            );
          } catch {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          const contentType = validateSourceFile(downloaded.bytes, [
            body.file?.file_size,
            downloaded.declaredSize,
          ]);
          if (contentType !== DOCX_MIME) {
            return Response.json(
              { outcome: "invalid_request" },
              { status: 422 },
            );
          }
          validatedFile = {
            contentType,
            byteLength: downloaded.bytes.byteLength,
          };
        }
        const result = await database.transaction(async (tx) => {
          if (isSubmit) {
            const rows = await tx.query<{
              id: string;
              service: string;
              first_delivered_at: Date | string | null;
              free_revision_closes_at: Date | string | null;
            }>(
              "select id, service, first_delivered_at, free_revision_closes_at from orders where id = $1 and customer_id = $2 for update",
              [body.order_id as string, customerId],
            );
            const order = rows.rows[0];
            if (!order) {
              return { status: 404, outcome: "not_found" as const };
            }
            if (!order.first_delivered_at) {
              return { status: 409, outcome: "order_not_delivered" as const };
            }
            const openRequest = await tx.query(
              "select 1 from revision_requests where order_id = $1 and status = 'open' limit 1",
              [order.id],
            );
            if (openRequest.rows.length > 0) {
              return { status: 409, outcome: "conflict" as const };
            }
            const submittedAt = now();
            const deliveredAt = new Date(order.first_delivered_at);
            const closesAt = order.free_revision_closes_at
              ? new Date(order.free_revision_closes_at)
              : addOneTehranMonth(deliveredAt);
            const usedFree = await tx.query(
              "select 1 from revision_requests where order_id = $1 and kind = 'free' and status not in ('declined', 'withdrawn') limit 1",
              [order.id],
            );
            const freeEligible =
              usedFree.rows.length === 0 &&
              submittedAt.getTime() >= deliveredAt.getTime() &&
              submittedAt.getTime() < closesAt.getTime();
            const kind = freeEligible ? "free" : "paid";
            const feeStars = freeEligible
              ? 0
              : (REVISION_SERVICE_FEES[order.service] ?? 0);
            const revisionId = randomUUID();
            const inserted = await tx.query<{
              id: string;
              order_id: string;
              status: string;
              content: string;
              content_version: number | string;
              submitted_at: Date | string;
              kind: string;
              fee_stars: number | string;
            }>(
              "insert into revision_requests (id, order_id, status, content, content_version, submitted_at, kind, fee_stars) values ($1, $2, 'open', $3, 1, $4, $5, $6) returning id, order_id, status, content, content_version, submitted_at, kind, fee_stars",
              [revisionId, order.id, contentText, submittedAt, kind, feeStars],
            );
            const revision = inserted.rows[0];
            let fileView: {
              id: string;
              content_type: string;
              byte_length: number;
            } | null = null;
            if (validatedFile) {
              const fileRecordId = randomUUID();
              await tx.query(
                "insert into revision_files (id, revision_request_id, content_type, byte_length, telegram_file_id) values ($1, $2, $3, $4, $5)",
                [
                  fileRecordId,
                  revisionId,
                  validatedFile.contentType,
                  validatedFile.byteLength,
                  fileId,
                ],
              );
              fileView = {
                id: fileRecordId,
                content_type: validatedFile.contentType,
                byte_length: validatedFile.byteLength,
              };
            }
            return {
              status: 200,
              outcome: "revision_request_submitted" as const,
              revision_request: {
                id: revision.id,
                order_id: revision.order_id,
                status: revision.status,
                content: revision.content,
                content_version: Number(revision.content_version),
                submitted_at: new Date(revision.submitted_at).toISOString(),
                kind: revision.kind,
                fee_stars: Number(revision.fee_stars),
                ...(fileView ? { file: fileView } : {}),
              },
            };
          }
          const rows = await tx.query<{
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
            customer_id: string;
          }>(
            "select rr.id, rr.order_id, rr.status, rr.content, rr.content_version, rr.submitted_at, rr.kind, rr.fee_stars, rr.payment_status, rr.confirmed_at, rr.due_at, o.customer_id from revision_requests rr join orders o on o.id = rr.order_id where rr.id = $1 for update of rr",
            [body.revision_request_id as string],
          );
          const revision = rows.rows[0];
          if (!revision || revision.customer_id !== customerId) {
            return { status: 404, outcome: "not_found" as const };
          }
          if (revision.status !== "open") {
            return { status: 409, outcome: "conflict" as const };
          }
          if (isWithdraw) {
            const withdrawn = await tx.query<{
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
            }>(
              "update revision_requests set status = 'withdrawn' where id = $1 returning id, order_id, status, content, content_version, submitted_at, kind, fee_stars, payment_status, confirmed_at, due_at",
              [revision.id],
            );
            const closed = withdrawn.rows[0];
            const attempts = await tx.query<{ id: string }>(
              "select id from settlement_attempts where subject = $1 and status = 'active' for update",
              [`paid_revision:${revision.id}`],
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
            const refund = await prepareRevisionClosureRefund(tx, {
              orderId: revision.order_id,
              revisionId: revision.id,
              customerId,
              now: now(),
            });
            return {
              status: 200,
              outcome: "revision_request_withdrawn" as const,
              revision_request: {
                id: closed.id,
                order_id: closed.order_id,
                status: closed.status,
                content: closed.content,
                content_version: Number(closed.content_version),
                submitted_at: new Date(closed.submitted_at).toISOString(),
                kind: closed.kind,
                fee_stars: Number(closed.fee_stars),
                payment_status: closed.payment_status,
                confirmed_at:
                  closed.confirmed_at == null
                    ? null
                    : new Date(closed.confirmed_at).toISOString(),
                due_at:
                  closed.due_at == null
                    ? null
                    : new Date(closed.due_at).toISOString(),
              },
              ...(refund ? { refund } : {}),
            };
          }
          if (Number(revision.content_version) !== body.content_version) {
            return { status: 409, outcome: "stale_version" as const };
          }
          const updated = await tx.query<{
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
          }>(
            "update revision_requests set content = $2, content_version = content_version + 1, reviewed_content_version = null where id = $1 returning id, order_id, status, content, content_version, submitted_at, kind, fee_stars, payment_status, confirmed_at, due_at",
            [revision.id, contentText],
          );
          const edited = updated.rows[0];
          await tx.query(
            "delete from revision_files where revision_request_id = $1",
            [revision.id],
          );
          let fileView: {
            id: string;
            content_type: string;
            byte_length: number;
          } | null = null;
          if (validatedFile) {
            const fileRecordId = randomUUID();
            await tx.query(
              "insert into revision_files (id, revision_request_id, content_type, byte_length, telegram_file_id) values ($1, $2, $3, $4, $5)",
              [
                fileRecordId,
                revision.id,
                validatedFile.contentType,
                validatedFile.byteLength,
                fileId,
              ],
            );
            fileView = {
              id: fileRecordId,
              content_type: validatedFile.contentType,
              byte_length: validatedFile.byteLength,
            };
          }
          const attempts = await tx.query<{ id: string }>(
            "select id from settlement_attempts where subject = $1 and status = 'active' for update",
            [`paid_revision:${revision.id}`],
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
          return {
            status: 200,
            outcome: "revision_request_edited" as const,
            revision_request: {
              id: edited.id,
              order_id: edited.order_id,
              status: edited.status,
              content: edited.content,
              content_version: Number(edited.content_version),
              submitted_at: new Date(edited.submitted_at).toISOString(),
              kind: edited.kind,
              fee_stars: Number(edited.fee_stars),
              payment_status: edited.payment_status,
              confirmed_at:
                edited.confirmed_at == null
                  ? null
                  : new Date(edited.confirmed_at).toISOString(),
              due_at:
                edited.due_at == null
                  ? null
                  : new Date(edited.due_at).toISOString(),
              ...(fileView ? { file: fileView } : {}),
            },
          };
        });
        if ("refund" in result && result.refund) {
          if (!botToken) {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: 503 },
            );
          }
          const refundStatus = await completeXtrRefund(
            database,
            result.refund,
            botToken,
          );
          if (refundStatus !== 200) {
            return Response.json(
              { outcome: "dependency_unavailable" },
              { status: refundStatus },
            );
          }
        }
        return Response.json(
          {
            outcome: result.outcome,
            ...("revision_request" in result
              ? { revision_request: result.revision_request }
              : {}),
          },
          { status: result.status },
        );
      } catch {
        return Response.json(
          { outcome: "dependency_unavailable" },
          { status: 503 },
        );
      }
    }

    if (url.pathname === "/private/v1/orders/history") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      const isHistoryRead = body.action === "read-order-history";
      const isDetailRead = body.action === "read-order-detail";
      if (
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private" ||
        (!isHistoryRead && !isDetailRead) ||
        (isDetailRead &&
          (typeof body.order_id !== "string" || body.order_id.length === 0))
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      if (body.chat?.id !== actorId) {
        return Response.json({ outcome: "forbidden" }, { status: 403 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length === 0) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        const customerId = association.rows[0].customer_id;
        const loadInstallments = async (orderId: string) => {
          const rows = await database.query<{
            kind: string;
            status: string;
            amount: number | string;
          }>(
            "select kind, status, amount from installment_payments where order_id = $1 order by case kind when 'deposit' then 0 when 'final_payment' then 1 else 2 end, created_at, id",
            [orderId],
          );
          return rows.rows.map((row) => ({
            kind: row.kind,
            status: row.status,
            amount: Number(row.amount),
          }));
        };
        const loadRevisionRequests = async (orderId: string) => {
          const rows = await database.query<{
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
          return rows.rows.map((row) => ({
            id: row.id,
            order_id: row.order_id,
            status: row.status,
            content: row.content,
            content_version: Number(row.content_version),
            submitted_at: new Date(row.submitted_at).toISOString(),
            kind: row.kind,
            fee_stars: Number(row.fee_stars),
            payment_status: row.payment_status,
            confirmed_at:
              row.confirmed_at == null
                ? null
                : new Date(row.confirmed_at).toISOString(),
            due_at:
              row.due_at == null
                ? null
                : new Date(row.due_at).toISOString(),
            reason: row.reason ?? null,
            ...(row.file_id != null
              ? {
                  file: {
                    id: row.file_id,
                    content_type: row.file_content_type,
                    byte_length: Number(row.file_byte_length),
                  },
                }
              : {}),
          }));
        };
        const toOrderView = async (row: {
          id: string;
          service: string;
          status: string;
          quote: unknown;
          version: number | string;
          intake: unknown;
          created_at: Date | string;
          accepted_at?: Date | string | null;
          due_at?: Date | string | null;
          first_delivered_at?: Date | string | null;
          free_revision_closes_at?: Date | string | null;
        }) => ({
          id: row.id,
          service: row.service,
          status: row.status,
          version: Number(row.version),
          quote: parseJsonValue(row.quote) ?? {},
          intake: parseJsonValue(row.intake) ?? {},
          installments: await loadInstallments(row.id),
          revision_requests: await loadRevisionRequests(row.id),
          accepted_at: row.accepted_at
            ? new Date(row.accepted_at).toISOString()
            : null,
          due_at: row.due_at ? new Date(row.due_at).toISOString() : null,
          first_delivered_at: row.first_delivered_at
            ? new Date(row.first_delivered_at).toISOString()
            : null,
          free_revision_closes_at: row.free_revision_closes_at
            ? new Date(row.free_revision_closes_at).toISOString()
            : null,
          overdue:
            row.due_at != null &&
            new Date(row.due_at).getTime() < now().getTime(),
          created_at: new Date(row.created_at).toISOString(),
        });
        const confirmedOrderFilter = `customer_id = $1 and exists (
          select 1 from installment_payments
          where installment_payments.order_id = orders.id
            and installment_payments.kind = 'deposit'
            and installment_payments.status = 'settled'
        )`;
        if (isDetailRead) {
          const orderRows = await database.query<{
            id: string;
            service: string;
            status: string;
            quote: unknown;
            version: number | string;
            intake: unknown;
            created_at: Date | string;
            accepted_at: Date | string | null;
            due_at: Date | string | null;
            first_delivered_at: Date | string | null;
            free_revision_closes_at: Date | string | null;
          }>(
            `select id, service, status, quote, version, intake, created_at, accepted_at, due_at, first_delivered_at, free_revision_closes_at from orders where id = $2 and ${confirmedOrderFilter}`,
            [customerId, body.order_id],
          );
          if (orderRows.rows.length === 0) {
            return Response.json({ outcome: "not_found" }, { status: 404 });
          }
          return Response.json(
            {
              outcome: "order_detail_read",
              order: await toOrderView(orderRows.rows[0]),
            },
            { status: 200 },
          );
        }
        const pageSize = 10;
        const page =
          typeof body.page === "number" &&
          Number.isSafeInteger(body.page) &&
          body.page > 0
            ? body.page
            : 1;
        const countRows = await database.query<{ total: number | string }>(
          `select count(*) as total from orders where ${confirmedOrderFilter}`,
          [customerId],
        );
        const total = Number(countRows.rows[0]?.total ?? 0);
        const orderRows = await database.query<{
          id: string;
          service: string;
          status: string;
          quote: unknown;
          version: number | string;
          intake: unknown;
          created_at: Date | string;
          accepted_at: Date | string | null;
          due_at: Date | string | null;
          first_delivered_at: Date | string | null;
          free_revision_closes_at: Date | string | null;
        }>(
          `select id, service, status, quote, version, intake, created_at, accepted_at, due_at, first_delivered_at, free_revision_closes_at from orders where ${confirmedOrderFilter} order by created_at desc, id desc limit $2 offset $3`,
          [customerId, pageSize, (page - 1) * pageSize],
        );
        const orders = [];
        for (const row of orderRows.rows) {
          orders.push(await toOrderView(row));
        }
        return Response.json(
          {
            outcome: "order_history_read",
            orders,
            page,
            page_size: pageSize,
            total,
            has_next: page * pageSize < total,
          },
          { status: 200 },
        );
      } catch {
        return Response.json(
          { outcome: "dependency_unavailable" },
          { status: 503 },
        );
      }
    }

    if (url.pathname === "/private/v1/orders/status") {
      let body: VerifyContactBody;
      try {
        body = (await request.json()) as VerifyContactBody;
      } catch {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      const actorId = body.actor?.telegram_id;
      if (
        typeof actorId !== "number" ||
        !Number.isSafeInteger(actorId) ||
        body.chat?.type !== "private"
      ) {
        return Response.json({ outcome: "invalid_context" }, { status: 422 });
      }
      if (body.chat?.id !== actorId) {
        return Response.json({ outcome: "forbidden" }, { status: 403 });
      }
      if (
        body.action !== "read-order-status" ||
        typeof body.order_id !== "string" ||
        body.order_id.length === 0
      ) {
        return Response.json({ outcome: "invalid_request" }, { status: 422 });
      }
      try {
        await ensureSchema();
        const association = await database.query<{ customer_id: string }>(
          "select customer_id from customer_associations where telegram_id = $1 and active = true",
          [actorId],
        );
        if (association.rows.length === 0) {
          return Response.json({ outcome: "forbidden" }, { status: 403 });
        }
        const customerId = association.rows[0].customer_id;
        const orderRows = await database.query<{ id: string; status: string }>(
          "select id, status from orders where id = $1 and customer_id = $2",
          [body.order_id, customerId],
        );
        if (orderRows.rows.length === 0) {
          return Response.json({ outcome: "not_found" }, { status: 404 });
        }
        let refunds: Array<{ id: string; status: string }> = [];
        try {
          const refundRows = await database.query<{ id: string; status: string }>(
            "select id, status from refund_requests where order_id = $1 order by created_at, id",
            [body.order_id],
          );
          refunds = refundRows.rows;
        } catch {
          refunds = [];
        }
        return Response.json(
          {
            outcome: "order_status_read",
            order: orderRows.rows[0],
            refunds,
          },
          { status: 200 },
        );
      } catch {
        return Response.json(
          { outcome: "dependency_unavailable" },
          { status: 503 },
        );
      }
    }

    let body: VerifyContactBody;
    try {
      body = (await request.json()) as VerifyContactBody;
    } catch {
      return Response.json({ outcome: "invalid_request" }, { status: 422 });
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

    const idempotencyKey = request.headers.get("idempotency-key");
    const expectedIdempotencyKey =
      typeof body.update_id === "number" && Number.isSafeInteger(body.update_id)
        ? `${body.update_id}:${body.action}`
        : null;
    if (!idempotencyKey || !expectedIdempotencyKey || idempotencyKey !== expectedIdempotencyKey) {
      return Response.json({ outcome: "invalid_idempotency_key" }, { status: 422 });
    }

    if (ingressLimit) {
      const current = now().getTime();
      const window = windows.get(actorId);
      if (!window || current - window.start >= ingressLimit.windowMs) {
        windows.set(actorId, { start: current, count: 1 });
      } else if (window.count >= ingressLimit.limit) {
        return Response.json({ outcome: "rate_limited" }, { status: 429 });
      } else {
        window.count += 1;
      }
    }

    const requestHash = createHash("sha256")
      .update(
        JSON.stringify([
          body.update_id ?? null,
          body.action,
          actorId,
          body.chat?.id ?? null,
          body.chat?.type,
          contactUserId,
          phone,
        ]),
      )
      .digest("hex");

    try {
      await ensureSchema();

      const result = await database.transaction(async (tx) => {
        const reserved = await tx.query(
          "insert into idempotency_keys (idempotency_key, request_hash) values ($1, $2) on conflict (idempotency_key) do nothing returning idempotency_key",
          [idempotencyKey, requestHash],
        );
        if (reserved.rows.length === 0) {
          const existing = await tx.query<StoredIdempotencyRow>(
            "select request_hash, status, outcome, customer_id, approval_token from idempotency_keys where idempotency_key = $1",
            [idempotencyKey],
          );
          const stored = existing.rows[0];
          if (!stored || !sameRequest(stored, requestHash)) {
            return conflictResult;
          }
          return storedResult(stored);
        }

        const mutation = await performMutation(tx, actorId, phone);
        await tx.query(
          "update idempotency_keys set status = $2, outcome = $3, customer_id = $4, approval_token = $5 where idempotency_key = $1",
          [
            idempotencyKey,
            mutation.status,
            mutation.outcome,
            mutation.customerId,
            mutation.approvalToken ?? null,
          ],
        );
        return mutation;
      });

      return respond(result);
    } catch {
      return Response.json({ outcome: "dependency_unavailable" }, { status: 503 });
    }
  };
}
