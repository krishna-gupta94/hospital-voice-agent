import type { BookingRecord } from '../../../shared/types.ts';

/**
 * Phase 2 extension hook for syncing local bookings to external destinations
 * (e.g. Google Calendar, Google Sheets) without changing the core voice agent.
 *
 * Phase 1 uses `LocalOnlySyncHook`, which guarantees zero outbound network calls.
 */
export interface BookingSyncHook {
  readonly name: string;
  onBookingCreated(booking: BookingRecord): Promise<void>;
  onBookingRescheduled(booking: BookingRecord): Promise<void>;
  onBookingCancelled(booking: BookingRecord): Promise<void>;
}

export class LocalOnlySyncHook implements BookingSyncHook {
  readonly name = 'local-only-phase-1';

  async onBookingCreated(_booking: BookingRecord): Promise<void> {
    // Phase 1: Bookings stay strictly in MongoDB (zero external calendar/sheet calls).
  }

  async onBookingRescheduled(_booking: BookingRecord): Promise<void> {
    // Phase 1: Bookings stay strictly in MongoDB (zero external calendar/sheet calls).
  }

  async onBookingCancelled(_booking: BookingRecord): Promise<void> {
    // Phase 1: Bookings stay strictly in MongoDB (zero external calendar/sheet calls).
  }
}
