import "dotenv/config";

function requireEnv(name: string, fallback?: string): string {
  const val = process.env[name] ?? fallback;
  if (!val) {
    throw new Error(`Отсутствует обязательная переменная окружения: ${name}`);
  }
  return val;
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: requireEnv("DATABASE_URL"),
  botToken: requireEnv("BOT_TOKEN"),
  botUsername: process.env.BOT_USERNAME ?? "tochka_opory_bot",
  botMode: (process.env.BOT_MODE ?? "polling") as "polling" | "webhook",
  webhookUrl: process.env.WEBHOOK_URL ?? "",
  webhookSecret: process.env.WEBHOOK_SECRET ?? "",
  ownerTelegramId: Number(requireEnv("OWNER_TELEGRAM_ID", "100000001")),
  ownerDisplayName: process.env.OWNER_DISPLAY_NAME ?? "Владелец",
  ownerTag: process.env.OWNER_TAG ?? "@opora_owner",
  storageChannelId: process.env.STORAGE_CHANNEL_ID ? Number(process.env.STORAGE_CHANNEL_ID) : null,
  projectChannelId: process.env.PROJECT_CHANNEL_ID ? Number(process.env.PROJECT_CHANNEL_ID) : null,
  operatorCustomEmojiId: process.env.OPERATOR_CUSTOM_EMOJI_ID || "",
  webappUrl: (process.env.WEBAPP_URL ?? process.env.NEXT_PUBLIC_WEBAPP_URL ?? "").replace(/\/$/, ""),
  internalApiSecret: process.env.INTERNAL_API_SECRET ?? "dev_secret",
  crisisHelpText:
    process.env.CRISIS_HELP_TEXT ??
    "Если вам сейчас тяжело и есть мысли навредить себе — пожалуйста, обратитесь за срочной помощью прямо сейчас: 112 (единый номер экстренных служб) или бесплатная круглосуточная линия психологической помощи. Мы уже позвали всю свободную смену, чтобы поддержать вас.",
};
