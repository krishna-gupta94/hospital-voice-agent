export type BookingStatus =
  | 'booked'
  | 'completed'
  | 'no_show'
  | 'cancelled'
  | 'rescheduled';

export type BookingSource =
  | 'agent_call'
  | 'portal_manual'
  | 'followup_call'
  | 'sip_call';

export type FollowupStatus =
  | 'none'
  | 'queued'
  | 'calling'
  | 'done'
  | 'not_answered'
  | 'auto_triggered';

export type FollowupTrigger = 'manual_click' | 'automatic_scheduler';

export type FollowupTaskStatus = 'queued' | 'calling' | 'done' | 'not_answered';

export interface HospitalSettings {
  hospital_name: string;
  hospital_type: string;
  services: string[];
  clinic_timings: string;
  address: string;
  human_callback_number: string;
  default_language: string;
  autocall_enabled: boolean;
  autocall_grace_minutes: number;
  // WhatsApp notification settings (Prompt 1 of 3 — additive)
  hospitalAddress?: string;
  googleReviewLink?: string;
  whatsappConfirmationEnabled?: boolean;
  whatsappReminderEnabled?: boolean;
  whatsappReviewEnabled?: boolean;
  whatsappDoctorNoticeEnabled?: boolean;
  reminderHoursBefore?: number;
  reviewDelayMinutes?: number;
  returnCouponEnabled?: boolean;
  returnCouponPercent?: number;
  returnCouponValidityDays?: number;
  // Calling safety & closed-day guard settings (Prompt 2 of 3 — additive)
  emergencyNumber?: string;
  closedDays?: ClosedDayEntry[];
  // Location help settings (Prompt 3 of 3 — additive)
  hospitalLandmark?: string;
  hospitalLatitude?: number | null;
  hospitalLongitude?: number | null;
  googleMapsLink?: string;
  whatsappLocationEnabled?: boolean;
  updated_at: string;
}

export interface ClosedDayEntry {
  date: string;
  doctorCode?: string;
  reason?: string;
}

export type EmergencyCategory =
  | 'heart'
  | 'stroke_brain'
  | 'breathing_choking'
  | 'trauma_accident'
  | 'bleeding'
  | 'burns'
  | 'poisoning_bites'
  | 'fits'
  | 'pregnancy'
  | 'other_critical'
  | 'general_emergency';

