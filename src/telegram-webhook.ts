import { DEGREE_LABELS, SERVICE_LABELS, STUDY_TYPES, type CatalogService } from "./price-catalog";

export type TelegramWebhookOptions = {
  webhookSecret: string;
  botToken?: string;
  publicChannelId?: string;
  privateDrfBaseUrl?: string;
  workloadCredential?: string;
};

async function callTelegram(
  botToken: string | undefined,
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return (await response.json()) as { ok: boolean; result?: unknown };
}

const formatPrices = (services: CatalogService[]): string => {
  const lines = ["قیمت خدمات:"];
  for (const service of services) {
    lines.push("");
    lines.push(SERVICE_LABELS[service.service] ?? service.service);
    if (service.base_prices.length === 1 && service.base_prices[0].degree === "all") {
      const basePrice = service.base_prices[0].base_price;
      lines.push(`استاندارد: ${basePrice} (${service.standard_days} روز)`);
      lines.push(
        `عجله دارم: ${basePrice + service.rush_surcharge} (${service.rush_days} روز)`,
      );
    } else {
      lines.push(`استاندارد: ${service.standard_days} روز`);
      lines.push(`عجله دارم: ${service.rush_days} روز`);
      for (const entry of service.base_prices) {
        const label = DEGREE_LABELS[entry.degree] ?? entry.degree;
        lines.push(
          `${label}: استاندارد ${entry.base_price} / عجله دارم ${entry.base_price + service.rush_surcharge}`,
        );
      }
    }
  }
  return lines.join("\n");
};

type HistoryOrder = {
  id: string;
  service: string;
  status: string;
  quote?: {
    total?: number;
    deposit_amount?: number;
    final_payment_amount?: number;
  };
  installments?: Array<{ kind: string; status: string; amount: number }>;
};

const orderStatusLabel = (status: string) =>
  status === "awaiting_manager_acceptance" ? "در انتظار پذیرش مدیر" : status;

const installmentStatusLabel = (status: string) =>
  status === "settled"
    ? "تسویه‌شده"
    : status === "outstanding" || status === "pending"
      ? "در انتظار پرداخت"
      : status;

const formatOrderLines = (order: HistoryOrder): string[] => {
  const deposit = order.installments?.find((item) => item.kind === "deposit");
  const finalPayment = order.installments?.find(
    (item) => item.kind === "final_payment",
  );
  const depositAmount = deposit?.amount ?? order.quote?.deposit_amount ?? 0;
  const finalAmount =
    finalPayment?.amount ?? order.quote?.final_payment_amount ?? 0;
  return [
    `خدمت: ${SERVICE_LABELS[order.service] ?? order.service}`,
    `مبلغ کل: ${order.quote?.total ?? 0}`,
    `بیعانه: ${depositAmount} (${installmentStatusLabel(deposit?.status ?? "outstanding")})`,
    `پرداخت نهایی: ${finalAmount} (${installmentStatusLabel(finalPayment?.status ?? "outstanding")})`,
    `وضعیت: ${orderStatusLabel(order.status)}`,
  ];
};

const EMPTY_HISTORY_TEXT = "سفارش‌های من\nهنوز سفارشی ثبت نشده است.";

