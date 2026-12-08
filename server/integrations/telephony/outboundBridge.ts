import type { FollowupCallTask } from '../../../shared/types.ts';

export interface OutboundCallDispatchResult {
  mode: 'phase1_browser_test' | 'phase2_telephony';
  dispatched: boolean;
  message: string;
}

/**
 * Modular OutboundCallBridge interface.
 *
 * Phase 1 uses BrowserTestOutboundBridge (local browser test mode only —
 * ZERO real phone calls, ZERO Exotel/Plivo/Twilio calls).
 *
 * Phase 2 plugs in an Exotel / Plivo / Twilio implementation of this exact
 * interface without touching the Admin Portal, scheduler, or Gemini Live agent.
 */
export interface OutboundCallBridge {
  readonly name: string;
  dispatchFollowupCall(
    task: FollowupCallTask
  ): Promise<OutboundCallDispatchResult>;
}

export class BrowserTestOutboundBridge implements OutboundCallBridge {
  readonly name = 'Phase 1 Local Browser Test Bridge';

  async dispatchFollowupCall(
    task: FollowupCallTask
  ): Promise<OutboundCallDispatchResult> {
    console.log(
      `[OutboundBridge:Phase1] Follow-up task ${task.id} queued for browser test mode ` +
        `(patient=${task.patient_name}, trigger=${task.trigger}, time=${task.appointment_time}). ` +
        `No external phone call dialed.`
    );
    return {
      mode: 'phase1_browser_test',
      dispatched: true,
      message: `Queued follow-up call for ${task.patient_name}. Open "Run Follow-Up Call" in Voice Desk to simulate the outbound call in your browser.`,
    };
  }
}
