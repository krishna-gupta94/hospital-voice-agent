import crypto from 'node:crypto';

/**
 * Meta WhatsApp Cloud API — Template Catalog & Helpers (Prompt 1 of 3)
 *
 * Ready-to-submit Meta templates (language: `hi`):
 *
 * 1. `appointment_confirmation` (Category: UTILITY | Meta India ref: ~₹0.115/msg)
 *    Body:
 *    "नमस्ते {{1}}, {{6}} में आपका अपॉइंटमेंट बुक हो गया है। Appointment ID: {{2}}, डॉक्टर: {{3}}, तारीख: {{4}}, समय: {{5}}। पता: {{7}}।"
 *
 * 2. `appointment_reminder` (Category: UTILITY | Meta India ref: ~₹0.115/msg)
 *    Body:
 *    "नमस्ते {{1}}, {{5}} में {{3}} के साथ आपका अपॉइंटमेंट {{4}} को है (ID: {{2}})। कृपया नीचे से बताएं:"
 *    Buttons (QUICK_REPLY):
 *      - "Main aa raha hoon"
 *      - "Cancel karna hai"
 *
 * 3. `review_request` (Category: switchable via WHATSAPP_REVIEW_TEMPLATE_CATEGORY, default UTILITY)
 *    Policy rules enforced:
 *      - Tied strictly to the specific completed visit (patient name, date, doctor).
 *      - Sent equally to ALL completed patients (no sentiment filtering).
 *      - ZERO discount, incentive, coupon, screenshot, or reward wording anywhere.
 *    Body:
 *    "नमस्ते {{1}}, आपकी {{2}} को {{3}} के साथ visit कैसी रही? अपने अनुभव के बारे में Google पर review साझा कर सकते हैं।"
 *    Button (URL): "Review dein" -> {{googleReviewLink}}
 *
 * 4. `return_visit_coupon` (Category: MARKETING | Meta India ref: ~₹0.86/msg)
 *    Policy rules enforced:
 *      - Completely separate from review requests.
 *      - ZERO review, rating, star, or screenshot wording anywhere.
 *    Body:
 *    "नमस्ते {{1}}, {{2}} में आने के लिए धन्यवाद। आपके अगले visit पर {{3}}% की छूट। कूपन कोड: {{4}}। वैधता: {{5}} तक।"
 *
 * 5. `doctor_delay_notice` (Category: UTILITY)
 *    Body:
 *    "नमस्ते {{1}}, {{2}} में आज {{3}} लगभग {{4}} देर से उपलब्ध होंगे (नया अनुमानित समय: {{5}})। असुविधा के लिए खेद है। ID: {{6}}।"
 *
 * 6. `doctor_absent_notice` (Category: UTILITY)
 *    Body:
 *    "नमस्ते {{1}}, {{2}} में {{3}} आज ({{4}}) उपलब्ध नहीं रहेंगे। आपका अपॉइंटमेंट (ID: {{5}}) रद्द नहीं हुआ है; नई तारीख के लिए कृपया हमें कॉल करें।"
 *
 * 7. `hospital_location` (Category: UTILITY | Header: LOCATION | Prompt 3 of 3)
 *    Header: LOCATION (filled at send time with hospital latitude, longitude, name, address)
 *    Body:
 *    "यह {{1}} की location है। पता: {{2}}। Google Maps पर रास्ता देखें: {{3}}"
 */

export const WHATSAPP_TEMPLATE_NAMES = {
  confirmation: 'appointment_confirmation',
  reminder: 'appointment_reminder',
  review: 'review_request',
  coupon: 'return_visit_coupon',
  doctorDelay: 'doctor_delay_notice',
  doctorAbsent: 'doctor_absent_notice',
  location: 'hospital_location',
} as const;

export const REMINDER_BUTTON_CONFIRM_ID = 'confirm_coming';
export const REMINDER_BUTTON_CONFIRM_TITLE = 'Main aa raha hoon';
export const REMINDER_BUTTON_CANCEL_ID = 'cancel_appointment';
export const REMINDER_BUTTON_CANCEL_TITLE = 'Cancel karna hai';

export interface MetaTemplateCatalogEntry {
  name: string;
  language: 'hi';
  category: 'UTILITY' | 'MARKETING';
  components: Array<Record<string, unknown>>;
}

