import { Behavior, Type, type FunctionDeclaration } from '@google/genai';
import type {
  BookingRecord,
  BookingSource,
  CallMode,
  CollectedDetails,
  ConversationIntent,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types.ts';
import type { ClinicDataStore } from '../db/clinicRepository.ts';
import { CachedClinicDataStore } from '../db/clinicCache.ts';
import type { BookingSyncHook } from '../integrations/sync/syncHook.ts';
import { getSpokenHospitalName } from './systemPrompt.ts';
import {
  formatReadableCalendarDate,
  formatReadableCalendarDateWithWeekday,
  isFullName,
  isValidFutureIsoDate,
  isValidPhone,
  mergeCollectedDetails,
  normalizePhoneDigits,
  parseAge,
} from './detailExtractor.ts';
import {
  buildConfirmationSummary,
  buildSpokenConfirmationSummary,
  cleanPersonName,
  extractCleanServiceText,
  formatSpokenAppointmentNumber,
  isServiceContaminatedWithPersonalData,
  resolveDateFromSpeech,
} from './collectedState.ts';

export interface ExistingBookingSummaryForSpeech {
  id?: string | null;
  doctor_name?: string | null;
  appointment_date?: string | null;
  appointment_time?: string | null;
}

/**
 * Builds a clear spoken double-booking explanation reading existing doctor, date,
 * and time (plus optional ID) and explicitly offering reschedule, cancel, or keep.
 */
export function buildDoubleBookingMessage(
  existing: ExistingBookingSummaryForSpeech | null | undefined,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const idPart = existing?.id ? ` (ID ${existing.id})` : '';
  const doctorPart = existing?.doctor_name?.trim() || '';
  const datePart = existing?.appointment_date?.trim()
    ? formatReadableCalendarDate(existing.appointment_date.trim())
    : '';
  const timePart = existing?.appointment_time?.trim()
    ? language === 'english'
      ? formatSpokenTimeEnglish(existing.appointment_time.trim())
      : formatSpokenTimeHindi(existing.appointment_time.trim())
    : '';

  if (language === 'english') {
    const details = [
      doctorPart ? `with ${doctorPart}` : '',
      datePart ? `on ${datePart}` : '',
      timePart ? `at ${timePart}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return details
      ? `An appointment already exists for this phone number ${details}${idPart}. Would you like to reschedule it, cancel it, or keep it as is?`
      : `An appointment already exists for this phone number${idPart}. Would you like to reschedule it, cancel it, or keep it as is?`;
  }

  const details = [
    doctorPart ? `${doctorPart} के साथ` : '',
    datePart ? `${datePart} को` : '',
    timePart ? timePart : '',
  ]
    .filter(Boolean)
    .join(', ');
  return details
    ? `इस मोबाइल नंबर से पहले से एक अपॉइंटमेंट बुक है: ${details}${idPart}। क्या आप इसे बदलना (रीशेड्यूल) चाहते हैं, रद्द करना चाहते हैं, या यही रखना चाहते हैं?`
    : `इस मोबाइल नंबर से पहले से एक अपॉइंटमेंट बुक है${idPart}। क्या आप इसे बदलना (रीशेड्यूल) चाहते हैं, रद्द करना चाहते हैं, या यही रखना चाहते हैं?`;
}
import {
  findNearestAlternativeDoctors,
  matchActiveDoctorsByProblems,
} from '../storage/doctorMatcher.ts';
import { isActiveBookingStatus } from '../storage/appointmentMatcher.ts';
import { normalizeDateKey, normalizeSlotTimeKey } from '../storage/slotUtils.ts';
import {
  formatSpokenTimeEnglish,
  formatSpokenTimeHindi,
  isNightTimeForOpd,
  parseHindiTime,
} from './hindiTimeParser.ts';
import {
  buildClosedDaySpokenMessage,
  findNextOpenDate,
  isDateClosed,
  resolveDoctorCodeFromDirectory,
} from '../../shared/closedDayGuard.ts';

export function buildAgentFunctionDeclarations(
  settings: HospitalSettings,
  mode: CallMode = 'inbound',
  options?: { nonBlocking?: boolean }
): FunctionDeclaration[] {
  const hospitalName = getSpokenHospitalName(settings);
  const allDeclarations: Array<
    FunctionDeclaration & { _modes?: CallMode[] }
  > = [
    {
      name: 'get_hospital_info',
      description: `${hospitalName} services, timings, address, callback.`,
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
    },
    {
      name: 'get_doctors_for_problem',
      description: 'Match active doctors for symptom/specialty + booked slots.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          problem_or_specialization: {
            type: Type.STRING,
            description: 'Symptom/concern/specialty.',
          },
        },
        required: ['problem_or_specialization'],
      },
    },
    {
      name: 'get_doctor_schedule',
      description: 'Doctor days, timings, fee, booked slots (blank=all).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          doctor_name: {
            type: Type.STRING,
            description: 'Optional doctor name.',
          },
        },
      },
    },
    {
      name: 'save_booking',
      _modes: ['inbound'],
      description:
        'Save a BRAND NEW appointment after summary + explicit yes. NEVER use for rescheduling an existing appointment (use update_booking instead).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Full name.' },
          age: { type: Type.NUMBER, description: 'Age.' },
          phone: { type: Type.STRING, description: '10+ digit phone.' },
          service: { type: Type.STRING, description: 'Problem/service.' },
          doctor_name: { type: Type.STRING, description: 'Doctor name.' },
          date: { type: Type.STRING, description: 'YYYY-MM-DD.' },
          time: { type: Type.STRING, description: 'e.g. 11:30 AM.' },
        },
        required: ['name', 'age', 'phone', 'service', 'date', 'time'],
      },
    },
    {
      name: 'find_booking',
      description:
        'List ALL existing and active appointments for a patient by phone, name, or booking_id. Always call this when the caller asks about their appointments or wants to check, reschedule, or cancel.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          phone: { type: Type.STRING, description: 'Registered phone number.' },
          name: { type: Type.STRING, description: 'Patient name (Hindi or English).' },
          booking_id: { type: Type.STRING, description: 'Optional appointment ID (e.g. APT-...).' },
        },
      },
    },
    {
      name: 'update_booking',
      description:
        'Reschedule an EXISTING appointment (change its date, time, or doctor) by booking id after find_booking + caller confirmation. NEVER call save_booking to reschedule.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Exact existing Booking ID from find_booking.' },
          new_date: { type: Type.STRING, description: 'New date YYYY-MM-DD.' },
          new_time: { type: Type.STRING, description: 'New time e.g. 11:30 AM.' },
          doctor_name: { type: Type.STRING, description: 'Optional doctor name.' },
        },
        required: ['id', 'new_date', 'new_time'],
      },
    },
    {
      name: 'cancel_booking',
      description:
        'Cancel an EXISTING appointment by booking id after find_booking + clear caller confirmation.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Exact existing Booking ID from find_booking.' },
        },
        required: ['id'],
      },
    },
    {
      name: 'save_no_show_reason',
      _modes: ['followup'],
      description: 'Save missed-appointment reason.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          appointment_id: { type: Type.STRING, description: 'Booking ID.' },
          reason: { type: Type.STRING, description: 'Short reason.' },
        },
        required: ['appointment_id', 'reason'],
      },
    },
  ];

  const declarations: FunctionDeclaration[] = allDeclarations
    .filter((d) => !d._modes || d._modes.includes(mode))
    .map(({ _modes: _ignored, ...decl }) => decl);

  if (options?.nonBlocking) {
    return declarations.map((decl) => ({
      ...decl,
      behavior: Behavior.NON_BLOCKING,
    }));
  }

  return declarations;
}

export interface ToolExecutionContext {
  settings: HospitalSettings;
  repo: ClinicDataStore;
  syncHook: BookingSyncHook;
  mode?: CallMode;
  bookingSource?: BookingSource;
  followupId?: string | null;
  followupAppointmentId?: string | null;
  /**
   * When true (default for `mode === 'inbound'`), `save_booking` hard-validates
   * that all 6 required fields were captured in THIS call's `collectedState` and
   * match digit-for-digit / field-for-field before writing to storage.
   */
  requireCapturedInCall?: boolean;
  /** Returns true when caller changed date/time after confirming and must re-confirm before saving. */
  isReconfirmationRequired?: () => boolean;
  /** True when a prior cancel/reschedule already completed earlier in this same call. */
  hasCompletedCancelOrReschedule?: boolean;
  /** True when live WhatsApp confirmation is configured, enabled in settings, and caller has not opted out. */
  whatsappConfirmationEnabled?: boolean;
  /** Optional clock override for deterministic date wording in tests. */
  now?: Date;
  getTranscript: () => TranscriptEntry[];
  getDetails: () => CollectedDetails;
  setDetails: (next: CollectedDetails) => void;
}

export interface ToolExecutionResult {
  response: Record<string, unknown>;
  summary: string;
  booking?: BookingRecord;
  /** All matching bookings returned by `find_booking` so outbound readback guards allow listing them. */
  foundBookings?: BookingRecord[];
  action?: 'created' | 'updated' | 'cancelled' | 'no_show_reason_saved';
  bookingsChanged: boolean;
  followupsChanged?: boolean;
  cached?: boolean;
}

function normalizeIntent(raw: unknown): ConversationIntent | undefined {
  const val = String(raw || '').toLowerCase().trim();
  if (val === 'new' || val === 'booking') return 'booking';
  if (
    val === 'reschedule' ||
    val === 'cancel' ||
    val === 'inquiry' ||
    val === 'followup' ||
    val === 'unknown'
  ) {
    return val;
  }
  return undefined;
}

export async function executeAgentTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionResult> {
  const cachedRepo =
    ctx.repo instanceof CachedClinicDataStore ? ctx.repo : null;
  const cachedWarm = cachedRepo ? cachedRepo.isWarm() : false;
  const hospitalName = getSpokenHospitalName(ctx.settings);
  const callbackHint = ctx.settings.human_callback_number.trim()
    ? ` (${ctx.settings.human_callback_number.trim()})`
    : '';

  switch (toolName) {
    case 'get_hospital_info': {
      const liveSettings = await ctx.repo.getSettings();
      const name = getSpokenHospitalName(liveSettings);
      return {
        response: {
          ok: true,
          hospital_name: name,
          hospital_type: liveSettings.hospital_type || 'hospital',
          services: liveSettings.services,
          clinic_timings: liveSettings.clinic_timings.trim() || 'Offer callback',
          address:
            (liveSettings.hospitalAddress || liveSettings.address || '').trim() ||
            'Offer callback',
          landmark: (liveSettings.hospitalLandmark || '').trim() || null,
          google_maps_link: (liveSettings.googleMapsLink || '').trim() || null,
          whatsapp_location_available: Boolean(
            liveSettings.whatsappLocationEnabled !== false &&
              typeof liveSettings.hospitalLatitude === 'number' &&
              typeof liveSettings.hospitalLongitude === 'number'
          ),
          human_callback_number:
            liveSettings.human_callback_number.trim() || null,
          emergency_number: (liveSettings.emergencyNumber || '').trim() || null,
          closed_days: liveSettings.closedDays || [],
        },
        summary: `Fetched hospital info for ${name}`,
        bookingsChanged: false,
        cached: cachedWarm,
      };
    }

    case 'update_collected_details': {
      const updated = mergeCollectedDetails(ctx.getDetails(), {
        intent: normalizeIntent(args.intent),
        name: typeof args.name === 'string' ? args.name : undefined,
        age:
          args.age !== undefined && args.age !== null
            ? String(args.age)
            : undefined,
        phone: typeof args.phone === 'string' ? args.phone : undefined,
        service: typeof args.service === 'string' ? args.service : undefined,
        doctor_name:
          typeof args.doctor_name === 'string' ? args.doctor_name : undefined,
        date: typeof args.date === 'string' ? args.date : undefined,
        time: typeof args.time === 'string' ? args.time : undefined,
        noShowReason:
          typeof args.no_show_reason === 'string'
            ? args.no_show_reason
            : undefined,
        confirmed:
          typeof args.confirmed === 'boolean' ? args.confirmed : undefined,
      });

      ctx.setDetails(updated);

      const missingFields: string[] = [];
      if (!updated.name) missingFields.push('full name');
      if (!updated.age) missingFields.push('age');
      if (!updated.phone) missingFields.push('phone number');
      if (!updated.service) missingFields.push('service or health concern');
      if (!updated.date) missingFields.push('preferred date');
      if (!updated.time) missingFields.push('preferred time');

      return {
        response: {
          ok: true,
          collected_details: updated,
          next_missing_field: missingFields[0] ?? 'full summary confirmation',
        },
        summary: 'Updated live collected patient details',
        bookingsChanged: false,
        cached: true,
      };
    }

    case 'get_doctors_for_problem': {
      const rawProblem = String(
        args.problem_or_specialization ?? args.problem ?? ''
      ).trim();
      const callerName = ctx.getDetails().name;
      const cleanedProblem = extractCleanServiceText(rawProblem, {
        patientName: callerName,
        currentField: 'service',
      });
      const problem =
        cleanedProblem ||
        (isServiceContaminatedWithPersonalData(rawProblem, callerName)
          ? ''
          : rawProblem);

      if (!problem) {
        return {
          response: {
            ok: false,
            error:
              'Please specify only the health problem or symptom (never patient name or phone number) to match against active doctors.',
          },
          summary: 'Doctor lookup required a clean problem or specialization',
          bookingsChanged: false,
          cached: cachedWarm,
        };
      }

      const activeDoctors = await ctx.repo.listDoctors({ activeOnly: true });
      const {
        doctors: matches,
        problemGroups,
        unmatchedProblems,
      } = matchActiveDoctorsByProblems(activeDoctors, problem);

      if (matches.length === 0) {
        const alternatives = findNearestAlternativeDoctors(activeDoctors, problem);
        if (alternatives.length > 0) {
          const altSummary = alternatives
            .map(
              (d) =>
                `${d.doctor_name} (${d.specializations_text || d.specialization_tags.join(', ') || 'General'})`
            )
            .join(', ');
          const altDoctorsPayload = alternatives.map((d) => ({
            doctor_name: d.doctor_name,
            specializations: d.specializations_text,
            consultation_days: d.consultation_days,
            consultation_timings: d.consultation_timings,
            consultation_fee:
              d.consultation_fee !== null
                ? `₹${d.consultation_fee}`
                : 'Not listed',
          }));
          return {
            response: {
              ok: true,
              exact_match: false,
              matched_count: 0,
              alternative_count: alternatives.length,
              suggested_doctor: alternatives[0].doctor_name,
              doctors: [],
              suggested_alternatives: altDoctorsPayload,
              problem_groups: [],
              unmatched_problems: unmatchedProblems,
              instruction: `No exact specialist is listed for "${problem}", BUT active clinic doctor(s) are available: ${altSummary}. FIRST politely tell the caller that we do not have an exact specialist for "${problem}", suggest the nearest available doctor by exact name and specialty from suggested_alternatives (never invent doctors or praise), and ask clearly if they would like to book an appointment with them. Do NOT offer a hospital callback yet — offer a callback from ${hospitalName}${callbackHint} ONLY if the caller declines the suggested doctor.`,
            },
            summary: `Doctor directory lookup for "${problem}": no exact match, suggesting nearest alternative (${altSummary})`,
            bookingsChanged: false,
            cached: cachedWarm,
          };
        }

        return {
          response: {
            ok: true,
            exact_match: false,
            matched_count: 0,
            alternative_count: 0,
            suggested_doctor: null,
            doctors: [],
            suggested_alternatives: [],
            problem_groups: [],
            unmatched_problems: unmatchedProblems,
            instruction: `No active doctors are available in the directory right now for "${problem}". Offer a callback from ${hospitalName}${callbackHint}.`,
          },
          summary: `Doctor directory lookup for "${problem}": 0 active doctors`,
          bookingsChanged: false,
          cached: cachedWarm,
        };
      }

      // NEVER auto-set/lock `doctor_name` here — the caller MUST say yes or choose first!
      const bookedSlots = cachedRepo
        ? matches.flatMap((d) =>
            cachedRepo.getBookedSlotsTodayAndTomorrow(d.doctor_name)
          )
        : [];

      const unmatchedNote =
        unmatchedProblems.length > 0
          ? ` Also clearly address the second problem (${unmatchedProblems.join(', ')}) by telling the caller no specialist is listed for it right now and offering a reception callback${callbackHint} — never ignore or drop it.`
          : '';

      let instruction: string;
      if (problemGroups.length > 1) {
        const summaryLines = problemGroups
          .map(
            (g) =>
              `${g.problem}: ${g.doctors.map((d) => d.doctor_name).join(' & ')}`
          )
          .join('; ');
        instruction = `Name ALL matched doctors using ONLY database facts (${summaryLines}) — no invented praise ("best hain"). Address BOTH problems clearly, ask which problem/doctor to book first, and WAIT for the caller's explicit yes/choice before asking for date/time.${unmatchedNote}`;
      } else if (matches.length > 1) {
        const names = matches.map((d) => d.doctor_name).join(' & ');
        instruction = `Name ALL ${matches.length} matched doctors using ONLY database facts (${names}) — no invented praise ("best hain"). Let the caller choose and WAIT for their explicit choice before asking for date/time.${unmatchedNote}`;
      } else {
        instruction = `Suggest ${matches[0].doctor_name} using ONLY database facts (name, days & timings — NEVER say "best hain" or invent praise). Ask if they would like to book with ${matches[0].doctor_name} and WAIT for their explicit yes before asking for date/time.${unmatchedNote}`;
      }

      return {
        response: {
          ok: true,
          matched_count: matches.length,
          suggested_doctor: matches.length === 1 ? matches[0].doctor_name : null,
          problem_groups: problemGroups.map((g) => ({
            problem: g.problem,
            doctors: g.doctors.map((d) => d.doctor_name),
          })),
          unmatched_problems: unmatchedProblems,
          doctors: matches.map((d) => ({
            doctor_name: d.doctor_name,
            specializations: d.specializations_text,
            consultation_days: d.consultation_days,
            consultation_timings: d.consultation_timings,
            consultation_fee: d.consultation_fee,
          })),
          booked_slots_today_and_tomorrow: bookedSlots,
          instruction,
        },
        summary: `Matched ${matches.length} active doctor(s) for "${problem}": ${matches
          .map((d) => d.doctor_name)
          .join(', ')}`,
        bookingsChanged: false,
        cached: cachedWarm,
      };
    }

    case 'get_doctor_schedule': {
      const currentDetails = ctx.getDetails();
      const chosenInCall = currentDetails.doctor_name.trim();
      const rawQuery = String(args.doctor_name ?? '').trim();
      const doctorQuery = rawQuery || chosenInCall;

      if (doctorQuery) {
        const doc = await ctx.repo.findDoctorByName(doctorQuery);
        if (!doc) {
          return {
            response: {
              ok: true,
              found: false,
              doctor: null,
              instruction: `No active doctor "${doctorQuery}". Offer callback${callbackHint}.`,
            },
            summary: `Schedule lookup: "${doctorQuery}" not found among active doctors`,
            bookingsChanged: false,
            cached: cachedWarm,
          };
        }

        // NEVER auto-set `doctor_name` on a schedule lookup — wait for the caller's explicit choice/yes!

        const bookedSlots = cachedRepo
          ? cachedRepo.getBookedSlotsTodayAndTomorrow(doc.doctor_name)
          : [];

        const mismatchedChosenDoctor =
          Boolean(chosenInCall) &&
          doc.doctor_name.toLowerCase() !== chosenInCall.toLowerCase();

        const noTimeCapturedNote = !currentDetails.time.trim()
          ? ' IMPORTANT: The caller has NOT chosen a time yet — do NOT speak any specific slot time as if chosen by the caller.'
          : '';

        const liveSettings = await ctx.repo.getSettings();
        const docLeaveDates = (liveSettings.closedDays || []).filter(
          (c) => !c.doctorCode || (doc.code && c.doctorCode === doc.code)
        );
        return {
          response: {
            ok: true,
            found: true,
            doctor: {
              doctor_name: doc.doctor_name,
              code: doc.code || null,
              specializations: doc.specializations_text,
              consultation_days: doc.consultation_days,
              consultation_timings: doc.consultation_timings,
              consultation_fee: doc.consultation_fee,
            },
            booked_slots_today_and_tomorrow: bookedSlots,
            closed_or_leave_dates: docLeaveDates,
            ...(mismatchedChosenDoctor
              ? {
                  selected_doctor_in_this_call: chosenInCall,
                  instruction: `Note: caller chose ${chosenInCall} in THIS call. Do NOT switch to ${doc.doctor_name} unless the caller explicitly asks to change doctor.${noTimeCapturedNote}`,
                }
              : noTimeCapturedNote
                ? { instruction: noTimeCapturedNote.trim() }
                : {}),
          },
          summary: `Fetched schedule for ${doc.doctor_name} (${doc.consultation_days}, ${doc.consultation_timings})`,
          bookingsChanged: false,
          cached: cachedWarm,
        };
      }

      const activeDoctors = await ctx.repo.listDoctors({ activeOnly: true });
      const bookedSlots = cachedRepo
        ? cachedRepo.getBookedSlotsTodayAndTomorrow()
        : [];

      return {
        response: {
          ok: true,
          count: activeDoctors.length,
          doctors: activeDoctors.map((d) => ({
            doctor_name: d.doctor_name,
            specializations: d.specializations_text,
            consultation_days: d.consultation_days,
            consultation_timings: d.consultation_timings,
            consultation_fee: d.consultation_fee,
          })),
          booked_slots_today_and_tomorrow: bookedSlots,
        },
        summary: `Fetched live schedule for ${activeDoctors.length} active doctor(s)`,
        bookingsChanged: false,
        cached: cachedWarm,
      };
    }

    case 'save_booking': {
      const captured = ctx.getDetails();
      const enforceCurrentCallState =
        ctx.requireCapturedInCall ?? ctx.mode === 'inbound';

      const rawName = String(args.name || '').trim();
      const name = cleanPersonName(rawName) || rawName;
      const age = parseAge(args.age as string | number);
      const phoneRaw = String(args.phone || '').trim();
      const normalizedPhoneArg = normalizePhoneDigits(phoneRaw);
      const rawService = String(args.service || '').trim();
      const serviceCleaned = extractCleanServiceText(rawService, {
        patientName: captured.name || name,
        currentField: 'service',
      });
      const serviceContaminated =
        isServiceContaminatedWithPersonalData(rawService, captured.name || name) ||
        isServiceContaminatedWithPersonalData(captured.service, captured.name || name);
      const service =
        serviceCleaned || (serviceContaminated ? '' : rawService);
      if (serviceContaminated && !service) {
        ctx.setDetails({ ...captured, service: '' });
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            stop_retrying: true,
            blocked_reason: 'invalid_problem_field',
            spoken_message_hi: 'आपको किस परेशानी या तकलीफ़ के लिए अपॉइंटमेंट चाहिए?',
            spoken_message_en: 'What health problem or symptom do you need the appointment for?',
            error:
              'SAVE BLOCKED: Problem/service field contained personal data (patient name or phone number). Clear it and ask the caller only for their health problem/symptom.',
          },
          summary: 'Blocked save_booking: problem/service field contained personal data',
          bookingsChanged: false,
          cached: true,
        };
      }
      const doctorName = String(
        args.doctor_name ?? captured.doctor_name ?? ''
      ).trim();
      const nowForTool = ctx.now ?? new Date();
      const rawDate = String(args.date || '').trim();
      const resolvedDate =
        /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
          ? rawDate
          : (resolveDateFromSpeech(rawDate, nowForTool) ?? rawDate);
      const date = resolvedDate.trim();
      const rawTime = String(args.time || '').trim();
      const parsedTimeArg = parseHindiTime(rawTime);
      const time =
        parsedTimeArg.status === 'resolved' && parsedTimeArg.canonicalTime
          ? parsedTimeArg.canonicalTime
          : rawTime;

      // HARD GUARD: NEVER allow save_booking to create a duplicate NEW appointment when
      // the caller is trying to RESCHEDULE or CANCEL an existing appointment!
      // Once the prior cancel/reschedule has already completed in this call, a new booking is allowed.
      if (
        enforceCurrentCallState &&
        !ctx.hasCompletedCancelOrReschedule &&
        (captured.intent === 'reschedule' || captured.intent === 'cancel')
      ) {
        const callerAskedForBrandNew = ctx
          .getTranscript()
          .some(
            (e) =>
              e.speaker === 'caller' &&
              /\b(?:new\s+appointment|naya\s+appointment|nayi\s+appointment|book\s+(?:a\s+)?new|ek\s+aur\s+appointment|another\s+appointment|cancel\s+rehne\s+do|chhodo|skip\s+cancel|nahi\s+cancel|cancel\s+mat)\b|(?:नया\s+अपॉइंटमेंट|नई\s+अपॉइंटमेंट|नया\s+पर्चा|एक\s+और\s+अपॉइंटमेंट|कैंसल\s+रहने\s+दो|छोड़ो|कैंसल\s+मत)/iu.test(
                e.text
              )
          );
        if (!callerAskedForBrandNew) {
          const spokenHi =
            captured.intent === 'reschedule'
              ? 'पहले आपकी पिछली अपॉइंटमेंट रीशेड्यूल करनी होगी, या आप चाहें तो इसे छोड़कर नई बुकिंग कर सकती हूँ। आप क्या करना चाहेंगे?'
              : 'पहले आपकी पिछली अपॉइंटमेंट कैंसल करनी होगी, फिर नई बुकिंग करूँगी। या आप चाहें तो कैंसल छोड़कर नई बुकिंग कर सकती हूँ।';
          const spokenEn =
            captured.intent === 'reschedule'
              ? 'We should finish rescheduling your existing appointment first, or we can skip it and book a new one. Which would you prefer?'
              : 'We should complete cancelling your existing appointment first before making a new booking, or we can skip cancelling and book a new one.';
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              do_not_retry_save: true,
              stop_retrying: true,
              blocked_reason: 'wrong_tool_for_existing_booking_intent',
              intent: captured.intent,
              spoken_message_hi: spokenHi,
              spoken_message_en: spokenEn,
              error:
                captured.intent === 'reschedule'
                  ? `SAVE BLOCKED: Do NOT retry save_booking yet. Finish the pending reschedule first using find_booking/update_booking, or ask the caller: "${spokenHi}"`
                  : `SAVE BLOCKED: Do NOT retry save_booking yet. Complete the pending cancellation first using find_booking/cancel_booking, and tell the caller clearly in Hindi: "${spokenHi}"`,
            },
            summary: `Blocked save_booking during ${captured.intent} flow (must use ${captured.intent === 'reschedule' ? 'update_booking' : 'cancel_booking'})`,
            bookingsChanged: false,
            cached: true,
          };
        }
      }

      // HARD VALIDATION (Fixes 1, 2, 3, 4, 6):
      // For inbound calls, ALL 6 fields must have been captured during THIS call in
      // `collectedState`, and the save arguments MUST match THIS call's state (never
      // inherited from a previous booking, guessed, garbled, or stale after a date change).
      if (enforceCurrentCallState) {
        const missingInCall: string[] = [];
        if (!isFullName(captured.name)) missingInCall.push('name');
        if (parseAge(captured.age) === null) missingInCall.push('age');
        if (!isValidPhone(captured.phone)) missingInCall.push('phone');
        if (!captured.service.trim()) missingInCall.push('service');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(captured.date.trim())) {
          missingInCall.push('date');
        }
        if (!captured.time.trim()) missingInCall.push('time');

        if (missingInCall.length > 0) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'missing_current_call_fields',
              missing_fields: missingInCall,
              current_call_state: captured,
              error: `SAVE BLOCKED: The following field(s) were NOT captured in THIS call: ${missingInCall.join(', ')}. Never use values from previous bookings or guess missing details — ask the caller for "${missingInCall[0]}" first.`,
            },
            summary: `Blocked save_booking: missing current-call field(s) [${missingInCall.join(', ')}]`,
            bookingsChanged: false,
            cached: true,
          };
        }

        const summaryToConfirm = buildConfirmationSummary(captured);
        const spokenSummaryHi = buildSpokenConfirmationSummary(captured, 'hindi');
        const spokenSummaryEn = buildSpokenConfirmationSummary(captured, 'english');

        if (ctx.isReconfirmationRequired?.()) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'reconfirmation_required',
              summary_to_confirm: summaryToConfirm,
              spoken_message_hi: spokenSummaryHi,
              spoken_message_en: spokenSummaryEn,
              error: `SAVE BLOCKED: Caller updated the appointment details (${summaryToConfirm}). Read back this updated summary and get explicit yes/haan before calling save_booking.`,
            },
            summary: `Blocked save_booking: updated schedule requires caller re-confirmation (${captured.date} ${captured.time})`,
            bookingsChanged: false,
            cached: true,
          };
        }

        const capturedPhoneDigits = normalizePhoneDigits(captured.phone);
        if (normalizedPhoneArg !== capturedPhoneDigits) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'phone_mismatch',
              expected_phone: captured.phone,
              summary_to_confirm: summaryToConfirm,
              spoken_message_hi: `मेरे पास आपका नंबर ${captured.phone} दर्ज है। क्या यही नंबर सही है?`,
              spoken_message_en: `I have your number as ${captured.phone}. Is that correct?`,
              error: `SAVE BLOCKED: Phone "${phoneRaw}" does not match the 10-digit phone confirmed in THIS call ("${captured.phone}"). Never substitute a previous booking's phone or garbled digits — use "${capturedPhoneDigits}" only.`,
            },
            summary: `Blocked save_booking: phone mismatch (got "${phoneRaw}", expected "${capturedPhoneDigits}")`,
            bookingsChanged: false,
            cached: true,
          };
        }

        const capturedAge = parseAge(captured.age);
        if (capturedAge !== null && age !== capturedAge) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'age_mismatch',
              expected_age: capturedAge,
              summary_to_confirm: summaryToConfirm,
              spoken_message_hi: `मेरे पास आपकी उम्र ${capturedAge} साल दर्ज है। क्या यह सही है?`,
              spoken_message_en: `I have your age as ${capturedAge}. Is that correct?`,
              error: `SAVE BLOCKED: Age "${String(args.age ?? '')}" does not match the age stated in THIS call (${capturedAge}). Never copy age from a previous booking.`,
            },
            summary: `Blocked save_booking: age mismatch (got ${String(args.age ?? '')}, expected ${capturedAge})`,
            bookingsChanged: false,
            cached: true,
          };
        }

        const capturedDoctor = captured.doctor_name.trim();
        if (
          capturedDoctor &&
          doctorName &&
          doctorName.toLowerCase() !== capturedDoctor.toLowerCase()
        ) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'doctor_mismatch',
              expected_doctor: capturedDoctor,
              summary_to_confirm: summaryToConfirm,
              spoken_message_hi: `मेरे पास डॉक्टर ${capturedDoctor} दर्ज हैं। क्या आप उन्हीं से अपॉइंटमेंट चाहते हैं?`,
              spoken_message_en: `I have ${capturedDoctor} selected. Would you like to book with them?`,
              error: `SAVE BLOCKED: Doctor "${doctorName}" does not match "${capturedDoctor}" chosen in THIS call. Never copy a doctor from a previous booking.`,
            },
            summary: `Blocked save_booking: doctor mismatch (got "${doctorName}", expected "${capturedDoctor}")`,
            bookingsChanged: false,
            cached: true,
          };
        }

        if (normalizeDateKey(date) !== normalizeDateKey(captured.date)) {
          const readableCapturedDate = formatReadableCalendarDate(captured.date);
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'date_mismatch',
              expected_date: captured.date,
              expected_readable_date: readableCapturedDate,
              summary_to_confirm: summaryToConfirm,
              spoken_message_hi: `मेरे पास तारीख़ ${readableCapturedDate} दर्ज है। क्या यही तारीख़ सही है?`,
              spoken_message_en: `I have the date as ${readableCapturedDate}. Is that correct?`,
              error: `SAVE BLOCKED: Date "${date}" does not match the caller's latest date in THIS call (${captured.date} / ${readableCapturedDate}). Re-confirm "${summaryToConfirm}" and save with "${captured.date}".`,
            },
            summary: `Blocked save_booking: date mismatch (got "${date}", expected "${captured.date}")`,
            bookingsChanged: false,
            cached: true,
          };
        }

        if (normalizeSlotTimeKey(time) !== normalizeSlotTimeKey(captured.time)) {
          const readableCapturedDate = formatReadableCalendarDate(captured.date);
          const spokenTimeHi = formatSpokenTimeHindi(captured.time);
          const spokenTimeEn = formatSpokenTimeEnglish(captured.time);
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              do_not_retry_save: true,
              blocked_reason: 'time_mismatch',
              expected_time: captured.time,
              summary_to_confirm: summaryToConfirm,
              spoken_message_hi: `समय की पुष्टि कर लेते हैं: ${captured.doctor_name ? `${captured.doctor_name} के साथ ` : ''}${readableCapturedDate} को ${spokenTimeHi}। क्या यह समय सही है?`,
              spoken_message_en: `Let me confirm the exact slot: ${captured.doctor_name ? `with ${captured.doctor_name} ` : ''}on ${readableCapturedDate} at ${spokenTimeEn}. Is that time right?`,
              error: `SAVE BLOCKED: Time "${time}" does not match the caller's confirmed time in state ("${captured.time}"). Do NOT retry with a different time — speak "${spokenTimeHi}" once and ask the caller in Hindi if they accept it.`,
            },
            summary: `Blocked save_booking: time mismatch (got "${time}", expected "${captured.time}")`,
            bookingsChanged: false,
            cached: true,
          };
        }

        // HARD GATE: NEVER save a booking before the caller explicitly confirms "yes" after hearing the summary!
        if (!captured.confirmed) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'caller_confirmation_required',
              summary_to_confirm: summaryToConfirm,
              spoken_message_hi: spokenSummaryHi,
              spoken_message_en: spokenSummaryEn,
              error: `SAVE BLOCKED: Caller has NOT explicitly confirmed yet! First read the full summary (${summaryToConfirm}), ask "Kya ye jaankari sahi hai?", and WAIT for the caller's explicit "yes"/"haan" before calling save_booking.`,
            },
            summary: `Blocked save_booking: caller explicit confirmation required before saving (${summaryToConfirm})`,
            bookingsChanged: false,
            cached: true,
          };
        }
      }

      if (!isFullName(name)) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            error:
              'Full name (first and last name) is required before saving. Politely ask the caller for their full name.',
          },
          summary: 'Validation: requested full name before saving',
          bookingsChanged: false,
          cached: true,
        };
      }

      if (age === null) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            error: 'Valid patient age (1-120) is required before saving.',
          },
          summary: 'Validation: requested valid patient age',
          bookingsChanged: false,
          cached: true,
        };
      }

      if (!isValidPhone(phoneRaw)) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            error:
              'Phone number must be EXACTLY 10 digits. Never guess or truncate digits — politely ask the caller to repeat the full 10-digit number digit by digit.',
          },
          summary: `Validation: phone number "${phoneRaw}" was not exactly 10 digits`,
          bookingsChanged: false,
          cached: true,
        };
      }

      if (!service || !isValidFutureIsoDate(date, nowForTool) || !time) {
        const badDate = Boolean(date && !isValidFutureIsoDate(date, nowForTool));
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            stop_retrying: true,
            blocked_reason: badDate
              ? 'invalid_or_past_date'
              : 'missing_required_fields',
            spoken_message_hi: badDate
              ? 'माफ़ कीजिए, यह तारीख़ बीत चुकी है या सही नहीं है। कृपया आज या आने वाली कोई तारीख़ बता दीजिए।'
              : 'कृपया अपनी परेशानी, सही भविष्य की तारीख़ और समय बता दीजिए।',
            spoken_message_en: badDate
              ? 'Sorry, that date is in the past or invalid. Please tell me today or an upcoming date.'
              : 'Please share your problem, a valid upcoming date, and preferred time.',
            error:
              'Service/problem, a real future calendar date (YYYY-MM-DD), and preferred time are all required before saving. Reject past dates or symptom text in the date field and ask the caller once for a valid future date.',
          },
          summary: 'Validation: missing service, valid future calendar date, or time',
          bookingsChanged: false,
          cached: true,
        };
      }

      // Use authoritative THIS-call phone/doctor when validated so stored record is 100% exact
      const authoritativePhone = enforceCurrentCallState
        ? normalizePhoneDigits(captured.phone)
        : normalizedPhoneArg;
      const authoritativeDoctor =
        enforceCurrentCallState && captured.doctor_name.trim()
          ? captured.doctor_name.trim()
          : doctorName;

      const authoritativeTime =
        enforceCurrentCallState && captured.time.trim()
          ? captured.time.trim()
          : time;

      if (isNightTimeForOpd(authoritativeTime)) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            stop_retrying: true,
            blocked_reason: 'night_time_not_allowed',
            spoken_message_hi:
              'माफ़ कीजिए, रात के समय OPD अपॉइंटमेंट उपलब्ध नहीं होती। कृपया सुबह या शाम के क्लिनिक समय का स्लॉट बताइए।',
            spoken_message_en:
              'Sorry, OPD appointments are not available at night. Please choose a daytime clinic slot.',
            error:
              'SAVE BLOCKED: Night times are not allowed for OPD appointments. Ask the caller for a daytime clinic slot (7:00 AM - 9:00 PM).',
          },
          summary: `Blocked save_booking: night time "${authoritativeTime}" is not valid for OPD`,
          bookingsChanged: false,
          cached: true,
        };
      }

      // HARD GUARD: prevent duplicate active booking for the same phone + date (even at a different slot!)
      if (
        enforceCurrentCallState &&
        authoritativePhone &&
        typeof ctx.repo.findAppointments === 'function'
      ) {
        const samePhoneBookings = await ctx.repo.findAppointments({
          phone: authoritativePhone,
          includeCancelled: false,
        });
        const existingSameDay = samePhoneBookings.find(
          (b) =>
            (b.status === 'booked' || b.status === 'rescheduled') &&
            normalizeDateKey(b.appointment_date) === normalizeDateKey(date)
        );
        if (existingSameDay) {
          const existingInfo = {
            id: existingSameDay.id,
            doctor_name: existingSameDay.doctor_name,
            appointment_date: existingSameDay.appointment_date,
            appointment_time: existingSameDay.appointment_time,
          };
          const spokenHi = buildDoubleBookingMessage(existingInfo, 'hindi');
          const spokenEn = buildDoubleBookingMessage(existingInfo, 'english');
          return {
            response: {
              ok: false,
              conflict: true,
              conflict_kind: 'same_phone_existing_booking',
              do_not_confirm: true,
              do_not_retry_save: true,
              stop_retrying: true,
              blocked_reason: 'double_booking_conflict',
              existing_booking_id: existingSameDay.id,
              existing_booking: existingInfo,
              options: ['reschedule', 'cancel', 'keep'],
              spoken_message_hi: spokenHi,
              spoken_message_en: spokenEn,
              error: `DOUBLE-BOOKING BLOCKED: Do NOT retry save_booking. Speak this exact Hindi message to the caller right now: "${spokenHi}"`,
            },
            summary: `Blocked double-booking: existing appointment ${existingSameDay.id} for same phone on ${date}`,
            bookingsChanged: false,
            cached: false,
          };
        }
      }

      // HARD GUARD (Prompt 2): NEVER save an appointment on a hospital-closed or doctor-leave day!
      const liveSettingsForSave = await ctx.repo.getSettings();
      const activeDoctorsForSave = await ctx.repo.listDoctors({ activeOnly: true });
      const doctorCodeForSave = resolveDoctorCodeFromDirectory(
        activeDoctorsForSave,
        authoritativeDoctor
      );
      const closedCheck = isDateClosed(
        date,
        liveSettingsForSave.closedDays,
        doctorCodeForSave
      );
      if (closedCheck.closed && closedCheck.scope) {
        const nextOpenDate = findNextOpenDate(
          date,
          liveSettingsForSave.closedDays,
          closedCheck.scope === 'doctor' ? doctorCodeForSave : undefined
        );
        const altDoctor =
          closedCheck.scope === 'doctor'
            ? activeDoctorsForSave.find(
                (d) =>
                  d.doctor_name.toLowerCase() !== authoritativeDoctor.toLowerCase() &&
                  !isDateClosed(date, liveSettingsForSave.closedDays, d.code).closed
              )
            : undefined;
        const msgHi = buildClosedDaySpokenMessage({
          closedDateIso: date,
          nextOpenDateIso: nextOpenDate,
          scope: closedCheck.scope,
          doctorName: authoritativeDoctor,
          reason: closedCheck.entry?.reason,
          alternativeDoctorName: altDoctor?.doctor_name,
          language: 'hindi',
          now: ctx.now,
        });
        const msgEn = buildClosedDaySpokenMessage({
          closedDateIso: date,
          nextOpenDateIso: nextOpenDate,
          scope: closedCheck.scope,
          doctorName: authoritativeDoctor,
          reason: closedCheck.entry?.reason,
          alternativeDoctorName: altDoctor?.doctor_name,
          language: 'english',
          now: ctx.now,
        });
        return {
          response: {
            ok: false,
            closed_day: true,
            do_not_confirm: true,
            scope: closedCheck.scope,
            closed_date: date,
            reason: closedCheck.entry?.reason || null,
            next_open_date: nextOpenDate,
            readable_next_open_date: formatReadableCalendarDate(nextOpenDate),
            alternative_doctor_available_that_day: altDoctor?.doctor_name || null,
            spoken_message_hi: msgHi,
            spoken_message_en: msgEn,
            instruction: `CLOSED DAY BLOCK: Do NOT confirm or say booked. Speak plainly and offer the next open day. Hindi: "${msgHi}" English: "${msgEn}"`,
          },
          summary: `Blocked save_booking on ${closedCheck.scope}-closed date ${date} (next open: ${nextOpenDate})`,
          bookingsChanged: false,
          cached: false,
        };
      }

      const createInput = {
        patient_name: name,
        age,
        phone: authoritativePhone,
        service_or_problem: service,
        doctor_name: authoritativeDoctor,
        appointment_date: date,
        appointment_time: authoritativeTime,
        source: ctx.bookingSource ?? ('agent_call' as const),
        full_transcript: ctx.getTranscript(),
      };

      // Retry once on transient repository failure; if still failing, report honestly and NEVER announce unsaved booking.
      let result:
        | Awaited<ReturnType<ClinicDataStore['createAppointment']>>
        | null = null;
      let lastSaveError: unknown = null;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          result = cachedRepo
            ? await cachedRepo.createAppointmentFast(createInput)
            : await ctx.repo.createAppointment(createInput);
          lastSaveError = null;
          break;
        } catch (err) {
          lastSaveError = err;
          console.warn(
            `[Tools] save_booking attempt ${attempt} failed (${err instanceof Error ? err.message : String(err)})${attempt === 1 ? ' — retrying once' : ''}`
          );
        }
      }

      if (lastSaveError || !result) {
        const errMsg =
          lastSaveError instanceof Error
            ? lastSaveError.message
            : 'Temporary database error while saving appointment';
        return {
          response: {
            ok: false,
            save_failed: true,
            do_not_confirm: true,
            blocked_reason: 'save_failed',
            spoken_message_hi: 'माफ़ कीजिए, अभी सिस्टम में अपॉइंटमेंट सेव नहीं हो पाई। हमारी रिसेप्शन टीम आपको थोड़ी देर में कॉल करके कन्फर्म कर देगी। धन्यवाद!',
            spoken_message_en: 'I am sorry, the system could not save your appointment right now. Our reception team will call you back shortly to confirm. Thank you!',
            error: `SAVE FAILED AFTER RETRY (${errMsg}). DO NOT announce the appointment as booked or confirmed. Apologize politely, say the system could not save the appointment right now, and offer to try again or arrange a reception callback${callbackHint}.`,
          },
          summary: `save_booking failed after retry: ${errMsg}`,
          bookingsChanged: false,
          cached: false,
        };
      }

      if (result.conflict || !result.booking) {
        const conflict = result.conflict;
        const isSamePhoneConflict = Boolean(
          conflict &&
            authoritativePhone &&
            normalizePhoneDigits(conflict.phone || '') === authoritativePhone
        );
        const existingInfo = conflict
          ? {
              id: conflict.id,
              doctor_name: conflict.doctor_name,
              appointment_date: conflict.appointment_date,
              appointment_time: conflict.appointment_time,
            }
          : null;
        const spokenHi = isSamePhoneConflict
          ? buildDoubleBookingMessage(existingInfo, 'hindi')
          : conflict
            ? `माफ़ कीजिए, ${conflict.doctor_name || hospitalName} का ${formatReadableCalendarDate(conflict.appointment_date)} को ${formatSpokenTimeHindi(conflict.appointment_time)} वाला स्लॉट पहले से बुक है। आप किस दूसरे समय या तारीख़ पर आना चाहेंगे?`
            : 'माफ़ कीजिए, यह स्लॉट उपलब्ध नहीं है। आप किस दूसरे समय या तारीख़ पर आना चाहेंगे?';
        const spokenEn = isSamePhoneConflict
          ? buildDoubleBookingMessage(existingInfo, 'english')
          : conflict
            ? `Sorry, the slot with ${conflict.doctor_name || hospitalName} on ${formatReadableCalendarDate(conflict.appointment_date)} at ${formatSpokenTimeEnglish(conflict.appointment_time)} is already booked. What other date or time works for you?`
            : 'Sorry, that time slot is unavailable. What other date or time would work for you?';
        return {
          response: {
            ok: false,
            conflict: true,
            conflict_kind: isSamePhoneConflict
              ? 'same_phone_existing_booking'
              : 'doctor_slot_conflict',
            do_not_confirm: true,
            do_not_retry_save: true,
            stop_retrying: true,
            blocked_reason: 'double_booking_conflict',
            existing_booking_id: conflict?.id ?? null,
            existing_booking: existingInfo,
            options: isSamePhoneConflict
              ? ['reschedule', 'cancel', 'keep']
              : ['different_time', 'different_date'],
            spoken_message_hi: spokenHi,
            spoken_message_en: spokenEn,
            error: `SLOT BLOCKED (double-booking prevented): DO NOT retry save_booking. Speak this exact Hindi message to the caller right now: "${spokenHi}"`,
          },
          summary: `Blocked double-booking on ${date} at ${authoritativeTime}${authoritativeDoctor ? ` (${authoritativeDoctor})` : ''}`,
          bookingsChanged: false,
          cached: Boolean(cachedRepo),
        };
      }

      const created = result.booking;
      void Promise.resolve(ctx.syncHook.onBookingCreated(created)).catch((err) =>
        console.error('[Tools] syncHook.onBookingCreated error:', err)
      );

      ctx.setDetails(
        mergeCollectedDetails(ctx.getDetails(), {
          intent: 'booking',
          name: created.patient_name,
          age: created.age !== null ? String(created.age) : '',
          phone: created.phone,
          service: created.service_or_problem,
          doctor_name: created.doctor_name || undefined,
          date: created.appointment_date,
          time: created.appointment_time,
          matchedBookingId: created.id,
          confirmed: true,
        })
      );

      const readableDate = formatReadableCalendarDate(created.appointment_date);
      const readableDateWithWeekday = formatReadableCalendarDateWithWeekday(
        created.appointment_date
      );
      const spokenTimeHi = formatSpokenTimeHindi(created.appointment_time);
      const spokenTimeEn = formatSpokenTimeEnglish(created.appointment_time);
      const spokenNumberHi = formatSpokenAppointmentNumber(created.id, 'hindi');
      const spokenNumberEn = formatSpokenAppointmentNumber(created.id, 'english');
      return {
        response: {
          ok: true,
          booking_id: created.id,
          status: created.status,
          spoken_appointment_number_hi: spokenNumberHi,
          spoken_appointment_number_en: spokenNumberEn,
          booking: {
            id: created.id,
            patient_name: created.patient_name,
            age: created.age,
            phone: created.phone,
            service_or_problem: created.service_or_problem,
            doctor_name: created.doctor_name,
            appointment_date: created.appointment_date,
            readable_date: readableDate,
            readable_date_with_weekday: readableDateWithWeekday,
            appointment_time: created.appointment_time,
            spoken_time_hi: spokenTimeHi,
            spoken_time_en: spokenTimeEn,
            status: created.status,
          },
          exact_readback: {
            booking_id: created.id,
            patient_name: created.patient_name,
            doctor_name: created.doctor_name,
            appointment_date: created.appointment_date,
            readable_date: readableDate,
            readable_date_with_weekday: readableDateWithWeekday,
            appointment_time: created.appointment_time,
            spoken_time_hi: spokenTimeHi,
            spoken_time_en: spokenTimeEn,
            spoken_appointment_number_hi: spokenNumberHi,
            spoken_appointment_number_en: spokenNumberEn,
          },
          instruction: ctx.whatsappConfirmationEnabled
            ? `Booking SAVED (${created.id}). Speak the final confirmation EXACTLY ONCE from these saved details only: ${created.patient_name}, ${created.doctor_name || hospitalName}, ${readableDateWithWeekday} at ${created.appointment_time} (Hindi: "${spokenTimeHi}", English: "${spokenTimeEn}"). Also speak the appointment number in simple words (${spokenNumberHi ? `"${spokenNumberHi}"` : created.id} / ${spokenNumberEn ? `"${spokenNumberEn}"` : created.id}). Then add this ONE line in Devanagari: "आपके नंबर पर WhatsApp पर confirmation भी भेज दिया जाएगा।" Then thank the caller and stop.`
            : `Booking SAVED (${created.id}). Speak the final confirmation EXACTLY ONCE from these saved details only: ${created.patient_name}, ${created.doctor_name || hospitalName}, ${readableDateWithWeekday} at ${created.appointment_time} (Hindi: "${spokenTimeHi}", English: "${spokenTimeEn}"). Also speak the appointment number in simple words (${spokenNumberHi ? `"${spokenNumberHi}"` : created.id} / ${spokenNumberEn ? `"${spokenNumberEn}"` : created.id}). Do NOT promise any SMS or WhatsApp confirmation message. Then thank the caller and stop.`,
        },
        summary: `Saved booking ${created.id} for ${created.patient_name} (${created.appointment_date} at ${created.appointment_time})`,
        booking: created,
        action: 'created',
        bookingsChanged: true,
        cached: Boolean(cachedRepo),
      };
    }

    case 'find_booking': {
      const currentDetails = ctx.getDetails();
      const bookingIdArg = String(args.booking_id ?? args.id ?? '').trim();
      const phoneArg = typeof args.phone === 'string' ? args.phone.trim() : '';
      const nameArg = typeof args.name === 'string' ? args.name.trim() : '';

      // Fall back to phone/name already captured in THIS call if the model omitted arguments
      const phone = phoneArg || (!bookingIdArg && !nameArg ? currentDetails.phone.trim() : '');
      const name = nameArg || (!bookingIdArg && !phoneArg && !phone ? currentDetails.name.trim() : '');

      if (!bookingIdArg && !phone && !name) {
        return {
          response: {
            ok: false,
            error:
              'Please provide a phone number, patient name, or booking_id to search existing appointments.',
          },
          summary: 'Find booking required phone, name, or booking_id',
          bookingsChanged: false,
          cached: cachedWarm,
        };
      }

      const matches = await ctx.repo.findAppointments({
        id: bookingIdArg || undefined,
        phone: phone || undefined,
        name: name || undefined,
        includeCancelled: true,
      });

      const activeMatches = matches.filter((m) => isActiveBookingStatus(m.status));
      const otherMatches = matches.filter((m) => !isActiveBookingStatus(m.status));
      const primary = activeMatches[0] ?? matches[0];

      const callerMentionedExistingBooking = ctx
        .getTranscript()
        .some(
          (e) =>
            e.speaker === 'caller' &&
            /\b(?:reschedule|re-schedule|cancel|cancellation|radd|badal|badalna|badalni|shift|change\s+(?:my\s+)?(?:appointment|booking|time|date)|kitni\s+appointment|existing|my\s+appointments?|my\s+bookings?|check\s+(?:my\s+)?(?:appointment|booking))\b|(?:रीशेड्यूल|रिशेड्यूल|रिसेड्यूल|कैंसल|कॅन्सल|केंसिल|रद्द|बदल|चेंज|शिफ्ट|कितनी\s+अपॉइंटमेंट|मेरी\s+(?:सारी\s+)?अपॉइंटमेंट|कौन.*अपॉइंटमेंट|अपॉइंटमेंट.*(?:चेक|देख|बदल|कैंसल))/iu.test(
              e.text
            )
        );

      // FIX 1 (HEADLINE BUG): PREVIOUS BOOKINGS ARE STRICTLY READ-ONLY REFERENCE FOR NEW BOOKINGS!
      // NEVER copy age, phone, service, doctor_name, date, or time from previous bookings into
      // collectedState. Only attach matchedBookingId when caller is checking/rescheduling/cancelling
      // AND there is a single unambiguous active booking.
      const isExistingBookingFlow =
        ctx.mode === 'followup' ||
        currentDetails.intent === 'reschedule' ||
        currentDetails.intent === 'cancel' ||
        currentDetails.intent === 'inquiry' ||
        (currentDetails.intent === 'unknown' && callerMentionedExistingBooking);

      if (activeMatches.length === 1 && isExistingBookingFlow) {
        ctx.setDetails(
          mergeCollectedDetails(currentDetails, {
            matchedBookingId: activeMatches[0].id,
          })
        );
      }

      const formatBookingItem = (b: BookingRecord, idx?: number) => ({
        ...(idx !== undefined ? { index: idx } : {}),
        id: b.id,
        patient_name: b.patient_name,
        age: b.age,
        phone: b.phone,
        service_or_problem: b.service_or_problem,
        doctor_name: b.doctor_name,
        appointment_date: b.appointment_date,
        readable_date: formatReadableCalendarDate(b.appointment_date),
        appointment_time: b.appointment_time,
        status: b.status,
      });

      const activeSummaryLines = activeMatches.map(
        (b, i) =>
          `${i + 1}) ${b.id}: ${b.doctor_name || hospitalName} on ${formatReadableCalendarDate(b.appointment_date)} (${b.appointment_date}) at ${b.appointment_time} [${b.service_or_problem || 'consultation'}, status=${b.status}]`
      );
      const activeSummaryText =
        activeSummaryLines.length > 0
          ? activeSummaryLines.join('; ')
          : 'None';

      let instruction: string;
      if (!isExistingBookingFlow) {
        instruction =
          'READ-ONLY REFERENCE ONLY: Caller is booking a NEW appointment. NEVER copy or inherit age, phone, problem, doctor, date, or time from these previous bookings — collect every detail fresh from THIS call.';
      } else if (activeMatches.length === 0) {
        instruction =
          otherMatches.length > 0
            ? `No ACTIVE appointments found (only ${otherMatches.length} past/cancelled record(s)). Politely inform the caller there are no active upcoming appointments under this phone/name, and ask if they used another number or want to book a new appointment.`
            : 'No appointments found for this phone/name. Politely ask the caller to verify their 10-digit registered mobile number or spelling of their name.';
      } else if (activeMatches.length === 1) {
        const only = activeMatches[0];
        instruction = `Found 1 ACTIVE appointment (${only.id}): ${only.patient_name} with ${only.doctor_name || hospitalName} on ${formatReadableCalendarDate(only.appointment_date)} at ${only.appointment_time} (status: ${only.status}). Tell the caller these details clearly, confirm it is the appointment they want to ${currentDetails.intent === 'cancel' ? 'cancel' : 'update/reschedule'}, and use ${currentDetails.intent === 'cancel' ? 'cancel_booking' : 'update_booking'} with id="${only.id}". NEVER call save_booking to reschedule!`;
      } else {
        instruction = `Found ${activeMatches.length} ACTIVE appointments: ${activeSummaryText}. Tell the caller clearly that they have ${activeMatches.length} active appointments, list ALL of them (doctor, readable date, time), and ask WHICH ONE they want to reschedule or cancel. Then call update_booking or cancel_booking using that chosen appointment's exact id. NEVER call save_booking to reschedule!`;
      }

      return {
        response: {
          ok: true,
          read_only_reference: !isExistingBookingFlow,
          count: matches.length,
          active_count: activeMatches.length,
          other_count: otherMatches.length,
          active_summary_text: activeSummaryText,
          active_bookings: activeMatches.map((b, i) => formatBookingItem(b, i + 1)),
          other_bookings: otherMatches.map((b) => formatBookingItem(b)),
          bookings: matches.map((b) => formatBookingItem(b)),
          instruction,
        },
        summary:
          matches.length > 0
            ? `Found ${activeMatches.length} active (${matches.length} total) booking(s) for ${bookingIdArg || phone || name}`
            : `No booking found in MongoDB for ${bookingIdArg || phone || name}`,
        booking: primary,
        foundBookings: matches,
        bookingsChanged: false,
        cached: cachedWarm,
      };
    }

    case 'update_booking': {
      const currentDetails = ctx.getDetails();
      let id = String(
        args.id ||
          ctx.followupAppointmentId ||
          currentDetails.matchedBookingId ||
          ''
      ).trim();

      // If id was omitted but caller gave phone/name, auto-resolve ONLY if there is 1 unambiguous active booking
      if (!id && (currentDetails.phone || currentDetails.name)) {
        const candidates = (
          await ctx.repo.findAppointments({
            phone: currentDetails.phone || undefined,
            name: currentDetails.name || undefined,
            includeCancelled: false,
          })
        ).filter((b) => isActiveBookingStatus(b.status));
        if (candidates.length === 1) {
          id = candidates[0].id;
        } else if (candidates.length > 1) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              active_count: candidates.length,
              active_bookings: candidates.map((b, i) => ({
                index: i + 1,
                id: b.id,
                doctor_name: b.doctor_name,
                appointment_date: b.appointment_date,
                readable_date: formatReadableCalendarDate(b.appointment_date),
                appointment_time: b.appointment_time,
                status: b.status,
              })),
              error: `Multiple active appointments (${candidates.length}) found. Ask the caller which appointment they want to reschedule and pass its exact booking id.`,
            },
            summary: `Reschedule needs exact booking id (${candidates.length} active appointments found)`,
            bookingsChanged: false,
            cached: false,
          };
        }
      }

      const nowForUpdate = ctx.now ?? new Date();
      const rawNewDate = String(args.new_date || '').trim();
      const newDate = /^\d{4}-\d{2}-\d{2}$/.test(rawNewDate)
        ? rawNewDate
        : (resolveDateFromSpeech(rawNewDate, nowForUpdate) ?? rawNewDate).trim();
      const rawNewTime = String(args.new_time || '').trim();
      const parsedNewTime = parseHindiTime(rawNewTime);
      const newTime =
        parsedNewTime.status === 'resolved' && parsedNewTime.canonicalTime
          ? parsedNewTime.canonicalTime
          : rawNewTime;
      const doctorName =
        typeof args.doctor_name === 'string' && args.doctor_name.trim()
          ? args.doctor_name.trim()
          : undefined;

      if (!id || !isValidFutureIsoDate(newDate, nowForUpdate) || !newTime) {
        const badNewDate = Boolean(newDate && !isValidFutureIsoDate(newDate, nowForUpdate));
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            stop_retrying: true,
            blocked_reason: badNewDate ? 'invalid_or_past_date' : 'missing_required_fields',
            spoken_message_hi: badNewDate
              ? 'माफ़ कीजिए, यह तारीख़ बीत चुकी है या सही नहीं है। कृपया आज या आने वाली कोई तारीख़ बता दीजिए।'
              : 'कृपया रीशेड्यूल के लिए सही भविष्य की तारीख़ और समय बता दीजिए।',
            spoken_message_en: badNewDate
              ? 'Sorry, that date is in the past or invalid. Please tell me today or an upcoming date.'
              : 'Please provide a valid upcoming date and time to reschedule.',
            error:
              'Booking id, a valid future calendar new_date (YYYY-MM-DD), and new_time are required to reschedule.',
          },
          summary: 'Validation: missing id, valid future new_date, or new_time',
          bookingsChanged: false,
          cached: false,
        };
      }

      if (isNightTimeForOpd(newTime)) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            stop_retrying: true,
            blocked_reason: 'night_time_not_allowed',
            spoken_message_hi:
              'माफ़ कीजिए, रात के समय OPD अपॉइंटमेंट उपलब्ध नहीं होती। कृपया सुबह या शाम के क्लिनिक समय का स्लॉट बताइए।',
            spoken_message_en:
              'Sorry, OPD appointments are not available at night. Please choose a daytime clinic slot.',
            error:
              'RESCHEDULE BLOCKED: Night times are not allowed for OPD appointments. Ask the caller for a daytime clinic slot.',
          },
          summary: `Blocked update_booking: night time "${newTime}" is not valid for OPD`,
          bookingsChanged: false,
          cached: false,
        };
      }

      // HARD GUARD (Prompt 2): NEVER reschedule onto a hospital-closed or doctor-leave day!
      const liveSettingsForUpdate = await ctx.repo.getSettings();
      const activeDoctorsForUpdate = await ctx.repo.listDoctors({ activeOnly: true });
      const targetApptForUpdate = await ctx.repo.getAppointmentById(id);
      const effectiveDoctorName =
        doctorName || targetApptForUpdate?.doctor_name || '';
      const doctorCodeForUpdate = resolveDoctorCodeFromDirectory(
        activeDoctorsForUpdate,
        effectiveDoctorName
      );
      const closedCheckUpdate = isDateClosed(
        newDate,
        liveSettingsForUpdate.closedDays,
        doctorCodeForUpdate
      );
      if (closedCheckUpdate.closed && closedCheckUpdate.scope) {
        const nextOpenDate = findNextOpenDate(
          newDate,
          liveSettingsForUpdate.closedDays,
          closedCheckUpdate.scope === 'doctor' ? doctorCodeForUpdate : undefined
        );
        const msgHi = buildClosedDaySpokenMessage({
          closedDateIso: newDate,
          nextOpenDateIso: nextOpenDate,
          scope: closedCheckUpdate.scope,
          doctorName: effectiveDoctorName,
          reason: closedCheckUpdate.entry?.reason,
          language: 'hindi',
          now: ctx.now,
        });
        const msgEn = buildClosedDaySpokenMessage({
          closedDateIso: newDate,
          nextOpenDateIso: nextOpenDate,
          scope: closedCheckUpdate.scope,
          doctorName: effectiveDoctorName,
          reason: closedCheckUpdate.entry?.reason,
          language: 'english',
          now: ctx.now,
        });
        return {
          response: {
            ok: false,
            closed_day: true,
            do_not_confirm: true,
            scope: closedCheckUpdate.scope,
            closed_date: newDate,
            reason: closedCheckUpdate.entry?.reason || null,
            next_open_date: nextOpenDate,
            readable_next_open_date: formatReadableCalendarDate(nextOpenDate),
            instruction: `CLOSED DAY BLOCK: Do NOT confirm or say rescheduled. Hindi: "${msgHi}" English: "${msgEn}"`,
          },
          summary: `Blocked update_booking on ${closedCheckUpdate.scope}-closed date ${newDate} (next open: ${nextOpenDate})`,
          bookingsChanged: false,
          cached: false,
        };
      }

      const result = await ctx.repo.rescheduleAppointment(id, {
        new_date: newDate,
        new_time: newTime,
        doctor_name: doctorName,
        transcript: ctx.getTranscript(),
      });

      if (result.notFound) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            error: `No booking found with id "${id}". Call find_booking first to get the exact booking id.`,
          },
          summary: `Reschedule failed: booking ${id} not found`,
          bookingsChanged: false,
          cached: false,
        };
      }

      if (result.conflict || !result.booking) {
        const conflict = result.conflict;
        return {
          response: {
            ok: false,
            conflict: true,
            do_not_confirm: true,
            error: conflict
              ? `SLOT BLOCKED (double-booking prevented): ${conflict.doctor_name || hospitalName} is already booked on ${conflict.appointment_date} (${formatReadableCalendarDate(conflict.appointment_date)}) at ${conflict.appointment_time}. DO NOT say rescheduled or confirmed — politely ask the caller for another preferred time.`
              : 'SLOT BLOCKED: That time slot is already booked. DO NOT say rescheduled or confirmed — ask for another preferred time.',
          },
          summary: `Blocked reschedule conflict for ${id} on ${newDate} at ${newTime}`,
          bookingsChanged: false,
          cached: false,
        };
      }

      const updated = result.booking;
      void Promise.resolve(ctx.syncHook.onBookingRescheduled(updated)).catch(
        (err) =>
          console.error('[Tools] syncHook.onBookingRescheduled error:', err)
      );

      ctx.setDetails(
        mergeCollectedDetails(ctx.getDetails(), {
          intent: ctx.mode === 'followup' ? 'followup' : 'reschedule',
          name: updated.patient_name,
          age: updated.age !== null ? String(updated.age) : '',
          phone: updated.phone,
          service: updated.service_or_problem,
          doctor_name: updated.doctor_name || undefined,
          date: updated.appointment_date,
          time: updated.appointment_time,
          matchedBookingId: updated.id,
          confirmed: true,
        })
      );

      const readableDate = formatReadableCalendarDate(updated.appointment_date);
      return {
        response: {
          ok: true,
          booking_id: updated.id,
          status: updated.status,
          doctor_name: updated.doctor_name,
          appointment_date: updated.appointment_date,
          readable_date: readableDate,
          appointment_time: updated.appointment_time,
          exact_readback: {
            patient_name: updated.patient_name,
            doctor_name: updated.doctor_name,
            appointment_date: updated.appointment_date,
            readable_date: readableDate,
            appointment_time: updated.appointment_time,
          },
          instruction: `Reschedule SAVED (${updated.id}). Read back EXACTLY these saved details once: ${updated.patient_name}, ${updated.doctor_name || hospitalName}, ${readableDate} at ${updated.appointment_time}.`,
        },
        summary: `Rescheduled ${updated.id} to ${updated.appointment_date} at ${updated.appointment_time}`,
        booking: updated,
        action: 'updated',
        bookingsChanged: true,
        followupsChanged: true,
        cached: false,
      };
    }

    case 'cancel_booking': {
      // Never allow a pure new-booking flow to cancel an appointment unless caller explicitly requested cancellation
      if (ctx.mode === 'inbound' && ctx.getDetails().intent === 'booking') {
        const callerExplicitCancel = ctx
          .getTranscript()
          .some(
            (e) =>
              e.speaker === 'caller' &&
              /\b(?:cancel|cancellation|radd|hatana|hata\s+do)\b|(?:कैंसल|कॅन्सल|केंसिल|रद्द|हटा)/iu.test(
                e.text
              )
          );
        if (!callerExplicitCancel) {
          return {
            response: {
              ok: false,
              error:
                'Caller is booking an appointment, not cancelling. Continue the booking flow.',
            },
            summary: 'Blocked unexpected cancel_booking during booking flow',
            bookingsChanged: false,
            cached: true,
          };
        }
      }

      const currentDetails = ctx.getDetails();
      let id = String(
        args.id ||
          ctx.followupAppointmentId ||
          currentDetails.matchedBookingId ||
          ''
      ).trim();

      if (!id && (currentDetails.phone || currentDetails.name)) {
        const candidates = (
          await ctx.repo.findAppointments({
            phone: currentDetails.phone || undefined,
            name: currentDetails.name || undefined,
            includeCancelled: false,
          })
        ).filter((b) => isActiveBookingStatus(b.status));
        if (candidates.length === 1) {
          id = candidates[0].id;
        } else if (candidates.length > 1) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              active_count: candidates.length,
              active_bookings: candidates.map((b, i) => ({
                index: i + 1,
                id: b.id,
                doctor_name: b.doctor_name,
                appointment_date: b.appointment_date,
                readable_date: formatReadableCalendarDate(b.appointment_date),
                appointment_time: b.appointment_time,
                status: b.status,
              })),
              error: `Multiple active appointments (${candidates.length}) found. Ask the caller which appointment they want to cancel and pass its exact booking id.`,
            },
            summary: `Cancel needs exact booking id (${candidates.length} active appointments found)`,
            bookingsChanged: false,
            cached: false,
          };
        }
      }

      if (!id) {
        return {
          response: {
            ok: false,
            error: 'Booking id is required to cancel an appointment. Call find_booking first.',
          },
          summary: 'Validation: missing booking id for cancellation',
          bookingsChanged: false,
          cached: false,
        };
      }

      const existingBeforeCancel = await ctx.repo.getAppointmentById(id);
      if (existingBeforeCancel && existingBeforeCancel.status === 'cancelled') {
        const readableDate = formatReadableCalendarDate(existingBeforeCancel.appointment_date);
        return {
          response: {
            ok: true,
            already_cancelled: true,
            booking_id: existingBeforeCancel.id,
            status: existingBeforeCancel.status,
            instruction: `Booking ${existingBeforeCancel.id} (${existingBeforeCancel.doctor_name || hospitalName}, ${readableDate} at ${existingBeforeCancel.appointment_time}) is already cancelled. Inform the caller politely.`,
          },
          summary: `Booking ${existingBeforeCancel.id} was already cancelled`,
          booking: existingBeforeCancel,
          bookingsChanged: false,
          cached: false,
        };
      }

      const cancelled = await ctx.repo.cancelAppointment(
        id,
        ctx.getTranscript()
      );
      if (!cancelled) {
        return {
          response: {
            ok: false,
            error: `No booking found with id "${id}". Call find_booking first to locate the appointment.`,
          },
          summary: `Cancel failed: booking ${id} not found`,
          bookingsChanged: false,
          cached: false,
        };
      }

      void Promise.resolve(ctx.syncHook.onBookingCancelled(cancelled)).catch(
        (err) => console.error('[Tools] syncHook.onBookingCancelled error:', err)
      );

      ctx.setDetails(
        mergeCollectedDetails(ctx.getDetails(), {
          intent: ctx.mode === 'followup' ? 'followup' : 'cancel',
          name: cancelled.patient_name,
          age: cancelled.age !== null ? String(cancelled.age) : '',
          phone: cancelled.phone,
          service: cancelled.service_or_problem,
          doctor_name: cancelled.doctor_name || undefined,
          date: cancelled.appointment_date,
          time: cancelled.appointment_time,
          matchedBookingId: cancelled.id,
          confirmed: true,
        })
      );

      const readableDate = formatReadableCalendarDate(cancelled.appointment_date);
      return {
        response: {
          ok: true,
          booking_id: cancelled.id,
          status: cancelled.status,
          doctor_name: cancelled.doctor_name,
          appointment_date: cancelled.appointment_date,
          readable_date: readableDate,
          appointment_time: cancelled.appointment_time,
          exact_readback: {
            patient_name: cancelled.patient_name,
            doctor_name: cancelled.doctor_name,
            appointment_date: cancelled.appointment_date,
            readable_date: readableDate,
            appointment_time: cancelled.appointment_time,
          },
          instruction: `Cancellation SAVED (${cancelled.id}). Confirm once to the caller that their appointment with ${cancelled.doctor_name || hospitalName} on ${readableDate} at ${cancelled.appointment_time} has been cancelled.`,
        },
        summary: `Cancelled booking ${cancelled.id} for ${cancelled.patient_name} (record preserved)`,
        booking: cancelled,
        action: 'cancelled',
        bookingsChanged: true,
        followupsChanged: true,
        cached: false,
      };
    }

    case 'save_no_show_reason': {
      const appointmentId = String(
        args.appointment_id ||
          ctx.followupAppointmentId ||
          ctx.getDetails().matchedBookingId ||
          ''
      ).trim();
      const reason = String(args.reason || '').trim();

      if (!appointmentId || !reason) {
        return {
          response: {
            ok: false,
            error: 'Both appointment_id and reason are required.',
          },
          summary: 'Validation: missing appointment_id or no-show reason',
          bookingsChanged: false,
          cached: false,
        };
      }

      const updated = await ctx.repo.saveNoShowReason(appointmentId, reason, {
        followupId: ctx.followupId || undefined,
        transcript: ctx.getTranscript(),
      });

      if (!updated) {
        return {
          response: {
            ok: false,
            error: `Appointment "${appointmentId}" was not found.`,
          },
          summary: `Failed to save no-show reason: appointment ${appointmentId} not found`,
          bookingsChanged: false,
          cached: false,
        };
      }

      ctx.setDetails(
        mergeCollectedDetails(ctx.getDetails(), {
          intent: 'followup',
          matchedBookingId: updated.id,
          noShowReason: reason,
        })
      );

      return {
        response: {
          ok: true,
          appointment_id: updated.id,
          no_show_reason: updated.no_show_reason,
          status: updated.status,
          followup_status: updated.followup_status,
        },
        summary: `Saved no-show reason for ${updated.patient_name} (${updated.id}): "${reason}"`,
        booking: updated,
        action: 'no_show_reason_saved',
        bookingsChanged: true,
        followupsChanged: true,
        cached: false,
      };
    }

    default:
      return {
        response: { ok: false, error: `Unknown tool: ${toolName}` },
        summary: `Ignored unknown tool ${toolName}`,
        bookingsChanged: false,
        cached: false,
      };
  }
}
