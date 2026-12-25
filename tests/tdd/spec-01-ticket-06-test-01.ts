import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const PHONE = "+98 912 123 0420";
const PHONE_DIGITS = "989121230420";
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
    attempt?: {
      id?: unknown;
      status?: unknown;
      customer_id?: unknown;
      payer_telegram_id?: unknown;
      destination_chat_id?: unknown;
    };
  };
};

type AuditRow = {
  manager: string;
  role: string;
  target: string;
  reason: string;
  created_at: string | Date;
};

test("an authorized Manager recovers Customer access only with fresh MFA, the exact pending association, expected version, and independent Support corroboration, using the atomic transfer transition with a redacted audit entry", async () => {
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
          name: "manager-recovery",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["customer-access-recovery"],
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
    } as Parameters<typeof createManagerDashboard>[0]);

    const postPrivate = async (
      path: "verify-contact" | "authorize" | "open-commerce-attempt" | "read-commerce-attempt",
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
        new Request(`https://django.internal/private/v1/customer-identity/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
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

    const incumbentActorId = 1655;
    const newActorId = 1656;

    const incumbent = await verifyContact(9401, incumbentActorId, PHONE);
    expect(incumbent.status).toBe(200);
    expect(incumbent.body.outcome).toBe("customer_active");
    const customerId = String(incumbent.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    const pending = await verifyContact(9402, newActorId, PHONE);
    expect(pending.status).toBe(202);
    expect(pending.body.outcome).toBe("transfer_pending");
    const pendingAssociationId = String(pending.body.approval_token ?? "");
    expect(pendingAssociationId.length).toBeGreaterThan(0);

    const oldAttemptOpen = await postPrivate(
      "open-commerce-attempt",
      {
        update_id: 9403,
        action: "open-commerce-attempt",
        actor: { telegram_id: incumbentActorId },
        chat: { id: incumbentActorId, type: "private" },
      },
      "9403:open-commerce-attempt",
    );
    expect(oldAttemptOpen.status).toBe(200);
    const oldAttemptId = String(oldAttemptOpen.body.attempt?.id ?? "");
    expect(oldAttemptId.length).toBeGreaterThan(0);

    const recoverySession = await signIn("manager-recovery");
    const fulfilmentSession = await signIn("manager-fulfilment");

    const validFields: Record<string, string> = {
      customerId,
      action: "approve-transfer",
      pendingAssociationId,
      version: "1",
      reason: "Customer lost access to the incumbent Telegram account",
      corroboration: CORROBORATION,
      totp: CURRENT_TOTP,
    };

    const assertNoLeak = (text: string) => {
      expect(text).not.toContain(PHONE_DIGITS);
      expect(text).not.toContain(customerId);
      expect(text).not.toContain(CORROBORATION);
      expect(text).not.toContain(WORKLOAD_CREDENTIAL);
    };

    const assertAssociationsUnchanged = async () => {
      const incumbentAccess = await authorize(incumbentActorId);
      expect(incumbentAccess.status).toBe(200);
      expect(incumbentAccess.body.outcome).toBe("customer_active");

      const newAccess = await authorize(newActorId);
      expect(newAccess.status).toBe(200);
      expect(newAccess.body.outcome).toBe("verification_required");
    };

    // A Manager without the recovery permission is denied.
    const deniedPermission = await postRecovery(fulfilmentSession, validFields);
    expect(deniedPermission.status).toBe(403);
    assertNoLeak(deniedPermission.text);

    // An active session without fresh TOTP MFA cannot recover access.
    const withoutMfa = await postRecovery(recoverySession, {
      ...validFields,
      totp: "",
    });
    expect(withoutMfa.status).toBe(403);
    assertNoLeak(withoutMfa.text);

    const wrongMfa = await postRecovery(recoverySession, {
      ...validFields,
      totp: "000000",
    });
    expect(wrongMfa.status).toBe(403);
    assertNoLeak(wrongMfa.text);

    // A self-shared phone or missing independent corroboration is insufficient.
    const withoutCorroboration = { ...validFields };
    delete withoutCorroboration.corroboration;
    const missingCorroboration = await postRecovery(
      recoverySession,
      withoutCorroboration,
    );
    expect(missingCorroboration.status).toBe(422);
    assertNoLeak(missingCorroboration.text);

    const blankCorroboration = await postRecovery(recoverySession, {
      ...validFields,
      corroboration: "   ",
    });
    expect(blankCorroboration.status).toBe(422);
    assertNoLeak(blankCorroboration.text);

    // A stale form version or a different pending association cannot redirect
    // or repeat the transfer.
    const staleVersion = await postRecovery(recoverySession, {
      ...validFields,
      version: "0",
    });
    expect(staleVersion.status).toBe(409);
    assertNoLeak(staleVersion.text);

    const wrongAssociation = await postRecovery(recoverySession, {
      ...validFields,
      pendingAssociationId: "not-the-pending-association",
    });
    expect(wrongAssociation.status).toBe(404);
    assertNoLeak(wrongAssociation.text);

    await assertAssociationsUnchanged();

    // Concurrent approvals of the same pending association commit exactly one
    // atomic transfer; the losing request observes a stale conflict.
    const approvalRace = await Promise.all([
      postRecovery(recoverySession, validFields),
      postRecovery(recoverySession, validFields),
    ]);
    expect(approvalRace.map(({ status }) => status).sort()).toEqual([204, 409]);
    for (const response of approvalRace) {
      assertNoLeak(response.text);
    }

    // The new Telegram account now accesses the same Customer.
    const newAuthorization = await authorize(newActorId);
    expect(newAuthorization.status).toBe(200);
    expect(newAuthorization.body.outcome).toBe("customer_active");

    const activeNew = await verifyContact(9404, newActorId, PHONE);
    expect(activeNew.status).toBe(200);
    expect(activeNew.body.outcome).toBe("customer_active");
    expect(activeNew.body.customer?.id).toBe(customerId);

    // The incumbent association and its unpaid attempt are revoked in the same
    // transition as incumbent approval.
    const oldAuthorization = await authorize(incumbentActorId);
    expect(oldAuthorization.status).toBe(200);
    expect(oldAuthorization.body.outcome).toBe("verification_required");

    const oldAttemptAfter = await postPrivate("read-commerce-attempt", {
      action: "read-commerce-attempt",
      attempt_id: oldAttemptId,
    });
    expect(oldAttemptAfter.status).toBe(200);
    expect(oldAttemptAfter.body.attempt).toMatchObject({
      id: oldAttemptId,
      status: "ineligible",
      customer_id: customerId,
      payer_telegram_id: incumbentActorId,
      destination_chat_id: incumbentActorId,
    });

    // Replaying the resolved form cannot transfer access again.
    const replay = await postRecovery(recoverySession, validFields);
    expect(replay.status).toBe(409);
    assertNoLeak(replay.text);

    const newAuthorizationAfterReplay = await authorize(newActorId);
    expect(newAuthorizationAfterReplay.status).toBe(200);
    expect(newAuthorizationAfterReplay.body.outcome).toBe("customer_active");
    const oldAuthorizationAfterReplay = await authorize(incumbentActorId);
    expect(oldAuthorizationAfterReplay.status).toBe(200);
    expect(oldAuthorizationAfterReplay.body.outcome).toBe("verification_required");

    // The recovery appended one redacted audit entry: Manager, role, target,
    // time, and reason without corroborating evidence or Customer contact data.
    const auditRows = await database.query<AuditRow>(
      "select manager, role, target, reason, created_at from audit_entries",
    );
    const recoveryAudits = auditRows.rows.filter(
      (row) => row.manager === "manager-recovery" && row.role.length > 0,
    );
    expect(recoveryAudits).toHaveLength(1);
    const audit = recoveryAudits[0];
    expect(audit.role).toMatch(/manager|recovery/i);
    expect(audit.target).toBe(customerId);
    expect(audit.reason).toBe(validFields.reason);
    expect(Number.isNaN(Date.parse(String(audit.created_at)))).toBe(false);
    const auditJson = JSON.stringify(audit);
    expect(auditJson).not.toContain(CORROBORATION);
    expect(auditJson).not.toContain(PHONE_DIGITS);
  } finally {
    await database.close();
  }
}, 30_000);
