import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { loadConfig } from '../config/env.ts';
import { PortalAuthModel } from '../db/models.ts';
import {
  isMongoConnected,
  requireMongoMiddleware,
} from '../db/mongooseConnection.ts';

const AUTH_DOC_KEY = 'portal_admin_passcode';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export interface PortalTokenPayload {
  role: 'admin';
  iat: number;
  exp: number;
}

function hashPasscode(passcode: string, salt: string): string {
  return crypto.scryptSync(passcode, salt, 64).toString('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Single-Hospital Admin Portal authentication service.
 *
 * Uses ADMIN_PASSCODE from environment if configured, otherwise supports
 * first-run passcode setup persisted as a scrypt hash in MongoDB.
 */
export class PortalAuthService {
  private readonly envPasscode: string;
  private readonly signingSecret: string;

  constructor(envPasscode = '', explicitSigningSecret = '') {
    const cfg = loadConfig();
    this.envPasscode = (envPasscode || '').trim();
    this.signingSecret =
      explicitSigningSecret.trim() ||
      cfg.portalSessionSecret ||
      crypto.randomBytes(32).toString('hex');
  }

  hasEnvPasscode(): boolean {
    return Boolean(this.envPasscode);
  }

  signToken(): string {
    const now = Date.now();
    const payload: PortalTokenPayload = {
      role: 'admin',
      iat: now,
      exp: now + TOKEN_TTL_MS,
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString(
      'base64url'
    );
    const sig = crypto
      .createHmac('sha256', this.signingSecret)
      .update(encodedPayload)
      .digest('base64url');
    return `${encodedPayload}.${sig}`;
  }

  verifyToken(token: string): PortalTokenPayload | null {
    const trimmed = String(token || '').trim();
    const parts = trimmed.split('.');
    if (parts.length !== 2) return null;

    const [encodedPayload, providedSig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.signingSecret)
      .update(encodedPayload)
      .digest('base64url');

    if (!safeEqualStrings(providedSig, expectedSig)) {
      return null;
    }

    try {
      const parsed = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8')
      ) as PortalTokenPayload;
      if (
        !parsed ||
        parsed.role !== 'admin' ||
        typeof parsed.exp !== 'number' ||
        Date.now() > parsed.exp
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async verifyPasscode(
    passcode: string
  ): Promise<{ ok: boolean; notConfigured?: boolean }> {
    if (this.envPasscode) {
      return { ok: safeEqualStrings(passcode, this.envPasscode) };
    }

    const doc = await PortalAuthModel.findOne({ key: AUTH_DOC_KEY })
      .lean()
      .exec();
    if (!doc) {
      return { ok: false, notConfigured: true };
    }
    const computedHash = hashPasscode(passcode, doc.passcode_salt);
    return { ok: safeEqualStrings(computedHash, doc.passcode_hash) };
  }

  requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const header = String(req.headers.authorization || '');
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      res.status(401).json({ error: 'Admin portal authentication required.' });
      return;
    }

    const payload = this.verifyToken(match[1]);
    if (!payload) {
      res
        .status(401)
        .json({ error: 'Session expired or invalid. Please sign in again.' });
      return;
    }

    next();
  };
}

export function createPortalAuthRouter(auth: PortalAuthService): Router {
  const router = Router();

  router.get('/status', async (_req, res) => {
    const mongoReady = isMongoConnected();

    if (auth.hasEnvPasscode()) {
      res.json({
        mongoConnected: mongoReady,
        configured: true,
        source: 'env',
      });
      return;
    }

    if (!mongoReady) {
      res.json({
        mongoConnected: false,
        configured: false,
        source: 'none',
      });
      return;
    }

    try {
      const doc = await PortalAuthModel.findOne({ key: AUTH_DOC_KEY })
        .lean()
        .exec();
      res.json({
        mongoConnected: true,
        configured: Boolean(doc),
        source: doc ? 'database' : 'none',
      });
    } catch (error) {
      res.status(503).json({
        error:
          error instanceof Error
            ? error.message
            : 'Unable to check portal auth status.',
      });
    }
  });

  // First-run passcode creation when ADMIN_PASSCODE is not set in .env
  router.post('/setup', requireMongoMiddleware, async (req, res) => {
    if (auth.hasEnvPasscode()) {
      res.status(409).json({
        error:
          'ADMIN_PASSCODE is already configured in server .env. Use Login directly.',
      });
      return;
    }

    const passcode = String(req.body?.passcode ?? '').trim();
    if (passcode.length < 4 || passcode.length > 64) {
      res
        .status(400)
        .json({ error: 'Passcode must be between 4 and 64 characters.' });
      return;
    }

    const existing = await PortalAuthModel.findOne({ key: AUTH_DOC_KEY })
      .lean()
      .exec();
    if (existing) {
      res.status(409).json({
        error: 'Portal passcode has already been set up. Please sign in.',
      });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasscode(passcode, salt);

    await PortalAuthModel.create({
      key: AUTH_DOC_KEY,
      passcode_hash: hash,
      passcode_salt: salt,
      created_at: new Date().toISOString(),
    });

    const token = auth.signToken();
    res.status(201).json({ token });
  });

  router.post('/login', requireMongoMiddleware, async (req, res) => {
    const passcode = String(req.body?.passcode ?? '').trim();
    if (!passcode) {
      res.status(400).json({ error: 'Passcode is required.' });
      return;
    }

    const check = await auth.verifyPasscode(passcode);
    if (check.notConfigured) {
      res.status(400).json({
        error:
          'No admin passcode configured yet. Set a passcode first on this page or via ADMIN_PASSCODE in .env.',
      });
      return;
    }

    if (!check.ok) {
      res.status(401).json({ error: 'Incorrect admin passcode.' });
      return;
    }

    const token = auth.signToken();
    res.json({ token });
  });

  return router;
}
