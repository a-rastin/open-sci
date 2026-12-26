import { PGlite } from "@electric-sql/pglite";
import { expect, test, vi } from "vitest";

import { createPrivateDrfHandler } from "../../src/private-drf";

const WORKLOAD_CREDENTIAL = "bot-workload-credential-7f3a9c";
const PHONE = "+989121260602";
const START_MS = Date.parse("2026-01-01T09:00:00.000Z");
const HOUR_MS = 3_600_000;
const ACTOR = 555;
const UNVERIFIED_ACTOR = 777;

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

type IntakeResponse = {
  outcome?: string;
  draft?: DraftView;
  quote?: Record<string, unknown>;
  customer?: { id?: string };
};

type GiftCodeRedemptionRequest = {
  actorTelegramId: number;
  code: string;
};

type GiftCodeRedemptionResult =
  | { outcome: "redeemed"; creditedStars: number }
  | { outcome: "rejected" };

const parseBody = (text: string): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

test("only a current authorized Gift Code step submits one actor-bound redemption, a rejected code leaves intake recoverable, a redeemed code advances to an unchanged Price Offer without tying credit to the draft, and replays do not redeem again", async () => {
  const database = new PGlite();

  try {
    let currentTimeMs = START_MS;
    const walletCredits = new Map<number, number>();
    const redemptionCalls: GiftCodeRedemptionRequest[] = [];
    const redeemGiftCode = vi.fn(
      async (
        request: GiftCodeRedemptionRequest,
      ): Promise<GiftCodeRedemptionResult> => {
        redemptionCalls.push(request);
        if (request.code === "GIFT-VALID-400") {
          walletCredits.set(
            request.actorTelegramId,
            (walletCredits.get(request.actorTelegramId) ?? 0) + 400,
          );
          return { outcome: "redeemed", creditedStars: 400 };
        }
        return { outcome: "rejected" };
      },
    );

    const handlePrivateRequest = createPrivateDrfHandler({
      workloadCredential: WORKLOAD_CREDENTIAL,
      database,
      now: () => new Date(currentTimeMs),
      redeemGiftCode,
    });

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
        body: parseBody(text) as IntakeResponse,
      };
    };

    let nextUpdateId = 90_000;
    const nextKey = (action: string) => {
      const updateId = nextUpdateId;
      nextUpdateId += 1;
      return { updateId, key: `${updateId}:${action}` };
    };

    const readDraft = async (): Promise<DraftView> => {
      const result = await postPrivate("intake/read", {
        action: "read-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      });
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("draft_read");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    const verifyContact = await postPrivate(
      "customer-identity/verify-contact",
      {
        update_id: 89_999,
        action: "verify-contact",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
        contact: { user_id: ACTOR, phone_number: PHONE },
      },
      "89999:verify-contact",
    );
    expect(verifyContact.status).toBe(200);
    expect(verifyContact.body.outcome).toBe("customer_active");

    const startDraft = async (service: string): Promise<DraftView> => {
      const { updateId, key } = nextKey("start-intake");
      const result = await postPrivate(
        "intake",
        {
          update_id: updateId,
          action: "start-intake",
          actor: { telegram_id: ACTOR },
          chat: { id: ACTOR, type: "private" },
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
      const actorId = input.actorId ?? ACTOR;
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
    ): Promise<DraftView> => {
      expect(draft.step).toBe(step);
      const result = await sendAnswer(
        answerRequest({ draft, value: input.value, skip: input.skip }),
      );
      expect(result.status).toBe(200);
      expect(result.body.outcome).toBe("answer_accepted");
      expect(result.body.draft).toBeDefined();
      return result.body.draft as DraftView;
    };

    // Drive thesis proposal writing to its Gift Code step. Choosing the
    // highest-priced listed Degree gives a distinct Base Price to detect any
    // repricing by a redeemed Gift Code.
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

    // An unverified actor cannot submit a Gift Code for someone else's draft,
    // and no redemption is initiated.
    const unverified = await sendAnswer(
      answerRequest({
        draft,
        actorId: UNVERIFIED_ACTOR,
        value: "GIFT-VALID-400",
      }),
    );
    expect(unverified.status).toBe(403);
    expect(unverified.body.outcome).toBe("forbidden");
    expect(redemptionCalls).toHaveLength(0);

    // Submitting a Gift Code against a field other than the current Gift Code
    // step cannot initiate redemption.
    const wrongField = await sendAnswer(
      answerRequest({
        draft,
        field: "university",
        value: "GIFT-VALID-400",
      }),
    );
    expect(wrongField.status).toBe(422);
    expect(wrongField.body.outcome).toBe("invalid_answer");
    expect(redemptionCalls).toHaveLength(0);

    // A stale version cannot initiate redemption either.
    const staleVersion = await sendAnswer(
      answerRequest({
        draft,
        version: giftCodeVersion - 1,
        value: "GIFT-VALID-400",
      }),
    );
    expect(staleVersion.status).toBe(409);
    expect(staleVersion.body.outcome).toBe("stale_version");
    expect(redemptionCalls).toHaveLength(0);

    // A rejected Gift Code goes to the actor-bound redemption handoff once,
    // leaves the current draft recoverable, and cannot change the offer.
    const rejectedRequest = answerRequest({ draft, value: "GIFT-UNKNOWN" });
    const rejected = await sendAnswer(rejectedRequest);
    expect(rejected.status).toBe(422);
    expect(rejected.body.outcome).toBe("gift_code_rejected");
    expect(redemptionCalls).toEqual([
      { actorTelegramId: ACTOR, code: "GIFT-UNKNOWN" },
    ]);
    expect(walletCredits.size).toBe(0);

    draft = await readDraft();
    expect(draft.step).toBe("gift_code");
    expect(draft.version).toBe(giftCodeVersion);
    expect(draft.answers ?? {}).not.toHaveProperty("gift_code");
    expect(draft.offer ?? null).toBeNull();

    // Replaying the rejected submission returns the durable failure without
    // initiating another redemption.
    const rejectedReplay = await sendAnswer(rejectedRequest);
    expect(rejectedReplay.status).toBe(422);
    expect(rejectedReplay.body.outcome).toBe("gift_code_rejected");
    expect(redemptionCalls).toHaveLength(1);
    expect((await readDraft()).step).toBe("gift_code");

    // A valid Gift Code is handed off with the acting Customer once and
    // advances to the unchanged Price Offer. It grants unrestricted Wallet
    // Credit rather than adjusting the Base Price or either alternative.
    const successRequest = answerRequest({
      draft,
      value: "GIFT-VALID-400",
    });
    const success = await sendAnswer(successRequest);
    expect(success.status).toBe(200);
    expect(success.body.outcome).toBe("answer_accepted");
    expect(redemptionCalls).toEqual([
      { actorTelegramId: ACTOR, code: "GIFT-UNKNOWN" },
      { actorTelegramId: ACTOR, code: "GIFT-VALID-400" },
    ]);
    expect(walletCredits.get(ACTOR)).toBe(400);

    draft = await readDraft();
    expect(draft.step).toBe("price_offer");
    expect(draft.version).toBe(giftCodeVersion + 1);
    expect(draft.offer?.alternatives).toEqual({
      standard: { total: 1000, delivery_days: 7 },
      rush: { total: 1150, delivery_days: 3 },
    });
    expect(draft.quote ?? null).toBeNull();
    expect(draft.answers ?? {}).not.toHaveProperty("wallet_credit");

    // Replaying the successful submission returns the same durable outcome
    // without initiating another redemption.
    const successReplay = await sendAnswer(successRequest);
    expect(successReplay.status).toBe(200);
    expect(successReplay.body.outcome).toBe("answer_accepted");
    expect(successReplay.body.draft?.step).toBe("price_offer");
    expect(redemptionCalls).toHaveLength(2);
    expect((await readDraft()).step).toBe("price_offer");

    // A repeated Gift Code submission with the now-stale version does not
    // initiate another redemption.
    const staleRepeat = await sendAnswer(
      answerRequest({
        draft,
        field: "gift_code",
        version: giftCodeVersion,
        value: "GIFT-VALID-400",
      }),
    );
    expect(staleRepeat.status).toBe(409);
    expect(staleRepeat.body.outcome).toBe("stale_version");
    expect(redemptionCalls).toHaveLength(2);

    // Locking the Quote keeps the original Base Price and Deposit/Final split;
    // Wallet Credit is not applied to either installment.
    const selectOffer = nextKey("select-offer");
    const locked = await postPrivate(
      "intake",
      {
        update_id: selectOffer.updateId,
        action: "select-offer",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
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
    expect(walletCredits.get(ACTOR)).toBe(400);

    // Discarding the draft cleans up intake without reversing or re-running
    // the successful Gift Code Redemption.
    const discard = nextKey("discard-intake");
    const discarded = await postPrivate(
      "intake",
      {
        update_id: discard.updateId,
        action: "discard-intake",
        actor: { telegram_id: ACTOR },
        chat: { id: ACTOR, type: "private" },
      },
      discard.key,
    );
    expect(discarded.status).toBe(200);
    expect(discarded.body.outcome).toBe("draft_discarded");
    expect(redemptionCalls).toHaveLength(2);
    expect(walletCredits.get(ACTOR)).toBe(400);

    // At the exact expiry instant, a Gift Code submission cannot initiate
    // redemption either.
    let expiredDraft = await startDraft("research-project-proposal-writing");
    expiredDraft = await stepAnswer(expiredDraft, "university", {
      value: "دانشگاه علوم پزشکی تهران",
    });
    expiredDraft = await stepAnswer(expiredDraft, "title", {
      value: "عنوان طرح تحقیقاتی",
    });
    expiredDraft = await stepAnswer(expiredDraft, "study_type", {
      value: "مقطعی (Cross-sectional)",
    });
    expiredDraft = await stepAnswer(expiredDraft, "lead_researcher", {
      value: "دکتر مریم کریمی",
    });
    expiredDraft = await stepAnswer(expiredDraft, "other_researchers", {
      skip: true,
    });
    expiredDraft = await stepAnswer(expiredDraft, "extra_details", {
      skip: true,
    });
    expect(expiredDraft.step).toBe("gift_code");
    currentTimeMs += HOUR_MS;
    const expiredAttempt = await sendAnswer(
      answerRequest({ draft: expiredDraft, value: "GIFT-VALID-400" }),
    );
    expect(expiredAttempt.status).toBe(409);
    expect(expiredAttempt.body.outcome).toBe("draft_expired");
    expect(redemptionCalls).toHaveLength(2);
    expect(walletCredits.get(ACTOR)).toBe(400);
  } finally {
    await database.close();
  }
}, 30_000);
