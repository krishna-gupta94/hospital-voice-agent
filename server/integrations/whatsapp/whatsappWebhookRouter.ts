import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import type { WhatsAppService } from './whatsappService.ts';

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyMetaSignature(
  req: Request,
  appSecret: string
): boolean {
  if (!appSecret) return true; // optional when WHATSAPP_APP_SECRET is unset
  const sigHeader = String(req.headers['x-hub-signature-256'] || '').trim();
  if (!sigHeader.startsWith('sha256=')) return false;
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!rawBody) return false;
  const expected =
    'sha256=' +
    crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqualString(sigHeader, expected);
}

/**
 * Meta WhatsApp Cloud API Webhook Router mounted at `/webhook/whatsapp`.
 *
 * - GET  /webhook/whatsapp : Meta subscription verification (`hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`)
 * - POST /webhook/whatsapp : Delivery statuses, STOP opt-outs, and quick-reply button taps
 */
export function createWhatsAppWebhookRouter(
  whatsappService: WhatsAppService
): Router {
  const router = Router();

  router.get('/', (req, res) => {
    const mode = String(req.query['hub.mode'] ?? '');
    const token = String(req.query['hub.verify_token'] ?? '');
    const challenge = String(req.query['hub.challenge'] ?? '');
    const expectedToken = whatsappService.getVerifyToken();

    if (
      mode === 'subscribe' &&
      expectedToken &&
      token &&
      safeEqualString(token, expectedToken)
    ) {
      res.status(200).type('text/plain').send(challenge);
      return;
    }

    res.status(403).json({ error: 'Webhook verification failed.' });
  });

  router.post('/', async (req, res) => {
    if (!verifyMetaSignature(req, whatsappService.getAppSecret())) {
      res.status(403).json({ error: 'Invalid webhook signature.' });
      return;
    }

    // Respond 200 promptly to Meta and handle updates cleanly
    try {
      await whatsappService.handleWebhookPayload(req.body);
      res.status(200).json({ ok: true });
    } catch (err) {
      console.error(
        '[WhatsAppWebhook] Error handling payload:',
        err instanceof Error ? err.message : err
      );
      res.status(200).json({ ok: true });
    }
  });

  return router;
}
