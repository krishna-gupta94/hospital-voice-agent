import type {
  CollectedDetails,
  ConversationIntent,
  HospitalSettings,
} from '../../shared/types';

interface CollectedDetailsPanelProps {
  details: CollectedDetails;
  settings: HospitalSettings | null;
}

const INTENT_LABELS: Record<ConversationIntent, string> = {
  unknown: 'Listening for intent',
  booking: 'New Appointment',
  reschedule: 'Reschedule Existing',
  cancel: 'Cancel Appointment',
  inquiry: 'Hospital / Doctor Inquiry',
  followup: 'No-Show Follow-Up',
};

export function CollectedDetailsPanel({
  details,
  settings,
}: CollectedDetailsPanelProps) {
  const serviceHint =
    settings && settings.services.length > 0
      ? settings.services.slice(0, 3).join(', ')
      : 'Service or health concern described by caller';

  const fields = [
    {
      step: '01',
      label: 'Full Name',
      value: details.name || null,
      hint: 'First and last name required',
      mono: false,
    },
    {
      step: '02',
      label: 'Patient Age',
      value: details.age ? `${details.age} yrs` : null,
      hint: 'Patient age in years',
      mono: true,
    },
    {
      step: '03',
      label: 'Phone Number',
      value: details.phone || null,
      hint: details.phone
        ? 'Verified digit by digit'
        : '10-digit contact number',
      mono: true,
    },
    {
      step: '04',
      label: 'Service / Problem',
      value: details.service || null,
      hint: details.doctor_name
        ? `Doctor: ${details.doctor_name}`
        : serviceHint,
      mono: false,
    },
    {
      step: '05',
      label: 'Preferred Date',
      value: details.date || null,
      hint: 'Supports aaj, kal, parso',
      mono: true,
    },
    {
      step: '06',
      label: 'Preferred Time',
      value: details.time || null,
      hint: 'Checked for slot conflicts before saving',
      mono: true,
    },
  ];

  const completedCount = [
    details.name,
    details.age,
    details.phone,
    details.service,
    details.date,
    details.time,
  ].filter(Boolean).length;

  return (
    <section
      aria-label="Live Collected Appointment Details"
      className="bg-white border border-slate-200 rounded-xl flex flex-col h-full"
    >
      <div className="p-5 sm:p-6 border-b border-slate-200">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-900">
            Collected Details
          </h2>
          <span className="font-mono text-xs text-slate-600 tabular-nums">
            {completedCount} / 6 captured
          </span>
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-600">
          <span>Intent: {INTENT_LABELS[details.intent]}</span>
          {details.doctor_name && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-slate-800 font-medium">
                {details.doctor_name}
              </span>
            </>
          )}
          {details.matchedBookingId && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-teal-800 font-medium">
                {details.matchedBookingId}
              </span>
            </>
          )}
          {details.confirmed && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-emerald-700 font-semibold">Confirmed</span>
            </>
          )}
        </div>
      </div>

      <dl
        data-testid="collected-details"
        className="flex-1 divide-y divide-slate-100 px-5 sm:px-6"
      >
        {fields.map((field) => (
          <div
            key={field.step}
            className="py-3.5 flex items-start justify-between gap-4"
          >
            <dt className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-slate-400 tabular-nums">
                  {field.step}
                </span>
                <span className="text-sm font-medium text-slate-700">
                  {field.label}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-500 pl-6">{field.hint}</p>
            </dt>
            <dd
              className={`text-right text-sm max-w-[55%] break-words ${
                field.value
                  ? field.mono
                    ? 'font-mono font-medium text-slate-900 tabular-nums'
                    : 'font-medium text-slate-900'
                  : 'text-slate-400'
              }`}
            >
              {field.value ?? 'Pending'}
            </dd>
          </div>
        ))}

        {details.noShowReason && (
          <div className="py-3.5 flex items-start justify-between gap-4">
            <dt className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-slate-400 tabular-nums">
                  07
                </span>
                <span className="text-sm font-medium text-slate-700">
                  No-Show Reason
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-500 pl-6">
                Recorded during follow-up call
              </p>
            </dt>
            <dd className="text-right text-sm max-w-[55%] break-words font-medium text-slate-900">
              {details.noShowReason}
            </dd>
          </div>
        )}
      </dl>

      <div className="px-5 sm:px-6 py-3.5 border-t border-slate-100 bg-slate-50/70 rounded-b-xl text-xs text-slate-600">
        Confirmed appointments are written directly to MongoDB and sync live to
        the Admin Portal.
      </div>
    </section>
  );
}
