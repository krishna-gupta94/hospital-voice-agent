import mongoose, { Schema, type Connection } from 'mongoose';
import type {
  BookingRecord,
  CallLogRecord,
  DoctorRecord,
  FollowupCallTask,
  TranscriptEntry,
} from '../../shared/types.ts';
import { CachedClinicDataStore } from './clinicCache.ts';
import {
  MongoClinicRepository,
  type ClinicMongoModels,
} from './clinicRepository.ts';
import type { CounterDoc, HospitalSettingsDoc } from './models.ts';
import { RealtimeSyncHub } from '../realtime/syncHub.ts';

export const DEFAULT_DEMO_DB_NAME = 'dociscan_demo';
export const DEMO_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEMO_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

export interface DemoCleanupResult {
  deletedAppointments: number;
  deletedCallLogs: number;
  deletedFollowups: number;
}

export interface DemoSeedResult {
  seededSettings: boolean;
  seededDoctors: number;
}

function sanitizeUriForLogs(uri: string): string {
  return String(uri || '').replace(/\/\/([^:@/]+):([^@/]+)@/, '//$1:***@');
}

/**
 * Extracts the MongoDB database name configured in a connection URI (if any).
 */
export function extractMongoDbName(uri: string): string {
  const clean = String(uri || '').trim();
  if (!clean) return '';
  const match = clean.match(/^mongodb(?:\+srv)?:\/\/[^/]+(?:\/([^?]*))?/i);
  if (!match || !match[1]) return '';
  return decodeURIComponent(match[1].replace(/^\/+/, '').trim());
}

/**
 * Rewrites ONLY the database name portion of a MongoDB / Atlas connection string
 * so demo sessions connect to the same cluster but strictly to `demoDbName`
 * (e.g. `dociscan_demo`), never touching the production database.
 */
export function buildDemoMongoUri(
  prodUri: string,
  demoDbName: string = DEFAULT_DEMO_DB_NAME
): string {
  const cleanProd = String(prodUri || '').trim();
  const cleanDb = String(demoDbName || DEFAULT_DEMO_DB_NAME)
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!cleanProd) {
    throw new Error('MONGODB_URI is empty — cannot derive demo database URI.');
  }
  if (!cleanDb) {
    throw new Error('DEMO_DB_NAME cannot be empty.');
  }

  const qIdx = cleanProd.indexOf('?');
  const basePart = qIdx >= 0 ? cleanProd.slice(0, qIdx) : cleanProd;
  const queryPart = qIdx >= 0 ? cleanProd.slice(qIdx) : '';

  const schemeEnd = basePart.indexOf('://');
  if (schemeEnd < 0) {
    throw new Error('Invalid MongoDB URI format for demo connection.');
  }
  const slashAfterHost = basePart.indexOf('/', schemeEnd + 3);
  const hostRoot = slashAfterHost >= 0 ? basePart.slice(0, slashAfterHost) : basePart;
  return `${hostRoot}/${encodeURIComponent(cleanDb)}${queryPart}`;
}

/**
 * Creates completely isolated Mongoose models bound ONLY to `demoConnection`
 * (never touching the global Mongoose connection or production `models.ts`).
 */
