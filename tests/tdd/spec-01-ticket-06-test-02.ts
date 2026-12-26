import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const PHONE = "+98 912 123 0421";
const PHONE_DIGITS = "989121230421";
const REASON = "Customer lost access to the incumbent Telegram account";
const CORROBORATION =
  "Support independently verified a government ID and prior order history outside the shared phone";

type Session = { cookie: string; csrfToken: string };

type PrivateResponse = {
  status: number;
  text: string;
  body: {
    outcome?: string;
    customer?: { id?: string };
    approval_token?: unknown;
  };
};

const decodeBase32 = (input: string): Buffer => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/=+$/, "")) {
    value = (value << 5) | alphabet.indexOf(char);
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
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

test("Manager recovery uses the incumbent transfer's atomic guards: an expired pending transfer or an association changed before approval leaves Customer access unchanged", async () => {
  const database = new PGlite();

  try {
    let currentTime = Date.parse("2026-12-25T10:00:00.000Z");
    const now = () => new Date(currentTime);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-recovery",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["customer-access-recovery"],
        },
      ],
      database,
      now,
    } as Parameters<typeof createManagerDashboard>[0]);

    const postPrivate = async (
      path: "verify-contact" | "authorize" | "approve-transfer",
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ): Promise<PrivateResponse> => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request(
          `https://django.internal/private/v1/customer-identity/${path}`,
          {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          },
        ),
      );
      const text = await response.text();
      return {
        status: response.status,
        text,
        body: text ? (JSON.parse(text) as PrivateResponse["body"]) : {},
      };
    };

    const verifyContact = (updateId: number, actorId: number, phone: string) =>
      postPrivate(
        "verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );

    const authorize = (actorId: number) =>
      postPrivate("authorize", {
        action: "authorize",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });

    const approveTransfer = (
      updateId: number,
      actorId: number,
      approvalToken: string,
    ) =>
      postPrivate(
        "approve-transfer",
        {
          update_id: updateId,
          action: "approve-transfer",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          approval_token: approvalToken,
        },
        `${updateId}:approve-transfer`,
      );

    const signIn = async (name: string): Promise<Session> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            name,
            password: PASSWORD,
            totp: totpAt(TOTP_SECRET, currentTime),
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

    const postRecovery = async (
      session: Session,
      fields: Record<string, string>,
    ): Promise<{ status: number; text: string }> => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/customer-access-recovery", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: session.cookie,
            "X-CSRF-Token": session.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );
      return { status: response.status, text: await response.text() };
    };

    const incumbentActorId = 1701;
    const expiredNewActorId = 1702;
    const replacementActorId = 1703;

    const incumbent = await verifyContact(9501, incumbentActorId, PHONE);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = String(incumbent.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const expiredPending = await verifyContact(9502, expiredNewActorId, PHONE);
    expect(expiredPending.status).toBe(202);
    expect(expiredPending.body.outcome).toBe("transfer_pending");
    const expiredToken = String(expiredPending.body.approval_token ?? "");
    expect(expiredToken.length).toBeGreaterThan(0);

    const recoverySession = await signIn("manager-recovery");

    const assertNoLeak = (text: string) => {
      expect(text).not.toContain(PHONE_DIGITS);
      expect(text).not.toContain(customerId);
      expect(text).not.toContain(CORROBORATION);
      expect(text).not.toContain(WORKLOAD_CREDENTIAL);
    };

    const recoveryFields = (pendingAssociationId: string) => ({
      customerId,
      action: "approve-transfer",
      pendingAssociationId,
      version: "1",
      reason: REASON,
      corroboration: CORROBORATION,
      totp: totpAt(TOTP_SECRET, currentTime),
    });

    // The self-service pending transfer expires after fifteen minutes. A
    // Manager cannot commit it once its window has closed.
    currentTime += 15 * 60_000;
    const expiredRecovery = await postRecovery(
      recoverySession,
      recoveryFields(expiredToken),
    );
    expect(expiredRecovery.status).toBe(404);
    assertNoLeak(expiredRecovery.text);

    const incumbentAfterExpiry = await authorize(incumbentActorId);
    expect(incumbentAfterExpiry.status).toBe(200);
    expect(incumbentAfterExpiry.body.outcome).toBe("customer_active");

    const expiredTargetAfterExpiry = await authorize(expiredNewActorId);
    expect(expiredTargetAfterExpiry.status).toBe(200);
    expect(expiredTargetAfterExpiry.body.outcome).toBe(
      "verification_required",
    );

    // Another unlinked account opens a fresh pending transfer for the same
    // Customer, and the incumbent approves it. The Customer's active
    // association now belongs to that replacement account, while the old
    // pending transfer was retired by the same incumbent approval.
    const replacementPending = await verifyContact(
      9503,
      replacementActorId,
      PHONE,
    );
    expect(replacementPending.status).toBe(202);
    expect(replacementPending.body.outcome).toBe("transfer_pending");
    const replacementToken = String(
      replacementPending.body.approval_token ?? "",
    );
    expect(replacementToken.length).toBeGreaterThan(0);

    const incumbentApproval = await approveTransfer(
      9504,
      incumbentActorId,
      replacementToken,
    );
    expect(incumbentApproval.status).toBe(200);
    expect(incumbentApproval.body.outcome).toBe("transfer_approved");

    // A Manager cannot use the old pending association to redirect the
    // transferred Customer back to its original claimant or revoke the new
    // incumbent.
    currentTime += 60_000;
    const changedAssociationRecovery = await postRecovery(
      recoverySession,
      recoveryFields(expiredToken),
    );
    expect(changedAssociationRecovery.status).toBe(409);
    assertNoLeak(changedAssociationRecovery.text);

    const replacementAfterRecovery = await authorize(replacementActorId);
    expect(replacementAfterRecovery.status).toBe(200);
    expect(replacementAfterRecovery.body.outcome).toBe("customer_active");
    expect(replacementAfterRecovery.body.customer?.id).toBe(customerId);

    const oldIncumbentAfterRecovery = await authorize(incumbentActorId);
    expect(oldIncumbentAfterRecovery.status).toBe(200);
    expect(oldIncumbentAfterRecovery.body.outcome).toBe(
      "verification_required",
    );

    const oldTargetAfterRecovery = await authorize(expiredNewActorId);
    expect(oldTargetAfterRecovery.status).toBe(200);
    expect(oldTargetAfterRecovery.body.outcome).toBe("verification_required");
  } finally {
    await database.close();
  }
}, 30_000);
