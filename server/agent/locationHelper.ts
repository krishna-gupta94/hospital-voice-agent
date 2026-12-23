import type { HospitalSettings } from '../../shared/types.ts';

/**
 * Check whether latitude and longitude are valid numeric coordinates
 * suitable for a WhatsApp LOCATION header pin.
 */
export function hasValidCoordinates(
  lat: number | null | undefined,
  lng: number | null | undefined
): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Validate whether a Google Maps share URL is a safe http(s) link or blank.
 */
export function isValidMapsLink(raw: string): boolean {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Detect whether the caller is asking where the hospital is, or saying
 * they do not know the hospital's location/address/directions.
 */
export function isLocationQuestion(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  return /\b(?:where\s+is\s+(?:the\s+|your\s+)?(?:hospital|clinic|it)|where\s+are\s+you\s+located|where\s+is\s+it\s+located|hospital\s+(?:kahan|kaha|kidhar|address|location|landmark)|clinic\s+(?:kahan|kaha|kidhar|address|location|landmark)|kahan\s+(?:par|pe)?\s+hai|aana\s+kahan\s+hai|kidhar\s+hai|kis\s+jagah|landmark|nearby\s+landmark|nearest\s+landmark|location\s+(?:kya\s+hai|bata(?:o|iye|na)?|bhej(?:o|na|iye| do)?|send|share|chahiye|nahi\s+pata)|(?:full\s+|exact\s+|hospital\s+|clinic\s+|your\s+)?address(?:\s+(?:kya\s+hai|bata(?:o|iye|na)?|bhej(?:o|na|iye| do)?|send|share|nahi\s+pata|please))?|what(?:'?s|\s+is)\s+(?:the\s+|your\s+)?address|tell\s+me\s+(?:the\s+|your\s+)?address|pata\s+(?:kya\s+hai|bata(?:o|iye|na)?|nahi\s+pata)|rasta\s+(?:bata(?:o|iye)?|nahi\s+pata|samajh\s+nahi)|map\s+(?:bhej(?:o|na|iye| do)?|link|send|share)|directions?\s+(?:to|for|send|please|bhej(?:o|na)?)|how\s+(?:do\s+i|to)\s+(?:reach|get\s+there|come)|kaise\s+(?:pahunche|aayein|aaye)|don'?t\s+know\s+(?:the\s+)?(?:location|address|where))\b|(?:(?:अस्पताल|हॉस्पिटल|क्लीनिक|क्लिनिक)\s*(?:कहाँ|कहां|कहा|किधर)\s*(?:पर|पे)?\s*है|(?:कहाँ|कहां|कहा)\s*(?:पर|पे)?\s*(?:है|आना\s*है|स्थित)|किस\s*जगह|लोकेशन\s*(?:बताओ|बताइए|भेज|भेजो|क्या\s*है|नहीं\s*पता|चाहिए)|एड्रेस|लैंडमार्क|पता\s*(?:बताओ|बताइए|भेज|क्या\s*है|नहीं\s*पता)|रास्ता\s*(?:बताओ|बताइए|नहीं\s*पता)|कैसे\s*(?:पहुँच|पहुंच|आएं|आएँ)|मैप\s*(?:भेज|लिंक))/iu.test(
    text
  );
}

/**
 * Detect whether the caller explicitly asks to receive the location on their phone / WhatsApp.
 */
export function isLocationPhoneRequest(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  return /\b(?:whatsapp\s+(?:par|pe|mein|me)?\s*(?:location|address|map|link|pata)|(?:location|address|map|link|pata)\s+(?:whatsapp|phone|mobile|number)\s*(?:par|pe|mein|me)?\s*(?:bhej(?:o|na|iye| do)?|send|share)|(?:bhej|send|share)\s+(?:the\s+|your\s+)?(?:location|map|address)\s+(?:on\s+|to\s+)?(?:my\s+)?(?:whatsapp|phone|number)|location\s+(?:bhej\s*do|bhej\s*dijiye|bhejna|send\s+karo|send\s+kar\s*do)|map\s+link\s+(?:bhej|send))\b|(?:व्हाट्स[ऐए]प\s*(?:पर|पे)\s*(?:लोकेशन|पता|मैप)|लोकेशन\s*(?:व्हाट्स[ऐए]प|फोन|मोबाइल)\s*(?:पर|पे)\s*भेज|लोकेशन\s*भेज\s*(?:दो|दीजिए|देना)|मैप\s*लिंक\s*भेज)/iu.test(
    text
  );
}

/**
 * Detect whether the caller still sounds unsure after hearing the oral location explanation.
 */
export function isUnsureAfterOralLocation(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  return /\b(?:samajh\s+nahi|nahi\s+samjha|nahi\s+samjhi|nahi\s+pata|pata\s+nahi|clear\s+nahi|confuse|confused|not\s+sure|still\s+don'?t\s+know|can'?t\s+find|find\s+nahi|rasta\s+nahi|bhej\s*do|bhej\s*dijiye|send\s+it|send\s+location)\b|(?:समझ\s*नहीं|नहीं\s*समझा|नहीं\s*समझी|नहीं\s*पता|पता\s*नहीं|क्लियर\s*नहीं|भेज\s*दो|भेज\s*दीजिए)/iu.test(
    text
  );
}

export function isLocationConsentYes(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  if (isLocationConsentNo(text)) return false;
  return /\b(?:haan|han|ha|ji|yes|yeah|yep|ok|okay|sure|bilkul|bhej\s*do|bhej\s*dijiye|bhejo|send\s*it|send\s*please|kar\s*do|kar\s*dijiye|theek|thik|chahiye)\b|(?:हाँ|हां|जी|बिल्कुल|भेज\s*दो|भेज\s*दीजिए|ठीक|चाहिए)/iu.test(
    text
  );
}

export function isLocationConsentNo(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  return /\b(?:nahi|nahin|na|no|nope|don'?t|mat\s+bhej(?:o|na|iye)?|no\s+need|rehne\s*do|rehne\s*dijiye|zaroorat\s+nahi|chhod\s*do)\b|(?:नहीं|नही|ना|मत\s*भेज|रहने\s*दो|ज़रूरत\s*नहीं|जरूरत\s*नहीं|छोड़\s*दो)/iu.test(
    text
  );
}

/**
 * Oral explanation of hospital location using live settings (address + landmark).
 * Exact Devanagari style from Prompt 3:
 * "हमारा अस्पताल {address} में है, {landmark} के पास।"
 */
export function buildOralLocationLine(
  settings: Pick<HospitalSettings, 'hospital_name' | 'hospitalAddress' | 'address' | 'hospitalLandmark'>,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const addr = (settings.hospitalAddress || settings.address || '').trim();
  const landmark = (settings.hospitalLandmark || '').trim();
  const hospitalName = (settings.hospital_name || 'hospital').trim();

  if (language === 'english') {
    if (addr && landmark) {
      return `Our hospital is located at ${addr}, near ${landmark}.`;
    }
    if (addr) {
      return `Our hospital is located at ${addr}.`;
    }
    if (landmark) {
      return `${hospitalName} is located near ${landmark}.`;
    }
    return `I will confirm the exact address of ${hospitalName} from reception for you.`;
  }

  if (addr && landmark) {
    return `हमारा अस्पताल ${addr} में है, ${landmark} के पास।`;
  }
  if (addr) {
    return `हमारा अस्पताल ${addr} में है।`;
  }
  if (landmark) {
    return `हमारा अस्पताल ${landmark} के पास है।`;
  }
  return 'इसके बारे में मैं reception से confirm करके बताती हूँ।';
}

export function buildLocationConsentLine(
  language: 'hindi' | 'english' = 'hindi'
): string {
  if (language === 'english') {
    return 'May I send the hospital location to this number on WhatsApp?';
  }
  return 'क्या मैं आपके इस नंबर पर WhatsApp पर अस्पताल की location भेज दूँ?';
}

export function buildLocationSentLine(
  language: 'hindi' | 'english' = 'hindi'
): string {
  if (language === 'english') {
    return 'I have sent the hospital location to your WhatsApp. You can open the map to see the directions.';
  }
  return 'मैंने आपके WhatsApp पर location भेज दी है, आप map खोलकर रास्ता देख सकते हैं।';
}

export function buildAskPhoneForLocationLine(
  language: 'hindi' | 'english' = 'hindi'
): string {
  if (language === 'english') {
    return 'Please tell me your 10-digit mobile number so I can send the location on WhatsApp.';
  }
  return 'WhatsApp पर location भेजने के लिए कृपया अपना 10-digit mobile number बता दीजिए।';
}
