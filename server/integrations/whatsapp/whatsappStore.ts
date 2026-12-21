import type {
  CouponRecord,
  CouponStatus,
  WhatsAppFlowType,
  WhatsAppMessageRecord,
  WhatsAppMessageStatus,
  WhatsAppOptOutRecord,
} from '../../../shared/types.ts';
import {
  CouponModel,
  WhatsAppMessageModel,
  WhatsAppOptOutModel,
} from '../../db/models.ts';
import { normalizeIndianPhone10 } from './templates.ts';

function stripDoc<T extends object>(doc: T & { _id?: unknown }): T {
  const clone = { ...doc };
  delete clone._id;
  return clone as T;
}

export function computeCouponStatus(
  coupon: CouponRecord,
  nowMs: number = Date.now()
): CouponStatus {
  if (coupon.redeemedAt) return 'redeemed';
  const expMs = new Date(coupon.expiresAt).getTime();
  if (Number.isFinite(expMs) && expMs < nowMs) return 'expired';
  return 'active';
}

export interface WhatsAppStore {
  createMessage(record: WhatsAppMessageRecord): Promise<WhatsAppMessageRecord>;
  updateMessage(
    id: string,
    patch: Partial<WhatsAppMessageRecord>
  ): Promise<WhatsAppMessageRecord | null>;
  findMessageById(id: string): Promise<WhatsAppMessageRecord | null>;
  findMessageByProviderId(
    providerMessageId: string
  ): Promise<WhatsAppMessageRecord | null>;
  listMessages(options?: {
    limit?: number;
    appointmentId?: string;
    flowType?: WhatsAppFlowType;
  }): Promise<WhatsAppMessageRecord[]>;
  findDueScheduledMessages(nowIso: string): Promise<WhatsAppMessageRecord[]>;
  cancelPendingMessagesForAppointment(
    appointmentId: string,
    flowTypes: WhatsAppFlowType[]
  ): Promise<number>;
  countDoctorNoticesOnDate(
    doctorId: string,
    date: string
  ): Promise<{
    count: number;
    lastNoticeAt: string | null;
    lastNoticeType: 'late' | 'absent' | null;
  }>;

  upsertOptOut(record: WhatsAppOptOutRecord): Promise<WhatsAppOptOutRecord>;
  isOptedOut(phone: string): Promise<boolean>;
  listOptOuts(): Promise<WhatsAppOptOutRecord[]>;
  listOptedOutPhonesSet(): Promise<Set<string>>;

  createCoupon(record: CouponRecord): Promise<CouponRecord>;
  findCouponByCode(code: string): Promise<CouponRecord | null>;
  findCouponByAppointmentId(appointmentId: string): Promise<CouponRecord | null>;
  redeemCoupon(
    code: string,
    redeemedBy: string,
    redeemedAtIso: string
  ): Promise<CouponRecord | null>;
  listCoupons(options?: { limit?: number }): Promise<CouponRecord[]>;
}

export class MongoWhatsAppStore implements WhatsAppStore {
  async createMessage(
    record: WhatsAppMessageRecord
  ): Promise<WhatsAppMessageRecord> {
    await WhatsAppMessageModel.create(record);
    return record;
  }

  async updateMessage(
    id: string,
    patch: Partial<WhatsAppMessageRecord>
  ): Promise<WhatsAppMessageRecord | null> {
    const cleanPatch: Record<string, unknown> = { ...patch };
    delete cleanPatch.id;
    const updated = await WhatsAppMessageModel.findOneAndUpdate(
      { id: String(id).trim() },
      { $set: cleanPatch },
      { new: true }
    )
      .lean()
      .exec();
    return updated ? stripDoc(updated) : null;
  }

  async findMessageById(id: string): Promise<WhatsAppMessageRecord | null> {
    const doc = await WhatsAppMessageModel.findOne({ id: String(id).trim() })
      .lean()
      .exec();
    return doc ? stripDoc(doc) : null;
  }

  async findMessageByProviderId(
    providerMessageId: string
  ): Promise<WhatsAppMessageRecord | null> {
    const pid = String(providerMessageId || '').trim();
    if (!pid) return null;
    const doc = await WhatsAppMessageModel.findOne({ providerMessageId: pid })
      .lean()
      .exec();
    return doc ? stripDoc(doc) : null;
  }

  async listMessages(options?: {
    limit?: number;
    appointmentId?: string;
    flowType?: WhatsAppFlowType;
  }): Promise<WhatsAppMessageRecord[]> {
    const query: Record<string, unknown> = {};
    if (options?.appointmentId) {
      query.appointmentId = String(options.appointmentId).trim();
    }
    if (options?.flowType) {
      query.flowType = options.flowType;
    }
    const limit = Math.max(1, Math.min(500, options?.limit ?? 150));
    const docs = await WhatsAppMessageModel.find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean()
      .exec();
    return docs.map((d) => stripDoc(d));
  }

  async findDueScheduledMessages(
    nowIso: string
  ): Promise<WhatsAppMessageRecord[]> {
    const docs = await WhatsAppMessageModel.find({
      status: 'pending',
      scheduledFor: { $ne: null, $lte: nowIso },
    })
      .sort({ scheduledFor: 1 })
      .limit(200)
      .lean()
      .exec();
    return docs.map((d) => stripDoc(d));
  }

