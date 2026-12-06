export function ArchitectureGuide() {
  return (
    <section
      aria-label="Phase 1 Multi-Clinic MongoDB Architecture and Phase 2 Extension Points"
      className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-8"
    >
      <div>
        <h1 className="text-xl font-semibold text-slate-900">
          Multi-Clinic Phase 1 Architecture &amp; Phase 2 Extension Points
        </h1>
        <p className="mt-2 text-sm text-slate-600 max-w-3xl leading-relaxed">
          The same codebase serves any clinic or hospital through MongoDB-stored
          clinic profiles via Mongoose (
          <code className="font-mono text-slate-800">clinics</code>,{' '}
          <code className="font-mono text-slate-800">doctors</code>,{' '}
          <code className="font-mono text-slate-800">appointments</code>,{' '}
          <code className="font-mono text-slate-800">followup_calls</code>, and{' '}
          <code className="font-mono text-slate-800">portal_auth</code>). Phase 1
          runs strictly on localhost with Gemini Live API as the only external
          connection.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-2 border-t border-slate-100">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            01. MongoDB + Live Admin Portal Sync
          </h2>
          <p className="mt-2 text-xs text-slate-600 leading-relaxed">
            Both the Gemini Live voice receptionist and the clinic-scoped Admin
            Portal read and write the exact same MongoDB collections. Doctors
            added or toggled in the portal sync immediately to the voice agent,
            and live call transcripts and bookings stream over{' '}
            <code className="font-mono text-slate-800">/ws/portal</code>.
          </p>
        </div>

        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            02. Phase 2 Telephony &amp; Outbound Bridge
          </h2>
          <p className="mt-2 text-xs text-slate-600 leading-relaxed">
            Implement{' '}
            <code className="font-mono text-slate-800">AudioTransport</code> and{' '}
            <code className="font-mono text-slate-800">OutboundCallBridge</code>{' '}
            in{' '}
            <code className="font-mono text-slate-800">
              server/integrations/telephony/
            </code>{' '}
            for Exotel, Plivo, or Twilio. In Phase 1, one-click &quot;Call
            karo&quot; and automatic no-show follow-ups run strictly in local
            browser test mode.
          </p>
        </div>

        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            03. Phase 2 Calendar &amp; Sheets Sync Slot
          </h2>
          <p className="mt-2 text-xs text-slate-600 leading-relaxed">
            Implement{' '}
            <code className="font-mono text-slate-800">BookingSyncHook</code> in{' '}
            <code className="font-mono text-slate-800">
              server/integrations/sync/
            </code>{' '}
            to mirror confirmed bookings by{' '}
            <code className="font-mono">clinic_id</code> into each clinic&apos;s
            Google Calendar or Google Sheet while keeping MongoDB as the primary
            system of record.
          </p>
        </div>
      </div>

      <div className="pt-4 border-t border-slate-100">
        <h2 className="text-sm font-semibold text-slate-900">
          Recommended Local Acceptance Test Script
        </h2>
        <ol className="mt-3 space-y-2 text-xs text-slate-700 list-decimal list-inside leading-relaxed">
          <li>
            Start local MongoDB (for example{' '}
            <code className="font-mono">
              docker run -d --name clinicvoice-mongo -p 27017:27017 mongo:7
            </code>
            ) and verify the top MongoDB banner clears.
          </li>
          <li>
            Open <strong>Admin Portal</strong>, select a clinic profile, create
            your passcode on first run, and inspect the 4 live appointment groups
            (Completed, Not Arrived, Rescheduled, Follow-Up Pending).
          </li>
          <li>
            Add a new doctor in <strong>Doctors Directory</strong> with specific
            specializations and timings, then switch to <strong>Live Desk</strong>{' '}
            and ask the voice agent who treats that problem — verify it answers
            directly from the live MongoDB doctor list.
          </li>
          <li>
            Book an appointment via voice or Admin Portal, then try booking the
            exact same doctor, date, and time again — verify double-booking is
            blocked cleanly.
          </li>
          <li>
            Click <strong>Call karo</strong> on a not-arrived appointment to queue
            a follow-up in one click, then press{' '}
            <strong>Run Browser Test Call</strong> to test the follow-up voice
            conversation and record a no-show reason or reschedule.
          </li>
          <li>
            Create an appointment scheduled 2 minutes in the future with{' '}
            <strong>Auto-Call: ON</strong> and <strong>0 grace minutes</strong>,
            leave it un-ticked, and verify the scheduler triggers a follow-up task
            automatically once the time passes (never for completed/cancelled rows
            and never twice).
          </li>
        </ol>
      </div>
    </section>
  );
}