export interface DoctorRecord {
  id: string;
  code?: string;
  doctor_name: string;
  specializations_text: string;
  specialization_tags: string[];
  consultation_days: string;
  consultation_timings: string;
  consultation_fee: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface TranscriptEntry {
  id: string;
  speaker: 'caller' | 'agent' | 'system';
  text: string;
  timestamp: string;
}

export interface BookingRecord {
  id: string;
  patient_name: string;
  age: number | null;
  phone: string;
  service_or_problem: string;
  doctor_name: string;
  appointment_date: string;
  appointment_time: string;
  status: BookingStatus;
  source: BookingSource;
  no_show_reason: string | null;
  followup_status: FollowupStatus;
  // WhatsApp tracking fields (additive, optional)
  reminderSentAt?: string | null;
  patientConfirmed?: boolean;
  patientConfirmedAt?: string | null;
  cancelledVia?: 'voice' | 'admin' | 'whatsapp' | null;
  needsReschedule?: boolean;
  created_at: string;
  updated_at: string;
  full_transcript: TranscriptEntry[];
}

export type WhatsAppFlowType =
  | 'confirmation'
  | 'reminder'
  | 'review'
  | 'coupon'
  | 'doctor_notice'
  | 'location';

export type WhatsAppMessageStatus =
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export interface WhatsAppMessageRecord {
  id: string;
  appointmentId?: string | null;
  phone: string;
  flowType: WhatsAppFlowType;
  templateName: string;
  providerMessageId?: string | null;
  status: WhatsAppMessageStatus;
  scheduledFor?: string | null;
  sentAt?: string | null;
  deliveredAt?: string | null;
  readAt?: string | null;
  failedAt?: string | null;
  error?: string | null;
  retryCount?: number;
  metadata?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface WhatsAppOptOutRecord {
  phone: string;
  reason?: string | null;
  source: 'whatsapp_stop' | 'voice_objection' | 'admin';
  optedOutAt: string;
}

export type CouponStatus = 'active' | 'redeemed' | 'expired';

export interface CouponRecord {
  code: string;
  phone: string;
  patientName?: string | null;
  appointmentId: string;
  percent: number;
  issuedAt: string;
  expiresAt: string;
  redeemedAt?: string | null;
  redeemedBy?: string | null;
  status?: CouponStatus;
}

export type DoctorNoticeType = 'late' | 'absent';

export interface DoctorNoticePreview {
  doctorId: string;
  doctorName: string;
  date: string;
  noticeType: DoctorNoticeType;
  totalMatchingAppointments: number;
  eligibleRecipientCount: number;
  optedOutSkippedCount: number;
  alreadySentToday: boolean;
  previousNoticeCount: number;
  lastNoticeAt: string | null;
  lastNoticeType: DoctorNoticeType | null;
  recipients: Array<{
    appointmentId: string;
    patientName: string;
    appointmentTime: string;
    optedOut: boolean;
  }>;
}

export interface DemoConfirmedBooking {
  id: string;
  appointment_id: string;
  patient_name: string;
  age: number | null;
  phone: string;
  service_or_problem: string;
  problem: string;
  doctor_name: string;
  appointment_date: string;
  date: string;
  appointment_time: string;
  time: string;
}

export interface FollowupCallTask {
  id: string;
  appointment_id: string;
  patient_name: string;
  patient_phone: string;
  appointment_date: string;
  appointment_time: string;
  service_or_problem: string;
  doctor_name: string;
  trigger: FollowupTrigger;
  status: FollowupTaskStatus;
  no_show_reason: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface DashboardCounts {
  date: string;
  total: number;
  completed: number;
  not_arrived: number;
  rescheduled: number;
  followup_pending: number;
  no_show: number;
  cancelled: number;
}

export type ConversationIntent =
  | 'booking'
  | 'reschedule'
  | 'cancel'
  | 'inquiry'
  | 'followup'
  | 'unknown';

export type CallMode = 'inbound' | 'followup';

export interface CollectedDetails {
  intent: ConversationIntent;
  name: string;
  age: string;
  phone: string;
  service: string;
  doctor_name: string;
  date: string;
  time: string;
  matchedBookingId: string;
  noShowReason: string;
  confirmed: boolean;
}

export interface ActiveCallSnapshot {
  sessionId: string;
  hospitalName: string;
  mode: CallMode;
  followupId: string | null;
  startedAt: string;
  details: CollectedDetails;
  transcript: TranscriptEntry[];
}

export type ConversationState =
  | 'AGENT_SPEAKING'
  | 'WAITING_FOR_CALLER'
  | 'CALLER_SPEAKING'
  | 'CLOSING';

export type CallPhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'speaking'
  | 'error';

export type CallEndReason =
  | 'in_progress'
  | 'inactivity_timeout'
  | 'max_duration'
  | 'closing_clear_goodbye'
  | 'closing_silence_timeout'
  | 'caller_ended'
  | 'transport_closed'
  | 'connection_lost'
  | 'server_restart'
  | 'gemini_closed'
  | 'error';

export interface CallLogRecord {
  session_id: string;
  mode: CallMode;
  call_source?: 'browser' | 'exotel' | 'sip' | string;
  model_name: string;
  patient_name: string | null;
  started_at: string;
  ended_at: string;
  duration_seconds: number;
  end_reason: CallEndReason;
  end_category?: string;
  end_message: string;
  transcript_count: number;
  matched_booking_id: string | null;
  full_transcript?: TranscriptEntry[];
  captured_details?: Partial<CollectedDetails> | null;
  audio_input_tokens: number | null;
  audio_output_tokens: number | null;
  text_input_tokens: number | null;
  text_output_tokens: number | null;
  thinking_tokens?: number | null;
  gemini_cost_usd?: number | null;
  gemini_cost_inr: number | null;
  recording_objection?: boolean;
  recording_objection_note?: string | null;
  emergencyDetected?: boolean;
  emergencyCategory?: EmergencyCategory | string | null;
  emergencyPhrase?: string | null;
}

export interface CallCostSummary {
  today_calls: number;
  today_metered_calls: number;
  today_cost_inr: number;
  month_calls: number;
  month_metered_calls: number;
  month_cost_inr: number;
  avg_cost_per_call_inr: number | null;
  total_calls: number;
  total_metered_calls: number;
  total_cost_inr: number;
}

export type ServerWsEvent =
  | {
      type: 'ready';
      sessionId: string;
      model: string;
      voice: string;
      hospitalName: string;
      mode: CallMode;
      followupId: string | null;
    }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'transcript'; entry: TranscriptEntry }
  | { type: 'transcript_remove'; id: string }
  | { type: 'details'; details: CollectedDetails }
  | { type: 'interrupted' }
  | { type: 'agent_turn_complete' }
  | {
      type: 'booking_updated';
      action: 'created' | 'updated' | 'cancelled' | 'no_show_reason_saved';
      booking?: BookingRecord;
    }
  | { type: 'busy' }
  | { type: 'booking_confirmed'; booking: DemoConfirmedBooking }
  | { type: 'demo_ended'; reason: 'time_limit' }
  | {
      type: 'auto_hangup';
      reason:
        | 'closing_clear_goodbye'
        | 'closing_silence_timeout'
        | 'inactivity_timeout'
        | 'max_duration'
        | 'gemini_closed'
        | 'error';
      message: string;
    }
  | { type: 'error'; message: string }
  | { type: 'closed'; reason: string };

export type PortalWsEvent =
  | {
      type: 'portal_init';
      settings: HospitalSettings;
      appointments: BookingRecord[];
      doctors: DoctorRecord[];
      followups: FollowupCallTask[];
      callLogs: CallLogRecord[];
      costSummary: CallCostSummary;
      activeCalls: ActiveCallSnapshot[];
      lastDoctorSyncAt: string;
    }
  | { type: 'booking_created'; booking: BookingRecord }
  | { type: 'appointments_changed'; appointments: BookingRecord[] }
  | { type: 'doctors_changed'; doctors: DoctorRecord[]; syncedAt: string }
  | { type: 'followups_changed'; followups: FollowupCallTask[] }
  | {
      type: 'call_logs_changed';
      callLogs: CallLogRecord[];
      costSummary: CallCostSummary;
    }
  | { type: 'settings_changed'; settings: HospitalSettings }
  | { type: 'call_started'; call: ActiveCallSnapshot }
  | { type: 'call_details_update'; call: ActiveCallSnapshot }
  | { type: 'call_updated'; call: ActiveCallSnapshot }
  | { type: 'call_ended'; sessionId: string }
  | { type: 'sync_error'; message: string; bookingId?: string };

export type ClientWsEvent =
  | { type: 'audio'; data: string }
  | { type: 'user_speech'; active: boolean }
  | { type: 'playback_state'; playing: boolean }
  | { type: 'end_call' };

export const INITIAL_COLLECTED_DETAILS: CollectedDetails = {
  intent: 'unknown',
  name: '',
  age: '',
  phone: '',
  service: '',
  doctor_name: '',
  date: '',
  time: '',
  matchedBookingId: '',
  noShowReason: '',
  confirmed: false,
};
