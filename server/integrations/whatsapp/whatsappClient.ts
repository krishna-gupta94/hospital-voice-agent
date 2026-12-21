import type { WhatsAppConfig } from '../../config/env.ts';

export interface WhatsAppSendResult {
  ok: boolean;
  providerMessageId?: string;
  error?: string;
  statusCode?: number;
}

export interface WhatsAppSender {
  isConfigured(): boolean;
  sendPayload(payload: Record<string, unknown>): Promise<WhatsAppSendResult>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  }
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

/**
 * Direct Meta WhatsApp Cloud API transport.
 *
 * - Reads credentials solely from `WhatsAppConfig` (populated from `.env`).
 * - Never prints `accessToken` or `verifyToken` in logs or errors.
 * - When disabled (any required env var missing), fails softly without crashing.
 */
export class MetaWhatsAppClient implements WhatsAppSender {
  private readonly config: WhatsAppConfig;
  private readonly fetchFn: FetchLike;

  constructor(config: WhatsAppConfig, fetchFn?: FetchLike) {
    this.config = config;
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init));
  }

  isConfigured(): boolean {
    return Boolean(
      this.config.enabled &&
        this.config.phoneNumberId &&
        this.config.accessToken &&
        this.config.verifyToken
    );
  }

  logStartupStatus(): void {
    if (!this.isConfigured()) {
      console.info(
        '[WhatsApp] Disabled (set WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN, WHATSAPP_VERIFY_TOKEN to enable).'
      );
      return;
    }
    console.info(
      `[WhatsApp] Meta Cloud API configured (API ${this.config.apiVersion}, review template category: ${this.config.reviewTemplateCategory}).`
    );
  }

  async sendPayload(payload: Record<string, unknown>): Promise<WhatsAppSendResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        error: 'WhatsApp Cloud API is not configured.',
      };
    }

    const endpoint = `https://graph.facebook.com/${encodeURIComponent(
      this.config.apiVersion
    )}/${encodeURIComponent(this.config.phoneNumberId)}/messages`;

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const rawText = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        const errObj =
          parsed?.error && typeof parsed.error === 'object'
            ? (parsed.error as { message?: string; code?: number })
            : null;
        const message = errObj?.message
          ? `Meta API HTTP ${response.status}: ${errObj.message}`
          : `Meta API HTTP ${response.status}`;
        return {
          ok: false,
          statusCode: response.status,
          error: message.slice(0, 300),
        };
      }

      const messages = Array.isArray(parsed?.messages)
        ? (parsed?.messages as Array<{ id?: string }>)
        : [];
      const providerMessageId =
        typeof messages[0]?.id === 'string' ? messages[0].id : undefined;

      return {
        ok: true,
        statusCode: response.status,
        providerMessageId,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      // Never accidentally leak bearer token if a custom error echoes headers
      const safeMsg = this.config.accessToken
        ? rawMsg.split(this.config.accessToken).join('[REDACTED]')
        : rawMsg;
      return {
        ok: false,
        error: safeMsg.slice(0, 300),
      };
    }
  }
}
