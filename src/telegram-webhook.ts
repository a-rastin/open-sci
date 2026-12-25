export type TelegramWebhookOptions = {
  webhookSecret: string;
};

export function createTelegramWebhookHandler({
  webhookSecret,
}: TelegramWebhookOptions) {
  return async function handleWebhook(request: Request): Promise<Response> {
    if (
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== webhookSecret
    ) {
      return new Response(null, { status: 401 });
    }

    return new Response(null, { status: 200 });
  };
}
