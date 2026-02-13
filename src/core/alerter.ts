import { logger } from "./logger.js";

export type AlertLevel = "info" | "warn" | "critical";

export interface Alerter {
    send(level: AlertLevel, message: string): Promise<void>;
}

class TelegramAlerter implements Alerter {
    private readonly botToken: string;
    private readonly chatId: string;
    private readonly baseUrl: string;

    constructor(botToken: string, chatId: string) {
        this.botToken = botToken;
        this.chatId = chatId;
        this.baseUrl = `https://api.telegram.org/bot${botToken}`;
    }

    async send(level: AlertLevel, message: string): Promise<void> {
        const emoji = level === "critical" ? "🔴" : level === "warn" ? "🟡" : "🟢";
        const text = `${emoji} *BASEBOT ${level.toUpperCase()}*\n\n${message}`;
        try {
            const res = await fetch(`${this.baseUrl}/sendMessage`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    chat_id: this.chatId,
                    text,
                    parse_mode: "Markdown",
                    disable_web_page_preview: true,
                }),
            });
            if (!res.ok) {
                const body = await res.text().catch(() => "");
                logger.warn({ status: res.status, body }, "telegram alert failed");
            }
        } catch (err) {
            logger.warn({ err }, "telegram alert error");
        }
    }
}

class LogOnlyAlerter implements Alerter {
    async send(level: AlertLevel, message: string): Promise<void> {
        if (level === "critical") logger.error({ alert: message }, "ALERT");
        else if (level === "warn") logger.warn({ alert: message }, "ALERT");
        else logger.info({ alert: message }, "ALERT");
    }
}

export function createAlerter(args: {
    telegramBotToken?: string;
    telegramChatId?: string;
}): Alerter {
    if (args.telegramBotToken && args.telegramChatId) {
        logger.info("telegram alerter configured");
        return new TelegramAlerter(args.telegramBotToken, args.telegramChatId);
    }
    return new LogOnlyAlerter();
}