export function createDemoModels(demoConnection: Connection): ClinicMongoModels {
  const transcriptSchema = new Schema<TranscriptEntry>(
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

  const settingsSchema = new Schema<HospitalSettingsDoc>(
    {
      key: { type: String, required: true, unique: true, default: 'default' },
      hospital_name: { type: String, default: '' },
      hospital_type: { type: String, default: 'hospital' },
      services: { type: [String], default: [] },
      clinic_timings: { type: String, default: '' },
      address: { type: String, default: '' },
      human_callback_number: { type: String, default: '' },
      default_language: { type: String, default: 'Hindi' },
      autocall_enabled: { type: Boolean, default: false },
      autocall_grace_minutes: { type: Number, default: 0, min: 0, max: 180 },
      updated_at: { type: String, required: true },
    },
    { collection: 'hospital_settings', versionKey: false }
  );

  const doctorSchema = new Schema<DoctorRecord>(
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

  const appointmentSchema = new Schema<BookingRecord>(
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
      full_transcript: { type: [transcriptSchema], default: [] },
      created_at: { type: String, required: true, index: true },
      updated_at: { type: String, required: true },
    },
    { collection: 'appointments', versionKey: false }
  );
  appointmentSchema.index({ appointment_date: 1, status: 1 });
  appointmentSchema.index({
    doctor_name: 1,
    appointment_date: 1,
    appointment_time: 1,
  });

  const followupSchema = new Schema<FollowupCallTask>(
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

  const callLogSchema = new Schema<CallLogRecord>(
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
      full_transcript: { type: [transcriptSchema], default: [] },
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
    },
    { collection: 'call_logs', versionKey: false }
  );

  const counterSchema = new Schema<CounterDoc>(
    {
      key: { type: String, required: true, unique: true, index: true },
      seq: { type: Number, required: true, default: 0 },
    },
    { collection: 'counters', versionKey: false }
  );

  return {
    HospitalSettingsModel:
      demoConnection.models.HospitalSettings ||
      demoConnection.model<HospitalSettingsDoc>(
        'HospitalSettings',
        settingsSchema
      ),
    DoctorModel:
      demoConnection.models.Doctor ||
      demoConnection.model<DoctorRecord>('Doctor', doctorSchema),
    AppointmentModel:
      demoConnection.models.Appointment ||
      demoConnection.model<BookingRecord>('Appointment', appointmentSchema),
    FollowupCallModel:
      demoConnection.models.FollowupCall ||
      demoConnection.model<FollowupCallTask>('FollowupCall', followupSchema),
    CallLogModel:
      demoConnection.models.CallLog ||
      demoConnection.model<CallLogRecord>('CallLog', callLogSchema),
    CounterModel:
      demoConnection.models.Counter ||
      demoConnection.model<CounterDoc>('Counter', counterSchema),
  };
}

export function buildDemoSeedDoctors(nowIso: string): DoctorRecord[] {
  return [
    {
      id: 'DEMO-DOC-01',
      code: '01',
      doctor_name: 'Dr. Meera Deshmukh',
      specializations_text:
        'General Physician — fever, cold, cough, general problems, बुखार, जुकाम, खांसी, सामान्य समस्या',
      specialization_tags: [
        'general',
        'physician',
        'fever',
        'cold',
        'cough',
        'general problems',
        'weakness',
        'बुखार',
        'जुकाम',
        'खांसी',
        'कमजोरी',
        'सामान्य समस्या',
      ],
      consultation_days: 'Mon-Sun',
      consultation_timings: '10:00 AM - 8:00 PM',
      consultation_fee: '₹500',
      active: true,
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: 'DEMO-DOC-02',
      code: '02',
      doctor_name: 'Dr. Rohan Kulkarni',
      specializations_text:
        'Gastroenterology — पेट दर्द, stomach pain, gastric, acidity, digestion, गैस, उल्टी',
      specialization_tags: [
        'gastroenterology',
        'gastro',
        'stomach',
        'stomach pain',
        'pet',
        'pet dard',
        'gastric',
        'acidity',
        'digestion',
        'पेट दर्द',
        'पेट',
        'गैस',
        'एसिडिटी',
        'उल्टी',
      ],
      consultation_days: 'Mon-Sun',
      consultation_timings: '10:00 AM - 8:00 PM',
      consultation_fee: '₹700',
      active: true,
      created_at: nowIso,
      updated_at: nowIso,
    },
    {
      id: 'DEMO-DOC-03',
      code: '03',
      doctor_name: 'Dr. Priya Sharma',
      specializations_text:
        'Dentist — दांत दर्द, tooth pain, dental checkup, cavity, gums, दांत, मसूड़े',
      specialization_tags: [
        'dentist',
        'dental',
        'tooth',
        'teeth',
        'tooth pain',
        'daant',
        'daant dard',
        'cavity',
        'gums',
        'दांत दर्द',
        'दांत',
        'दंत',
        'मसूड़े',
      ],
      consultation_days: 'Mon-Sun',
      consultation_timings: '10:00 AM - 8:00 PM',
      consultation_fee: '₹600',
      active: true,
      created_at: nowIso,
      updated_at: nowIso,
    },
  ];
}

/**
 * Idempotently seeds `dociscan_demo` with Dociscan Demo Hospital settings and
 * permanent 01/02/03 doctors (create-only when missing — never overwrites).
 */
export async function seedDemoDatabase(
  models: ClinicMongoModels,
  now: Date = new Date()
): Promise<DemoSeedResult> {
  const nowIso = now.toISOString();
  let seededSettings = false;
  let seededDoctors = 0;

  const existingSettings = await models.HospitalSettingsModel.findOne({
    key: 'default',
  })
    .lean()
    .exec();

  if (!existingSettings) {
    await models.HospitalSettingsModel.create({
      key: 'default',
      hospital_name: 'Dociscan Demo Hospital',
      hospital_type: 'hospital',
      services: ['General Physician', 'Gastroenterology', 'Dentist'],
      clinic_timings: '10:00 AM - 8:00 PM (All Days)',
      address: 'Demo Virtual Reception Desk',
      human_callback_number: '',
      default_language: 'Hindi',
      autocall_enabled: false,
      autocall_grace_minutes: 0,
      updated_at: nowIso,
    });
    seededSettings = true;
  }

  const existingDoctors = await models.DoctorModel.find({}).lean().exec();
  const seedDocs = buildDemoSeedDoctors(nowIso);

  for (const candidate of seedDocs) {
    const alreadyExists = existingDoctors.some(
      (d) =>
        d.id === candidate.id ||
        d.code === candidate.code ||
        d.doctor_name.trim().toLowerCase() ===
          candidate.doctor_name.trim().toLowerCase()
    );
    if (!alreadyExists) {
      await models.DoctorModel.create(candidate);
      seededDoctors += 1;
    }
  }

  await models.CounterModel.updateOne(
    { key: 'doctor_code' },
    { $max: { seq: 3 } },
    { upsert: true }
  ).exec();

  return { seededSettings, seededDoctors };
}

/**
 * Removes demo bookings, transcripts, and call logs older than `ttlMs` (default 24h)
 * strictly from the demo database models. Doctors, settings, and counters are kept.
 */
export async function cleanupExpiredDemoData(
  models: ClinicMongoModels,
  now: Date = new Date(),
  ttlMs: number = DEMO_RETENTION_MS
): Promise<DemoCleanupResult> {
  const cutoffIso = new Date(now.getTime() - ttlMs).toISOString();

  const [apptRes, callLogRes, followupRes] = await Promise.all([
    models.AppointmentModel.deleteMany({
      created_at: { $lt: cutoffIso },
    }).exec(),
    models.CallLogModel.deleteMany({
      started_at: { $lt: cutoffIso },
    }).exec(),
    models.FollowupCallModel.deleteMany({
      created_at: { $lt: cutoffIso },
    }).exec(),
  ]);

  return {
    deletedAppointments: apptRes.deletedCount ?? 0,
    deletedCallLogs: callLogRes.deletedCount ?? 0,
    deletedFollowups: followupRes.deletedCount ?? 0,
  };
}

export class DemoDatabaseManager {
  private readonly prodUri: string;
  private readonly demoDbName: string;
  private connection: Connection | null = null;
  private models: ClinicMongoModels | null = null;
  private repo: MongoClinicRepository | null = null;
  private store: CachedClinicDataStore | null = null;
  private readonly syncHub = new RealtimeSyncHub();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private lastError: string | null = null;

  constructor(prodUri: string, demoDbName: string = DEFAULT_DEMO_DB_NAME) {
    this.prodUri = String(prodUri || '').trim();
    this.demoDbName = String(demoDbName || DEFAULT_DEMO_DB_NAME).trim() || DEFAULT_DEMO_DB_NAME;
  }

  getDemoDbName(): string {
    return this.demoDbName;
  }

  isConnected(): boolean {
    return Boolean(this.connection && this.connection.readyState === 1 && this.store);
  }

  getLastError(): string | null {
    return this.isConnected() ? null : this.lastError;
  }

  getStore(): CachedClinicDataStore | null {
    return this.isConnected() ? this.store : null;
  }

  getModels(): ClinicMongoModels | null {
    return this.isConnected() ? this.models : null;
  }

  getSyncHub(): RealtimeSyncHub {
    return this.syncHub;
  }

  async connectAndSeed(): Promise<{ connected: boolean; error: string | null }> {
    if (!this.prodUri) {
      this.lastError = 'MONGODB_URI is not configured for the demo database.';
      return { connected: false, error: this.lastError };
    }

    const prodDbName = extractMongoDbName(this.prodUri);
    if (prodDbName && prodDbName === this.demoDbName) {
      this.lastError =
        `Refusing demo DB startup: DEMO_DB_NAME ("${this.demoDbName}") matches production database name.`;
      console.error(`[DemoDB] ${this.lastError}`);
      return { connected: false, error: this.lastError };
    }

    try {
      const demoUri = buildDemoMongoUri(this.prodUri, this.demoDbName);
      if (this.connection && this.connection.readyState === 1 && this.store) {
        return { connected: true, error: null };
      }

      const conn = mongoose.createConnection(demoUri, {
        dbName: this.demoDbName,
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000,
      });

      await conn.asPromise();
      this.connection = conn;

      conn.on('disconnected', () => {
        this.lastError = 'Demo MongoDB connection was lost.';
        console.error(`[DemoDB] ${this.lastError}`);
      });
      conn.on('error', (err) => {
        this.lastError =
          err instanceof Error ? err.message : 'Demo MongoDB connection error.';
        console.error('[DemoDB] Error:', this.lastError);
      });

      const models = createDemoModels(conn);
      const repo = new MongoClinicRepository(models);
      const store = new CachedClinicDataStore(repo);

      this.models = models;
      this.repo = repo;
      this.store = store;

      const recovered = await repo.markInterruptedCallLogsAsServerRestart();
      if (recovered > 0) {
        console.info(
          `[DemoDB] Recovered ${recovered} orphaned demo call log(s) as server_restart`
        );
      }

      const seedResult = await seedDemoDatabase(models);
      const cleanupResult = await cleanupExpiredDemoData(models);
      await store.prefetch(true);

      this.lastError = null;
      console.info(
        `[DemoDB] Connected to isolated database "${this.demoDbName}" (${sanitizeUriForLogs(demoUri)}) | seeded_settings=${seedResult.seededSettings} | seeded_doctors=${seedResult.seededDoctors} | cleaned_old_bookings=${cleanupResult.deletedAppointments} | cleaned_old_logs=${cleanupResult.deletedCallLogs}`
      );
      return { connected: true, error: null };
    } catch (err) {
      this.lastError =
        err instanceof Error
          ? `Demo database connection failed: ${err.message}`
          : 'Demo database is unreachable.';
      console.error(`[DemoDB] ${this.lastError}`);
      return { connected: false, error: this.lastError };
    }
  }

  startCleanupSchedule(intervalMs: number = DEMO_CLEANUP_INTERVAL_MS): void {
    this.stopCleanupSchedule();
    this.cleanupTimer = setInterval(() => {
      if (!this.models || !this.isConnected()) return;
      void cleanupExpiredDemoData(this.models)
        .then((res) => {
          if (
            res.deletedAppointments > 0 ||
            res.deletedCallLogs > 0 ||
            res.deletedFollowups > 0
          ) {
            console.info(
              `[DemoDB] 24h cleanup removed appointments=${res.deletedAppointments}, callLogs=${res.deletedCallLogs}, followups=${res.deletedFollowups}`
            );
            void this.store?.prefetch(true);
          }
        })
        .catch((err) => {
          console.error('[DemoDB] Scheduled 24h cleanup failed:', err);
        });
    }, intervalMs);
    this.cleanupTimer.unref?.();
  }

  stopCleanupSchedule(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  async close(): Promise<void> {
    this.stopCleanupSchedule();
    try {
      await this.store?.waitForPendingWrites();
    } catch {
      // Ignore pending write flush failures on shutdown
    }
    if (this.connection) {
      try {
        await this.connection.close();
      } catch {
        // Ignore close errors
      }
      this.connection = null;
      this.models = null;
      this.repo = null;
      this.store = null;
    }
  }
}
