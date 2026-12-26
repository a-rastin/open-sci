import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const PHONE = "+989121230550";
const ACTOR = 555_123_550;
const NEW_ACTOR = 555_123_551;
const THIRD_ACTOR = 555_123_552;
const DEPOSIT = 400;
const WALLET_AMOUNT = 250;
const XTR_AMOUNT = DEPOSIT - WALLET_AMOUNT;

type Session = { cookie: string; csrfToken: string };

type DraftView = {
  id: string;
  version: number;
  step: string;
  expires_at: string;
  quote?: {
    total?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

type AttemptRow = {
  id: string;
  status: string;
  payer_telegram_id: number | string;
  amount: number | string;
  payload_token: string;
};

const parseRecordBody = (text: string): Record<string, any> =>
  text ? (JSON.parse(text) as Record<string, any>) : {};

test("discarding, expiring, or approving either transfer path invalidates an open mixed Deposit attempt, releases its Wallet hold, and never revives intake or creates an Order", async () => {
  const database = new PGlite();

  try {
    let currentTime = NOW_MS;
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
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }
      const response = await handlePrivateRequest(
        new Request(`https://django.internal/private/v1/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        text,
        body: parseRecordBody(text),
      };
    };

    const readWallet = async (actorId: number) => {
      const wallet = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(wallet.status).toBe(200);
      expect(wallet.body.outcome).toBe("wallet_read");
      return Number(
        (wallet.body.wallet as { spendable_stars?: unknown }).spendable_stars,
      );
    };

    let nextUpdateId = 150_000;
    const nextUpdate = () => nextUpdateId++;

    const verifyContact = async (actorId: number) => {
      const updateId = nextUpdate();
      return postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: PHONE },
        },
        `${updateId}:verify-contact`,
      );
    };

    const verified = await verifyContact(ACTOR);
    expect(verified.status).toBe(200);
    expect(verified.body.outcome).toBe("customer_active");
    const customerId = String(verified.body.customer?.id ?? "");
    expect(customerId.length).toBeGreaterThan(0);

    // One source-aware Gift Code grant funds the Wallet side of every mixed
    // Deposit attempt. Each invalidated attempt must restore all 250 Stars.
    const grantId = "grant-s03-t05-invalidated-attempt-credit";
    await database.query(
      "insert into wallet_grants (id, customer_id, source, amount, created_at) values ($1, $2, 'gift_code', $3, $4)",
      [grantId, customerId, WALLET_AMOUNT, new Date(NOW_MS).toISOString()],
    );
    expect(await readWallet(ACTOR)).toBe(WALLET_AMOUNT);

    const discardDraft = async (actorId: number) => {
      const updateId = nextUpdate();
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "discard-intake",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
        },
        `${updateId}:discard-intake`,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_discarded");
    };

    const openPreApprovedMixedDeposit = async (actorId: number) => {
      const startUpdateId = nextUpdate();
      const started = await postPrivate(
        "intake",
        {
          update_id: startUpdateId,
          action: "start-intake",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          service: "research-project-proposal-writing",
        },
        `${startUpdateId}:start-intake`,
      );
      expect(started.status).toBe(200);
      expect(started.body.outcome).toBe("draft_started");
      let draft = started.body.draft as DraftView;

      const answer = async (input: { value?: string; skip?: boolean }) => {
        const updateId = nextUpdate();
        const result = await postPrivate(
          "intake",
          {
            update_id: updateId,
            action: "answer-intake",
            actor: { telegram_id: actorId },
            chat: { id: actorId, type: "private" },
            draft_id: draft.id,
            version: draft.version,
            field: draft.step,
            ...input,
          },
          `${updateId}:answer-intake`,
        );
        expect(result.status).toBe(200);
        expect(result.body.outcome).toBe("answer_accepted");
        draft = result.body.draft as DraftView;
      };

      await answer({ value: "دانشگاه علوم پزشکی تهران" });
      await answer({ value: "بررسی اثر داروی جدید بر فشار خون" });
      await answer({ value: "مقطعی (Cross-sectional)" });
      await answer({ value: "دکتر مریم کریمی" });
      await answer({ skip: true });
      await answer({ skip: true });
      await answer({ skip: true });
      expect(draft.step).toBe("price_offer");

      const selectUpdateId = nextUpdate();
      const locked = await postPrivate(
        "intake",
        {
          update_id: selectUpdateId,
          action: "select-offer",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          option: "standard",
        },
        `${selectUpdateId}:select-offer`,
      );
      expect(locked.status).toBe(200);
      expect(locked.body.outcome).toBe("quote_locked");
      expect(locked.body.quote).toMatchObject({
        total: 800,
        deposit_amount: DEPOSIT,
        final_payment_amount: DEPOSIT,
      });

      const commitUpdateId = nextUpdate();
      const committed = await postPrivate(
        "payments/checkout",
        {
          update_id: commitUpdateId,
          action: "commit-checkout",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          draft_id: draft.id,
          version: draft.version,
          funding: "wallet",
          expected_split: {
            wallet_amount: WALLET_AMOUNT,
            xtr_amount: XTR_AMOUNT,
          },
        },
        `${commitUpdateId}:commit-checkout`,
      );
      expect(committed.status).toBe(200);
      expect(committed.body.outcome).toBe("invoice_issued");
      expect(committed.body.invoice?.prices?.[0]?.amount).toBe(XTR_AMOUNT);
      const payloadToken = String(committed.body.invoice?.payload ?? "");
      expect(payloadToken.length).toBeGreaterThan(0);

      const preCheckout = await postPrivate(
        "customer-identity/pre-checkout-eligibility",
        {
          action: "pre-checkout-eligibility",
          query_id: `pcq-s03-t05-${payloadToken}`,
          actor: { telegram_id: actorId },
          attempt_id: payloadToken,
          currency: "XTR",
          total_amount: XTR_AMOUNT,
          member: true,
        },
      );
      expect(preCheckout.status).toBe(200);
      expect(preCheckout.body.outcome).toBe("eligible");

      expect(await readWallet(actorId)).toBe(0);
      const activeAttempts = await database.query<AttemptRow>(
        "select id, status, payer_telegram_id, amount, payload_token from settlement_attempts where payload_token = $1",
        [payloadToken],
      );
      expect(activeAttempts.rows).toHaveLength(1);
      expect(activeAttempts.rows[0]?.status).toBe("active");
      return { draft, payloadToken, attemptId: activeAttempts.rows[0]!.id };
    };

    const expectInvalidatedAttemptReleased = async ({
      payloadToken,
      payerActor,
      activeCustomerActor,
    }: {
      payloadToken: string;
      payerActor: number;
      activeCustomerActor: number;
    }) => {
      // Detached financial evidence needed for a late charge remains, but the
      // attempt is no longer active and its Wallet hold is released.
      const attempts = await database.query<AttemptRow>(
        "select id, status, payer_telegram_id, amount, payload_token from settlement_attempts where payload_token = $1",
        [payloadToken],
      );
      expect(attempts.rows).toHaveLength(1);
      const attempt = attempts.rows[0]!;
      expect(Number(attempt.payer_telegram_id)).toBe(payerActor);
      expect(Number(attempt.amount)).toBe(XTR_AMOUNT);
      expect(attempt.status).not.toBe("active");
      expect(attempt.status).not.toBe("settled");

      const holds = await database.query<{ status: string }>(
        "select status from wallet_holds where attempt_id = $1",
        [attempt.id],
      );
      expect(holds.rows.length).toBeGreaterThan(0);
      expect(holds.rows.map((row) => row.status)).not.toContain("active");

      expect(await readWallet(activeCustomerActor)).toBe(WALLET_AMOUNT);
      const counts = await database.query<{ orders: number; spends: number }>(
        "select (select count(*)::int from orders) as orders, (select count(*)::int from wallet_spends) as spends",
      );
      expect(counts.rows[0]).toEqual({ orders: 0, spends: 0 });
    };

    // (a) Explicit discard invalidates the open mixed Deposit attempt, releases
    // the hold, and removes the draft without creating an Order.
    const discarded = await openPreApprovedMixedDeposit(ACTOR);
    await discardDraft(ACTOR);
    await expectInvalidatedAttemptReleased({
      payloadToken: discarded.payloadToken,
      payerActor: ACTOR,
      activeCustomerActor: ACTOR,
    });
    const draftsAfterDiscard = await database.query("select id from order_drafts");
    expect(draftsAfterDiscard.rows).toHaveLength(0);

    // (b) Self-service transfer approval invalidates the revoked payer's open
    // Deposit attempt atomically and releases its hold to the Customer's
    // restored spendable credit.
    const selfTransfer = await openPreApprovedMixedDeposit(ACTOR);
    const pendingSelf = await verifyContact(NEW_ACTOR);
    expect(pendingSelf.status).toBe(202);
    expect(pendingSelf.body.outcome).toBe("transfer_pending");
    const selfApprovalUpdateId = nextUpdate();
    const selfApproved = await postPrivate(
      "customer-identity/approve-transfer",
      {
        update_id: selfApprovalUpdateId,
        action: "approve-transfer",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        approval_token: String(pendingSelf.body.approval_token ?? ""),
      },
      `${selfApprovalUpdateId}:approve-transfer`,
    );
    expect(selfApproved.status).toBe(200);
    expect(selfApproved.body.outcome).toBe("transfer_approved");
    await expectInvalidatedAttemptReleased({
      payloadToken: selfTransfer.payloadToken,
      payerActor: ACTOR,
      activeCustomerActor: NEW_ACTOR,
    });
    await discardDraft(NEW_ACTOR);

    // (c) Manager recovery approval uses the same atomic transition: it
    // invalidates the revoked association's open Deposit attempt, releases its
    // hold, and restores spendable credit for the new active association.
    const recoveredTransfer = await openPreApprovedMixedDeposit(NEW_ACTOR);
    const pendingRecovery = await verifyContact(THIRD_ACTOR);
    expect(pendingRecovery.status).toBe(202);
    expect(pendingRecovery.body.outcome).toBe("transfer_pending");
    const pendingRecoveryToken = String(
      pendingRecovery.body.approval_token ?? "",
    );
    expect(pendingRecoveryToken.length).toBeGreaterThan(0);

    const signInResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          name: "manager-recovery",
          password: PASSWORD,
          totp: CURRENT_TOTP,
        }),
      }),
    );
    expect(signInResponse.status).toBe(204);
    const cookies = signInResponse.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0]);
    const sessionCookie =
      cookies.find((cookie) => cookie.startsWith("manager_session=")) ?? "";
    const csrfCookie =
      cookies.find((cookie) => cookie.startsWith("manager_csrf=")) ?? "";
    expect(sessionCookie).not.toBe("");
    expect(csrfCookie).not.toBe("");
    const session: Session = {
      cookie: `${sessionCookie}; ${csrfCookie}`,
      csrfToken: csrfCookie.slice("manager_csrf=".length),
    };

    const recoveryResponse = await handleDashboardRequest(
      new Request("https://shop.example/managers/customer-access-recovery", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: session.cookie,
          "X-CSRF-Token": session.csrfToken,
        },
        body: new URLSearchParams({
          customerId,
          action: "approve-transfer",
          pendingAssociationId: pendingRecoveryToken,
          version: "1",
          reason: "Customer lost access to the incumbent Telegram account",
          corroboration:
            "Support independently verified a government ID and prior order history",
          totp: CURRENT_TOTP,
        }),
      }),
    );
    expect(recoveryResponse.status).toBe(204);
    await expectInvalidatedAttemptReleased({
      payloadToken: recoveredTransfer.payloadToken,
      payerActor: NEW_ACTOR,
      activeCustomerActor: THIRD_ACTOR,
    });
    await discardDraft(THIRD_ACTOR);

    // (d) At the exact one-hour draft cutoff, the expiry transition release
    // path also invalidates the open Deposit attempt and releases its hold
    // without any Order or recreated intake.
    const expiring = await openPreApprovedMixedDeposit(THIRD_ACTOR);
    currentTime = Date.parse(expiring.draft.expires_at);
    const sweepResponse = await handlePrivateRequest(
      new Request("https://django.internal/private/v1/work/sweep", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${WORKLOAD_CREDENTIAL}`,
        },
        body: JSON.stringify({ action: "sweep-due-work" }),
      }),
    );
    expect(sweepResponse.status).toBe(200);
    const sweepBody = parseRecordBody(await sweepResponse.text());
    expect(sweepBody.outcome).toBe("due_work_swept");
    await expectInvalidatedAttemptReleased({
      payloadToken: expiring.payloadToken,
      payerActor: THIRD_ACTOR,
      activeCustomerActor: THIRD_ACTOR,
    });
    const draftsAfterExpiry = await database.query("select id from order_drafts");
    expect(draftsAfterExpiry.rows).toHaveLength(0);
  } finally {
    await database.close();
  }
}, 30_000);
