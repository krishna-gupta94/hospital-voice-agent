import { Behavior, Type, type FunctionDeclaration } from '@google/genai';
import type {
  BookingRecord,
  CallMode,
  CollectedDetails,
  ConversationIntent,
  HospitalSettings,
  TranscriptEntry,
} from '../../shared/types';
import type { ClinicDataStore } from '../db/clinicRepository';
import { CachedClinicDataStore } from '../db/clinicCache';
import type { BookingSyncHook } from '../integrations/sync/syncHook';
import { getSpokenHospitalName } from './systemPrompt';
import {
  formatReadableCalendarDate,
  isFullName,
  isValidPhone,
  mergeCollectedDetails,
  normalizePhoneDigits,
  parseAge,
} from './detailExtractor';
import {
  buildConfirmationSummary,
  cleanPersonName,
  resolveDateFromSpeech,
} from './collectedState';
import { matchActiveDoctorsByProblems } from '../storage/doctorMatcher';
import { normalizeDateKey, normalizeSlotTimeKey } from '../storage/slotUtils';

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
      description: 'Save new booking after summary + explicit yes.',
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
      description: 'Find appointment by phone/name.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          phone: { type: Type.STRING, description: 'Phone.' },
          name: { type: Type.STRING, description: 'Name.' },
        },
      },
    },
    {
      name: 'update_booking',
      description: 'Reschedule booking after summary + yes.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Booking ID.' },
          new_date: { type: Type.STRING, description: 'YYYY-MM-DD.' },
          new_time: { type: Type.STRING, description: 'e.g. 11:30 AM.' },
          doctor_name: { type: Type.STRING, description: 'Doctor name.' },
        },
        required: ['id', 'new_date', 'new_time'],
      },
    },
    {
      name: 'cancel_booking',
      description: 'Cancel booking after clear yes.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Booking ID.' },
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
  getTranscript: () => TranscriptEntry[];
  getDetails: () => CollectedDetails;
  setDetails: (next: CollectedDetails) => void;
}

export interface ToolExecutionResult {
  response: Record<string, unknown>;
  summary: string;
  booking?: BookingRecord;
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
          address: liveSettings.address.trim() || 'Offer callback',
          human_callback_number:
            liveSettings.human_callback_number.trim() || null,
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
      const problem = String(
        args.problem_or_specialization ?? args.problem ?? ''
      ).trim();

      if (!problem) {
        return {
          response: {
            ok: false,
            error:
              'Please specify the health problem or specialization to match against active doctors.',
          },
          summary: 'Doctor lookup required a problem or specialization',
          bookingsChanged: false,
          cached: cachedWarm,
        };
      }

      const activeDoctors = await ctx.repo.listDoctors({ activeOnly: true });
      const { doctors: matches, problemGroups } = matchActiveDoctorsByProblems(
        activeDoctors,
        problem
      );

      if (matches.length === 0) {
        return {
          response: {
            ok: true,
            matched_count: 0,
            doctors: [],
            problem_groups: [],
            instruction: `No active match for "${problem}". Offer callback from ${hospitalName}${callbackHint}.`,
          },
          summary: `Doctor directory lookup for "${problem}": no active match`,
          bookingsChanged: false,
          cached: cachedWarm,
        };
      }

      if (matches.length === 1) {
        ctx.setDetails(
          mergeCollectedDetails(ctx.getDetails(), {
            doctor_name: matches[0].doctor_name,
          })
        );
      }

      const bookedSlots = cachedRepo
        ? matches.flatMap((d) =>
            cachedRepo.getBookedSlotsTodayAndTomorrow(d.doctor_name)
          )
        : [];

      let instruction: string;
      if (problemGroups.length > 1) {
        const summaryLines = problemGroups
          .map(
            (g) =>
              `${g.problem}: ${g.doctors.map((d) => d.doctor_name).join(' & ')}`
          )
          .join('; ');
        instruction = `Name ALL matched doctors (${summaryLines}) and ask which problem/doctor to book first.`;
      } else if (matches.length > 1) {
        const names = matches.map((d) => d.doctor_name).join(' & ');
        instruction = `Name ALL ${matches.length} matched doctors (${names}) and let caller choose.`;
      } else {
        instruction = `Match: ${matches[0].doctor_name}. Share name, days & timings.`;
      }

