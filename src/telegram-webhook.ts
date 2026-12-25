export type TelegramWebhookOptions = {
  webhookSecret: string;
  botToken?: string;
  publicChannelId?: string;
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

export function createTelegramWebhookHandler({
  webhookSecret,
  botToken,
  publicChannelId,
}: TelegramWebhookOptions) {
  return async function handleWebhook(request: Request): Promise<Response> {
    if (
      !webhookSecret ||
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== webhookSecret
    ) {
      return new Response(null, { status: 401 });
    }

    const update = (await request.json()) as {
      message?: {
        text?: string;
        from?: { id: number };
        chat?: { id: number; type?: string };
      };
      callback_query?: {
        data?: string;
        message?: { chat?: { id: number; type?: string } };
      };
    };
    const message = update.message;
    const callbackQuery = update.callback_query;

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
      message.text?.startsWith("/") &&
      message.from &&
      message.chat
    ) {
      const command = message.text.split(/\s+/)[0];
      if (command !== "/support" && command !== "/paysupport") {
        let isMember = false;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15_000);
        try {
          const membership = await callTelegram(
            botToken,
            "getChatMember",
            {
              chat_id: publicChannelId,
              user_id: message.from.id,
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

        if (isMember) {
          if (command === "/start" || command === "/purchase") {
            await callTelegram(botToken, "sendMessage", {
              chat_id: message.chat.id,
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
          }
        } else {
          await callTelegram(botToken, "sendMessage", {
            chat_id: message.chat.id,
            text: "برای استفاده از ربات، ابتدا عضو کانال عمومی ما شوید و سپس دوباره /start را بزنید.",
          });
        }
      }
    }

    return new Response(null, { status: 200 });
  };
}