export function createTelegramWebhookHandler({
  webhookSecret,
  botToken,
  publicChannelId,
  privateDrfBaseUrl,
  workloadCredential,
}: TelegramWebhookOptions) {
  const pendingGiftCode = new Set<number>();
  const pendingTopUp = new Set<number>();
  return async function handleWebhook(request: Request): Promise<Response> {
    if (
      !webhookSecret ||
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== webhookSecret
    ) {
      return new Response(null, { status: 401 });
    }

    const update = (await request.json()) as {
      update_id?: number;
      message?: {
        text?: string;
        caption?: string;
        document?: unknown;
        photo?: unknown;
        from?: { id: number };
        chat?: { id: number; type?: string };
        contact?: { user_id?: number; phone_number?: string };
        forward_origin?: unknown;
        forward_from?: unknown;
        forward_from_chat?: unknown;
        forward_from_message_id?: unknown;
        forward_signature?: unknown;
        forward_sender_name?: unknown;
        forward_date?: unknown;
        is_automatic_forward?: unknown;
        successful_payment?: Record<string, unknown>;
        refunded_payment?: Record<string, unknown>;
      };
      callback_query?: {
        data?: string;
        from?: { id: number };
        message?: { chat?: { id: number; type?: string } };
      };
      pre_checkout_query?: {
        id?: string;
        from?: { id: number };
        currency?: string;
        total_amount?: number;
        invoice_payload?: string;
      };
    };
    const message = update.message;
    const callbackQuery = update.callback_query;

    const payment = message?.successful_payment ?? message?.refunded_payment;
    if (
      payment &&
      message?.chat?.type === "private" &&
      message.from &&
      typeof update.update_id === "number" &&
      privateDrfBaseUrl &&
      workloadCredential
    ) {
      const kind = message.successful_payment
        ? "successful_payment"
        : "refunded_payment";
      try {
        const ingestion = await fetch(
          `${privateDrfBaseUrl}/private/v1/payments/events`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${workloadCredential}`,
              "Idempotency-Key": `${update.update_id}:${kind}`,
            },
            body: JSON.stringify({
              update_id: update.update_id,
              action: "ingest-payment-event",
              kind,
              actor: { telegram_id: message.from.id },
              chat: { id: message.chat.id, type: message.chat.type },
              payment,
            }),
          },
        );
        if (!ingestion.ok) {
          return new Response(null, { status: 503 });
        }
      } catch {
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 200 });
    }

    const isMemberOfPublicChannel = async (
      userId: number,
      timeoutMs = 15_000,
    ): Promise<boolean> => {
      let isMember = false;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const membership = await callTelegram(
          botToken,
          "getChatMember",
          {
            chat_id: publicChannelId,
            user_id: userId,
          },
          controller.signal,
        );
        const result = membership.result as
          | { status?: string; is_member?: boolean }
          | undefined;
        isMember =
          membership.ok === true &&
          (["member", "administrator", "creator"].includes(result?.status ?? "") ||
            (result?.status === "restricted" && result.is_member === true));
      } catch {
        isMember = false;
      } finally {
        clearTimeout(timeout);
      }
      return isMember;
    };

    const preCheckoutQuery = update.pre_checkout_query;
    if (preCheckoutQuery) {
      const queryId = preCheckoutQuery.id;
      const actorId = preCheckoutQuery.from?.id;
      const payload = preCheckoutQuery.invoice_payload;
      let eligible = false;
      if (
        typeof queryId === "string" &&
        queryId.length > 0 &&
        typeof actorId === "number" &&
        Number.isSafeInteger(actorId) &&
        typeof payload === "string" &&
        payload.length > 0 &&
        preCheckoutQuery.currency === "XTR" &&
        typeof preCheckoutQuery.total_amount === "number" &&
        Number.isSafeInteger(preCheckoutQuery.total_amount) &&
        preCheckoutQuery.total_amount > 0 &&
        publicChannelId &&
        privateDrfBaseUrl &&
        workloadCredential
      ) {
        const member = await isMemberOfPublicChannel(actorId, 4_000);
        try {
          const response = await fetch(
            `${privateDrfBaseUrl}/private/v1/customer-identity/pre-checkout-eligibility`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${workloadCredential}`,
              },
              body: JSON.stringify({
                action: "pre-checkout-eligibility",
                query_id: queryId,
                actor: { telegram_id: actorId },
                attempt_id: payload,
                currency: preCheckoutQuery.currency,
                total_amount: preCheckoutQuery.total_amount,
                member,
              }),
              signal: AbortSignal.timeout(4_000),
            },
          );
          const body = (await response.json().catch(() => null)) as {
            outcome?: string;
          } | null;
          eligible = response.ok && body?.outcome === "eligible";
        } catch {
          eligible = false;
        }
      }
      if (typeof queryId === "string" && queryId.length > 0) {
        await callTelegram(botToken, "answerPreCheckoutQuery", {
          pre_checkout_query_id: queryId,
          ok: eligible,
        });
      }
      return new Response(null, { status: 200 });
    }

    const sendJoinInstructions = (chatId: number) =>
      callTelegram(botToken, "sendMessage", {
        chat_id: chatId,
        text: "برای استفاده از ربات، ابتدا عضو کانال عمومی ما شوید و سپس دوباره /start را بزنید.",
      });

    const hasActiveCustomerAssociation = async (userId: number): Promise<boolean> => {
      if (!privateDrfBaseUrl) {
        return true;
      }
      if (!workloadCredential) {
        return false;
      }
      try {
        const response = await fetch(
          `${privateDrfBaseUrl}/private/v1/customer-identity/authorize`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${workloadCredential}`,
            },
            body: JSON.stringify({
              action: "authorize",
              actor: { telegram_id: userId },
              chat: { id: userId, type: "private" },
            }),
          },
        );
        const body = (await response.json().catch(() => null)) as {
          outcome?: string;
        } | null;
        return response.ok && body?.outcome === "customer_active";
      } catch {
        return false;
      }
    };

    const sendVerificationInstructions = (chatId: number) =>
      callTelegram(botToken, "sendMessage", {
        chat_id: chatId,
        text: "برای دسترسی به این بخش، لطفاً شماره تماس خود را از طریق دکمه اشتراک تماس در ربات تأیید کنید.",
      });

    const readOrderHistory = async (
      chatId: number,
      actorId: number,
      page: number,
    ) => {
      let text = EMPTY_HISTORY_TEXT;
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      if (privateDrfBaseUrl && workloadCredential) {
        try {
          const response = await fetch(
            `${privateDrfBaseUrl}/private/v1/orders/history`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${workloadCredential}`,
              },
              body: JSON.stringify({
                action: "read-order-history",
                actor: { telegram_id: actorId },
                chat: { id: chatId, type: "private" },
                page,
              }),
            },
          );
          const body = (await response.json().catch(() => null)) as {
            outcome?: string;
            orders?: HistoryOrder[];
            page?: number;
            has_next?: boolean;
          } | null;
          if (
            response.ok &&
            body?.outcome === "order_history_read" &&
            Array.isArray(body.orders)
          ) {
            if (body.orders.length === 0) {
              text = EMPTY_HISTORY_TEXT;
            } else {
              const lines = ["سفارش‌های من"];
              for (const order of body.orders) {
                lines.push("", ...formatOrderLines(order));
                rows.push([
                  {
                    text: "جزئیات",
                    callback_data: `orders:detail:${order.id}`,
                  },
                ]);
              }
              text = lines.join("\n");
              const currentPage = body.page ?? page;
              if (currentPage > 1) {
                rows.push([
                  {
                    text: "قبلی",
                    callback_data: `orders:page:${currentPage - 1}`,
                  },
                ]);
              }
              if (body.has_next) {
                rows.push([
                  {
                    text: "بعدی",
                    callback_data: `orders:page:${currentPage + 1}`,
                  },
                ]);
              }
            }
          }
        } catch {
          // Keep the safe empty history response.
        }
      }
      return {
        text,
        ...(rows.length > 0 ? { reply_markup: { inline_keyboard: rows } } : {}),
      };
    };

    const sendDestination = async (chatId: number, destination: string, actorId: number) => {
      if (destination === "orders") {
        const response = await readOrderHistory(chatId, actorId, 1);
        await callTelegram(botToken, "sendMessage", {
          chat_id: chatId,
          ...response,
        });
        return;
      }
      if (destination === "wallet") {
        let text = "کیف پول";
        if (privateDrfBaseUrl && workloadCredential) {
          try {
            const response = await fetch(`${privateDrfBaseUrl}/private/v1/wallet`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${workloadCredential}`,
              },
              body: JSON.stringify({
                action: "read-wallet",
                actor: { telegram_id: actorId },
                chat: { id: chatId, type: "private" },
              }),
            });
            const body = (await response.json().catch(() => null)) as {
              outcome?: string;
              wallet?: { spendable_stars?: number };
            } | null;
            if (
              response.ok &&
              body?.outcome === "wallet_read" &&
              typeof body.wallet?.spendable_stars === "number"
            ) {
              text = `کیف پول\nموجودی قابل استفاده: ${body.wallet.spendable_stars} ستاره`;
            }
          } catch {
            // Keep the safe generic response.
          }
        }
        await callTelegram(botToken, "sendMessage", {
          chat_id: chatId,
          text,
          reply_markup: {
            inline_keyboard: [
              [{ text: "افزایش موجودی", callback_data: "wallet:topup" }],
              [{ text: "اعمال کد هدیه", callback_data: "wallet:gift_code" }],
            ],
          },
        });
        return;
      }
      if (destination === "referral") {
        let text = [
          "کد دعوت",
          "می‌توانید با معرفی ربات به دوستان خود از طریق لینک اختصاصی خود، اعتبار رایگان دریافت کنید",
          "",
          `لینک اختصاصی شما:\nhttps://t.me/open_science_bot?start=ref_${actorId}`,
        ].join("\n");
        if (privateDrfBaseUrl && workloadCredential) {
          try {
            const response = await fetch(`${privateDrfBaseUrl}/private/v1/referrals`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${workloadCredential}`,
              },
              body: JSON.stringify({
                action: "read-referral-stats",
                actor: { telegram_id: actorId },
                chat: { id: chatId, type: "private" },
              }),
            });
            const body = (await response.json().catch(() => null)) as {
              outcome?: string;
              stats?: {
                invited_customers?: number;
                qualifying_purchases?: number;
                earned_stars?: number;
              };
            } | null;
            if (response.ok && body?.outcome === "referral_stats_read") {
              text = [
                "کد دعوت",
                "می‌توانید با معرفی ربات به دوستان خود از طریق لینک اختصاصی خود، اعتبار رایگان دریافت کنید",
                "",
                `لینک اختصاصی شما:\nhttps://t.me/open_science_bot?start=ref_${actorId}`,
                "",
                "آمار دعوت‌ها:",
                `دعوت‌شدگان: ${body.stats?.invited_customers ?? 0}`,
                `خریدهای واجد شرایط: ${body.stats?.qualifying_purchases ?? 0}`,
                `اعتبار رایگان کسب‌شده: ${body.stats?.earned_stars ?? 0} ستاره`,
              ].join("\n");
            }
          } catch {
            // Keep the Invitation Link response without statistics.
          }
        }
        await callTelegram(botToken, "sendMessage", { chat_id: chatId, text });
        return;
      }
      if (destination === "prices") {
        let text = "قیمت‌ها";
        if (privateDrfBaseUrl && workloadCredential) {
          try {
            const response = await fetch(`${privateDrfBaseUrl}/private/v1/catalog/prices`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${workloadCredential}`,
              },
              body: JSON.stringify({
                action: "read-prices",
                actor: { telegram_id: actorId },
                chat: { id: chatId, type: "private" },
              }),
            });
            const body = (await response.json().catch(() => null)) as {
              outcome?: string;
              services?: CatalogService[];
            } | null;
            if (response.ok && body?.outcome === "prices_read" && body.services) {
              text = formatPrices(body.services);
            }
          } catch {
            // Keep the safe generic response.
          }
        }
        await callTelegram(botToken, "sendMessage", { chat_id: chatId, text });
        return;
      }
      if (destination === "menu") {
        await callTelegram(botToken, "sendMessage", {
          chat_id: chatId,
          text: "منوی فروشگاه",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "🛒 فروشگاه", callback_data: "shop" },
                { text: "📦 سفارش‌های من", callback_data: "orders" },
              ],
              [
                { text: "💰 کیف پول", callback_data: "wallet" },
                { text: "🎟 کد دعوت", callback_data: "referral" },
              ],
              [
                { text: "🏷 قیمت‌ها", callback_data: "prices" },
                { text: "💬 پشتیبانی", callback_data: "support" },
              ],
            ],
          },
        });
        return;
      }
      if (destination === "shop") {
        await callTelegram(botToken, "sendMessage", {
          chat_id: chatId,
          text: "خدمات پژوهشی مورد نظر خود را انتخاب کنید:",
          reply_markup: {
            inline_keyboard: Object.entries(SERVICE_LABELS).map(([code, label]) => [
              { text: label, callback_data: `service:${code}` },
            ]),
          },
        });
        return;
      }
      const texts: Record<string, string> = {
        orders: "سفارش‌های من",
        wallet: "کیف پول",
        prices: "قیمت‌ها",
        referral: "کد دعوت",
        terms:
          "اسناد تأییدشده شما تا زمانی که فروشگاه فعال است در آرشیو خصوصی نگهداری می‌شوند.",
      };
      const text = texts[destination];
      if (text) {
        await callTelegram(botToken, "sendMessage", { chat_id: chatId, text });
      }
    };

    type OfferAlternative = { total?: number; delivery_days?: number };
    type PriceOffer = {
      alternatives?: {
        standard?: OfferAlternative;
        rush?: OfferAlternative;
      };
    };

    const sendOfferPresentation = async (
      chatId: number,
      draftId: string,
      draftVersion: number,
      offer: PriceOffer,
    ) => {
      const standard = offer.alternatives?.standard;
      const rush = offer.alternatives?.rush;
      if (!standard || !rush) {
        return;
      }
      const text = [
        "پیشنهاد قیمت برای شما آماده است.",
        "",
        `استاندارد: ${standard.total} (${standard.delivery_days} روز)`,
        `عجله دارم: ${rush.total} (${rush.delivery_days} روز)`,
      ].join("\n");
      await callTelegram(botToken, "sendMessage", {
        chat_id: chatId,
        text,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "استاندارد", callback_data: `offer:${draftId}:${draftVersion}:standard` },
              { text: "عجله دارم", callback_data: `offer:${draftId}:${draftVersion}:rush` },
            ],
          ],
        },
      });
    };

    const intakePrompt = async (
      chatId: number,
      step: string,
      service?: string,
    ) => {
      const isResearchProject =
        service === "research-project-proposal-writing";
      const prompts: Record<
        string,
        { text: string; options?: readonly string[]; skipLabel?: string }
      > = {
        source_document: {
          text:
            service === "proposal-editing"
              ? "فایل پروپوزال خود را بارگذاری کنید"
              : "فایل پایان‌نامه خود را بارگذاری کنید",
        },
        comments: {
          text: "اصلاحات مدنظر خود را بنویسید یا در قالب فایل بارگذاری نمایید.",
        },
        university: {
          text: isResearchProject
            ? "نام دانشگاه محل انجام مطالعه را وارد کنید"
            : "نام دانشگاه محل تحصیل خود را وارد کنید",
        },
        degree: {
          text: "مقطع تحصیلی خود را انتخاب کنید",
          options: Object.keys(DEGREE_LABELS),
        },
        major: { text: "نام رشته تحصیلی خود را وارد کنید" },
        proposal: { text: "فایل پروپوزال خود را بارگذاری کنید" },
        findings_chapter: {
          text: "آیا فصل یافته‌های پایان‌نامه شما نوشته شده است؟",
          options: ["بله", "خیر"],
        },
        findings_chapter_file: { text: "فایل فصل یافته‌ها را ارسال کنید." },
        study_data_available: {
          text: "آیا داده‌های مطالعه شما آماده می‌باشد؟",
          options: ["بله", "خیر"],
        },
        study_data_file: { text: "داده‌های مطالعه را ارسال کنید." },
        synthetic_data: {
          text: "تمایل دارید که برای مطالعه شما از داده‌های سنتتیک استفاده شود؟",
          options: ["بله"],
        },
        title: {
          text: isResearchProject
            ? "عنوان طرح تحقیقاتی را وارد کنید"
            : "عنوان پروپوزال خود را وارد کنید",
        },
        study_type: {
          text: "نوع مطالعه خود را انتخاب کنید",
          options: STUDY_TYPES,
        },
        student: { text: "نام و نام خانوادگی دانشجو را وارد کنید" },
        supervisor: { text: "نام استاد(ان) راهنما خود را وارد کنید" },
        advisor: {
          text: "نام استاد(ان) مشاور خود را وارد کنید",
          skipLabel: "بدون مشاور",
        },
        lead_researcher: {
          text: "نام و نام خانوادگی پژوهشگر اصلی را وارد کنید",
        },
        other_researchers: {
          text: "نام و نام خانوادگی سایر پژوهشگر(ان) را وارد کنید",
          skipLabel: "بدون پژوهشگر دیگر",
        },
        extra_details: {
          text: "توضیحات اضافه خود را وارد کنید",
          skipLabel: "بدون توضیحات",
        },
        gift_code: {
          text: "کد هدیه دارید؟ در صورت داشتن، کد هدیه خود را وارد کنید.",
          skipLabel: "بدون کد هدیه",
        },
        price_offer: { text: "پیشنهاد قیمت برای شما آماده است." },
      };
      const prompt = prompts[step];
      if (!prompt) {
        return;
      }
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      prompt.options?.forEach((label, index) => {
        rows.push([{ text: label, callback_data: `intake:option:${step}:${index}` }]);
      });
      if (prompt.skipLabel) {
        rows.push([{ text: prompt.skipLabel, callback_data: `intake:skip:${step}` }]);
      }
      await callTelegram(botToken, "sendMessage", {
        chat_id: chatId,
        text: prompt.text,
        ...(rows.length > 0 ? { reply_markup: { inline_keyboard: rows } } : {}),
      });
    };

    const readActiveDraft = async (chatId: number, actorId: number) => {
      if (!privateDrfBaseUrl || !workloadCredential) {
        return null;
      }
      try {
        const response = await fetch(`${privateDrfBaseUrl}/private/v1/intake/read`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workloadCredential}`,
          },
          body: JSON.stringify({
            action: "read-intake",
            actor: { telegram_id: actorId },
            chat: { id: chatId, type: "private" },
          }),
        });
        const body = (await response.json().catch(() => null)) as {
          draft?: { id?: string; version?: number; step?: string; service?: string };
        } | null;
        const draft = body?.draft;
        if (!response.ok || !draft?.id || !draft.step || typeof draft.version !== "number") {
          return null;
        }
        return {
          id: draft.id,
          step: draft.step,
          version: draft.version,
          service: draft.service,
        };
      } catch {
        return null;
      }
    };

    const discardActiveDraft = async (
      updateId: number,
      chatId: number,
      actorId: number,
    ) => {
      if (!privateDrfBaseUrl || !workloadCredential) {
        return;
      }
      try {
        await fetch(`${privateDrfBaseUrl}/private/v1/intake`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workloadCredential}`,
            "Idempotency-Key": `${updateId}:discard-intake`,
          },
          body: JSON.stringify({
            update_id: updateId,
            action: "discard-intake",
            actor: { telegram_id: actorId },
            chat: { id: chatId, type: "private" },
          }),
        });
      } catch {
        // Keep the webhook acknowledgement.
      }
    };

    const sendIntakeAnswer = async (options: {
      updateId: number;
      chatId: number;
      actorId: number;
      draft: { id: string; step: string; version: number; service?: string };
      value?: string;
      skip?: boolean;
    }) => {
      if (!privateDrfBaseUrl || !workloadCredential) {
        return;
      }
      try {
        const response = await fetch(`${privateDrfBaseUrl}/private/v1/intake`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workloadCredential}`,
            "Idempotency-Key": `${options.updateId}:answer-intake`,
          },
          body: JSON.stringify({
            update_id: options.updateId,
            action: "answer-intake",
            actor: { telegram_id: options.actorId },
            chat: { id: options.chatId, type: "private" },
            draft_id: options.draft.id,
            version: options.draft.version,
            field: options.draft.step,
            ...(options.skip ? { skip: true } : { value: options.value }),
          }),
        });
        const body = (await response.json().catch(() => null)) as {
          outcome?: string;
          draft?: {
            id?: string;
            step?: string;
            version?: number;
            service?: string;
            offer?: PriceOffer;
          };
        } | null;
        if (response.ok && body?.outcome === "answer_accepted" && body.draft?.step) {
          if (
            body.draft.step === "price_offer" &&
            body.draft.id &&
            typeof body.draft.version === "number" &&
            body.draft.offer
          ) {
            await sendOfferPresentation(
              options.chatId,
              body.draft.id,
              body.draft.version,
              body.draft.offer,
            );
          } else {
            await intakePrompt(
              options.chatId,
              body.draft.step,
              body.draft.service ?? options.draft.service,
            );
          }
        } else {
          await intakePrompt(
            options.chatId,
            options.draft.step,
            options.draft.service,
          );
        }
      } catch {
        await callTelegram(botToken, "sendMessage", {
          chat_id: options.chatId,
          text: "پاسخ نامعتبر است. لطفاً دوباره تلاش کنید.",
        });
      }
    };

    const submitGiftCode = async (
      updateId: number,
      chatId: number,
      actorId: number,
      code: string,
    ) => {
      if (!privateDrfBaseUrl || !workloadCredential) {
        return;
      }
      let redeemed = false;
      try {
        const response = await fetch(`${privateDrfBaseUrl}/private/v1/wallet`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workloadCredential}`,
            "Idempotency-Key": `${updateId}:redeem-gift-code`,
          },
          body: JSON.stringify({
            update_id: updateId,
            action: "redeem-gift-code",
            actor: { telegram_id: actorId },
            chat: { id: chatId, type: "private" },
            code,
          }),
        });
        const body = (await response.json().catch(() => null)) as {
          outcome?: string;
        } | null;
        redeemed = response.ok && body?.outcome === "gift_code_redeemed";
      } catch {
        redeemed = false;
      }
      if (redeemed) {
        pendingGiftCode.delete(actorId);
        await sendDestination(chatId, "wallet", actorId);
      } else {
        await callTelegram(botToken, "sendMessage", {
          chat_id: chatId,
          text: "کد هدیه نامعتبر است. لطفاً دوباره تلاش کنید.",
        });
      }
    };

    const submitTopUp = async (
      updateId: number,
      chatId: number,
      actorId: number,
      rawAmount: string,
    ) => {
      if (!privateDrfBaseUrl || !workloadCredential) {
        return;
      }
      const trimmed = rawAmount.trim();
      const amount = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
      let sent = false;
      if (Number.isSafeInteger(amount) && amount > 0) {
        try {
          const response = await fetch(`${privateDrfBaseUrl}/private/v1/wallet`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${workloadCredential}`,
              "Idempotency-Key": `${updateId}:start-topup`,
            },
            body: JSON.stringify({
              update_id: updateId,
              action: "start-topup",
              actor: { telegram_id: actorId },
              chat: { id: chatId, type: "private" },
              amount,
            }),
          });
          const body = (await response.json().catch(() => null)) as {
            outcome?: string;
            invoice?: {
              title?: string;
              description?: string;
              payload?: string;
              provider_token?: string;
              currency?: string;
              prices?: Array<{ label?: string; amount?: number }>;
            };
          } | null;
          if (response.ok && body?.outcome === "invoice_issued" && body.invoice) {
            const invoice = body.invoice;
            await callTelegram(botToken, "sendInvoice", {
              chat_id: chatId,
              title: invoice.title,
              description: invoice.description,
              payload: invoice.payload,
              provider_token: invoice.provider_token,
              currency: invoice.currency,
              prices: invoice.prices,
            });
            pendingTopUp.delete(actorId);
            sent = true;
          }
        } catch {
          sent = false;
        }
      }
      if (!sent) {
        await callTelegram(botToken, "sendMessage", {
          chat_id: chatId,
          text: "مبلغ وارد شده نامعتبر است. لطفاً یک عدد صحیح مثبت در بازه مجاز وارد کنید.",
        });
      }
    };

    if (
      callbackQuery?.data === "support" &&
      callbackQuery.message?.chat?.type === "private" &&
      callbackQuery.message.chat
    ) {
      await callTelegram(botToken, "sendMessage", {
        chat_id: callbackQuery.message.chat.id,
        text: "کاربر گرامی، برای ارتباط با پشتیبانی با آی‌دی زیر در تماس باشید: @open_science_admin",
      });
      return new Response(null, { status: 200 });
    }

    if (
      message?.chat?.type === "private" &&
      message.chat &&
      message.from &&
      message.contact &&
      message.contact.user_id === message.from.id &&
      typeof message.contact.phone_number === "string" &&
      typeof update.update_id === "number" &&
      privateDrfBaseUrl &&
      workloadCredential
    ) {
      let text =
        "در حال حاضر امکان بررسی شماره تماس وجود ندارد. لطفاً بعداً تلاش کنید.";
      try {
        const response = await fetch(
          `${privateDrfBaseUrl}/private/v1/customer-identity/verify-contact`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${workloadCredential}`,
              "Idempotency-Key": `${update.update_id}:verify-contact`,
            },
            body: JSON.stringify({
              update_id: update.update_id,
              action: "verify-contact",
              actor: { telegram_id: message.from.id },
              chat: { id: message.chat.id, type: "private" },
              contact: {
                user_id: message.contact.user_id,
                phone_number: message.contact.phone_number,
              },
              ...(message.forward_origin !== undefined ||
              message.forward_from !== undefined ||
              message.forward_from_chat !== undefined ||
              message.forward_from_message_id !== undefined ||
              message.forward_signature !== undefined ||
              message.forward_sender_name !== undefined ||
              message.forward_date !== undefined ||
              message.is_automatic_forward !== undefined
                ? { forwarded: true }
                : {}),
            }),
          },
        );
        const body = (await response.json().catch(() => null)) as {
          outcome?: string;
        } | null;
        if (response.ok && body?.outcome === "customer_active") {
          text = "شماره تماس شما با موفقیت تأیید شد.";
        } else if (response.status === 202 && body?.outcome === "transfer_pending") {
          text = "شماره تماس شما با موفقیت تأیید شد.";
        } else if (response.status === 409 && body?.outcome === "conflict") {
          text =
            "امکان تأیید این شماره تماس وجود ندارد. لطفاً با پشتیبانی در تماس باشید.";
        }
      } catch {
        // Keep the safe generic response.
      }
      await callTelegram(botToken, "sendMessage", {
        chat_id: message.chat.id,
        text,
      });
      return new Response(null, { status: 200 });
    }

    if (message?.chat?.type === "private" && message.chat) {
      if (message.text === "/support" || message.text === "/paysupport") {
        await callTelegram(botToken, "sendMessage", {
          chat_id: message.chat.id,
          text: "کاربر گرامی، برای ارتباط با پشتیبانی با آی‌دی زیر در تماس باشید: @open_science_admin",
        });
        return new Response(null, { status: 200 });
      }
    }

    if (
      message?.chat?.type === "private" &&
      (message.text?.startsWith("/") ||
        message.text?.trim() === "سفارش‌های من") &&
      message.from &&
      message.chat
    ) {
      const command =
        message.text.trim() === "سفارش‌های من"
          ? "/subscriptions"
          : message.text.split(/\s+/)[0];
      if (command !== "/support" && command !== "/paysupport") {
        const isMember = await isMemberOfPublicChannel(message.from.id);
        if (isMember) {
          const startPayload = message.text.split(/\s+/)[1];
          const referrerMatch =
            command === "/start" && startPayload
              ? /^ref_(\d+)$/.exec(startPayload)
              : null;
          const referrerId = referrerMatch
            ? Number(referrerMatch[1])
            : Number.NaN;
          if (
            referrerMatch &&
            Number.isSafeInteger(referrerId) &&
            referrerId > 0 &&
            referrerId !== message.from.id &&
            privateDrfBaseUrl &&
            workloadCredential
          ) {
            try {
              await fetch(`${privateDrfBaseUrl}/private/v1/referrals`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${workloadCredential}`,
                },
                body: JSON.stringify({
                  action: "capture-referral",
                  actor: { telegram_id: message.from.id },
                  chat: { id: message.chat.id, type: "private" },
                  referrer_telegram_id: referrerId,
                }),
              });
            } catch {
              // Keep the menu response if attribution cannot be recorded.
            }
          }
          const destinations: Record<string, string> = {
            "/start": "menu",
            "/purchase": "shop",
            "/subscriptions": "orders",
            "/wallet": "wallet",
            "/price": "prices",
            "/terms": "terms",
          };
          const destination = destinations[command];
          if (destination) {
            if (
              ["orders", "wallet", "referral"].includes(destination) &&
              !(await hasActiveCustomerAssociation(message.from.id))
            ) {
              await sendVerificationInstructions(message.chat.id);
            } else {
              if (typeof update.update_id === "number") {
                await discardActiveDraft(
                  update.update_id,
                  message.chat.id,
                  message.from.id,
                );
              }
              await sendDestination(message.chat.id, destination, message.from.id);
            }
          }
        } else {
          await sendJoinInstructions(message.chat.id);
        }
      }
    }

    if (
      message?.chat?.type === "private" &&
      message.chat &&
      message.from &&
      typeof update.update_id === "number" &&
      privateDrfBaseUrl &&
      workloadCredential &&
      (message.document !== undefined || message.photo !== undefined)
    ) {
      const draft = await readActiveDraft(message.chat.id, message.from.id);
      if (draft && draft.step === "extra_details") {
        await callTelegram(botToken, "sendMessage", {
          chat_id: message.chat.id,
          text: "لطفاً توضیحات اضافه را به صورت متن ارسال کنید. ارسال فایل یا تصویر در این مرحله پذیرفته نیست.",
        });
        await intakePrompt(message.chat.id, draft.step, draft.service);
      } else if (
        draft &&
        [
          "source_document",
          "comments",
          "proposal",
          "findings_chapter_file",
          "study_data_file",
        ].includes(draft.step)
      ) {
        const document =
          message.document && typeof message.document === "object"
            ? (message.document as Record<string, unknown>)
            : null;
        if (typeof document?.file_id === "string" && document.file_id.length > 0) {
          let accepted = false;
          try {
            const response = await fetch(`${privateDrfBaseUrl}/private/v1/intake`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${workloadCredential}`,
                "Idempotency-Key": `${update.update_id}:answer-intake`,
              },
              body: JSON.stringify({
                update_id: update.update_id,
                action: "answer-intake",
                actor: { telegram_id: message.from.id },
                chat: { id: message.chat.id, type: "private" },
                draft_id: draft.id,
                version: draft.version,
                field: draft.step,
                ...(draft.step === "comments" &&
                typeof message.caption === "string" &&
                message.caption.trim().length > 0
                  ? { value: message.caption }
                  : {}),
                file: {
                  file_id: document.file_id,
                  file_unique_id: document.file_unique_id,
                  file_name: document.file_name,
                  mime_type: document.mime_type,
                  file_size: document.file_size,
                },
              }),
            });
            const body = (await response.json().catch(() => null)) as {
              outcome?: string;
              draft?: {
                id?: string;
                step?: string;
                version?: number;
                service?: string;
                offer?: PriceOffer;
              };
            } | null;
            if (
              response.ok &&
              body?.outcome === "answer_accepted" &&
              body.draft?.step
            ) {
              accepted = true;
              if (
                body.draft.step === "price_offer" &&
                body.draft.id &&
                typeof body.draft.version === "number" &&
                body.draft.offer
              ) {
                await sendOfferPresentation(
                  message.chat.id,
                  body.draft.id,
                  body.draft.version,
                  body.draft.offer,
                );
              } else {
                await intakePrompt(
                  message.chat.id,
                  body.draft.step,
                  body.draft.service ?? draft.service,
                );
              }
            }
          } catch {
            accepted = false;
          }
          if (!accepted) {
            await callTelegram(botToken, "sendMessage", {
              chat_id: message.chat.id,
              text: "فایل ارسالی نامعتبر است. لطفاً دوباره تلاش کنید.",
            });
            await intakePrompt(message.chat.id, draft.step, draft.service);
          }
        } else {
          await callTelegram(botToken, "sendMessage", {
            chat_id: message.chat.id,
            text: "فایل ارسالی نامعتبر است. لطفاً دوباره تلاش کنید.",
          });
          await intakePrompt(message.chat.id, draft.step, draft.service);
        }
      }
      return new Response(null, { status: 200 });
    }

    if (
      message?.chat?.type === "private" &&
      message.chat &&
      message.from &&
      typeof message.text === "string" &&
      !message.text.startsWith("/") &&
      typeof update.update_id === "number" &&
      privateDrfBaseUrl &&
      workloadCredential
    ) {
      const draft = await readActiveDraft(message.chat.id, message.from.id);
      if (draft) {
        await sendIntakeAnswer({
          updateId: update.update_id,
          chatId: message.chat.id,
          actorId: message.from.id,
          draft,
          value: message.text,
        });
      } else if (pendingGiftCode.has(message.from.id)) {
        await submitGiftCode(
          update.update_id,
          message.chat.id,
          message.from.id,
          message.text,
        );
      } else if (pendingTopUp.has(message.from.id)) {
        await submitTopUp(
          update.update_id,
          message.chat.id,
          message.from.id,
          message.text,
        );
      }
      return new Response(null, { status: 200 });
    }

    if (
      callbackQuery?.message?.chat?.type === "private" &&
      callbackQuery.from &&
      callbackQuery.message.chat
    ) {
      const chatId = callbackQuery.message.chat.id;
      const actorId = callbackQuery.from.id;
      const serviceCode = callbackQuery.data?.startsWith("service:")
        ? callbackQuery.data.slice("service:".length)
        : null;
      if (serviceCode) {
        if (await isMemberOfPublicChannel(actorId)) {
          if (
            (serviceCode === "thesis-proposal-writing" ||
              serviceCode === "research-project-proposal-writing" ||
              serviceCode === "proposal-editing" ||
              serviceCode === "thesis-editing" ||
              serviceCode === "thesis-writing" ||
              serviceCode === "article-writing") &&
            privateDrfBaseUrl &&
            workloadCredential &&
            typeof update.update_id === "number"
          ) {
            if (await hasActiveCustomerAssociation(actorId)) {
              try {
                const response = await fetch(`${privateDrfBaseUrl}/private/v1/intake`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${workloadCredential}`,
                    "Idempotency-Key": `${update.update_id}:start-intake`,
                  },
                  body: JSON.stringify({
                    update_id: update.update_id,
                    action: "start-intake",
                    actor: { telegram_id: actorId },
                    chat: { id: chatId, type: "private" },
                    service: serviceCode,
                  }),
                });
                const body = (await response.json().catch(() => null)) as {
                  outcome?: string;
                  draft?: { step?: string };
                } | null;
                if (response.ok && body?.outcome === "draft_started") {
                  await intakePrompt(
                    chatId,
                    body.draft?.step ?? "university",
                    serviceCode,
                  );
                } else if (response.status === 403) {
                  await sendVerificationInstructions(chatId);
                }
              } catch {
                // Keep the webhook acknowledgement.
              }
            } else {
              await sendVerificationInstructions(chatId);
            }
          }
        } else {
          await sendJoinInstructions(chatId);
        }
        return new Response(null, { status: 200 });
      }
      if (callbackQuery.data?.startsWith("intake:")) {
        if (
          privateDrfBaseUrl &&
          workloadCredential &&
          typeof update.update_id === "number"
        ) {
          const draft = await readActiveDraft(chatId, actorId);
          if (draft) {
            if (
              callbackQuery.data === "intake:skip" ||
              callbackQuery.data === `intake:skip:${draft.step}`
            ) {
              await sendIntakeAnswer({
                updateId: update.update_id,
                chatId,
                actorId,
                draft,
                skip: true,
              });
              return new Response(null, { status: 200 });
            } else if (callbackQuery.data.startsWith(`intake:option:${draft.step}:`)) {
              const index = Number(
                callbackQuery.data.slice(`intake:option:${draft.step}:`.length),
              );
              const options =
                draft.step === "degree"
                  ? Object.keys(DEGREE_LABELS)
                  : draft.step === "study_type"
                    ? [...STUDY_TYPES]
                    : draft.step === "findings_chapter" ||
                        draft.step === "study_data_available"
                      ? ["yes", "no"]
                      : draft.step === "synthetic_data"
                        ? ["yes"]
                        : [];
              const value = options[index];
              if (typeof value === "string") {
                await sendIntakeAnswer({
                  updateId: update.update_id,
                  chatId,
                  actorId,
                  draft,
                  value,
                });
                return new Response(null, { status: 200 });
              }
            }
            await intakePrompt(chatId, draft.step, draft.service);
          }
        }
        return new Response(null, { status: 200 });
      }
      if (callbackQuery.data?.startsWith("checkout-commit:")) {
        if (
          privateDrfBaseUrl &&
          workloadCredential &&
          typeof update.update_id === "number"
        ) {
          const parts = callbackQuery.data.split(":");
          const draftId = parts[1];
          const version = Number(parts[2]);
          const funding = parts[3];
          const walletAmount = Number(parts[4]);
          const xtrAmount = Number(parts[5]);
          if (
            draftId &&
            Number.isSafeInteger(version) &&
            (funding === "xtr" || funding === "wallet") &&
            Number.isSafeInteger(walletAmount) &&
            walletAmount >= 0 &&
            Number.isSafeInteger(xtrAmount) &&
            xtrAmount >= 0
          ) {
            let text =
              "در حال حاضر امکان ثبت پرداخت وجود ندارد. لطفاً بعداً تلاش کنید.";
            try {
              const response = await fetch(
                `${privateDrfBaseUrl}/private/v1/payments/checkout`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${workloadCredential}`,
                    "Idempotency-Key": `${update.update_id}:commit-checkout`,
                  },
                  body: JSON.stringify({
                    update_id: update.update_id,
                    action: "commit-checkout",
                    actor: { telegram_id: actorId },
                    chat: { id: chatId, type: "private" },
                    draft_id: draftId,
                    version,
                    funding,
                    expected_split: {
                      wallet_amount: walletAmount,
                      xtr_amount: xtrAmount,
                    },
                  }),
                },
              );
              const body = (await response.json().catch(() => null)) as {
                outcome?: string;
                split?: {
                  wallet_amount?: number;
                  xtr_amount?: number;
                };
                invoice?: {
                  title?: string;
                  description?: string;
                  payload?: string;
                  provider_token?: string;
                  currency?: string;
                  prices?: Array<{ label?: string; amount?: number }>;
                };
              } | null;
              if (
                response.ok &&
                body?.outcome === "checkout_split_changed" &&
                typeof body.split?.wallet_amount === "number" &&
                typeof body.split?.xtr_amount === "number"
              ) {
                text = [
                  "پیشنهاد پرداخت بیعانه به‌روزرسانی شد:",
                  `سهم کیف پول: ${body.split.wallet_amount} ستاره`,
                  `سهم پرداخت تلگرام: ${body.split.xtr_amount} ستاره`,
                ].join("\n");
              } else if (response.ok && body?.outcome === "checkout_committed") {
                text = "پرداخت ثبت شد.";
              } else if (
                response.ok &&
                body?.outcome === "invoice_issued" &&
                body.invoice
              ) {
                const invoice = body.invoice;
                await callTelegram(botToken, "sendInvoice", {
                  chat_id: chatId,
                  title: invoice.title,
                  description: invoice.description,
                  payload: invoice.payload,
                  provider_token: invoice.provider_token,
                  currency: invoice.currency,
                  prices: invoice.prices,
                });
                text = "پرداخت ثبت شد.";
              }
            } catch {
              // Keep the fallback Persian response.
            }
            await callTelegram(botToken, "sendMessage", {
              chat_id: chatId,
              text,
            });
          }
        }
        return new Response(null, { status: 200 });
      }
      if (callbackQuery.data?.startsWith("checkout:")) {
        if (
          privateDrfBaseUrl &&
          workloadCredential &&
          typeof update.update_id === "number"
        ) {
          const parts = callbackQuery.data.split(":");
          const draftId = parts[1];
          const version = Number(parts[2]);
          const funding = parts[3];
          if (
            draftId &&
            Number.isSafeInteger(version) &&
            (funding === "xtr" || funding === "wallet")
          ) {
            let text =
              "در حال حاضر امکان نمایش پیشنهاد پرداخت وجود ندارد. لطفاً بعداً تلاش کنید.";
            let confirmMarkup: Record<string, unknown> | undefined;
            try {
              const response = await fetch(
                `${privateDrfBaseUrl}/private/v1/payments/checkout`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${workloadCredential}`,
                    "Idempotency-Key": `${update.update_id}:propose-checkout`,
                  },
                  body: JSON.stringify({
                    update_id: update.update_id,
                    action: "propose-checkout",
                    actor: { telegram_id: actorId },
                    chat: { id: chatId, type: "private" },
                    draft_id: draftId,
                    version,
                    funding,
                  }),
                },
              );
              const body = (await response.json().catch(() => null)) as {
                outcome?: string;
                split?: {
                  wallet_amount?: number;
                  xtr_amount?: number;
                };
              } | null;
              if (
                response.ok &&
                body?.outcome === "checkout_proposed" &&
                typeof body.split?.wallet_amount === "number" &&
                typeof body.split?.xtr_amount === "number"
              ) {
                text = [
                  "پیشنهاد پرداخت بیعانه:",
                  `سهم کیف پول: ${body.split.wallet_amount} ستاره`,
                  `سهم پرداخت تلگرام: ${body.split.xtr_amount} ستاره`,
                ].join("\n");
                confirmMarkup = {
                  inline_keyboard: [
                    [
                      {
                        text: "تأیید و پرداخت",
                        callback_data: `checkout-commit:${draftId}:${version}:${funding}:${body.split.wallet_amount}:${body.split.xtr_amount}`,
                      },
                    ],
                  ],
                };
              }
            } catch {
              // Keep the fallback Persian response.
            }
            await callTelegram(botToken, "sendMessage", {
              chat_id: chatId,
              text,
              ...(confirmMarkup ? { reply_markup: confirmMarkup } : {}),
            });
          }
        }
        return new Response(null, { status: 200 });
      }
      if (callbackQuery.data?.startsWith("offer:")) {
        if (
          privateDrfBaseUrl &&
          workloadCredential &&
          typeof update.update_id === "number"
        ) {
          const parts = callbackQuery.data.split(":");
          const draftId = parts[1];
          const version = Number(parts[2]);
          const option = parts[3];
          if (
            draftId &&
            Number.isSafeInteger(version) &&
            (option === "standard" || option === "rush")
          ) {
            let text =
              "پیشنهاد قیمت به‌روزرسانی شده است. لطفاً دوباره انتخاب کنید.";
            let quoteLocked = false;
            try {
              const response = await fetch(`${privateDrfBaseUrl}/private/v1/intake`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${workloadCredential}`,
                  "Idempotency-Key": `${update.update_id}:select-offer`,
                },
                body: JSON.stringify({
                  update_id: update.update_id,
                  action: "select-offer",
                  actor: { telegram_id: actorId },
                  chat: { id: chatId, type: "private" },
                  draft_id: draftId,
                  version,
                  option,
                }),
              });
              const body = (await response.json().catch(() => null)) as {
                outcome?: string;
                draft?: {
                  id?: string;
                  version?: number;
                  offer?: PriceOffer;
                };
                quote?: {
                  total?: number;
                  delivery_days?: number;
                  deposit_amount?: number;
                  final_payment_amount?: number;
                };
              } | null;
              if (response.ok && body?.outcome === "quote_locked") {
                text = `انتخاب شما ثبت شد. مبلغ کل: ${body.quote?.total} سکه، پیش‌پرداخت: ${body.quote?.deposit_amount} سکه، پرداخت نهایی: ${body.quote?.final_payment_amount} سکه و زمان تحویل: ${body.quote?.delivery_days} روز.`;
                quoteLocked = true;
              } else if (
                response.status === 409 &&
                body?.outcome === "stale_offer" &&
                body.draft?.id &&
                typeof body.draft.version === "number" &&
                body.draft.offer
              ) {
                await sendOfferPresentation(
                  chatId,
                  body.draft.id,
                  body.draft.version,
                  body.draft.offer,
                );
                return new Response(null, { status: 200 });
              }
            } catch {
              // Keep the fallback Persian response.
            }
            await callTelegram(botToken, "sendMessage", {
              chat_id: chatId,
              text,
              ...(quoteLocked
                ? {
                    reply_markup: {
                      inline_keyboard: [
                        [
                          {
                            text: "پرداخت با کیف پول",
                            callback_data: `checkout:${draftId}:${version}:wallet`,
                          },
                          {
                            text: "پرداخت با تلگرام",
                            callback_data: `checkout:${draftId}:${version}:xtr`,
                          },
                        ],
                      ],
                    },
                  }
                : {}),
            });
          }
        }
        return new Response(null, { status: 200 });
      }
      if (callbackQuery.data?.startsWith("orders:")) {
        if (!(await isMemberOfPublicChannel(actorId))) {
          await sendJoinInstructions(chatId);
        } else if (!(await hasActiveCustomerAssociation(actorId))) {
          await sendVerificationInstructions(chatId);
        } else if (callbackQuery.data.startsWith("orders:detail:")) {
          const orderId = callbackQuery.data.slice("orders:detail:".length);
          let text = "سفارش مورد نظر یافت نشد.";
          if (orderId && privateDrfBaseUrl && workloadCredential) {
            try {
              const response = await fetch(
                `${privateDrfBaseUrl}/private/v1/orders/history`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${workloadCredential}`,
                  },
                  body: JSON.stringify({
                    action: "read-order-detail",
                    actor: { telegram_id: actorId },
                    chat: { id: chatId, type: "private" },
                    order_id: orderId,
                  }),
                },
              );
              const body = (await response.json().catch(() => null)) as {
                outcome?: string;
                order?: HistoryOrder;
              } | null;
              if (
                response.ok &&
                body?.outcome === "order_detail_read" &&
                body.order
              ) {
                text = ["جزئیات سفارش", ...formatOrderLines(body.order)].join(
                  "\n",
                );
              }
            } catch {
              // Keep the safe not-found response.
            }
          }
          await callTelegram(botToken, "sendMessage", { chat_id: chatId, text });
        } else if (callbackQuery.data.startsWith("orders:page:")) {
          const page = Number(callbackQuery.data.slice("orders:page:".length));
          const safePage = Number.isSafeInteger(page) && page > 0 ? page : 1;
          const response = await readOrderHistory(chatId, actorId, safePage);
          await callTelegram(botToken, "sendMessage", {
            chat_id: chatId,
            ...response,
          });
        }
        return new Response(null, { status: 200 });
      }
      if (callbackQuery.data === "wallet:topup") {
        if (await isMemberOfPublicChannel(actorId)) {
          if (!(await hasActiveCustomerAssociation(actorId))) {
            await sendVerificationInstructions(chatId);
          } else {
            pendingTopUp.add(actorId);
            await callTelegram(botToken, "sendMessage", {
              chat_id: chatId,
              text: "مبلغ افزایش موجودی را به عدد صحیح و بر حسب ستاره وارد کنید.",
            });
          }
        } else {
          await sendJoinInstructions(chatId);
        }
        return new Response(null, { status: 200 });
      }
      if (callbackQuery.data === "wallet:gift_code") {
        if (await isMemberOfPublicChannel(actorId)) {
          if (!(await hasActiveCustomerAssociation(actorId))) {
            await sendVerificationInstructions(chatId);
          } else {
            pendingGiftCode.add(actorId);
            await callTelegram(botToken, "sendMessage", {
              chat_id: chatId,
              text: "لطفاً کد هدیه خود را وارد کنید.",
            });
          }
        } else {
          await sendJoinInstructions(chatId);
        }
        return new Response(null, { status: 200 });
      }
      const destinations: Record<string, string> = {
        shop: "shop",
        orders: "orders",
        wallet: "wallet",
        prices: "prices",
        referral: "referral",
      };
      const destination = destinations[callbackQuery.data ?? ""];
      if (destination) {
        if (await isMemberOfPublicChannel(callbackQuery.from.id)) {
          if (
            ["orders", "wallet", "referral"].includes(destination) &&
            !(await hasActiveCustomerAssociation(callbackQuery.from.id))
          ) {
            await sendVerificationInstructions(callbackQuery.message.chat.id);
          } else {
            if (typeof update.update_id === "number") {
              await discardActiveDraft(
                update.update_id,
                callbackQuery.message.chat.id,
                callbackQuery.from.id,
              );
            }
            await sendDestination(callbackQuery.message.chat.id, destination, callbackQuery.from.id);
          }
        } else {
          await sendJoinInstructions(callbackQuery.message.chat.id);
        }
      }
    }

    return new Response(null, { status: 200 });
  };
}