export function buildMetaTemplateSubmissionCatalog(
  reviewCategory: 'UTILITY' | 'MARKETING' = 'UTILITY'
): MetaTemplateCatalogEntry[] {
  return [
    {
      name: WHATSAPP_TEMPLATE_NAMES.confirmation,
      language: 'hi',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text: 'नमस्ते {{1}}, {{6}} में आपका अपॉइंटमेंट बुक हो गया है। Appointment ID: {{2}}, डॉक्टर: {{3}}, तारीख: {{4}}, समय: {{5}}। पता: {{7}}।',
          example: {
            body_text: [
              [
                'राहुल शर्मा',
                '20261222-01-001',
                'Dr. Rajesh Verma',
                '22 Dec 2026',
                '10:30 AM',
                'Rohilkhand Hospital',
                'Civil Lines, Bareilly',
              ],
            ],
          },
        },
      ],
    },
    {
      name: WHATSAPP_TEMPLATE_NAMES.reminder,
      language: 'hi',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text: 'नमस्ते {{1}}, {{5}} में {{3}} के साथ आपका अपॉइंटमेंट {{4}} को है (ID: {{2}})। कृपया नीचे से बताएं:',
          example: {
            body_text: [
              [
                'राहुल शर्मा',
                '20261222-01-001',
                'Dr. Rajesh Verma',
                '10:30 AM',
                'Rohilkhand Hospital',
              ],
            ],
          },
        },
        {
          type: 'BUTTONS',
          buttons: [
            { type: 'QUICK_REPLY', text: REMINDER_BUTTON_CONFIRM_TITLE },
            { type: 'QUICK_REPLY', text: REMINDER_BUTTON_CANCEL_TITLE },
          ],
        },
      ],
    },
    {
      name: WHATSAPP_TEMPLATE_NAMES.review,
      language: 'hi',
      category: reviewCategory,
      components: [
        {
          type: 'BODY',
          text: 'नमस्ते {{1}}, आपकी {{2}} को {{3}} के साथ visit कैसी रही? अपने अनुभव के बारे में Google पर review साझा कर सकते हैं।',
          example: {
            body_text: [['राहुल शर्मा', '22 Dec 2026', 'Dr. Rajesh Verma']],
          },
        },
        {
          type: 'BUTTONS',
          buttons: [
            {
              type: 'URL',
              text: 'Review dein',
              url: 'https://search.google.com/local/writereview?placeid={{1}}',
              example: ['ChIJexamplePlaceId'],
            },
          ],
        },
      ],
    },
    {
      name: WHATSAPP_TEMPLATE_NAMES.coupon,
      language: 'hi',
      category: 'MARKETING',
      components: [
        {
          type: 'BODY',
          text: 'नमस्ते {{1}}, {{2}} में आने के लिए धन्यवाद। आपके अगले visit पर {{3}}% की छूट। कूपन कोड: {{4}}। वैधता: {{5}} तक।',
          example: {
            body_text: [
              ['राहुल शर्मा', 'Rohilkhand Hospital', '5', 'DOC-7K4P9X', '22 Mar 2027'],
            ],
          },
        },
      ],
    },
    {
      name: WHATSAPP_TEMPLATE_NAMES.doctorDelay,
      language: 'hi',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text: 'नमस्ते {{1}}, {{2}} में आज {{3}} लगभग {{4}} देर से उपलब्ध होंगे (नया अनुमानित समय: {{5}})। असुविधा के लिए खेद है। ID: {{6}}।',
          example: {
            body_text: [
              [
                'राहुल शर्मा',
                'Rohilkhand Hospital',
                'Dr. Rajesh Verma',
                '30 मिनट',
                '11:00 AM',
                '20261222-01-001',
              ],
            ],
          },
        },
      ],
    },
    {
      name: WHATSAPP_TEMPLATE_NAMES.doctorAbsent,
      language: 'hi',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text: 'नमस्ते {{1}}, {{2}} में {{3}} आज ({{4}}) उपलब्ध नहीं रहेंगे। आपका अपॉइंटमेंट (ID: {{5}}) रद्द नहीं हुआ है; नई तारीख के लिए कृपया हमें कॉल करें।',
          example: {
            body_text: [
              [
                'राहुल शर्मा',
                'Rohilkhand Hospital',
                'Dr. Rajesh Verma',
                '22 Dec 2026',
                '20261222-01-001',
              ],
            ],
          },
        },
      ],
    },
    {
      name: WHATSAPP_TEMPLATE_NAMES.location,
      language: 'hi',
      category: 'UTILITY',
      components: [
        {
          type: 'HEADER',
          format: 'LOCATION',
        },
        {
          type: 'BODY',
          text: 'यह {{1}} की location है। पता: {{2}}। Google Maps पर रास्ता देखें: {{3}}',
          example: {
            body_text: [
              [
                'Rohilkhand Hospital',
                'Civil Lines, Bareilly',
                'https://maps.google.com/?q=28.3670,79.4304',
              ],
            ],
          },
        },
      ],
    },
  ];
}

