import type { EmergencyCategory } from '../../shared/types.ts';

export interface EmergencyDetectionResult {
  detected: boolean;
  category: EmergencyCategory | null;
  matchedPhrase: string | null;
  confidence: 'high' | 'uncertain' | 'none';
}

export const EMERGENCY_CATEGORY_LABELS: Record<EmergencyCategory, string> = {
  heart: 'Heart / Chest Pain',
  stroke_brain: 'Brain / Stroke / Unconscious',
  breathing_choking: 'Breathing / Choking',
  trauma_accident: 'Trauma / Accident',
  bleeding: 'Severe Bleeding',
  burns: 'Burns / Fire',
  poisoning_bites: 'Poisoning / Bite / Shock',
  fits: 'Fits / Seizures',
  pregnancy: 'Pregnancy Emergency',
  other_critical: 'Critical / Urgent',
  general_emergency: 'Emergency',
};

interface EmergencyPattern {
  category: EmergencyCategory;
  confidence: 'high' | 'uncertain';
  regex: RegExp;
}

/** Explicit negations indicating the caller is NOT reporting an emergency. */
const EMERGENCY_NEGATION_RE =
  /\b(?:no\s+(?:emergency|chest\s+pain|heart\s+attack|bleeding|accident|breathing\s+(?:issue|problem|trouble))|not\s+an?\s+emergency|koi\s+(?:emergency|bleeding|accident|behoshi)\s+nahi|emergency\s+nahi\s+hai|(?:seene?|sine|chhati)\s+(?:me(?:in)?|pe|par)\s+(?:koi\s+)?dard\s+nahi|chest\s+pain\s+nahi|emergency\s+number\s+(?:kya|batao|bataiye|chahiye))\b|(?:कोई\s+इमरजेंसी\s+नहीं|इमरजेंसी\s+नहीं\s+है|आपातकाल\s+नहीं\s+है|(?:सीने|छाती)\s+(?:में|मे|पे|पर)\s+(?:कोई\s+)?दर्द\s+नहीं|इमरजेंसी\s+नंबर\s+(?:क्या|बताओ|बताइए|चाहिए))/iu;

/**
 * Meaning-based emergency detection rules across Hindi (Devanagari), Hinglish, and English.
 * Ordinary symptoms (fever, cold, cough, mild pain, stomach ache without danger signs)
 * MUST NOT match.
 */
