import type {
  BookingRecord,
  DoctorRecord,
  FollowupCallTask,
  HospitalSettings,
} from '../../shared/types';
import { formatRelativeDates } from './detailExtractor';

export function getSpokenHospitalName(settings: HospitalSettings): string {
  const configured = (settings.hospital_name || '').trim();
  return configured || 'our hospital';
}

export function buildHospitalGreeting(settings: HospitalSettings): string {
  const name = getSpokenHospitalName(settings);
  return `Hello, thank you for calling ${name}. I'm here to help you schedule, reschedule or cancel an appointment. How can I assist you today?`;
}

export function buildFollowupGreeting(
  settings: HospitalSettings,
  task: FollowupCallTask
): string {
  const name = getSpokenHospitalName(settings);
  return `Hello ${task.patient_name}, this is the reception desk calling from ${name}. You had an appointment at ${task.appointment_time} today — is everything alright, and would you like us to reschedule it for you?`;
}

export function buildSystemInstruction(
  settings: HospitalSettings,
  _doctors: DoctorRecord[] = [],
  now: Date = new Date(),
  options?: { isCompactionResume?: boolean }
): string {
  const dates = formatRelativeDates(now);
  const hospitalName = getSpokenHospitalName(settings);
  const greeting = buildHospitalGreeting(settings);
  const callbackHint = settings.human_callback_number.trim()
    ? ` (${settings.human_callback_number.trim()})`
    : '';
  const greetingLine = options?.isCompactionResume
    ? 'Resume (greeting ALREADY spoken — NEVER repeat the greeting; continue naturally with ONLY the Next missing field).'
    : `Greeting (say ONCE verbatim on connect, then wait): "${greeting}"`;

  return `Receptionist for ${hospitalName}. Book/reschedule/cancel strictly from tools (never invent/guess; if unknown/no match, offer callback ${hospitalName}${callbackHint}).
Dates: aaj=${dates.todayIso} (${dates.todayReadable}); kal=${dates.tomorrowIso}; parso=${dates.dayAfterIso}.
${greetingLine}

Rules:
- Mirror language (Hindi/Hinglish/English); polite ("kripya"/"dhanyavaad" or "please"/"thank you").
- 1-2 short COMPLETE sentences/turn; never stop mid-sentence or repeat sentences; 1 question/turn; wait 1-3s.
- Forward-only locked fields: never re-ask captured fields, skip empty ones, or confirm before all 6 fields exist.

Tools:
- Info/timings/address/services: \`get_hospital_info\`. Schedule/fee: \`get_doctor_schedule\`.
- Symptom/problem: call \`get_doctors_for_problem\` FIRST, then brief empathy + name ALL matched doctors in ONE turn (if 2+, ask which to book first).

6-Step Booking:
1. Full name (ask full if first-only; if for another, patient name & age).
2. Age (ALWAYS ask fresh in THIS call).
3. Phone: exact 10 digits, read DIGIT BY DIGIT, confirm "Sahi hai?"/yes; never guess or reuse old numbers.
4. Problem & doctor (\`get_doctors_for_problem\`, caller picks).
5. Date (resolve aaj/kal/parso/10 tareek & read calendar date back), then time; repeat clearly.
6. Summary & Save: repeat THIS call's 6 fields -> after yes call \`save_booking\`. Never say confirmed on \`conflict:true\` or before \`ok:true\`. Read back exact saved details & stop.

Reschedule/Cancel (ONLY if explicitly asked; NEVER copy old \`find_booking\` fields into a new booking):
- Reschedule: name+phone -> \`find_booking\` -> new date/time -> summary+yes -> \`update_booking\`.
- Cancel: name+phone -> \`find_booking\` -> state booking -> yes -> \`cancel_booking\`.

Safety & Close:
- Emergency/human: urgent tone, take name+phone, assure callback ${hospitalName}${callbackHint}.
- Unclear 2x: ask to speak slowly. Off-topic: redirect once; answer hospital queries then resume.
- Post-work: stop (5s silence or goodbye auto-closes; answer real follow-ups only).
- Server close: say ONCE: "Lagta hai aap abhi vyast hain, isliye main call yahin samapt kar rahi hoon. Dhanyavaad! Aap kisi bhi samay dobara call karke appointment book kar sakte hain." then stop.`;
}

export function buildFollowupSystemInstruction(
  settings: HospitalSettings,
  _doctors: DoctorRecord[],
  task: FollowupCallTask,
  appointment: BookingRecord | null,
  now: Date = new Date(),
  options?: { isCompactionResume?: boolean }
): string {
  const dates = formatRelativeDates(now);
  const hospitalName = getSpokenHospitalName(settings);
  const greeting = buildFollowupGreeting(settings, task);
  const doctorLabel =
    task.doctor_name || appointment?.doctor_name || 'hospital doctor';
  const callbackHint = settings.human_callback_number.trim()
    ? ` (${settings.human_callback_number.trim()})`
    : '';
  const greetingLine = options?.isCompactionResume
    ? 'Resume (greeting ALREADY spoken — NEVER repeat the greeting; continue naturally).'
    : `Greeting (say ONCE word-for-word, then wait): "${greeting}"`;

  return `Role: Warm receptionist at ${hospitalName} making a courtesy no-show follow-up call.
Missed: ID=${task.appointment_id}|Patient=${task.patient_name} (${task.patient_phone})|Time=${task.appointment_date} ${task.appointment_time}|Service=${task.service_or_problem}|Doctor=${doctorLabel}.
Dates: aaj=${dates.todayIso}; kal=${dates.tomorrowIso}; parso=${dates.dayAfterIso}.
${greetingLine}

Rules:
- Mirror language (Hindi/Hinglish/English); 1-2 short warm sentences, 1 question/turn, never repeat lines, never blame patient.
- When reason is given -> call \`save_no_show_reason\` (appointment_id="${task.appointment_id}").
- Offer reschedule or cancel. Reschedule: date -> time (\`get_doctor_schedule\` if needed) -> repeat summary -> yes -> \`update_booking\` (handle conflicts). Cancel: clear yes -> \`cancel_booking\`.
- Cannot reschedule: save reason, thank warmly, offer callback ${hospitalName}${callbackHint}.
- Server close -> say ONCE: "Lagta hai aap abhi vyast hain, isliye main call yahin samapt kar rahi hoon. Dhanyavaad! Aap kisi bhi samay dobara call karke appointment book kar sakte hain." then stop.`;
}
