import mongoose, { Schema, type Model } from 'mongoose';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
  TranscriptEntry,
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
    updated_at: { type: String, required: true },
  },
  { collection: 'hospital_settings', versionKey: false }
);

const DoctorSchema = new Schema<DoctorRecord>(
  {
    id: { type: String, required: true, unique: true, index: true },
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
      enum: ['agent_call', 'portal_manual', 'followup_call'],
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

const CallTurnUsageSchema = new Schema(
  {
    turn_index: { type: Number, required: true },
    prompt_tokens: { type: Number, required: true },
    completion_tokens: { type: Number, required: true },
    total_tokens: { type: Number, required: true },
    neurons_used: { type: Number, default: null },
    cost_usd: { type: Number, required: true },
    cost_inr: { type: Number, required: true },
    model: { type: String, default: '' },
    latency_ms: { type: Number, default: null },
    timestamp: { type: String, required: true },
  },
  { _id: false }
);

const CallLogSchema = new Schema<CallLogRecord>(
  {
    session_id: { type: String, required: true, unique: true, index: true },
    mode: { type: String, enum: ['inbound', 'followup'], required: true },
    model_name: { type: String, default: '' },
    llm_provider: { type: String, default: 'deepinfra' },
    is_test_provider: { type: Boolean, default: false },
    patient_name: { type: String, default: null },
    started_at: { type: String, required: true, index: true },
    ended_at: { type: String, required: true },
    duration_seconds: { type: Number, required: true, min: 0 },
    end_reason: {
      type: String,
      enum: [
        'inactivity_timeout',
        'max_duration',
        'closing_clear_goodbye',
        'closing_silence_timeout',
        'caller_ended',
        'transport_closed',
        'gemini_closed',
        'error',
      ],
      required: true,
      index: true,
    },
    end_message: { type: String, default: '' },
    transcript_count: { type: Number, default: 0 },
    matched_booking_id: { type: String, default: null },
    input_tokens: { type: Number, default: null },
    output_tokens: { type: Number, default: null },
    neurons_used: { type: Number, default: null },
    brain_cost_usd: { type: Number, default: null },
    brain_cost_inr: { type: Number, default: null },
    stt_cost_inr: { type: Number, default: 0 },
    tts_cost_inr: { type: Number, default: 0 },
    per_turn_usage: { type: [CallTurnUsageSchema], default: [] },
    audio_input_tokens: { type: Number, default: null },
    audio_output_tokens: { type: Number, default: null },
    text_input_tokens: { type: Number, default: null },
    text_output_tokens: { type: Number, default: null },
    thinking_tokens: { type: Number, default: null },
    gemini_cost_inr: { type: Number, default: null },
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

export const CallLogModel: Model<CallLogRecord> =
  (mongoose.models.CallLog as Model<CallLogRecord>) ||
  mongoose.model<CallLogRecord>('CallLog', CallLogSchema);
