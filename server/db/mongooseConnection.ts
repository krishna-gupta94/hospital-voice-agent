import mongoose from 'mongoose';
import type { Request, Response, NextFunction } from 'express';

let mongoConnected = false;
let lastMongoError: string | null = null;

function sanitizeUriForLogs(uri: string): string {
  return uri.replace(/\/\/([^:@/]+):([^@/]+)@/, '//$1:***@');
}

export async function connectMongo(uri: string): Promise<boolean> {
  if (!uri || !uri.trim()) {
    mongoConnected = false;
    lastMongoError =
      'MONGODB_URI is not set in .env. Configure a reachable MongoDB connection string (e.g., mongodb://127.0.0.1:27017/clinicvoice).';
    console.error(`[ClinicVoice MongoDB] ${lastMongoError}`);
    return false;
  }

  try {
    if (mongoose.connection.readyState === 1) {
      mongoConnected = true;
      lastMongoError = null;
      return true;
    }

    mongoose.set('strictQuery', true);
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
    });

    mongoConnected = true;
    lastMongoError = null;
    console.info(
      `[ClinicVoice MongoDB] Connected successfully to ${sanitizeUriForLogs(uri)}`
    );

    mongoose.connection.off('disconnected', handleDisconnected);
    mongoose.connection.off('connected', handleConnected);
    mongoose.connection.off('error', handleError);
    mongoose.connection.on('disconnected', handleDisconnected);
    mongoose.connection.on('connected', handleConnected);
    mongoose.connection.on('error', handleError);

    return true;
  } catch (error) {
    mongoConnected = false;
    const detail = error instanceof Error ? error.message : String(error);
    lastMongoError = `Could not connect to MongoDB at ${sanitizeUriForLogs(uri)}: ${detail}. Start MongoDB locally (see README) — this server never silently falls back to JSON files or in-memory storage.`;
    console.error(`[ClinicVoice MongoDB] CONNECTION ERROR: ${lastMongoError}`);
    return false;
  }
}

function handleDisconnected(): void {
  mongoConnected = false;
  lastMongoError =
    'MongoDB connection was lost. Verify your local MongoDB instance is running and retry.';
  console.error(`[ClinicVoice MongoDB] ${lastMongoError}`);
}

function handleConnected(): void {
  mongoConnected = true;
  lastMongoError = null;
}

function handleError(err: unknown): void {
  mongoConnected = false;
  lastMongoError =
    err instanceof Error ? err.message : 'Unexpected MongoDB connection error.';
  console.error('[ClinicVoice MongoDB] Error:', lastMongoError);
}

export function isMongoConnected(): boolean {
  return mongoConnected && mongoose.connection.readyState === 1;
}

export function getMongoError(): string | null {
  return lastMongoError;
}

export function getMongoStatus(): { connected: boolean; error: string | null } {
  return {
    connected: isMongoConnected(),
    error: isMongoConnected() ? null : lastMongoError,
  };
}

export async function connectToMongoDB(
  uri: string
): Promise<{ connected: boolean; error: string | null }> {
  const connected = await connectMongo(uri);
  return {
    connected,
    error: connected ? null : lastMongoError,
  };
}

export function requireMongoMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!isMongoConnected()) {
    res.status(503).json({
      error:
        lastMongoError ||
        'MongoDB is not reachable. Start local MongoDB (see README) and retry.',
      mongoConnected: false,
    });
    return;
  }
  next();
}
