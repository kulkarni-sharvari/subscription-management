import { Resend } from "resend";

export interface EmailMessage {
    // One recipient, never a list (SEC-045).
    to: string;
    subject: string;
    html: string;
    text: string;
    // Unsubscribe headers; set only by our code, never from user input.
    headers?: Record<string, string>;
    // Provider dedupes on this key for 24 hours, so a retry after "sent" but before "recorded" is not delivered twice.
    idempotencyKey?: string;
}

export interface EmailService {
    send(message: EmailMessage): Promise<void>;
}

export function createEmailService(config: { apiKey: string; from: string }): EmailService {
    const resend = new Resend(config.apiKey);
    return {
        async send({ to, subject, html, text, headers, idempotencyKey }) {
            const { error } = await resend.emails.send({ from: config.from, to, subject, html, text, headers }, idempotencyKey ? { idempotencyKey } : undefined);
            // Only the error name: the provider's text can contain the address, which must not be logged (SEC-019).
            if (error) throw new Error(`email provider rejected the message (${error.name})`);
        },
    };
}