export const WHATSAPP_REVIEW_FORBIDDEN_WORDS =
  /\b(discount|coupon|offer|reward|incentive|cashback|free|chhoot|chut|screenshot|gift|voucher|5\s*star|five\s*star)\b|(छूट|कूपन|इनाम|ऑफर|स्क्रीनशॉट)/iu;

export const WHATSAPP_COUPON_FORBIDDEN_WORDS =
  /\b(review|rating|rate\s+us|star|stars|screenshot|google\s+review|feedback)\b|(रिव्यू|रेटिंग|स्टार|स्क्रीनशॉट)/iu;

export const WHATSAPP_CONSENT_LINE_HI =
  'आपके नंबर पर WhatsApp पर confirmation भी भेज दिया जाएगा।';

/** Extract canonical 10-digit Indian mobile number for storage/opt-out comparison. */
export function normalizeIndianPhone10(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

/** Normalize Indian phone number to Meta Cloud API format: `91<10digits>`. */
export function normalizePhoneForMeta(raw: string): string | null {
  const ten = normalizeIndianPhone10(raw);
  if (!/^[6-9]\d{9}$/.test(ten) && !/^\d{10}$/.test(ten)) {
    return null;
  }
  return `91${ten}`;
}

/** Mask middle digits for Admin WhatsApp logs (e.g. `9876543210` -> `98****3210`). */
export function maskPhoneNumber(raw: string): string {
  const ten = normalizeIndianPhone10(raw);
  if (ten.length === 10) {
    return `${ten.slice(0, 2)}****${ten.slice(6)}`;
  }
  if (ten.length >= 6) {
    return `${ten.slice(0, 2)}****${ten.slice(-2)}`;
  }
  return '****';
}

/** Detect inbound opt-out keywords: STOP / बंद करो / band karo. */
export function isWhatsAppOptOutText(raw: string): boolean {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return false;
  if (text === 'stop' || text === 'unsubscribe' || text === 'band karo') {
    return true;
  }
  if (/^(?:please\s+)?stop(?:\s+messages?|\s+whatsapp)?[.!]*$/i.test(text)) {
    return true;
  }
  if (/\bband\s+karo\b/i.test(text)) {
    return true;
  }
  if (/बंद\s*करो|मैसेज\s*बंद|व्हाट्स[ऐए]प\s*बंद/u.test(raw)) {
    return true;
  }
  return false;
}

/** Detect caller objection to WhatsApp messages during a live voice call. */
export function isCallerWhatsAppObjection(raw: string): boolean {
  const text = String(raw || '').trim();
  if (!text) return false;
  return /\b(?:no\s+whatsapp|don'?t\s+(?:send|message).{0,15}whatsapp|whatsapp\s+(?:mat\s+bhej(?:na|o|iye|ega)?|nahi\s+chahiye|band\s+kar(?:o|na|do|de)?)|stop\s+whatsapp|opt\s*out\s+whatsapp)\b|(?:व्हाट्स[ऐए]प\s*(?:पर|पे)?\s*(?:मत\s*भेज(?:ना|ो|िए)?|नहीं\s*चाहिए|बंद\s*कर(?:ो|ना|दो)?|मैसेज\s*मत))/iu.test(
    text
  );
}

/** Validate Google review link URL (must be https:// only). */
export function isValidHttpsReviewUrl(raw: string): boolean {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return true; // empty is allowed (disables review flow silently)
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

const COUPON_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Generate unique non-ambiguous return-visit coupon code, e.g. `DOC-7K4P9X`. */
export function generateCouponCode(prefix = 'DOC'): string {
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += COUPON_ALPHABET[bytes[i] % COUPON_ALPHABET.length];
  }
  return `${prefix}-${suffix}`;
}

export function buildConfirmationTemplatePayload(params: {
  to: string;
  patientName: string;
  appointmentId: string;
  doctorName: string;
  date: string;
  time: string;
  hospitalName: string;
  address: string;
}): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: WHATSAPP_TEMPLATE_NAMES.confirmation,
      language: { code: 'hi' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: params.patientName || 'Patient' },
            { type: 'text', text: params.appointmentId },
            { type: 'text', text: params.doctorName || 'Doctor' },
            { type: 'text', text: params.date },
            { type: 'text', text: params.time },
            { type: 'text', text: params.hospitalName || 'Hospital' },
            { type: 'text', text: params.address || '-' },
          ],
        },
      ],
    },
  };
}