const EMERGENCY_PATTERNS: readonly EmergencyPattern[] = [
  // 1. Heart / Chest pain (deterministic across Devanagari, Hinglish, and English)
  {
    category: 'heart',
    confidence: 'high',
    regex:
      /\b(?:heart\s*(?:attack|pain|problem|band)|cardiac\s*arrest|chest\s*(?:pain|ache|heaviness|tightness|pressure|discomfort|burning|me(?:in)?\s+(?:pain|dard|bharipan|jalan|jakhad|dabav))|pain\s+(?:in|on)\s+(?:my\s+|the\s+|his\s+|her\s+)?chest|heavy(?:ness)?\s+in\s+(?:my\s+|the\s+)?chest|tightness\s+in\s+(?:my\s+|the\s+)?chest|(?:seene?|sine)\s+(?:me(?:in)?|pe|par)\s+(?:\S+\s+){0,3}(?:dard|bharipan|bhaari|bhari|jalan|jakhad|jakdan|dabav|dabaa?o|pain|dukh)|seena\s+(?:dard|dukh|bhaari|bhari)|chhati\s+(?:me(?:in)?|pe|par)?\s*(?:\S+\s+){0,3}(?:dard|bharipan|bhaari|jalan|dabav|pain|dukh)|dil\s+(?:ka\s+daura|me(?:in)?\s+(?:dard|bharipan|pain|dabav)))\b|(?:हार्ट\s*(?:अटैक|पेन|प्रॉब्लम)|दिल\s+का\s+दौरा|दिल\s+(?:में|मे|पे|पर)\s*(?:\S+\s+){0,2}(?:दर्द|भारीपन|दबाव|जलन)|सीने\s+(?:में|मे|पे|पर|के\s+\S+\s+(?:तरफ|ओर))(?:\s+\S+){0,3}\s*(?:दर्द|भारीपन|दबाव|जलन|जकड़न|जकडन|खिंचाव|दुख|दुखन)|सीना\s+(?:दर्द|भारी|दुख)|छाती\s+(?:में|मे|पे|पर|के\s+\S+\s+(?:तरफ|ओर))?(?:\s+\S+){0,3}\s*(?:दर्द|भारीपन|दबाव|जलन|जकड़न|जकडन|दुख))/iu,
  },

  // 2. Other life-threatening / critical (checked before stroke_brain so pediatric/cyanosis alerts classify accurately)
  {
    category: 'other_critical',
    confidence: 'high',
    regex:
      /\b(?:suicide|kill\s+myself|apni\s+jaan\s+le|aatmhatya|atmahatya|bachcha\s+behosh|baccha\s+behosh|child\s+unconscious|neela\s+pad\s+gaya|nila\s+pad\s+gaya|turned\s+blue|blue\s+lips|tez\s+bukhar\s+ke\s+saath\s+jhatke|high\s+fever\s+with\s+(?:fits|seizure)|unresponsive|not\s+responding|pulse\s+nahi)\b|(?:आत्महत्या|अपनी\s+जान\s+ले|बच्चा\s+बेहोश|नीला\s+पड़\s+गया|तेज़\s+बुखार\s+के\s+साथ\s+झटके|तेज\s+बुखार\s+के\s+साथ\s+झटके|होश\s+में\s+नहीं)/iu,
  },

  // 3. Brain / Stroke / Unconscious
  {
    category: 'stroke_brain',
    confidence: 'high',
    regex:
      /\b(?:brain\s*h(?:a)?emorrhage|stroke|paralysis|lakwa|lakva|munh\s+tedha|muh\s+tedha|face\s+droop(?:ing)?|behosh|behoshi|unconscious|not\s+waking\s+up|passed\s+out|fainted|collapsed|gir\s+kar\s+behosh|bolne\s+me(?:in)?\s+(?:dikkat|takleef|pareshani)|slurred\s+speech|achanak\s+(?:tez|bahut)\s+sir\s*dard|sudden\s+severe\s+headache)\b|(?:ब्रेन\s*हेमरेज|ब्रेन\s*हैमरेज|स्ट्रोक|लकवा|मुंह\s+टेढ़ा|मुँह\s+टेढ़ा|बेहोश|बेहोशी|होश\s+नहीं\s+आ|अचानक\s+तेज़\s+सिरदर्द|अचानक\s+तेज\s+सिरदर्द|बोलने\s+में\s+दिक्कत)/iu,
  },

  // 4. Breathing / Choking
  {
    category: 'breathing_choking',
    confidence: 'high',
    regex:
      /\b(?:gale?\s+me(?:in)?\s+(?:kuch\s+)?atak\s+gaya|choking|choked|stuck\s+in\s+(?:the\s+)?throat|saans?\s+ruk\s+rahi|saans?\s+nahi\s+aa\s+rahi|saans?\s+lene\s+me(?:in)?\s+(?:takleef|dikkat|mushkil|pareshani)|saans?\s+ki\s+(?:takleef|dikkat|pareshani)|dam\s+ghut\s+raha|can'?t\s+breathe|cannot\s+breathe|not\s+breathing|stopped\s+breathing|difficulty\s+breathing|shortness\s+of\s+breath|trouble\s+breathing|breathing\s+(?:trouble|difficulty|problem|issue)|suffocat(?:ing|ion)|gasping\s+for\s+air)\b|(?:गले\s+में\s+(?:कुछ\s+)?अटक\s+गया|सांस\s+रुक\s+रही|साँस\s+रुक\s+रही|सांस\s+नहीं\s+आ|साँस\s+नहीं\s+आ|सांस\s+लेने\s+में\s+(?:तकलीफ|तकलीफ़|दिक्कत|परेशानी)|सांस\s+की\s+(?:तकलीफ|तकलीफ़|दिक्कत|परेशानी)|साँस\s+की\s+(?:तकलीफ|तकलीफ़|दिक्कत|परेशानी)|दम\s+घुट\s+रहा|दम\s+घुटता)/iu,
  },

  // 5. Poisoning / Snake bite / Dog bite (urgent) / Electric shock
  {
    category: 'poisoning_bites',
    confidence: 'high',
    regex:
      /\b(?:zahar\s+kha|zeher\s+kha|zehar\s+kha|poison(?:ed|ing)?|swallowed\s+poison|saan?p\s+ne\s+kaat|saamp\s+ne\s+kaat|snake\s*bite|bitten\s+by\s+(?:a\s+)?snake|kutte\s+ne\s+kaat|dog\s*bite|bitten\s+by\s+(?:a\s+)?dog|current\s+lag\s+gaya|bijli\s+ka\s+jhatka|electric\s+shock|electrocuted|overdose|zyada\s+dawa(?:i|yi)\s+kha)\b|(?:ज़हर\s+खा|जहर\s+खा|सांप\s+ने\s+काट|साँप\s+ने\s+काट|कुत्ते\s+ने\s+काट|करंट\s+लग\s+गया|बिजली\s+का\s+झटका|ओवरडोज़|ओवरडोज|ज्यादा\s+दवाई\s+खा)/iu,
  },

  // 6. Severe Bleeding
  {
    category: 'bleeding',
    confidence: 'high',
    regex:
      /\b(?:khoon\s+ruk\s+nahi|khoon\s+bah\s+raha|khoon\s+beh\s+raha|khoon\s+aa\s+raha\s+hai|bahut\s+khoon|heavy\s+bleeding|severe\s+bleeding|bleeding\s+(?:heavily|badly|non\s*stop|profusely|a\s+lot)|won'?t\s+stop\s+bleeding|vomiting\s+blood|khoon\s+ki\s+ulti)\b|(?:खून\s+बह\s+रहा|खून\s+रुक\s+नहीं|बहुत\s+खून|खून\s+की\s+उल्टी)/iu,
  },

  // 7. Burns / Fire
  {
    category: 'burns',
    confidence: 'high',
    regex:
      /\b(?:jal\s+gaye?|jal\s+gayi|aag\s+lag\s+gayi|jhulas\s+gaye?|badly\s+burned|severe\s+burn|acid\s+attack|acid\s+burn|burn\s+injury|caught\s+fire)\b|(?:जल\s+गए|जल\s+गया|जल\s+गई|आग\s+लग\s+गई|झुलस\s+गए|तेज़ाब|तेजाब)/iu,
  },

  // 8. Fits / Seizures
  {
    category: 'fits',
    confidence: 'high',
    regex:
      /\b(?:mirgi\s+ka\s+daura|mirgi\s+aa|jhatke?\s+aa\s+rahe|seizure(?:s)?|convulsion(?:s)?|having\s+fits|fits\s+aa\s+rahe|epilepsy\s+attack)\b|(?:मिर्गी\s+का\s+दौरा|मिर्गी\s+आ|झटके\s+आ\s+रहे|दौरा\s+पड़\s+गया|दौरा\s+पड़ा)/iu,
  },

  // 9. Pregnancy emergencies
  {
    category: 'pregnancy',
    confidence: 'high',
    regex:
      /\b(?:prasav\s+peeda|labor\s+pain|labour\s+pain|water\s+broke|paani\s+ki\s+thaili\s+phat|pani\s+ki\s+thaili\s+fat|delivery\s+pain|pregnant\s+(?:woman|wife|lady).{0,25}(?:bleeding|pain|unconscious)|garbhvati.{0,20}(?:khoon|dard|behosh))\b|(?:प्रसव\s+पीड़ा|लेबर\s+पेन|पानी\s+की\s+थैली\s+फट|डिलीवरी\s+(?:का\s+)?दर्द)/iu,
  },

  // 10. Trauma / Accident
  {
    category: 'trauma_accident',
    confidence: 'high',
    regex:
      /\b(?:accident\s+ho\s+gaya|road\s+accident|car\s+accident|bike\s+accident|had\s+an?\s+accident|accident\s+hua|trauma|chot\s+lag\s+gayi|sir\s+par\s+chot|sar\s+me(?:in)?\s+chot|head\s+injury|haddi\s+toot\s+gayi|bone\s+(?:broken|fractured?)|fracture\s+ho\s+gaya|chhat\s+se\s+gir|seedhi\s+se\s+gir|fell\s+from\s+(?:stairs|roof|height)|gir\s+gaye?\s+(?:hain|aur|se)|gambhir\s+chot|severe\s+injury)\b|(?:एक्सीडेंट\s+हो\s+गया|एक्सीडेंट\s+हुआ|दुर्घटना|ट्रॉमा|चोट\s+लग\s+गई|हड्डी\s+टूट\s+गई|सिर\s+पर\s+चोट|सिर\s+में\s+चोट|गिर\s+गए\s+हैं|छत\s+से\s+गिर|सीढ़ी\s+से\s+गिर)/iu,
  },

  // 11. Explicit emergency cries ("emergency hai", "jaldi ambulance bhejo")
  {
    category: 'general_emergency',
    confidence: 'high',
    regex:
      /\b(?:emergency\s+hai|bahut\s+emergency|it'?s\s+an?\s+emergency|this\s+is\s+an?\s+emergency|medical\s+emergency|urgent\s+emergency|ambulance\s+(?:bhej|bul|chahiye)|call\s+an?\s+ambulance|serious\s+condition|halat\s+bahut\s+kharab|jaan\s+ka\s+khatra|critical\s+condition|mar\s+raha\s+hai|mar\s+rahi\s+hai)\b|(?:इमरजेंसी\s+है|आपातकालीन\s+स्थिति|आपातकाल\s+है|एम्बुलेंस\s+(?:भेज|बुल|चाहिए)|हालत\s+बहुत\s+खराब|जान\s+का\s+खतरा|गंभीर\s+हालत|बहुत\s+गंभीर)/iu,
  },
];

/**
 * Meaning-based emergency detection for live voice transcripts.
 * Never flags ordinary fever, cold, cough, mild pain, stomach ache, or routine checkups.
 */
export function detectEmergency(rawText: string): EmergencyDetectionResult {
  const text = String(rawText || '').trim();
  if (!text) {
    return { detected: false, category: null, matchedPhrase: null, confidence: 'none' };
  }

  if (EMERGENCY_NEGATION_RE.test(text)) {
    return { detected: false, category: null, matchedPhrase: null, confidence: 'none' };
  }

  for (const rule of EMERGENCY_PATTERNS) {
    const match = text.match(rule.regex);
    if (match) {
      return {
        detected: true,
        category: rule.category,
        matchedPhrase: match[0].trim().slice(0, 120),
        confidence: rule.confidence,
      };
    }
  }

  return { detected: false, category: null, matchedPhrase: null, confidence: 'none' };
}

/**
 * Format an emergency contact number slowly digit-by-digit for clear voice repetition.
 * Example: "+91 9876543210" -> "9-8-7-6-5, 4-3-2-1-0"
 */
export function formatEmergencyNumberDigitByDigit(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) {
    return `${digits.slice(0, 5).split('').join('-')}, ${digits.slice(5).split('').join('-')}`;
  }
  return digits.split('').join('-');
}

/**
 * Build the calm, short spoken emergency guidance line.
 * ZERO medical advice, diagnosis, or medicine suggestions.
 * Repeats the configured hospital emergency number once slowly digit-by-digit.
 */
export function buildEmergencyGuidanceLine(
  emergencyNumber: string | undefined | null,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const cleanNum = String(emergencyNumber || '').trim();
  const slowDigits = formatEmergencyNumberDigitByDigit(cleanNum);

  if (language === 'english') {
    if (cleanNum) {
      return `This sounds like an emergency. Please call 108 immediately or go to the nearest emergency hospital without delay. Our hospital emergency number is ${cleanNum}. Repeating slowly: ${slowDigits}. Would you like me to inform the hospital?`;
    }
    return 'This sounds like an emergency. Please call 108 immediately or go to the nearest emergency hospital without delay. Would you like me to inform the hospital?';
  }

  if (cleanNum) {
    return `ये आपातकालीन स्थिति लग रही है। कृपया तुरंत 108 पर call करें या बिना देर किए सबसे नज़दीकी emergency अस्पताल जाएं। हमारे अस्पताल का emergency number ${cleanNum} है। धीरे-धीरे दोहरा रही हूँ: ${slowDigits}। क्या मैं अस्पताल को सूचित कर दूँ?`;
  }
  return 'ये आपातकालीन स्थिति लग रही है। कृपया तुरंत 108 पर call करें या बिना देर किए सबसे नज़दीकी emergency अस्पताल जाएं। क्या मैं अस्पताल को सूचित कर दूँ?';
}

/** Safety helper for tests: detects medical advice, diagnosis, or medicine suggestions. */
export function containsMedicalAdvice(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;
  return /\b(?:aspirin|paracetamol|crocin|dolo|ibuprofen|sorbitrate|disprin|tablet|medicine|dawai|dawa|dose|mg\b|take\s+(?:this|a)\s+(?:pill|tablet)|give\s+water|drink\s+water|lie\s+down|cpr|diagnosis|you\s+have\s+a\s+heart|this\s+is\s+definitely|apply\s+(?:ice|bandage|ointment)|home\s+remedy)\b|(?:गोली|दवाई|दवा|एस्प्रिन|पैरासिटामोल|डिस्प्रिन|पानी\s+पिला|लेट\s+जाओ|मरहम|घरेलू\s+उपाय)/iu.test(
    text
  );
}
