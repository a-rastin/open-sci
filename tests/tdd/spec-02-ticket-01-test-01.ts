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
  text?: string;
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

// Normalize Persian/Arabic digits and grouping marks so display assertions do
// not depend on the bot's digit glyph choice.
const normalizeDigits = (text: string): string =>
  text
    .replace(/[\u06F0-\u06F9]/g, (digit) =>
      String(digit.charCodeAt(0) - 0x06f0),
    )
    .replace(/[\u0660-\u0669]/g, (digit) =>
      String(digit.charCodeAt(0) - 0x0660),
    )
    .replace(/[,٬،]/g, "");

test("Research Service prices seed independently, display in Persian on /price, and accept only authorized fresh manager saves that are validated, audited, and immediately effective", async () => {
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
        {
          name: "manager-fulfilment",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["fulfilment"],
        },
      ],
      database,
      now,
    });

    const telegramCalls: TelegramCall[] = [];
    const privateCalls: string[] = [];
    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof input === "string" && input.startsWith("https://django.internal/")) {
          const url = new URL(input);
          privateCalls.push(url.pathname);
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
      },
    );
    vi.stubGlobal("fetch", externalFetch);

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const readPrices = async (): Promise<{
      status: number;
      body: CatalogResponse;
    }> => {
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
      const text = await response.text();
      return {
        status: response.status,
        body: text ? (JSON.parse(text) as CatalogResponse) : {},
      };
    };

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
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

    const postPrice = (
      session: Session | null,
      fields: Record<string, string>,
    ) =>
      handleDashboardRequest(
        new Request("https://shop.example/managers/prices", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            ...(session
              ? { Cookie: session.cookie, "X-CSRF-Token": session.csrfToken }
              : {}),
          },
          body: new URLSearchParams(fields),
        }),
      );

    const pricesManager = await signIn("manager-prices");
    const fulfilmentManager = await signIn("manager-fulfilment");

    // Opening the dashboard pricing page establishes the seeded catalog used
    // by both the Unfold action and private DRF reads.
    const dashboardPrices = await handleDashboardRequest(
      new Request("https://shop.example/managers/prices", {
        headers: { Cookie: pricesManager.cookie },
      }),
    );
    expect(dashboardPrices.status).toBe(200);

    // Seed table: six Research Services with the required initial terms in
    // requirements Degree order, with independent Base Prices per Degree.
    const initial = await readPrices();
    expect(initial.status).toBe(200);
    expect(initial.body.outcome).toBe("prices_read");
    const services = initial.body.services ?? [];
    expect(services.map((entry) => entry.service)).toEqual([
      "thesis-proposal-writing",
      "research-project-proposal-writing",
      "proposal-editing",
      "thesis-writing",
      "thesis-editing",
      "article-writing",
    ]);

    const byService = (service: string): ServicePrice => {
      const entry = services.find((candidate) => candidate.service === service);
      expect(entry, service).toBeDefined();
      return entry as ServicePrice;
    };

    const proposal = byService("thesis-proposal-writing");
    expect(proposal.standard_days).toBe(7);
    expect(proposal.rush_days).toBe(3);
    expect(proposal.rush_surcharge).toBe(150);
    expect(proposal.base_prices?.map((entry) => entry.base_price)).toEqual([
      1000, 900, 800, 800, 700,
    ]);
    expect(
      new Set(proposal.base_prices?.map((entry) => entry.degree)).size,
    ).toBe(5);

    const thesis = byService("thesis-writing");
    expect(thesis.standard_days).toBe(21);
    expect(thesis.rush_days).toBe(7);
    expect(thesis.rush_surcharge).toBe(800);
    expect(thesis.base_prices?.map((entry) => entry.base_price)).toEqual([
      3250, 3000, 2800, 2800, 2500,
    ]);

    for (const service of [
      "research-project-proposal-writing",
      "proposal-editing",
      "thesis-editing",
      "article-writing",
    ]) {
      const entry = byService(service);
      expect(entry.standard_days, service).toBe(7);
      expect(entry.rush_days, service).toBe(3);
      expect(entry.rush_surcharge, service).toBe(150);
      expect(entry.base_prices?.map((price) => price.base_price), service).toEqual([
        800,
      ]);
    }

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

    const initialPriceText = normalizeDigits(await askPrice(20_001));
    for (const label of [
      "نگارش پروپوزال پایان‌نامه",
      "نگارش پروپوزال طرح تحقیقاتی",
      "ویرایش پروپوزال نوشته شده",
      "نگارش پایان‌نامه",
      "ویرایش پایان‌نامه نوشته شده",
      "نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی",
      "دکتری فوق تخصصی بالینی",
      "دکتری تخصصی بالینی",
      "دکتری حرفه‌ای",
      "PhD",
      "کارشناسی ارشد",
      "عجله دارم",
      "روز",
    ]) {
      expect(initialPriceText, label).toContain(label);
    }
    for (const total of [
      1000, 1150, 900, 1050, 800, 950, 700, 850,
      3250, 4050, 3000, 3800, 2800, 3600, 2500, 3300,
    ]) {
      expect(initialPriceText, String(total)).toMatch(
        new RegExp(`\\b${total}\\b`),
      );
    }
    for (const period of [21, 7, 3]) {
      expect(initialPriceText, String(period)).toMatch(
        new RegExp(`\\b${period}\\b`),
      );
    }

    // Capture the two equal-seeded Degrees in thesis proposal writing.
    const equalDegrees = proposal.base_prices?.slice(2, 4) ?? [];
    expect(equalDegrees.map((entry) => entry.base_price)).toEqual([800, 800]);
    expect(equalDegrees[0]?.degree).not.toBe(equalDegrees[1]?.degree);
    const updatedDegree = String(equalDegrees[0]?.degree ?? "");
    const untouchedDegree = String(equalDegrees[1]?.degree ?? "");
    const proposalVersion = Number(proposal.version);
    expect(Number.isSafeInteger(proposalVersion)).toBe(true);

    const validFields: Record<string, string> = {
      service: "thesis-proposal-writing",
      degree: updatedDegree,
      basePrice: "850",
      standardDays: "7",
      rushDays: "3",
      rushSurcharge: "150",
    };

    const snapshot = async () => {
      const current = await readPrices();
      expect(current.status).toBe(200);
      return current.body.services ?? [];
    };
    const baseline = JSON.stringify(services);

    // Unauthorized Manager save is rejected without changing effective terms.
    const unauthorized = await postPrice(fulfilmentManager, {
      ...validFields,
      version: String(proposalVersion),
    });
    expect(unauthorized.status).toBe(403);
    expect(JSON.stringify(await snapshot())).toBe(baseline);

    // A successful save is accepted, audited, and effective immediately.
    const saved = await postPrice(pricesManager, {
      ...validFields,
      version: String(proposalVersion),
    });
    expect(saved.status).toBe(204);

    const afterSaveServices = await snapshot();
    const afterSaveBaseline = JSON.stringify(afterSaveServices);
    const savedProposal = afterSaveServices.find(
      (entry) => entry.service === "thesis-proposal-writing",
    ) as ServicePrice;
    expect(savedProposal.standard_days).toBe(7);
    expect(savedProposal.rush_days).toBe(3);
    expect(savedProposal.rush_surcharge).toBe(150);
    expect(savedProposal.base_prices?.map((entry) => entry.base_price)).toEqual([
      1000, 900, 850, 800, 700,
    ]);
    expect(
      savedProposal.base_prices?.find((entry) => entry.degree === updatedDegree)
        ?.base_price,
    ).toBe(850);
    expect(
      savedProposal.base_prices?.find((entry) => entry.degree === untouchedDegree)
        ?.base_price,
    ).toBe(800);
    expect(Number(savedProposal.version)).toBeGreaterThan(proposalVersion);

    // The untouched thesis-writing service and every other service keep their
    // original prices and Standard/Rush terms.
    const savedThesis = afterSaveServices.find(
      (entry) => entry.service === "thesis-writing",
    ) as ServicePrice;
    expect(savedThesis.standard_days).toBe(21);
    expect(savedThesis.rush_days).toBe(7);
    expect(savedThesis.rush_surcharge).toBe(800);
    expect(savedThesis.base_prices?.map((entry) => entry.base_price)).toEqual([
      3250, 3000, 2800, 2800, 2500,
    ]);
    for (const service of [
      "research-project-proposal-writing",
      "proposal-editing",
      "thesis-editing",
      "article-writing",
    ]) {
      const entry = afterSaveServices.find(
        (candidate) => candidate.service === service,
      ) as ServicePrice;
      expect(entry.standard_days, service).toBe(7);
      expect(entry.rush_days, service).toBe(3);
      expect(entry.rush_surcharge, service).toBe(150);
      expect(entry.base_prices?.map((price) => price.base_price), service).toEqual([
        800,
      ]);
    }

    // /price immediately reflects the new total and Rush total.
    const updatedPriceText = normalizeDigits(await askPrice(20_002));
    expect(updatedPriceText).toMatch(/\b850\b/);
    expect(updatedPriceText).toMatch(/\b1000\b/);

    const currentVersion = String(savedProposal.version);
    const reject = async (
      session: Session | null,
      fields: Record<string, string>,
      expectedStatus: number,
      label: string,
    ) => {
      const response = await postPrice(session, {
        ...validFields,
        version: currentVersion,
        ...fields,
      });
      expect(response.status, label).toBe(expectedStatus);
      expect(JSON.stringify(await snapshot()), label).toBe(afterSaveBaseline);
    };

    // Stale forms, non-integer terms, non-positive durations, totals below
    // two Stars, out-of-bounds totals, and inconsistent Rush terms are rejected
    // and leave effective terms unchanged.
    await reject(
      pricesManager,
      { version: String(proposalVersion), basePrice: "900" },
      409,
      "stale form",
    );
    await reject(pricesManager, { basePrice: "850.5" }, 422, "non-integer price");
    await reject(
      pricesManager,
      { rushSurcharge: "150.5" },
      422,
      "non-integer surcharge",
    );
    await reject(pricesManager, { standardDays: "0" }, 422, "zero standard days");
    await reject(pricesManager, { rushDays: "0" }, 422, "zero rush days");
    await reject(pricesManager, { basePrice: "1" }, 422, "total below two Stars");
    await reject(
      pricesManager,
      { basePrice: "100000000" },
      422,
      "outside invoiceable bounds",
    );
    await reject(
      pricesManager,
      { rushSurcharge: "0" },
      422,
      "Rush not more expensive",
    );
    await reject(pricesManager, { rushDays: "7" }, 422, "Rush not faster");

    // Exactly one audit entry records the successful change.
    const auditRows = await database.query<AuditRow>(
      "select manager, role, target, reason, created_at from audit_entries",
    );
    const priceAudits = auditRows.rows.filter(
      (row) => row.manager === "manager-prices",
    );
    expect(priceAudits).toHaveLength(1);
    const audit = priceAudits[0];
    expect(audit.role.length).toBeGreaterThan(0);
    expect(audit.target.length).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(String(audit.created_at)))).toBe(false);
  } finally {
    await database.close();
  }
}, 30_000);
