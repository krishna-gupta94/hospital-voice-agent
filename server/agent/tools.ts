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
import type { BookingSyncHook } from '../integrations/sync/syncHook';
import { getSpokenHospitalName } from './systemPrompt';
import {
  isFullName,
  isValidPhone,
  mergeCollectedDetails,
  normalizePhoneDigits,
  parseAge,
} from './detailExtractor';

export function buildAgentFunctionDeclarations(
  settings: HospitalSettings,
  _mode: CallMode = 'inbound',
  options?: { nonBlocking?: boolean }
): FunctionDeclaration[] {
  const hospitalName = getSpokenHospitalName(settings);
  const declarations: FunctionDeclaration[] = [
    {
      name: 'update_collected_details',
      description:
        'Updates the receptionist screen and Admin Portal live as each patient detail is collected or confirmed during the call. Call this whenever you learn or update any detail.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          intent: {
            type: Type.STRING,
            description:
              'Caller intent: "booking", "reschedule", "cancel", "inquiry", "followup", or "unknown".',
          },
          name: {
            type: Type.STRING,
            description: 'Patient full name collected so far.',
          },
          age: {
            type: Type.STRING,
            description: 'Patient age in years collected so far.',
          },
          phone: {
            type: Type.STRING,
            description: 'Patient contact phone number collected so far.',
          },
          service: {
            type: Type.STRING,
            description: `Requested service or health concern for ${hospitalName}.`,
          },
          doctor_name: {
            type: Type.STRING,
            description: 'Preferred or matched doctor name (if any).',
          },
          date: {
            type: Type.STRING,
            description:
              'Preferred appointment date (e.g. 2026-12-06 or Tomorrow, Dec 6).',
          },
          time: {
            type: Type.STRING,
            description: 'Preferred appointment time (e.g. 11:30 AM).',
          },
          no_show_reason: {
            type: Type.STRING,
            description:
              'Reason the patient missed their appointment (for follow-up calls).',
          },
          confirmed: {
            type: Type.BOOLEAN,
            description:
              'True once the caller has explicitly confirmed the full appointment summary.',
          },
        },
      },
    },
    {
      name: 'get_doctors_for_problem',
      description: `Looks up ACTIVE doctors in ${hospitalName}'s live MongoDB directory whose specializations match the caller's spoken health problem or specialty. Always call this before recommending a doctor.`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          problem_or_specialization: {
            type: Type.STRING,
            description:
              'Symptom, health concern, or specialization asked by the caller.',
          },
        },
        required: ['problem_or_specialization'],
      },
    },
    {
      name: 'get_doctor_schedule',
      description: `Gets live consultation days, timings, specializations, and fee for a specific active doctor (or all active doctors if doctor_name is omitted) from ${hospitalName}'s MongoDB directory.`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          doctor_name: {
            type: Type.STRING,
            description:
              'Optional doctor name to look up. Leave empty to list all active doctors.',
          },
        },
      },
    },
    {
      name: 'save_booking',
      description: `Saves a new appointment into MongoDB for ${hospitalName} after checking for doctor+slot double-booking conflicts. Call ONLY AFTER collecting all patient details, repeating the full summary once, and receiving explicit confirmation ("yes"/"haan") from the caller.`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: {
            type: Type.STRING,
            description: 'Patient full name (first and last name).',
          },
          age: {
            type: Type.NUMBER,
            description: 'Patient age in years (integer).',
          },
          phone: {
            type: Type.STRING,
            description: 'Confirmed 10+ digit contact phone number.',
          },
          service: {
            type: Type.STRING,
            description: `Service needed or health concern described at ${hospitalName}.`,
          },
          doctor_name: {
            type: Type.STRING,
            description:
              'Optional doctor name chosen by the caller or matched from the live directory.',
          },
          date: {
            type: Type.STRING,
            description:
              'Confirmed appointment date resolved from relative words (YYYY-MM-DD preferred).',
          },
          time: {
            type: Type.STRING,
            description: 'Confirmed appointment time (e.g. 11:30 AM, 4:00 PM).',
          },
        },
        required: ['name', 'age', 'phone', 'service', 'date', 'time'],
      },
    },
    {
      name: 'find_booking',
      description: `Finds an existing appointment in MongoDB for ${hospitalName} by phone number and/or patient name so you can reschedule or cancel it.`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          phone: {
            type: Type.STRING,
            description: 'Caller contact phone number.',
          },
          name: {
            type: Type.STRING,
            description: 'Optional patient full or partial name.',
          },
        },
      },
    },
    {
      name: 'update_booking',
      description: `Reschedules an existing appointment in MongoDB at ${hospitalName} to a new date and time after checking for doctor+slot conflicts. Call ONLY AFTER repeating the new summary and receiving explicit caller confirmation.`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          id: {
            type: Type.STRING,
            description:
              'Existing appointment ID returned by find_booking or provided in a follow-up call (e.g. APT-...).',
          },
          new_date: {
            type: Type.STRING,
            description:
              'Confirmed new appointment date (YYYY-MM-DD preferred).',
          },
          new_time: {
            type: Type.STRING,
            description: 'Confirmed new appointment time (e.g. 11:30 AM).',
          },
          doctor_name: {
            type: Type.STRING,
            description: 'Optional updated doctor name if changed.',
          },
        },
        required: ['id', 'new_date', 'new_time'],
      },
    },
    {
      name: 'cancel_booking',
      description: `Marks an existing appointment in MongoDB at ${hospitalName} as cancelled (never deletes the record). Call ONLY AFTER repeating which appointment will be cancelled and receiving a clear "yes" / "haan".`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          id: {
            type: Type.STRING,
            description: 'Existing appointment ID returned by find_booking.',
          },
        },
        required: ['id'],
      },
    },
    {
      name: 'save_no_show_reason',
      description: `Records the patient's reason for missing their scheduled appointment during a no-show follow-up call at ${hospitalName}.`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          appointment_id: {
            type: Type.STRING,
            description: 'Missed appointment ID.',
          },
          reason: {
            type: Type.STRING,
            description:
              'Concise summary of why the patient could not arrive for the appointment.',
          },
        },
        required: ['appointment_id', 'reason'],
      },
    },
  ];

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
  const hospitalName = getSpokenHospitalName(ctx.settings);
  const callbackHint = ctx.settings.human_callback_number.trim()
    ? ` (${ctx.settings.human_callback_number.trim()})`
    : '';

  switch (toolName) {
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
          silent_update: true,
          collected_details: updated,
          next_missing_field: missingFields[0] ?? 'full summary confirmation',
          instruction:
            'Details saved to screen. Ask ONLY for next_missing_field once (never re-ask already collected fields). If you already spoke in this turn, stay silent and wait for the caller.',
        },
        summary: 'Updated live collected patient details',
        bookingsChanged: false,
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
        };
      }

      const matches = await ctx.repo.findDoctorsForProblem(problem);

      if (matches.length === 0) {
        return {
          response: {
            ok: true,
            matched_count: 0,
            doctors: [],
            instruction: `No active doctor in ${hospitalName}'s directory matched "${problem}". NEVER invent a doctor or specialty. Politely tell the caller and offer a callback from ${hospitalName}${callbackHint}.`,
          },
          summary: `Doctor directory lookup for "${problem}": no active match`,
          bookingsChanged: false,
        };
      }

      if (matches.length === 1) {
        ctx.setDetails(
          mergeCollectedDetails(ctx.getDetails(), {
            doctor_name: matches[0].doctor_name,
          })
        );
      }

      return {
        response: {
          ok: true,
          matched_count: matches.length,
          doctors: matches.map((d) => ({
            id: d.id,
            doctor_name: d.doctor_name,
            specializations: d.specializations_text,
            consultation_days: d.consultation_days,
            consultation_timings: d.consultation_timings,
            consultation_fee: d.consultation_fee,
          })),
        },
        summary: `Matched ${matches.length} active doctor(s) for "${problem}": ${matches
          .map((d) => d.doctor_name)
          .join(', ')}`,
        bookingsChanged: false,
      };
    }

    case 'get_doctor_schedule': {
      const doctorQuery = String(args.doctor_name ?? '').trim();

      if (doctorQuery) {
        const doc = await ctx.repo.findDoctorByName(doctorQuery);
        if (!doc) {
          return {
            response: {
              ok: true,
              found: false,
              doctor: null,
              instruction: `No active doctor named "${doctorQuery}" is listed at ${hospitalName}. NEVER guess timings or fees. Offer to check with the reception desk${callbackHint}.`,
            },
            summary: `Schedule lookup: "${doctorQuery}" not found among active doctors`,
            bookingsChanged: false,
          };
        }

        ctx.setDetails(
          mergeCollectedDetails(ctx.getDetails(), {
            doctor_name: doc.doctor_name,
          })
        );

        return {
          response: {
            ok: true,
            found: true,
            doctor: {
              id: doc.id,
              doctor_name: doc.doctor_name,
              specializations: doc.specializations_text,
              consultation_days: doc.consultation_days,
              consultation_timings: doc.consultation_timings,
              consultation_fee: doc.consultation_fee,
            },
          },
          summary: `Fetched schedule for ${doc.doctor_name} (${doc.consultation_days}, ${doc.consultation_timings})`,
          bookingsChanged: false,
        };
      }

      const activeDoctors = await ctx.repo.listDoctors({ activeOnly: true });

      return {
        response: {
          ok: true,
          count: activeDoctors.length,
          doctors: activeDoctors.map((d) => ({
            id: d.id,
            doctor_name: d.doctor_name,
            specializations: d.specializations_text,
            consultation_days: d.consultation_days,
            consultation_timings: d.consultation_timings,
            consultation_fee: d.consultation_fee,
          })),
        },
        summary: `Fetched live schedule for ${activeDoctors.length} active doctor(s)`,
        bookingsChanged: false,
      };
    }

    case 'save_booking': {
      const name = String(args.name || '').trim();
      const age = parseAge(args.age as string | number);
      const phoneRaw = String(args.phone || '').trim();
      const service = String(args.service || '').trim();
      const doctorName = String(
        args.doctor_name ?? ctx.getDetails().doctor_name ?? ''
      ).trim();
      const date = String(args.date || '').trim();
      const time = String(args.time || '').trim();

      if (!isFullName(name)) {
        return {
          response: {
            ok: false,
            error:
              'Full name (first and last name) is required before saving. Politely ask the caller for their full name.',
          },
          summary: 'Validation: requested full name before saving',
          bookingsChanged: false,
        };
      }

      if (age === null) {
        return {
          response: {
            ok: false,
            error: 'Valid patient age (1-120) is required before saving.',
          },
          summary: 'Validation: requested valid patient age',
          bookingsChanged: false,
        };
      }

      if (!isValidPhone(phoneRaw)) {
        return {
          response: {
            ok: false,
            error:
              'A valid phone number with at least 10 digits is required. Never guess digits—politely ask the caller to repeat the full number.',
          },
          summary: 'Validation: phone number had fewer than 10 digits',
          bookingsChanged: false,
        };
      }

      if (!service || !date || !time) {
        return {
          response: {
            ok: false,
            error:
              'Service/problem, preferred date, and preferred time are all required before saving.',
          },
          summary: 'Validation: missing service, date, or time',
          bookingsChanged: false,
        };
      }

      const result = await ctx.repo.createAppointment({
        patient_name: name,
        age,
        phone: normalizePhoneDigits(phoneRaw),
        service_or_problem: service,
        doctor_name: doctorName,
        appointment_date: date,
        appointment_time: time,
        source: 'agent_call',
        full_transcript: ctx.getTranscript(),
      });

      if (result.conflict || !result.booking) {
        const conflict = result.conflict;
        return {
          response: {
            ok: false,
            conflict: true,
            error: conflict
              ? `Double-booking prevented: ${conflict.doctor_name || hospitalName} already has an appointment on ${conflict.appointment_date} at ${conflict.appointment_time}. Politely tell the caller this time slot is unavailable and ask for another preferred time or date.`
              : 'That appointment slot is unavailable. Please ask the caller for another preferred time.',
          },
          summary: `Blocked double-booking on ${date} at ${time}${doctorName ? ` (${doctorName})` : ''}`,
          bookingsChanged: false,
        };
      }

      const created = result.booking;
      await ctx.syncHook.onBookingCreated(created);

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
            appointment_time: created.appointment_time,
            status: created.status,
          },
        },
        summary: `Saved booking ${created.id} for ${created.patient_name} (${created.appointment_date} at ${created.appointment_time})`,
        booking: created,
        action: 'created',
        bookingsChanged: true,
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
        };
      }

      const matches = await ctx.repo.findAppointments({
        phone: phone || undefined,
        name: name || undefined,
        includeCancelled: true,
      });

      const activeMatches = matches.filter((m) => m.status !== 'cancelled');
      const primary = activeMatches[0] ?? matches[0];

      if (primary) {
        ctx.setDetails(
          mergeCollectedDetails(ctx.getDetails(), {
            name: primary.patient_name,
            age: primary.age !== null ? String(primary.age) : '',
            phone: primary.phone,
            service: primary.service_or_problem,
            doctor_name: primary.doctor_name || undefined,
            date: primary.appointment_date,
            time: primary.appointment_time,
            matchedBookingId: primary.id,
          })
        );
      }

      return {
        response: {
          ok: true,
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
        },
        summary:
          matches.length > 0
            ? `Found ${matches.length} matching booking(s) for ${phone || name}`
            : `No booking found in MongoDB for ${phone || name}`,
        booking: primary,
        bookingsChanged: false,
      };
    }

    case 'update_booking': {
      const id = String(
        args.id ||
          ctx.followupAppointmentId ||
          ctx.getDetails().matchedBookingId ||
          ''
      ).trim();
      const newDate = String(args.new_date || '').trim();
      const newTime = String(args.new_time || '').trim();
      const doctorName =
        typeof args.doctor_name === 'string' && args.doctor_name.trim()
          ? args.doctor_name.trim()
          : undefined;

      if (!id || !newDate || !newTime) {
        return {
          response: {
            ok: false,
            error:
              'Booking id, new_date, and new_time are required to reschedule.',
          },
          summary: 'Validation: missing id, new_date, or new_time',
          bookingsChanged: false,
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
            error: `No booking found with id "${id}". Call find_booking first to get the exact booking id.`,
          },
          summary: `Reschedule failed: booking ${id} not found`,
          bookingsChanged: false,
        };
      }

      if (result.conflict || !result.booking) {
        const conflict = result.conflict;
        return {
          response: {
            ok: false,
            conflict: true,
            error: conflict
              ? `Double-booking prevented: ${conflict.doctor_name || hospitalName} is already booked on ${conflict.appointment_date} at ${conflict.appointment_time}. Politely ask the caller for another preferred time.`
              : 'That time slot is already booked. Ask for another preferred time.',
          },
          summary: `Blocked reschedule conflict for ${id} on ${newDate} at ${newTime}`,
          bookingsChanged: false,
        };
      }

      const updated = result.booking;
      await ctx.syncHook.onBookingRescheduled(updated);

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

      return {
        response: {
          ok: true,
          booking_id: updated.id,
          status: updated.status,
          doctor_name: updated.doctor_name,
          appointment_date: updated.appointment_date,
          appointment_time: updated.appointment_time,
        },
        summary: `Rescheduled ${updated.id} to ${updated.appointment_date} at ${updated.appointment_time}`,
        booking: updated,
        action: 'updated',
        bookingsChanged: true,
        followupsChanged: true,
      };
    }

    case 'cancel_booking': {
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
        };
      }

      await ctx.syncHook.onBookingCancelled(cancelled);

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
      };
    }

    default:
      return {
        response: { ok: false, error: `Unknown tool: ${toolName}` },
        summary: `Ignored unknown tool ${toolName}`,
        bookingsChanged: false,
      };
  }
}
