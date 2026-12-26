import { afterEach, expect, test, vi } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPublicIngress } from "../../src/public-ingress";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WEBHOOK_SECRET = "configured-webhook-secret";
const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121290911";
const PHONE_DIGITS = "989121290911";
const SUPPLIED_CUSTOMER_ID = "supplied-customer-id-4c2e8b";

type TelegramCall = {
  url: string;
  body: Record<string, unknown>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("public ingress publishes only the Telegram webhook and Manager site and never exposes private DRF routes", async () => {
  const telegramCalls: TelegramCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      telegramCalls.push({ url, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 1 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  );

  const handleWebhook = createTelegramWebhookHandler({
    webhookSecret: WEBHOOK_SECRET,
    botToken: "test-bot-token",
    publicChannelId: "-1001234567890",
    privateDrfBaseUrl: "https://django.internal",
    workloadCredential: WORKLOAD_CREDENTIAL,
  });

  const managerDashboard = createManagerDashboard({
    managers: [
      {
        name: "manager-public-ingress",
        password: "correct horse battery staple",
        totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
        permissions: ["prices"],
      },
    ],
    prices: [{ service: "thesis", degree: "master", basePrice: 100 }],
    now: () => new Date(59_000),
  });

  let privateDrfCalls = 0;
  const handlePrivateRequest = async (): Promise<Response> => {
    privateDrfCalls += 1;
    return Response.json(
      {
        outcome: "customer_active",
        customer: { id: SUPPLIED_CUSTOMER_ID, phone: PHONE },
        credential: WORKLOAD_CREDENTIAL,
      },
      { status: 200 },
    );
  };

  const publicIngress = createPublicIngress({
    webhook: handleWebhook,
    manager: managerDashboard,
    privateDrf: handlePrivateRequest,
  });

  // The public Telegram webhook route reaches the Aiogram webhook handler,
  // enforcing its configured webhook secret.
  const rejectedWebhook = await publicIngress(
    new Request("https://shop.example/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "wrong-secret",
      },
      body: JSON.stringify({ update_id: 11000 }),
    }),
  );
  expect(rejectedWebhook.status).toBe(401);
  expect(telegramCalls).toHaveLength(0);

  const supportedWebhook = await publicIngress(
    new Request("https://shop.example/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: 11001,
        message: {
          message_id: 11001,
          from: { id: 7711, is_bot: false, first_name: "Customer" },
          chat: { id: 7711, type: "private" },
          date: 1700000000,
          text: "/support",
        },
      }),
    }),
  );
  expect(supportedWebhook.status).toBe(200);
  expect(telegramCalls).toHaveLength(1);
  expect(telegramCalls[0].url).toContain(
    "https://api.telegram.org/bottest-bot-token/sendMessage",
  );
  expect(telegramCalls[0].body.chat_id).toBe(7711);
  expect(String(telegramCalls[0].body.text)).toContain("@open_science_admin");

  // Manager site paths are forwarded to the Manager dashboard handler.
  const unauthenticatedPrices = await publicIngress(
    new Request("https://shop.example/managers/prices", { method: "GET" }),
  );
  expect(unauthenticatedPrices.status).toBe(401);

  const managerSignIn = await publicIngress(
    new Request("https://shop.example/managers/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        name: "manager-public-ingress",
        password: "correct horse battery staple",
        totp: "287082",
      }),
    }),
  );
  expect(managerSignIn.status).toBe(204);
  const managerCookies = managerSignIn.headers.getSetCookie();
  expect(
    managerCookies.some((cookie) => cookie.startsWith("manager_session=")),
  ).toBe(true);
  const managerSessionCookie =
    managerCookies
      .map((cookie) => cookie.split(";")[0])
      .find((cookie) => cookie.startsWith("manager_session=")) ?? "";

  // Private DRF paths are not published by the public ingress, even with a
  // valid workload credential, Manager session, or supplied Customer data.
  const privateProbes = [
    {
      path: "/private/v1/customer-identity/verify-contact",
      method: "POST",
      body: {
        update_id: 11002,
        action: "verify-contact",
        actor: { telegram_id: 7711 },
        chat: { id: 7711, type: "private" },
        contact: { user_id: 7711, phone_number: PHONE },
        customer_id: SUPPLIED_CUSTOMER_ID,
      },
    },
    {
      path: "/private/v1/customer-identity/transfers",
      method: "POST",
      body: { customer_id: SUPPLIED_CUSTOMER_ID, phone_number: PHONE },
    },
    {
      path: "/private/v1/orders",
      method: "GET",
      body: undefined,
    },
  ];

  const forbiddenValues = [
    PHONE,
    PHONE_DIGITS,
    WORKLOAD_CREDENTIAL,
    SUPPLIED_CUSTOMER_ID,
  ];

  for (const probe of privateProbes) {
    const response = await publicIngress(
      new Request("https://shop.example" + probe.path, {
        method: probe.method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
          "Idempotency-Key": "11002:verify-contact",
          Cookie: managerSessionCookie,
        },
        body: probe.body === undefined ? undefined : JSON.stringify(probe.body),
      }),
    );
    const text = await response.text();
    expect(response.status, probe.path).toBe(404);
    for (const value of forbiddenValues) {
      expect(text, probe.path).not.toContain(value);
    }
  }

  expect(privateDrfCalls).toBe(0);
}, 30_000);
