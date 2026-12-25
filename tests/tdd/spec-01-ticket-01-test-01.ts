import { afterEach, expect, test, vi } from "vitest";

import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("public Telegram webhook rejects a wrong secret before parsing or acting on the update", async () => {
  const externalFetch = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", externalFetch);

  const handleWebhook = createTelegramWebhookHandler({
    webhookSecret: "configured-webhook-secret",
  });

  const response = await handleWebhook(
    new Request("https://shop.example/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "wrong-secret",
      },
      body: "{not valid json",
    }),
  );

  expect(response.status).toBe(401);
  expect(externalFetch).not.toHaveBeenCalled();
});