      return {
        response: {
          ok: true,
          matched_count: matches.length,
          problem_groups: problemGroups.map((g) => ({
            problem: g.problem,
            doctors: g.doctors.map((d) => d.doctor_name),
          })),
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

        // Only populate doctor_name if NOT already chosen by the caller in THIS call!
        // Never let a stray schedule lookup overwrite the doctor the caller chose in THIS call.
        if (!chosenInCall) {
          ctx.setDetails(
            mergeCollectedDetails(currentDetails, {
              doctor_name: doc.doctor_name,
            })
          );
        }

        const bookedSlots = cachedRepo
          ? cachedRepo.getBookedSlotsTodayAndTomorrow(doc.doctor_name)
          : [];

        const mismatchedChosenDoctor =
          Boolean(chosenInCall) &&
          doc.doctor_name.toLowerCase() !== chosenInCall.toLowerCase();

        return {
          response: {
            ok: true,
            found: true,
            doctor: {
              doctor_name: doc.doctor_name,
              specializations: doc.specializations_text,
              consultation_days: doc.consultation_days,
              consultation_timings: doc.consultation_timings,
              consultation_fee: doc.consultation_fee,
            },
            booked_slots_today_and_tomorrow: bookedSlots,
            ...(mismatchedChosenDoctor
              ? {
                  selected_doctor_in_this_call: chosenInCall,
                  instruction: `Note: caller chose ${chosenInCall} in THIS call. Do NOT switch to ${doc.doctor_name} unless the caller explicitly asks to change doctor.`,
                }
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
      const service = String(args.service || '').trim();
      const doctorName = String(
        args.doctor_name ?? captured.doctor_name ?? ''
      ).trim();
      const rawDate = String(args.date || '').trim();
      const resolvedDate =
        /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
          ? rawDate
          : (resolveDateFromSpeech(rawDate) ?? rawDate);
      const date = resolvedDate.trim();
      const time = String(args.time || '').trim();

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

        if (ctx.isReconfirmationRequired?.()) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'reconfirmation_required',
              summary_to_confirm: summaryToConfirm,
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
              error: `SAVE BLOCKED: Doctor "${doctorName}" does not match "${capturedDoctor}" chosen in THIS call. Never copy a doctor from a previous booking.`,
            },
            summary: `Blocked save_booking: doctor mismatch (got "${doctorName}", expected "${capturedDoctor}")`,
            bookingsChanged: false,
            cached: true,
          };
        }

        if (normalizeDateKey(date) !== normalizeDateKey(captured.date)) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'date_mismatch',
              expected_date: captured.date,
              expected_readable_date: formatReadableCalendarDate(captured.date),
              summary_to_confirm: summaryToConfirm,
              error: `SAVE BLOCKED: Date "${date}" does not match the caller's latest date in THIS call (${captured.date} / ${formatReadableCalendarDate(captured.date)}). Re-confirm "${summaryToConfirm}" and save with "${captured.date}".`,
            },
            summary: `Blocked save_booking: date mismatch (got "${date}", expected "${captured.date}")`,
            bookingsChanged: false,
            cached: true,
          };
        }

        if (normalizeSlotTimeKey(time) !== normalizeSlotTimeKey(captured.time)) {
          return {
            response: {
              ok: false,
              do_not_confirm: true,
              blocked_reason: 'time_mismatch',
              expected_time: captured.time,
              summary_to_confirm: summaryToConfirm,
              error: `SAVE BLOCKED: Time "${time}" does not match the caller's latest time in THIS call (${captured.time}). Re-confirm "${summaryToConfirm}" and save with "${captured.time}".`,
            },
            summary: `Blocked save_booking: time mismatch (got "${time}", expected "${captured.time}")`,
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

      if (!service || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !time) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            error:
              'Service/problem, an explicit calendar date (YYYY-MM-DD), and preferred time are all required before saving.',
          },
          summary: 'Validation: missing service, valid calendar date, or time',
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

      const createInput = {
        patient_name: name,
        age,
        phone: authoritativePhone,
        service_or_problem: service,
        doctor_name: authoritativeDoctor,
        appointment_date: date,
        appointment_time: time,
        source: 'agent_call' as const,
        full_transcript: ctx.getTranscript(),
      };

      const result = cachedRepo
        ? await cachedRepo.createAppointmentFast(createInput)
        : await ctx.repo.createAppointment(createInput);

      if (result.conflict || !result.booking) {
        const conflict = result.conflict;
        return {
          response: {
            ok: false,
            conflict: true,
            do_not_confirm: true,
            error: conflict
              ? `SLOT BLOCKED (double-booking prevented): ${conflict.doctor_name || hospitalName} already has an appointment on ${conflict.appointment_date} (${formatReadableCalendarDate(conflict.appointment_date)}) at ${conflict.appointment_time}. DO NOT say booked or confirmed — politely tell the caller this slot is unavailable and ask for another date or time.`
              : 'SLOT BLOCKED: That appointment slot is unavailable. DO NOT say booked or confirmed — ask the caller for another preferred time.',
          },
          summary: `Blocked double-booking on ${date} at ${time}${authoritativeDoctor ? ` (${authoritativeDoctor})` : ''}`,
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
      return {
        response: {
          ok: true,
          booking_id: created.id,
          status: created.status,
          booking: {
            id: created.id,
            patient_name: created.patient_name,
            age: created.age,
            phone: created.phone,
            service_or_problem: created.service_or_problem,
            doctor_name: created.doctor_name,
            appointment_date: created.appointment_date,
            readable_date: readableDate,
            appointment_time: created.appointment_time,
            status: created.status,
          },
          exact_readback: {
            patient_name: created.patient_name,
            doctor_name: created.doctor_name,
            appointment_date: created.appointment_date,
            readable_date: readableDate,
            appointment_time: created.appointment_time,
          },
          instruction: `Booking SAVED (${created.id}). Read back EXACTLY these saved details once: ${created.patient_name}, ${created.doctor_name || hospitalName}, ${readableDate} at ${created.appointment_time}. Then thank the caller and stop.`,
        },
        summary: `Saved booking ${created.id} for ${created.patient_name} (${created.appointment_date} at ${created.appointment_time})`,
        booking: created,
        action: 'created',
        bookingsChanged: true,
        cached: Boolean(cachedRepo),
      };
    }

    case 'find_booking': {
      const phone = typeof args.phone === 'string' ? args.phone.trim() : '';
      const name = typeof args.name === 'string' ? args.name.trim() : '';

      if (!phone && !name) {
        return {
          response: {
            ok: false,
            error:
              'Please provide at least a phone number or patient name to search.',
          },
          summary: 'Find booking required phone or name',
          bookingsChanged: false,
          cached: cachedWarm,
        };
      }

      const matches = await ctx.repo.findAppointments({
        phone: phone || undefined,
        name: name || undefined,
        includeCancelled: true,
      });

      const activeMatches = matches.filter((m) => m.status !== 'cancelled');
      const primary = activeMatches[0] ?? matches[0];
      const currentDetails = ctx.getDetails();

      // FIX 1 (HEADLINE BUG): PREVIOUS BOOKINGS ARE STRICTLY READ-ONLY REFERENCE!
      // NEVER copy age, phone, service, doctor_name, date, or time from previous bookings into
      // collectedState. Only record matchedBookingId when caller explicitly wants reschedule/cancel/followup.
      const isExistingBookingFlow =
        ctx.mode === 'followup' ||
        currentDetails.intent === 'reschedule' ||
        currentDetails.intent === 'cancel';

      if (primary && isExistingBookingFlow) {
        ctx.setDetails(
          mergeCollectedDetails(currentDetails, {
            matchedBookingId: primary.id,
          })
        );
      }

      const instruction = isExistingBookingFlow
        ? 'Previous booking(s) returned for reschedule/cancel reference ONLY. Confirm the target booking ID with the caller before updating or cancelling.'
        : 'READ-ONLY REFERENCE ONLY: Caller is booking a NEW appointment. NEVER copy or inherit age, phone, problem, doctor, date, or time from these previous bookings — collect every detail fresh from THIS call.';

      return {
        response: {
          ok: true,
          read_only_reference: true,
          count: matches.length,
          bookings: matches.map((b) => ({
            id: b.id,
            patient_name: b.patient_name,
            age: b.age,
            phone: b.phone,
            service_or_problem: b.service_or_problem,
            doctor_name: b.doctor_name,
            appointment_date: b.appointment_date,
            appointment_time: b.appointment_time,
            status: b.status,
          })),
          instruction,
        },
        summary:
          matches.length > 0
            ? `Found ${matches.length} read-only previous booking(s) for ${phone || name}`
            : `No booking found in MongoDB for ${phone || name}`,
        booking: primary,
        bookingsChanged: false,
        cached: cachedWarm,
      };
    }

    case 'update_booking': {
      const id = String(
        args.id ||
          ctx.followupAppointmentId ||
          ctx.getDetails().matchedBookingId ||
          ''
      ).trim();
      const rawNewDate = String(args.new_date || '').trim();
      const newDate = /^\d{4}-\d{2}-\d{2}$/.test(rawNewDate)
        ? rawNewDate
        : (resolveDateFromSpeech(rawNewDate) ?? rawNewDate).trim();
      const newTime = String(args.new_time || '').trim();
      const doctorName =
        typeof args.doctor_name === 'string' && args.doctor_name.trim()
          ? args.doctor_name.trim()
          : undefined;

      if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(newDate) || !newTime) {
        return {
          response: {
            ok: false,
            do_not_confirm: true,
            error:
              'Booking id, a valid calendar new_date (YYYY-MM-DD), and new_time are required to reschedule.',
          },
          summary: 'Validation: missing id, valid new_date, or new_time',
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
      // Never allow a booking flow to cancel an appointment unless caller explicitly requested cancellation
      if (ctx.mode === 'inbound' && ctx.getDetails().intent === 'booking') {
        const callerExplicitCancel = ctx
          .getTranscript()
          .some(
            (e) =>
              e.speaker === 'caller' &&
              /\b(?:cancel|cancellation|radd)\b|(?:कैंसल|कॅन्सल|रद्द)/iu.test(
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

      const id = String(
        args.id ||
          ctx.followupAppointmentId ||
          ctx.getDetails().matchedBookingId ||
          ''
      ).trim();
      if (!id) {
        return {
          response: {
            ok: false,
            error: 'Booking id is required to cancel an appointment.',
          },
          summary: 'Validation: missing booking id for cancellation',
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

      return {
        response: {
          ok: true,
          booking_id: cancelled.id,
          status: cancelled.status,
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
