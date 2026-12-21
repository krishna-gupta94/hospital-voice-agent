import mongoose, { Schema, type Model } from 'mongoose';
import type {
  BookingRecord,
  CallLogRecord,
  ClosedDayEntry,
  CouponRecord,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
  TranscriptEntry,
  WhatsAppMessageRecord,
  WhatsAppOptOutRecord,
} from '../../shared/types.ts';

export interface HospitalSettingsDoc extends HospitalSettings {
  key: string;
}

const TranscriptEntrySchema = new Schema<TranscriptEntry>(
  {
    id: { type: String, required: true },
    speaker: {
      type: String,
      enum: ['caller', 'agent', 'system'],
      required: true,
    },
    text: { type: String, required: true },
    timestamp: { type: String, required: true },
  },
  { _id: false }
);

const HospitalSettingsSchema = new Schema<HospitalSettingsDoc>(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    hospital_name: { type: String, default: '' },
    hospital_type: { type: String, default: 'hospital' },
    services: { type: [String], default: [] },
    clinic_timings: { type: String, default: '' },
    address: { type: String, default: '' },
    human_callback_number: { type: String, default: '' },
    default_language: { type: String, default: 'English' },
    autocall_enabled: { type: Boolean, default: true },
    autocall_grace_minutes: { type: Number, default: 0, min: 0, max: 180 },
    hospitalAddress: { type: String, default: '' },
    googleReviewLink: { type: String, default: '' },
    whatsappConfirmationEnabled: { type: Boolean, default: true },
    whatsappReminderEnabled: { type: Boolean, default: true },
    whatsappReviewEnabled: { type: Boolean, default: true },
    whatsappDoctorNoticeEnabled: { type: Boolean, default: true },
    reminderHoursBefore: { type: Number, default: 2, min: 1, max: 48 },
    reviewDelayMinutes: { type: Number, default: 60, min: 1, max: 1440 },
    returnCouponEnabled: { type: Boolean, default: false },
    returnCouponPercent: { type: Number, default: 5, min: 1, max: 50 },
    returnCouponValidityDays: { type: Number, default: 90, min: 1, max: 365 },
    emergencyNumber: { type: String, default: '' },
    closedDays: {
      type: [
        new Schema<ClosedDayEntry>(
          {
            date: { type: String, required: true },
            doctorCode: { type: String, default: undefined },
            reason: { type: String, default: undefined },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    hospitalLandmark: { type: String, default: '' },
    hospitalLatitude: { type: Number, default: null },
    hospitalLongitude: { type: Number, default: null },
    googleMapsLink: { type: String, default: '' },
    whatsappLocationEnabled: { type: Boolean, default: true },
    updated_at: { type: String, required: true },
  },
  { collection: 'hospital_settings', versionKey: false }
);

const DoctorSchema = new Schema<DoctorRecord>(
  {
    id: { type: String, required: true, unique: true, index: true },
    code: { type: String, index: true, sparse: true },
    doctor_name: { type: String, required: true },
    specializations_text: { type: String, default: '' },
    specialization_tags: { type: [String], default: [] },
    consultation_days: { type: String, required: true },
    consultation_timings: { type: String, required: true },
    consultation_fee: { type: String, default: null },
    active: { type: Boolean, default: true, index: true },
    created_at: { type: String, required: true },
    updated_at: { type: String, required: true },
  },
  { collection: 'doctors', versionKey: false }
);

const AppointmentSchema = new Schema<BookingRecord>(
  {
    id: { type: String, required: true, unique: true, index: true },
    patient_name: { type: String, required: true },
    age: { type: Number, default: null, min: 1, max: 120 },
    phone: { type: String, required: true, index: true },
    service_or_problem: { type: String, required: true },
    doctor_name: { type: String, default: '' },
    appointment_date: { type: String, required: true, index: true },
    appointment_time: { type: String, required: true },
    status: {
      type: String,
      enum: ['booked', 'completed', 'no_show', 'cancelled', 'rescheduled'],
      default: 'booked',
      index: true,
    },
    source: {
      type: String,
      enum: ['agent_call', 'portal_manual', 'followup_call', 'sip_call'],
      default: 'agent_call',
    },
    no_show_reason: { type: String, default: null },
    followup_status: {
      type: String,
      enum: [
        'none',
        'queued',
        'calling',
        'done',
        'not_answered',
        'auto_triggered',
      ],
      default: 'none',
    },
    reminderSentAt: { type: String, default: null },
    patientConfirmed: { type: Boolean, default: false },
    patientConfirmedAt: { type: String, default: null },
    cancelledVia: {
      type: String,
      enum: ['voice', 'admin', 'whatsapp', null],
      default: null,
    },
    needsReschedule: { type: Boolean, default: false },
    full_transcript: { type: [TranscriptEntrySchema], default: [] },
    created_at: { type: String, required: true },
    updated_at: { type: String, required: true },
  },
  { collection: 'appointments', versionKey: false }
);
AppointmentSchema.index({ appointment_date: 1, status: 1 });
AppointmentSchema.index({
  doctor_name: 1,
  appointment_date: 1,
  appointment_time: 1,
});

const FollowupCallSchema = new Schema<FollowupCallTask>(
  {
    id: { type: String, required: true, unique: true, index: true },
    appointment_id: { type: String, required: true, index: true },
    patient_name: { type: String, required: true },
    patient_phone: { type: String, required: true },
    appointment_date: { type: String, required: true },
    appointment_time: { type: String, required: true },
    service_or_problem: { type: String, required: true },
    doctor_name: { type: String, default: '' },
    trigger: {
      type: String,
      enum: ['manual_click', 'automatic_scheduler'],
      required: true,
    },
    status: {
      type: String,
      enum: ['queued', 'calling', 'done', 'not_answered'],
      default: 'queued',
      index: true,
    },
    no_show_reason: { type: String, default: null },
    created_at: { type: String, required: true },
    completed_at: { type: String, default: null },
  },
  { collection: 'followup_calls', versionKey: false }
);

export interface PortalAuthDoc {
  key: string;
  passcode_hash: string;
  passcode_salt: string;
  created_at: string;
}

const PortalAuthSchema = new Schema<PortalAuthDoc>(
  {
    key: { type: String, required: true, unique: true },
    passcode_hash: { type: String, required: true },
    passcode_salt: { type: String, required: true },
    created_at: { type: String, required: true },
  },
  { collection: 'portal_auth', versionKey: false }
);

const CallLogSchema = new Schema<CallLogRecord>(
  {
    session_id: { type: String, required: true, unique: true, index: true },
    mode: { type: String, enum: ['inbound', 'followup'], required: true },
    call_source: { type: String, default: null },
    model_name: { type: String, default: '' },
    patient_name: { type: String, default: null },
    started_at: { type: String, required: true, index: true },
    ended_at: { type: String, required: true },
    duration_seconds: { type: Number, required: true, min: 0 },
    end_reason: {
      type: String,
      enum: [
        'in_progress',
        'inactivity_timeout',
        'max_duration',
        'closing_clear_goodbye',
        'closing_silence_timeout',
        'caller_ended',
        'transport_closed',
        'connection_lost',
        'server_restart',
        'gemini_closed',
        'error',
      ],
      required: true,
      index: true,
    },
    end_category: { type: String, default: null },
    end_message: { type: String, default: '' },
    transcript_count: { type: Number, default: 0 },
    matched_booking_id: { type: String, default: null },
    full_transcript: { type: [TranscriptEntrySchema], default: [] },
    captured_details: { type: Schema.Types.Mixed, default: null },
    audio_input_tokens: { type: Number, default: null },
    audio_output_tokens: { type: Number, default: null },
    text_input_tokens: { type: Number, default: null },
    text_output_tokens: { type: Number, default: null },
    thinking_tokens: { type: Number, default: null },
    gemini_cost_usd: { type: Number, default: null },
    gemini_cost_inr: { type: Number, default: null },
    recording_objection: { type: Boolean, default: false },
    recording_objection_note: { type: String, default: null },
    emergencyDetected: { type: Boolean, default: false },
    emergencyCategory: { type: String, default: null },
    emergencyPhrase: { type: String, default: null },
  },
  { collection: 'call_logs', versionKey: false }
);

export const HospitalSettingsModel: Model<HospitalSettingsDoc> =
  (mongoose.models.HospitalSettings as Model<HospitalSettingsDoc>) ||
  mongoose.model<HospitalSettingsDoc>(
    'HospitalSettings',
    HospitalSettingsSchema
  );

export const DoctorModel: Model<DoctorRecord> =
  (mongoose.models.Doctor as Model<DoctorRecord>) ||
  mongoose.model<DoctorRecord>('Doctor', DoctorSchema);

export const AppointmentModel: Model<BookingRecord> =
  (mongoose.models.Appointment as Model<BookingRecord>) ||
  mongoose.model<BookingRecord>('Appointment', AppointmentSchema);

export const FollowupCallModel: Model<FollowupCallTask> =
  (mongoose.models.FollowupCall as Model<FollowupCallTask>) ||
  mongoose.model<FollowupCallTask>('FollowupCall', FollowupCallSchema);

export const PortalAuthModel: Model<PortalAuthDoc> =
  (mongoose.models.PortalAuth as Model<PortalAuthDoc>) ||
  mongoose.model<PortalAuthDoc>('PortalAuth', PortalAuthSchema);

export interface CounterDoc {
  key: string;
  seq: number;
}

const CounterSchema = new Schema<CounterDoc>(
  {
    key: { type: String, required: true, unique: true, index: true },
    seq: { type: Number, required: true, default: 0 },
  },
  { collection: 'counters', versionKey: false }
);

export const CallLogModel: Model<CallLogRecord> =
  (mongoose.models.CallLog as Model<CallLogRecord>) ||
  mongoose.model<CallLogRecord>('CallLog', CallLogSchema);

export const CounterModel: Model<CounterDoc> =
  (mongoose.models.Counter as Model<CounterDoc>) ||
  mongoose.model<CounterDoc>('Counter', CounterSchema);

const WhatsAppMessageSchema = new Schema<WhatsAppMessageRecord>(
  {
    id: { type: String, required: true, unique: true, index: true },
    appointmentId: { type: String, default: null, index: true },
    phone: { type: String, required: true, index: true },
    flowType: {
      type: String,
      enum: ['confirmation', 'reminder', 'review', 'coupon', 'doctor_notice', 'location'],
      required: true,
      index: true,
    },
    templateName: { type: String, required: true },
    providerMessageId: { type: String, default: null, index: true, sparse: true },
    status: {
      type: String,
      enum: [
        'pending',
        'sent',
        'delivered',
        'read',
        'failed',
        'cancelled',
        'skipped',
      ],
      default: 'pending',
      index: true,
    },
    scheduledFor: { type: String, default: null, index: true },
    sentAt: { type: String, default: null },
    deliveredAt: { type: String, default: null },
    readAt: { type: String, default: null },
    failedAt: { type: String, default: null },
    error: { type: String, default: null },
    retryCount: { type: Number, default: 0 },
    metadata: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: String, required: true, index: true },
    updatedAt: { type: String, required: true },
  },
  { collection: 'whatsapp_messages', versionKey: false }
);
WhatsAppMessageSchema.index({ status: 1, scheduledFor: 1 });

const WhatsAppOptOutSchema = new Schema<WhatsAppOptOutRecord>(
  {
    phone: { type: String, required: true, unique: true, index: true },
    reason: { type: String, default: null },
    source: {
      type: String,
      enum: ['whatsapp_stop', 'voice_objection', 'admin'],
      default: 'whatsapp_stop',
    },
    optedOutAt: { type: String, required: true },
  },
  { collection: 'whatsapp_opt_outs', versionKey: false }
);

const CouponSchema = new Schema<CouponRecord>(
  {
    code: { type: String, required: true, unique: true, index: true },
    phone: { type: String, required: true, index: true },
    patientName: { type: String, default: null },
    appointmentId: { type: String, required: true, unique: true, index: true },
    percent: { type: Number, required: true, min: 1, max: 50 },
    issuedAt: { type: String, required: true },
    expiresAt: { type: String, required: true },
    redeemedAt: { type: String, default: null },
    redeemedBy: { type: String, default: null },
  },
  { collection: 'coupons', versionKey: false }
);

export const WhatsAppMessageModel: Model<WhatsAppMessageRecord> =
  (mongoose.models.WhatsAppMessage as Model<WhatsAppMessageRecord>) ||
  mongoose.model<WhatsAppMessageRecord>('WhatsAppMessage', WhatsAppMessageSchema);

export const WhatsAppOptOutModel: Model<WhatsAppOptOutRecord> =
  (mongoose.models.WhatsAppOptOut as Model<WhatsAppOptOutRecord>) ||
  mongoose.model<WhatsAppOptOutRecord>('WhatsAppOptOut', WhatsAppOptOutSchema);

export const CouponModel: Model<CouponRecord> =
  (mongoose.models.Coupon as Model<CouponRecord>) ||
  mongoose.model<CouponRecord>('Coupon', CouponSchema);

