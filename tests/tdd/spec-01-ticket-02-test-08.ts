import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";
import { createTelegramWebhookHandler } from "../../src/telegram-webhook";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";

type TelegramCall = {
  url: string;
  method: string;
  body: Record<string, unknown>;
};

type DrfCall = {
  url: string;
  method: string;
  authorization: string | null;
  idempotencyKey: string | null;
  body: Record<string, unknown>;
  status: number;
  responseText: string;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("webhook rejects forwarded own-contact updates without creating Customer ownership or leaking phone, credential, or Customer data", async () => {
  const database = new PGlite();

  try {
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
    });

    const telegramCalls: TelegramCall[] = [];
    const drfCalls: DrfCall[] = [];
    const routineLogs: string[] = [];

    const externalFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        const url = request.url;

        if (url.startsWith("https://django.internal/")) {
          const requestBody = (await request.clone().json()) as Record<
            string,
            unknown
          >;
          const response = await handlePrivateRequest(request);
          const responseText = await response.clone().text();
          drfCalls.push({
            url,
            method: request.method,
            authorization: request.headers.get("authorization"),
            idempotencyKey: request.headers.get("idempotency-key"),
            body: requestBody,
            status: response.status,
            responseText,
          });
          return response;
        }

        const method = url.split("/").pop() ?? "";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        telegramCalls.push({ url, method, body });

        return new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 100 + telegramCalls.length },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    );
    vi.stubGlobal("fetch", externalFetch);

    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        routineLogs.push(JSON.stringify(args));
      });
    }

    const handleWebhook = createTelegramWebhookHandler({
      webhookSecret: "configured-webhook-secret",
      botToken: "test-bot-token",
      publicChannelId: "-1001234567890",
      privateDrfBaseUrl: "https://django.internal",
      workloadCredential: WORKLOAD_CREDENTIAL,
    });

    const postUpdate = (update: Record<string, unknown>) =>
      handleWebhook(
        new Request("https://shop.example/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "configured-webhook-secret",
          },
          body: JSON.stringify(update),
        }),
      );

    const ownContactUpdate = (
      updateId: number,
      actorId: number,
      phoneNumber: string,
      forwardMetadata?: Record<string, unknown>,
    ) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: {
          id: actorId,
          is_bot: false,
          first_name: "Customer",
          username: `customer_${actorId}`,
        },
        chat: { id: actorId, type: "private" },
        date: 1700000100,
        ...forwardMetadata,
        contact: {
          phone_number: phoneNumber,
          first_name: "Customer",
          user_id: actorId,
        },
      },
    });

    const forbiddenValues = (phoneNumber: string, customerId?: string) => {
      const values = [
        phoneNumber,
        phoneNumber.replace(/\D/g, ""),
        WORKLOAD_CREDENTIAL,
      ];
      if (customerId) {
        values.push(customerId);
      }
      return values;
    };

    const assertSafe = (label: string, text: string, forbidden: string[]) => {
      for (const value of forbidden) {
        expect(text, label).not.toContain(value);
      }
    };

    const forwardedCases = [
      {
        updateId: 8101,
        actorId: 9901,
        phoneNumber: "+989121280801",
        forwardMetadata: {
          forward_origin: {
            type: "user",
            date: 1700000000,
            sender_user: {
              id: 9901,
              is_bot: false,
              first_name: "Customer",
            },
          },
          forward_date: 1700000000,
        },
      },
      {
        updateId: 8102,
        actorId: 9902,
        phoneNumber: "+989121280802",
        forwardMetadata: {
          forward_from: {
            id: 9902,
            is_bot: false,
            first_name: "Customer",
          },
          forward_date: 1700000010,
        },
      },
    ];

    const createdCustomerIds: string[] = [];

    for (const attempt of forwardedCases) {
      const drfCountBefore = drfCalls.length;
      const telegramCountBefore = telegramCalls.length;

      const forwardedResponse = await postUpdate(
        ownContactUpdate(
          attempt.updateId,
          attempt.actorId,
          attempt.phoneNumber,
          attempt.forwardMetadata,
        ),
      );
      expect(forwardedResponse.status).toBe(200);
      const forwardedResponseText = await forwardedResponse.text();
      assertSafe(
        "forwarded webhook response",
        forwardedResponseText,
        forbiddenValues(attempt.phoneNumber),
      );

      const forwardedDrfCalls = drfCalls.slice(drfCountBefore);
      for (const call of forwardedDrfCalls) {
        expect(call.status, "forwarded contact must not succeed").toBe(422);
        const body = JSON.parse(call.responseText) as {
          outcome?: unknown;
          customer?: unknown;
        };
        expect(body.outcome).toBe("invalid_contact");
        expect(body.customer).toBeUndefined();
        assertSafe(
          "forwarded DRF response",
          call.responseText,
          forbiddenValues(attempt.phoneNumber),
        );
      }

      const forwardedMessages = telegramCalls
        .slice(telegramCountBefore)
        .filter((call) => call.method === "sendMessage");
      expect(forwardedMessages.length).toBeLessThanOrEqual(1);
      for (const message of forwardedMessages) {
        expect(message.body.chat_id).toBe(attempt.actorId);
        expect(String(message.body.text)).toMatch(/\p{Script=Arabic}/u);
        assertSafe(
          "forwarded Telegram message",
          JSON.stringify(message.body),
          forbiddenValues(attempt.phoneNumber),
        );
      }

      // A competing Telegram account sharing the same phone can still establish
      // its own active Customer, proving the forwarded evidence created neither
      // a Customer nor an association.
      const competitorId = attempt.actorId + 100;
      const competitorUpdateId = attempt.updateId + 100;
      const competitorDrfStart = drfCalls.length;
      const competitorTelegramStart = telegramCalls.length;

      const competitorResponse = await postUpdate(
        ownContactUpdate(
          competitorUpdateId,
          competitorId,
          attempt.phoneNumber,
        ),
      );
      expect(competitorResponse.status).toBe(200);

      const competitorResponseText = await competitorResponse.text();
      assertSafe(
        "competitor webhook response",
        competitorResponseText,
        forbiddenValues(attempt.phoneNumber),
      );

      const competitorDrfCalls = drfCalls.slice(competitorDrfStart);
      expect(competitorDrfCalls).toHaveLength(1);
      const competitorCall = competitorDrfCalls[0];
      expect(competitorCall.method).toBe("POST");
      expect(competitorCall.url).toBe(
        "https://django.internal/private/v1/customer-identity/verify-contact",
      );
      expect(competitorCall.authorization).toBe(
        `Bearer ${WORKLOAD_CREDENTIAL}`,
      );
      expect(competitorCall.idempotencyKey).toBe(
        `${competitorUpdateId}:verify-contact`,
      );
      expect(competitorCall.status).toBe(200);

      const competitorBody = JSON.parse(competitorCall.responseText) as {
        outcome?: unknown;
        customer?: { id?: unknown };
      };
      expect(competitorBody.outcome).toBe("customer_active");
      const customerId = String(competitorBody.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      expect(customerId).not.toContain(
        attempt.phoneNumber.replace(/\D/g, ""),
      );
      createdCustomerIds.push(customerId);

      assertSafe(
        "competitor DRF response",
        competitorCall.responseText,
        forbiddenValues(attempt.phoneNumber),
      );

      const competitorMessages = telegramCalls
        .slice(competitorTelegramStart)
        .filter((call) => call.method === "sendMessage");
      expect(competitorMessages).toHaveLength(1);
      const competitorMessage = competitorMessages[0].body;
      expect(competitorMessage.chat_id).toBe(competitorId);
      expect(String(competitorMessage.text)).toMatch(/\p{Script=Arabic}/u);
      assertSafe(
        "competitor Telegram message",
        JSON.stringify(competitorMessage),
        forbiddenValues(attempt.phoneNumber, customerId),
      );
    }

    expect(new Set(createdCustomerIds).size).toBe(forwardedCases.length);

    const allTelegramJson = JSON.stringify(telegramCalls);
    assertSafe(
      "all Telegram calls",
      allTelegramJson,
      [
        ...forwardedCases.flatMap((attempt) =>
          forbiddenValues(attempt.phoneNumber, undefined),
        ),
        ...createdCustomerIds,
      ],
    );

    const allLogsJson = JSON.stringify(routineLogs);
    assertSafe(
      "routine logs",
      allLogsJson,
      [
        ...forwardedCases.flatMap((attempt) =>
          forbiddenValues(attempt.phoneNumber, undefined),
        ),
        ...createdCustomerIds,
      ],
    );
  } finally {
    await database.close();
  }
}, 30_000);