  async cancelPendingMessagesForAppointment(
    appointmentId: string,
    flowTypes: WhatsAppFlowType[]
  ): Promise<number> {
    const now = new Date().toISOString();
    const res = await WhatsAppMessageModel.updateMany(
      {
        appointmentId: String(appointmentId).trim(),
        flowType: { $in: flowTypes },
        status: 'pending',
      },
      {
        $set: {
          status: 'cancelled' as WhatsAppMessageStatus,
          updatedAt: now,
          error: 'Cancelled before scheduled send (appointment status changed)',
        },
      }
    ).exec();
    return res.modifiedCount ?? 0;
  }

  async countDoctorNoticesOnDate(
    doctorId: string,
    date: string
  ): Promise<{
    count: number;
    lastNoticeAt: string | null;
    lastNoticeType: 'late' | 'absent' | null;
  }> {
    const docs = await WhatsAppMessageModel.find({
      flowType: 'doctor_notice',
      'metadata.doctorId': String(doctorId).trim(),
      'metadata.noticeDate': String(date).trim(),
    })
      .sort({ createdAt: -1 })
      .lean()
      .exec();

    const batchIds = new Set<string>();
    for (const d of docs) {
      const meta = (d.metadata || {}) as Record<string, unknown>;
      const batchId =
        typeof meta.batchId === 'string' && meta.batchId.trim()
          ? meta.batchId.trim()
          : d.id;
      batchIds.add(batchId);
    }

    const latest = docs[0];
    const latestMeta = (latest?.metadata || {}) as Record<string, unknown>;
    const lastType =
      latestMeta.noticeType === 'late' || latestMeta.noticeType === 'absent'
        ? latestMeta.noticeType
        : null;

    return {
      count: batchIds.size,
      lastNoticeAt: latest?.createdAt ?? null,
      lastNoticeType: lastType,
    };
  }

  async upsertOptOut(
    record: WhatsAppOptOutRecord
  ): Promise<WhatsAppOptOutRecord> {
    const ten = normalizeIndianPhone10(record.phone);
    const normalized: WhatsAppOptOutRecord = {
      ...record,
      phone: ten,
    };
    await WhatsAppOptOutModel.updateOne(
      { phone: ten },
      { $set: normalized },
      { upsert: true }
    ).exec();
    return normalized;
  }

  async isOptedOut(phone: string): Promise<boolean> {
    const ten = normalizeIndianPhone10(phone);
    if (!ten) return false;
    const found = await WhatsAppOptOutModel.findOne({ phone: ten })
      .select({ phone: 1 })
      .lean()
      .exec();
    return Boolean(found);
  }

  async listOptOuts(): Promise<WhatsAppOptOutRecord[]> {
    const docs = await WhatsAppOptOutModel.find({})
      .sort({ optedOutAt: -1 })
      .lean()
      .exec();
    return docs.map((d) => stripDoc(d));
  }

  async listOptedOutPhonesSet(): Promise<Set<string>> {
    const docs = await WhatsAppOptOutModel.find({})
      .select({ phone: 1 })
      .lean()
      .exec();
    return new Set(docs.map((d) => d.phone));
  }

  async createCoupon(record: CouponRecord): Promise<CouponRecord> {
    const normalized: CouponRecord = {
      ...record,
      code: String(record.code).trim().toUpperCase(),
      phone: normalizeIndianPhone10(record.phone),
    };
    await CouponModel.create(normalized);
    return normalized;
  }

  async findCouponByCode(code: string): Promise<CouponRecord | null> {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return null;
    const doc = await CouponModel.findOne({ code: clean }).lean().exec();
    return doc ? stripDoc(doc) : null;
  }

  async findCouponByAppointmentId(
    appointmentId: string
  ): Promise<CouponRecord | null> {
    const doc = await CouponModel.findOne({
      appointmentId: String(appointmentId).trim(),
    })
      .lean()
      .exec();
    return doc ? stripDoc(doc) : null;
  }

  async redeemCoupon(
    code: string,
    redeemedBy: string,
    redeemedAtIso: string
  ): Promise<CouponRecord | null> {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return null;
    const updated = await CouponModel.findOneAndUpdate(
      {
        code: clean,
        redeemedAt: null,
        expiresAt: { $gte: redeemedAtIso },
      },
      {
        $set: {
          redeemedAt: redeemedAtIso,
          redeemedBy: String(redeemedBy || 'admin').trim().slice(0, 80),
        },
      },
      { new: true }
    )
      .lean()
      .exec();
    return updated ? stripDoc(updated) : null;
  }

  async listCoupons(options?: { limit?: number }): Promise<CouponRecord[]> {
    const limit = Math.max(1, Math.min(500, options?.limit ?? 200));
    const docs = await CouponModel.find({})
      .sort({ issuedAt: -1 })
      .limit(limit)
      .lean()
      .exec();
    return docs.map((d) => stripDoc(d));
  }
}
