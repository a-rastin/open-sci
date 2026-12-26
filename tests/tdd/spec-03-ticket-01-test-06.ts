import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "vitest";

import { createManagerDashboard } from "../../src/manager-dashboard";
import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PASSWORD = "correct horse battery staple";
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CURRENT_TOTP = "287082";
const NOW_MS = 59_000;
const HOUR_MS = 3_600_000;
const FIRST_ACTOR = 3601;
const SECOND_ACTOR = 3602;
const FIRST_PHONE = "+989121230801";
const SECOND_PHONE = "+989121230802";

type Session = { cookie: string; csrfToken: string };

type GrantRow = {
  customer_id: string;
  source: string;
  amount: number | string;
};

type DraftView = {
  id: string;
  service?: string;
  version: number;
  step: string;
  answers?: Record<string, unknown>;
  offer?: {
    alternatives?: {
      standard?: { total?: number; delivery_days?: number };
      rush?: { total?: number; delivery_days?: number };
    };
  } | null;
  quote?: {
    total?: number;
    delivery_days?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  } | null;
};

type DrfResponse = {
  status: number;
  text: string;
  body: Record<string, any>;
};

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

test("a current-version intake Gift Code submission redeems the issued code through the actor-bound Wallet ledger for persistent whole-Star Wallet Credit without repricing, while invalid, replayed, stale, wrong-field, and another-Customer submissions grant nothing and expose no identifiers", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = NOW_MS;
    const now = () => new Date(currentTimeMs);
    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now,
    });
    const handleDashboardRequest = createManagerDashboard({
      managers: [
        {
          name: "manager-commerce",
          password: PASSWORD,
          totpSecret: TOTP_SECRET,
          permissions: ["commerce"],
        },
      ],
      database,
      now,
    });

    const postPrivate = async (
      path: string,
      body: Record<string, unknown>,
      idempotencyKey?: string,
    ): Promise<DrfResponse> => {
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
        body: parseBody(text) as Record<string, any>,
      };
    };

    let nextIdentityUpdateId = 93_601;
    const verifyCustomer = async (actorId: number, phone: string) => {
      const updateId = nextIdentityUpdateId;
      nextIdentityUpdateId += 1;
      const response = await postPrivate(
        "customer-identity/verify-contact",
        {
          update_id: updateId,
          action: "verify-contact",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          contact: { user_id: actorId, phone_number: phone },
        },
        `${updateId}:verify-contact`,
      );
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("customer_active");
      const customerId = String(response.body.customer?.id ?? "");
      expect(customerId.length).toBeGreaterThan(0);
      return customerId;
    };

    const firstCustomerId = await verifyCustomer(FIRST_ACTOR, FIRST_PHONE);
    const secondCustomerId = await verifyCustomer(SECOND_ACTOR, SECOND_PHONE);
    expect(secondCustomerId).not.toBe(firstCustomerId);

    const readWalletResponse = async (actorId: number): Promise<DrfResponse> => {
      const response = await postPrivate("wallet", {
        action: "read-wallet",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });
      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe("wallet_read");
      return response;
    };

    const readWallet = async (actorId: number) =>
      Number(
        (await readWalletResponse(actorId)).body.wallet?.spendable_stars ?? NaN,
      );

    expect(await readWallet(FIRST_ACTOR)).toBe(0);
    expect(await readWallet(SECOND_ACTOR)).toBe(0);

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

    const commerceManager = await signIn("manager-commerce");
    const issueGiftCode = async (fields: Record<string, string>) => {
      const response = await handleDashboardRequest(
        new Request("https://shop.example/managers/gift-codes", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: commerceManager.cookie,
            "X-CSRF-Token": commerceManager.csrfToken,
          },
          body: new URLSearchParams(fields),
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as {
        outcome?: string;
        gift_code?: { code?: unknown; amount?: unknown };
      };
      expect(body.outcome).toBe("gift_code_issued");
      expect(body.gift_code?.amount).toBe(Number(fields.amount));
      const code = String(body.gift_code?.code ?? "");
      expect(code.length).toBeGreaterThan(0);
      return code;
    };

    const validAmount = 175;
    const validCode = await issueGiftCode({ amount: String(validAmount) });
    const expiringAmount = 95;
    const expiringCode = await issueGiftCode({
      amount: String(expiringAmount),
    });
    const unknownCode = "never-issued-intake-gift-code";

    const readGrants = async (): Promise<GrantRow[]> => {
      const result = await database.query<GrantRow>(
        "select customer_id, source, amount from wallet_grants",
      );
      return result.rows;
    };

    let nextUpdateId = 96_001;
    const nextKey = (action: string) => {
      const updateId = nextUpdateId;
      nextUpdateId += 1;
      return { updateId, key: `${updateId}:${action}` };
    };

    const readIntake = (actorId = FIRST_ACTOR) =>
      postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: actorId },
        chat: { id: actorId, type: "private" },
      });

    const readDraft = async (actorId = FIRST_ACTOR): Promise<DraftView> => {
      const result = await readIntake(actorId);
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const startDraft = async (
      service: string,
      actorId = FIRST_ACTOR,
    ): Promise<DraftView> => {
      const { updateId, key } = nextKey("start-intake");
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "start-intake",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          service,
        },
        key,
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_started");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const answerRequest = (input: {
      draft: DraftView;
      field?: string;
      version?: number;
      actorId?: number;
      value?: string;
      skip?: boolean;
    }) => {
      const updateId = nextUpdateId;
      nextUpdateId += 1;
      const actorId = input.actorId ?? FIRST_ACTOR;
      return {
        key: `${updateId}:answer-intake`,
        body: {
          update_id: updateId,
          action: "answer-intake",
          actor: { telegram_id: actorId },
          chat: { id: actorId, type: "private" },
          draft_id: input.draft.id,
          version: input.version ?? input.draft.version,
          field: input.field ?? input.draft.step,
          ...(input.skip ? { skip: true } : { value: input.value ?? "" }),
        },
      };
    };

    const sendAnswer = (request: {
      key: string;
      body: Record<string, unknown>;
    }) => postPrivate("intake", request.body, request.key);

    const stepAnswer = async (
      draft: DraftView,
      step: string,
      input: { value?: string; skip?: boolean },
      actorId = FIRST_ACTOR,
    ): Promise<DraftView> => {
      expect(draft.step).toBe(step);
      const result = await sendAnswer(
        answerRequest({ draft, actorId, value: input.value, skip: input.skip }),
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const driveResearchProjectToGiftCode = async (
      actorId: number,
    ): Promise<DraftView> => {
      let draft = await startDraft(
        "research-project-proposal-writing",
        actorId,
      );
      draft = await stepAnswer(
        draft,
        "university",
        { value: "دانشگاه علوم پزشکی تهران" },
        actorId,
      );
      draft = await stepAnswer(
        draft,
        "title",
        { value: "عنوان طرح تحقیقاتی" },
        actorId,
      );
      draft = await stepAnswer(
        draft,
        "study_type",
        { value: "مقطعی (Cross-sectional)" },
        actorId,
      );
      draft = await stepAnswer(
        draft,
        "lead_researcher",
        { value: "دکتر مریم کریمی" },
        actorId,
      );
      draft = await stepAnswer(
        draft,
        "other_researchers",
        { skip: true },
        actorId,
      );
      draft = await stepAnswer(
        draft,
        "extra_details",
        { skip: true },
        actorId,
      );
      expect(draft.step).toBe("gift_code");
      return draft;
    };

    // Drive thesis proposal writing to its Gift Code step. The highest-priced
    // listed Degree has distinct seeded Standard/Rush terms so any repricing by
    // redemption is detectable.
    let draft = await startDraft("thesis-proposal-writing");
    draft = await stepAnswer(draft, "university", {
      value: "دانشگاه تهران",
    });
    draft = await stepAnswer(draft, "degree", {
      value: "دکتری فوق تخصصی بالینی",
    });
    draft = await stepAnswer(draft, "major", { value: "پزشکی" });
    draft = await stepAnswer(draft, "title", { value: "عنوان پروپوزال" });
    draft = await stepAnswer(draft, "study_type", {
      value: "مقطعی (Cross-sectional)",
    });
    draft = await stepAnswer(draft, "student", { value: "علی رضایی" });
    draft = await stepAnswer(draft, "supervisor", { value: "دکتر استاد" });
    draft = await stepAnswer(draft, "advisor", { skip: true });
    draft = await stepAnswer(draft, "extra_details", { skip: true });
    expect(draft.step).toBe("gift_code");
    expect(draft.offer ?? null).toBeNull();
    const giftCodeVersion = draft.version;
    const originalAnswers = draft.answers ?? {};

    // Wrong-field and stale-version submissions with an otherwise valid code
    // are rejected by existing conventions without consuming the code.
    const wrongField = await sendAnswer(
      answerRequest({
        draft,
        field: "university",
        value: validCode,
      }),
    );
    expect(wrongField.status).toBe(422);
    expect(wrongField.body.outcome).toBe("invalid_answer");

    const staleVersion = await sendAnswer(
      answerRequest({
        draft,
        field: "gift_code",
        version: giftCodeVersion - 1,
        value: validCode,
      }),
    );
    expect(staleVersion.status).toBe(409);
    expect(staleVersion.body.outcome).toBe("stale_version");

    expect(await readWallet(FIRST_ACTOR)).toBe(0);
    expect(await readGrants()).toHaveLength(0);

    // An invalid code at the current Gift Code step grants nothing and leaves
    // the draft recoverable at the same step, version, answers, and without an
    // offer so the Customer can retry or skip.
    const rejectedRequest = answerRequest({ draft, value: unknownCode });
    const rejected = await sendAnswer(rejectedRequest);
    expect(rejected.status).toBe(422);
    expect(rejected.body.outcome).toBe("gift_code_rejected");

    draft = await readDraft();
    expect(draft.step).toBe("gift_code");
    expect(draft.version).toBe(giftCodeVersion);
    expect(draft.answers ?? {}).toEqual(originalAnswers);
    expect(draft.offer ?? null).toBeNull();
    expect(draft.quote ?? null).toBeNull();
    expect(await readWallet(FIRST_ACTOR)).toBe(0);
    expect(await readGrants()).toHaveLength(0);

    // Replaying the same failed submission returns the durable rejection
    // without granting credit or advancing the draft.
    const rejectedReplay = await sendAnswer(rejectedRequest);
    expect(rejectedReplay.status).toBe(422);
    expect(rejectedReplay.body.outcome).toBe("gift_code_rejected");
    expect(rejectedReplay.body.credited_stars).toBeUndefined();
    expect(await readWallet(FIRST_ACTOR)).toBe(0);
    expect(await readGrants()).toHaveLength(0);
    const draftAfterReplay = await readDraft();
    expect(draftAfterReplay).toMatchObject({
      step: "gift_code",
      version: giftCodeVersion,
    });
    expect(draftAfterReplay.offer ?? null).toBeNull();

    // A current-version valid Gift Code redeems atomically and advances the
    // draft to the unchanged Price Offer, recording one actor-bound source-aware
    // Wallet grant instead of repricing either alternative.
    const successRequest = answerRequest({ draft, value: validCode });
    const success = await sendAnswer(successRequest);
    expect(success.status).toBe(200);
    expect(success.body.outcome).toBe("answer_accepted");

    draft = await readDraft();
    expect(draft.step).toBe("price_offer");
    expect(draft.version).toBe(giftCodeVersion + 1);
    expect(draft.offer?.alternatives).toEqual({
      standard: { total: 1000, delivery_days: 7 },
      rush: { total: 1150, delivery_days: 3 },
    });
    expect(draft.quote ?? null).toBeNull();
    expect(draft.answers ?? {}).not.toHaveProperty("wallet_credit");
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    const grantsAfterRedemption = await readGrants();
    expect(grantsAfterRedemption).toHaveLength(1);
    expect(grantsAfterRedemption[0].customer_id).toBe(firstCustomerId);
    expect(grantsAfterRedemption[0].source).toBe("gift_code");
    expect(Number(grantsAfterRedemption[0].amount)).toBe(validAmount);

    // Replaying the successful submission returns the same outcome without
    // granting a second time.
    const successReplay = await sendAnswer(successRequest);
    expect(successReplay.status).toBe(200);
    expect(successReplay.body.outcome).toBe("answer_accepted");
    expect(successReplay.body.draft?.step).toBe("price_offer");
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    expect(await readGrants()).toHaveLength(1);

    // Locking the standard Quote keeps the unchanged total and half/half
    // Deposit/Final split with the redeemed Wallet Credit not applied.
    const selectOffer = nextKey("select-offer");
    const locked = await postPrivate(
      "intake",
      {
        update_id: selectOffer.updateId,
        action: "select-offer",
        actor: { telegram_id: FIRST_ACTOR },
        chat: { id: FIRST_ACTOR, type: "private" },
        draft_id: draft.id,
        version: draft.version,
        option: "standard",
      },
      selectOffer.key,
    );
    expect(locked.status).toBe(200);
    expect(locked.body.outcome).toBe("quote_locked");
    expect(locked.body.quote).toMatchObject({
      draft_id: draft.id,
      draft_version: draft.version,
      service: "thesis-proposal-writing",
      degree: "دکتری فوق تخصصی بالینی",
      option: "standard",
      total: 1000,
      delivery_days: 7,
      deposit_amount: 500,
      final_payment_amount: 500,
    });
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    expect(await readGrants()).toHaveLength(1);

    // Discarding the draft leaves the unrestricted Wallet Credit intact and
    // neither reverses nor duplicates its grant.
    const discard = nextKey("discard-intake");
    const discarded = await postPrivate(
      "intake",
      {
        update_id: discard.updateId,
        action: "discard-intake",
        actor: { telegram_id: FIRST_ACTOR },
        chat: { id: FIRST_ACTOR, type: "private" },
      },
      discard.key,
    );
    expect(discarded.status).toBe(200);
    expect(discarded.body.outcome).toBe("draft_discarded");
    expect((await readIntake(FIRST_ACTOR)).status).toBe(404);
    expect(await readWallet(FIRST_ACTOR)).toBe(validAmount);
    expect(await readGrants()).toHaveLength(1);

    // Another redeemed draft contributes a second source-aware grant, and that
    // credit survives the draft expiring at its exact one-hour cutoff and the
    // periodic work sweep.
    const expiringDraft = await driveResearchProjectToGiftCode(FIRST_ACTOR);
    const expiryRedeem = await sendAnswer(
      answerRequest({ draft: expiringDraft, value: expiringCode }),
    );
    expect(expiryRedeem.status).toBe(200);
    expect(expiryRedeem.body.outcome).toBe("answer_accepted");

    const totalCredit = validAmount + expiringAmount;
    expect(await readWallet(FIRST_ACTOR)).toBe(totalCredit);
    const grantsAfterSecondRedemption = await readGrants();
    expect(grantsAfterSecondRedemption).toHaveLength(2);
    expect(
      grantsAfterSecondRedemption.every(
        (grant) =>
          grant.customer_id === firstCustomerId &&
          grant.source === "gift_code",
      ),
    ).toBe(true);
    expect(
      grantsAfterSecondRedemption
        .map((grant) => Number(grant.amount))
        .sort((left, right) => left - right),
    ).toEqual(
      [validAmount, expiringAmount].sort((left, right) => left - right),
    );

    currentTimeMs += HOUR_MS;
    const sweep = await postPrivate("work/sweep", {
      action: "sweep-due-work",
    });
    expect(sweep.status).toBe(200);
    expect(sweep.body.outcome).toBe("due_work_swept");
    expect(
      (sweep.body.due_work ?? []).some(
        (item: { draft_id?: string }) =>
          item.draft_id === expiringDraft.id,
      ),
    ).toBe(true);
    expect((await readIntake(FIRST_ACTOR)).status).toBe(404);
    expect(await readWallet(FIRST_ACTOR)).toBe(totalCredit);
    const grantsAfterExpiry = await readGrants();
    expect(grantsAfterExpiry).toHaveLength(2);
    expect(
      grantsAfterExpiry.every(
        (grant) =>
          grant.customer_id === firstCustomerId &&
          grant.source === "gift_code",
      ),
    ).toBe(true);

    // Another Customer cannot redeem the already-redeemed code through intake,
    // grants nothing, and sees no first-Customer or redemption identifiers.
    const secondDraft = await driveResearchProjectToGiftCode(SECOND_ACTOR);
    const secondAttempt = await sendAnswer(
      answerRequest({
        draft: secondDraft,
        actorId: SECOND_ACTOR,
        value: validCode,
      }),
    );
    expect(secondAttempt.status).toBe(422);
    expect(secondAttempt.body.outcome).toBe("gift_code_rejected");
    expect(secondAttempt.body.credited_stars).toBeUndefined();

    const firstIdentifiers = [
      firstCustomerId,
      FIRST_PHONE,
      String(FIRST_ACTOR),
      "redeemed_by",
      "redeemed_at",
    ];
    for (const identifier of firstIdentifiers) {
      expect(secondAttempt.text).not.toContain(identifier);
    }

    const secondWalletResponse = await readWalletResponse(SECOND_ACTOR);
    expect(Number(secondWalletResponse.body.wallet?.spendable_stars)).toBe(0);
    for (const identifier of firstIdentifiers) {
      expect(secondWalletResponse.text).not.toContain(identifier);
    }

    const secondDraftAfterRejection = await readDraft(SECOND_ACTOR);
    expect(secondDraftAfterRejection.step).toBe("gift_code");
    expect(secondDraftAfterRejection.answers ?? {}).not.toHaveProperty(
      "gift_code",
    );
    for (const identifier of firstIdentifiers) {
      expect(JSON.stringify(secondDraftAfterRejection)).not.toContain(
        identifier,
      );
    }

    expect(await readWallet(FIRST_ACTOR)).toBe(totalCredit);
    expect(await readGrants()).toHaveLength(2);
  } finally {
    await database.close();
  }
}, 30_000);