export function buildReminderTemplatePayload(params: {
  to: string;
  patientName: string;
  appointmentId: string;
  doctorName: string;
  time: string;
  hospitalName: string;
}): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: WHATSAPP_TEMPLATE_NAMES.reminder,
      language: { code: 'hi' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: params.patientName || 'Patient' },
            { type: 'text', text: params.appointmentId },
            { type: 'text', text: params.doctorName || 'Doctor' },
            { type: 'text', text: params.time },
            { type: 'text', text: params.hospitalName || 'Hospital' },
          ],
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '0',
          parameters: [{ type: 'payload', payload: REMINDER_BUTTON_CONFIRM_ID }],
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '1',
          parameters: [{ type: 'payload', payload: REMINDER_BUTTON_CANCEL_ID }],
        },
      ],
    },
  };
}

export function buildReviewTemplatePayload(params: {
  to: string;
  patientName: string;
  visitDate: string;
  doctorName: string;
  reviewUrl: string;
}): Record<string, unknown> {
  const payload = {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: WHATSAPP_TEMPLATE_NAMES.review,
      language: { code: 'hi' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: params.patientName || 'Patient' },
            { type: 'text', text: params.visitDate },
            { type: 'text', text: params.doctorName || 'Doctor' },
          ],
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: params.reviewUrl }],
        },
      ],
    },
  };
  return payload;
}

export function buildCouponTemplatePayload(params: {
  to: string;
  patientName: string;
  hospitalName: string;
  percent: number;
  code: string;
  validUntil: string;
}): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: WHATSAPP_TEMPLATE_NAMES.coupon,
      language: { code: 'hi' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: params.patientName || 'Patient' },
            { type: 'text', text: params.hospitalName || 'Hospital' },
            { type: 'text', text: String(params.percent) },
            { type: 'text', text: params.code },
            { type: 'text', text: params.validUntil },
          ],
        },
      ],
    },
  };
}

export function buildDoctorDelayTemplatePayload(params: {
  to: string;
  patientName: string;
  hospitalName: string;
  doctorName: string;
  delayText: string;
  newEstimatedTime: string;
  appointmentId: string;
}): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: WHATSAPP_TEMPLATE_NAMES.doctorDelay,
      language: { code: 'hi' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: params.patientName || 'Patient' },
            { type: 'text', text: params.hospitalName || 'Hospital' },
            { type: 'text', text: params.doctorName },
            { type: 'text', text: params.delayText },
            { type: 'text', text: params.newEstimatedTime },
            { type: 'text', text: params.appointmentId },
          ],
        },
      ],
    },
  };
}

export function buildDoctorAbsentTemplatePayload(params: {
  to: string;
  patientName: string;
  hospitalName: string;
  doctorName: string;
  date: string;
  appointmentId: string;
}): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: WHATSAPP_TEMPLATE_NAMES.doctorAbsent,
      language: { code: 'hi' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: params.patientName || 'Patient' },
            { type: 'text', text: params.hospitalName || 'Hospital' },
            { type: 'text', text: params.doctorName },
            { type: 'text', text: params.date },
            { type: 'text', text: params.appointmentId },
          ],
        },
      ],
    },
  };
}

export function buildLocationTemplatePayload(params: {
  to: string;
  latitude: number;
  longitude: number;
  hospitalName: string;
  address: string;
  googleMapsLink?: string;
}): Record<string, unknown> {
  const cleanName = (params.hospitalName || 'Hospital').trim();
  const cleanAddress = (params.address || '-').trim();
  const mapsText =
    (params.googleMapsLink || '').trim() ||
    `https://maps.google.com/?q=${params.latitude},${params.longitude}`;
  return {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: WHATSAPP_TEMPLATE_NAMES.location,
      language: { code: 'hi' },
      components: [
        {
          type: 'header',
          parameters: [
            {
              type: 'location',
              location: {
                latitude: params.latitude,
                longitude: params.longitude,
                name: cleanName,
                address: cleanAddress,
              },
            },
          ],
        },
        {
          type: 'body',
          parameters: [
            { type: 'text', text: cleanName },
            { type: 'text', text: cleanAddress },
            { type: 'text', text: mapsText },
          ],
        },
      ],
    },
  };
}

export function buildTextReplyPayload(
  to: string,
  body: string
): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: {
      preview_url: false,
      body,
    },
  };
}
