// File: src/lib/email/email.types.ts

export interface EmailMessage {
  to: string;
  subject: string;
  /** Plain-text body; always provided so every client can read it. */
  text: string;
  html?: string;
  /** Short label for logs and provider analytics, e.g. "otp", "invitation". */
  tag?: string;
}

export interface EmailTransport {
  readonly name: string;
  send(message: EmailMessage): Promise<void>;
}
