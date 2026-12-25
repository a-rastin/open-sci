import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;

type Session = { cookie: string; csrfToken: string };

type DegreePrice = {
  degree?: string | null;
  base_price?: number;
};

type ServicePrice = {
  service?: string;
  standard_days?: number;
  rush_days?: number;
  rush_surcharge?: number;
  version?: number;
  base_prices?: DegreePrice[];
};

type CatalogResponse = {
  outcome?: string;
  services?: ServicePrice[];
};

type AuditRow = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: string | Date;
};

type TelegramCall = {
  method: string;
  body: Record<string, unknown>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const normalizeDigits = (text: string): string =>
  text
    .replace(/[\u06F0-\u06F9]/g, (digit) =>
      String(digit.charCodeAt(0) - 0x06f0),
    )
    .replace(/[\u0660-\u0669]/g, (digit) =>
      String(digit.charCodeAt(0) - 0x0660),
    )
    .replace(/[,٬،]/g, "");

const SERVICE_LABELS = [
  "نگارش پروپوزال پایان‌نامه",
  "نگارش پروپوزال طرح تحقیقاتی",
  "ویرایش پروپوزال نوشته شده",
  "نگارش پایان‌نامه",
  "ویرایش پایان‌نامه نوشته شده",
  "نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی",
];

const serviceSection = (text: string, label: string): string => {
  const lines = text.split("\n");
  const start = lines.indexOf(label);
  expect(start, label).toBeGreaterThanOrEqual(0);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (SERVICE_LABELS.includes(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
};

test("Managers change delivery terms and single-price service prices independently, with /price and audit reflecting only the saved service", async () => {
  const database = new PGlite();

  try {
    const now = () => new Date(NOW_MS);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-prices",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["prices"],
        },
      ],
      database,
      now,
    });

    const telegramCalls: TelegramCall[] = [];
    const privateCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof input === "string" && input.startsWith("https://django.internal/")) {
          privateCalls.push(new URL(input).pathname);
          return handlePrivateRequest(new Request(input, init));
        }
        if (input instanceof URL && input.toString().startsWith("https://django.internal/")) {
          const request = new Request(input, init);
          privateCalls.push(new URL(request.url).pathname);
          return handlePrivateRequest(request);
        }
        if (input instanceof Request && input.url.startsWith("https://django.internal/")) {
          privateCalls.push(new URL(input.url).pathname);
          return handlePrivateRequest(input);
        }
        const request = input instanceof Request ? input : new Request(input, init);
        const method = request.url.split("/").pop() ?? "";
        const body = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        telegramCalls.push({ method, body });
        if (method === "getChatMember") {
          return Response.json({
            ok: true,
            result: {
              status: "member",
              user: { id: body.user_id, is_bot: false, first_name: "Customer" },
            },
          });
        }
        return Response.json({ ok: true, result: { message_id: telegramCalls.length } });
      }),
    );

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const readPrices = async (): Promise<ServicePrice[]> => {
      const response = await handlePrivateRequest(
        new Request("https://django.internal/private/v1/catalog/prices", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
          },
          body: JSON.stringify({
            action: "read-prices",
            actor: { telegram_id: 555 },
            chat: { id: 555, type: "private" },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as CatalogResponse;
      expect(body.outcome).toBe("prices_read");
      return body.services ?? [];
    };

    const signIn = async (): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name: "manager-prices",
            password: PASSWORD,
            totp: CURRENT_TOTP,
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

    const postPrice = (session: Session, fields: Record<string, string>) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/prices", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );

    const askPrice = async (updateId: number): Promise<string> => {
      const beforeCalls = privateCalls.length;
      const start = telegramCalls.length;
      const response = await handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify({
            update_id: updateId,
            message: {
              message_id: updateId,
              from: { id: 555, is_bot: false, first_name: "Customer" },
              chat: { id: 555, type: "private" },
              date: 1_700_000_000 + updateId,
              text: "/price",
              entities: [{ offset: 0, length: 6, type: "bot_command" }],
            },
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(privateCalls.length).toBeGreaterThan(beforeCalls);
      return telegramCalls
        .slice(start)
        .filter((call) => call.method === "sendMessage")
        .map((call) => String(call.body.text ?? ""))
        .join("\n");
    };

    const manager = await signIn();
    const dashboardPrices = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: manager.cookie },
      }),
    );
    expect(dashboardPrices.status).toBe(200);

    const initial = await readPrices();
    const initialBaseline = JSON.stringify(initial);
    const byService = (entries: ServicePrice[], service: string): ServicePrice => {
      const entry = entries.find((candidate) => candidate.service === service);
      expect(entry, service).toBeDefined();
      return entry as ServicePrice;
    };
    const thesisWriting = byService(initial, "thesis-writing");
    const thesisEditing = byService(initial, "thesis-editing");
    const proposalWriting = byService(initial, "thesis-proposal-writing");
    const thesisWritingVersion = Number(thesisWriting.version);
    const thesisEditingVersion = Number(thesisEditing.version);

    // A Manager changes only thesis-writing's delivery terms and Rush
    // surcharge; no Degree or Base Price is submitted so every Degree Base
    // Price stays intact.
    const termSave = await postPrice(manager, {
      service: "thesis-writing",
      standardDays: "14",
      rushDays: "5",
      rushSurcharge: "650",
      version: String(thesisWritingVersion),
    });
    expect(termSave.status).toBe(204);

    const afterTerms = await readPrices();
    const savedThesisWriting = byService(afterTerms, "thesis-writing");
    expect(savedThesisWriting.standard_days).toBe(14);
    expect(savedThesisWriting.rush_days).toBe(5);
    expect(savedThesisWriting.rush_surcharge).toBe(650);
    expect(Number(savedThesisWriting.version)).toBeGreaterThan(thesisWritingVersion);
    expect(savedThesisWriting.base_prices?.map((entry) => entry.base_price)).toEqual([
      3250, 3000, 2800, 2800, 2500,
    ]);
    for (const service of [
      "thesis-proposal-writing",
      "research-project-proposal-writing",
      "proposal-editing",
      "thesis-editing",
      "article-writing",
    ]) {
      const before = byService(initial, service);
      const after = byService(afterTerms, service);
      expect(after.standard_days, service).toBe(before.standard_days);
      expect(after.rush_days, service).toBe(before.rush_days);
      expect(after.rush_surcharge, service).toBe(before.rush_surcharge);
      expect(after.base_prices, service).toEqual(before.base_prices);
    }

    const afterTermsPriceText = normalizeDigits(await askPrice(30_001));
    const thesisWritingSection = serviceSection(afterTermsPriceText, "نگارش پایان‌نامه");
    expect(thesisWritingSection).toContain("استاندارد: 14 روز");
    expect(thesisWritingSection).toContain("عجله دارم: 5 روز");
    for (const total of [3900, 3650, 3450, 3150, 3250, 3000, 2800, 2500]) {
      expect(thesisWritingSection, String(total)).toMatch(new RegExp(`\\b${total}\\b`));
    }
    const proposalSection = serviceSection(
      afterTermsPriceText,
      "نگارش پروپوزال پایان‌نامه",
    );
    expect(proposalSection).toContain("استاندارد: 7 روز");
    expect(proposalSection).toContain("عجله دارم: 3 روز");
    expect(proposalSection).toContain("عجله دارم 1150");
    expect(proposalSection).not.toMatch(/\b3900\b/);

    // A Manager saves a single-price service without naming a Degree; its
    // price and terms change while degree-priced and other services stay as-is.
    const beforeSingleSave = JSON.stringify(afterTerms);
    const singleSave = await postPrice(manager, {
      service: "thesis-editing",
      basePrice: "900",
      standardDays: "5",
      rushDays: "2",
      rushSurcharge: "200",
      version: String(thesisEditingVersion),
    });
    expect(singleSave.status).toBe(204);

    const afterSingleSave = await readPrices();
    const savedEditing = byService(afterSingleSave, "thesis-editing");
    expect(savedEditing.standard_days).toBe(5);
    expect(savedEditing.rush_days).toBe(2);
    expect(savedEditing.rush_surcharge).toBe(200);
    expect(savedEditing.base_prices).toEqual([{ degree: "all", base_price: 900 }]);
    expect(Number(savedEditing.version)).toBeGreaterThan(thesisEditingVersion);

    for (const service of [
      "thesis-proposal-writing",
      "research-project-proposal-writing",
      "proposal-editing",
      "thesis-writing",
      "article-writing",
    ]) {
      const before = byService(JSON.parse(beforeSingleSave) as ServicePrice[], service);
      const after = byService(afterSingleSave, service);
      expect(after.standard_days, service).toBe(before.standard_days);
      expect(after.rush_days, service).toBe(before.rush_days);
      expect(after.rush_surcharge, service).toBe(before.rush_surcharge);
      expect(after.base_prices, service).toEqual(before.base_prices);
    }
    expect(
      byService(afterSingleSave, "thesis-proposal-writing").base_prices?.map(
        (entry) => entry.base_price,
      ),
    ).toEqual([1000, 900, 800, 800, 700]);

    const finalPriceText = normalizeDigits(await askPrice(30_002));
    const editingSection = serviceSection(
      finalPriceText,
      "ویرایش پایان‌نامه نوشته شده",
    );
    expect(editingSection).toContain("استاندارد: 900 (5 روز)");
    expect(editingSection).toContain("عجله دارم: 1100 (2 روز)");
    expect(serviceSection(finalPriceText, "نگارش پایان‌نامه")).toContain(
      "استاندارد: 14 روز",
    );
    expect(serviceSection(finalPriceText, "نگارش پایان‌نامه")).toContain(
      "عجله دارم: 5 روز",
    );
    expect(serviceSection(finalPriceText, "نگارش پایان‌نامه")).toContain("3900");
    expect(serviceSection(finalPriceText, "نگارش پایان‌نامه")).toContain("3150");

    // Both successful saves are audited for the pricing Manager.
    const auditRows = await database.query<AuditRow>(
      "select manager, role, target, reason, created_at from audit_entries order by id",
    );
    const priceAudits = auditRows.rows.filter(
      (row) => row.manager === "manager-prices",
    );
    expect(priceAudits).toHaveLength(2);
    expect(priceAudits[0]?.target).toContain("thesis-writing");
    expect(priceAudits[0]?.reason).toContain("rushSurcharge=650");
    expect(priceAudits[1]?.target).toContain("thesis-editing");
    expect(priceAudits[1]?.reason).toContain("basePrice=900");
    for (const row of priceAudits) {
      expect(row.role.length).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(String(row.created_at)))).toBe(false);
    }
  } finally {
    await database.close();
  }
}, 30_000);
