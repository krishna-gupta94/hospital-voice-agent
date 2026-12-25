import type { CallMode } from '../../shared/types.ts';
import {
  extractMeaningfulWords,
  matchesClearGoodbye,
  matchesInterruptCommand,
} from './bargeInEvaluator.ts';

export type WatchdogIntakeField =
  | 'greeting'
  | 'name'
  | 'age'
  | 'phone'
  | 'service'
  | 'doctor'
  | 'date'
  | 'time'
  | 'confirm';

export type CallerUtteranceCategory =
  | 'noise_or_empty'
  | 'meaningful_answer'
  | 'related_question'
  | 'off_topic';

export interface CallerUtteranceClassification {
  category: CallerUtteranceCategory;
  resetsWatchdog: boolean;
  cleanedText: string;
  reason: string;
}

export const DEFAULT_INACTIVITY_TIMEOUT_SECONDS = 30;
export const DEFAULT_ZERO_HUMAN_INTERACTION_SECONDS = 30;
export const DEFAULT_NO_ANSWER_HARD_TIMEOUT_SECONDS = 60;
export const DEFAULT_INACTIVITY_WARNING_GRACE_SECONDS = 18;
export const DEFAULT_MAX_CALL_DURATION_SECONDS = 600;
export const MAX_DURATION_WRAPUP_LEAD_SECONDS = 20;
export const MAX_DURATION_WRAPUP_MIN_CALL_SECONDS = 60;

export const INACTIVITY_WARNING_LINE =
  'Kya aap sun pa rahe hain? Agar aap bol rahe hain to kripya thoda zor se batayein, main sun rahi hoon.';

export const INACTIVITY_CLOSING_LINE =
  'Lagta hai aap abhi vyast hain, isliye main call yahin samapt kar rahi hoon. Dhanyavaad! Aap kisi bhi samay dobara call karke appointment book kar sakte hain.';

export const MAX_DURATION_CLOSING_LINE =
  'Lagta hai call ka samay poora ho gaya hai, isliye main call yahin samapt kar rahi hoon. Dhanyavaad! Aap kisi bhi samay dobara call karke appointment book kar sakte hain.';

export const MAX_DURATION_WRAPUP_LINE =
  'Call ka samay lagbhag poora hone wala hai — agar aap chahein to main turant appointment confirm kar deti hoon ya hamari reception team aapko callback kar legi.';

export function buildMaxDurationClosingLine(
  lang: 'hindi' | 'english',
  options?: {
    isDemoMode?: boolean;
    callbackNumber?: string;
    hasSavedBooking?: boolean;
    spokenAppointmentNumber?: string;
  }
): string {
  const isDemoMode = Boolean(options?.isDemoMode);
  const callbackNumber = (options?.callbackNumber || '').trim();
  const hasSavedBooking = Boolean(options?.hasSavedBooking);
  const spokenAppointmentNumber = (options?.spokenAppointmentNumber || '').trim();

  if (lang === 'english') {
    if (hasSavedBooking) {
      const idPart = spokenAppointmentNumber ? ` ${spokenAppointmentNumber}` : '';
      return `Your appointment is confirmed.${idPart} Our call time limit is complete, so I will wrap up now. Thank you and goodbye!`;
    }
    if (isDemoMode) {
      return 'Thank you for calling. Our demo call time limit is complete, so I will wrap up the call now. Goodbye!';
    }
    if (callbackNumber) {
      return `Thank you for calling. Our call time limit is complete, so I will wrap up now. Our reception team can call you back from ${callbackNumber} to complete your appointment. Goodbye!`;
    }
    return 'Thank you for calling. Our call time limit is complete, so I will wrap up now. Please call back anytime or our reception team will assist you shortly. Goodbye!';
  }

  if (hasSavedBooking) {
    const idPart = spokenAppointmentNumber ? ` ${spokenAppointmentNumber}` : '';
    return `Aapki appointment book ho chuki hai.${idPart} Call ka samay poora ho gaya hai, isliye main call yahin samapt kar rahi hoon. Dhanyavaad, namaste!`;
  }
  if (callbackNumber) {
    return `Call ka samay poora ho gaya hai, isliye main call yahin samapt kar rahi hoon. Hamari reception team aapko ${callbackNumber} se callback kar legi. Dhanyavaad, namaste!`;
  }
  return MAX_DURATION_CLOSING_LINE;
}

export const OFF_TOPIC_REDIRECT_BY_FIELD: Record<WatchdogIntakeField, string> = {
  greeting:
    'Ji, main aapki appointment book, reschedule ya cancel karne me madad kar sakti hoon — kripya batayein main aapki kya sahayata karoon?',
  name: 'Ji, pehle main aapka naam note kar loon — kripya apna poora naam batayein.',
  age: 'Ji, pehle main patient ki umar note kar loon — kripya umar batayein.',
  phone:
    'Ji, pehle main aapka phone number note kar loon — kripya apna 10-digit mobile number batayein.',
  service:
    'Ji, pehle main aapki problem ya service note kar loon — aapko kis cheez ke liye appointment chahiye?',
  doctor:
    'Ji, pehle main doctor ka naam note kar loon — aap kis doctor se milna chahenge?',
  date: 'Ji, pehle main appointment ki date note kar loon — aapko kis din ki appointment chahiye?',
  time: 'Ji, pehle main appointment ka time note kar loon — aapko kis samay ka slot chahiye?',
  confirm:
    'Ji, kripya confirm kar dijiye — kya ye saari appointment details sahi hain?',
};

const EXTRA_NOISE_TOKENS = new Set([
  'clapping',
  'clap',
  'claps',
  'taali',
  'tv',
  'static',
  'background',
  'traffic',
  'siren',
  'bark',
  'barking',
  'snore',
  'silence',
  'blank',
  'blank_audio',
  'music',
  'singing',
  'humming',
  'hum',
  'breathing',
  'breath',
  'wind',
  'fan',
  'crackle',
  'shuffling',
  'footsteps',
  'chatter',
  'babble',
  'mumble',
  'door',
  'slam',
]);

/**
 * Patterns that clearly represent clinic/hospital/booking-related questions or
 * booking flow intents. Matching any of these ALWAYS counts as meaningful and
 * resets the inactivity watchdog regardless of which intake step we are on.
 */
const RELATED_FLOW_PATTERNS: RegExp[] = [
  // Booking / reschedule / cancel / inquiry intents (including "parcha" / "parchi" OPD slip)
  /\b(appointment|appoint|book|booking|schedule|reschedule|re-schedule|cancel|cancellation|radd|slot|slots|visit|checkup|check-up|consultation|consult|opd|emergency|urgent|urgent care|followup|follow-up|karwana|karwani|karna|karni|badalna|badalni|badal|shift|change|postpone|prepone|milna|dikhana|dikha|ilaaj|ilaj|treatment|slip|token|parcha|parchi|lagana|lagwana|banwana|existing|first|second|third|pehli|doosri|dusri|teesri)\b/i,
  // Doctors, specialties, fees, timings, address, hospital info
  /\b(doctor|doctors|dr|specialist|dentist|dental|physician|ortho|orthopedic|orthopedics|dermatologist|dermatology|skin|cardio|cardiology|heart|pediatric|pediatrician|child|ent|gynae|gynecologist|physio|neuro|eye|ophthalmologist|surgeon|fee|fees|charge|charges|cost|price|kitna|kitni|paisa|paise|rupee|rupees|rs|timing|timings|open|opened|close|closed|hours|address|location|kahan|kaha|kidhar|pata|jagah|clinic|hospital|reception|callback|available|availability|kaun|kon|baithte|baithti|aate|aati|service|services|facility|facilities|test|tests|report|reports|xray|x-ray|lab|blood|ultrasound|scan)\b/i,
  // Symptoms & health concerns
  /\b(pain|dard|ache|fever|bukhar|bukhaar|cough|khansi|cold|jukam|zukam|headache|migraine|stomach|pet|tooth|teeth|daant|dant|cavity|gum|allergy|rash|itching|khujli|bp|pressure|sugar|diabetes|chest|back|kamar|knee|ghutna|joint|jod|neck|gardan|ear|kaan|throat|gala|viral|infection|injury|injured|chot|fracture|swelling|sujan|bleeding|dizzy|chakkar|vomit|ulti|problem|issue|bimari|tabiyat|tbiyat|sick|ill|unwell|health|medicine|dawai|dawa|tablet|prescription|cleaning|scaling|filling|root canal|pair|pao|paon|foot|feet|leg|taang|ankle|takhna|sprain|moch|shoulder|kandha|wrist|bone|haddi)\b/i,
  // Devanagari equivalents (including पर्चा/पर्ची, दिखाना, लगवाना, चेकअप, इलाज, रीशेड्यूल/रिशेड्यूल/रीशेडूल, कैंसल/कैंसिल, पहली/दूसरी वाली)
  /(डॉक्टर|डाक्टर|फीस|चार्ज|टाइमिंग|समय|पता|लोकेशन|अपॉइंटमेंट|अपाइंटमेंट|पर्चा|पर्ची|लगाना|लगवाना|बनवाना|दिखाना|दिखवाना|बुक|बुकिंग|कैंसल|कैंसिल|कॅन्सल|कॅन्सिल|केंसिल|केंसल|रद्द|रीशेड्यूल|रिशेड्यूल|रिसेड्यूल|रीशेडूल|रिशेडूल|बदल|चेंज|शिफ्ट|चेक|देखनी|दिखाइए|एक्टिव|रजिस्टर्ड|स्टेटस|डिटेल|लिस्ट|पहली|दूसरी|तीसरी|स्लॉट|चेकअप|ओपीडी|दर्द|बुखार|खांसी|जुकाम|दांत|दाँत|पैर|चोट|हड्डी|घुटने|मोच|सूजन|इलाज|हॉस्पिटल|अस्पताल|क्लिनिक|कितनी|कितना|कहाँ|कहां|कौन|सेवा|जांच|जाँच|रिपोर्ट|दवाई|तबीयत|समस्या|परेशानी|मरीज)/u,
  // AI identity questions, recording objections, and language-switch requests
  /\b(human|real\s+person|ai|robot|bot|assistant|insaan|insan|record|recording|recorded|english|hindi|angrezi)\b|(?:इंसान|असली\s+इंसान|एआई|सहायक|रोबोट|रिकॉर्ड|रिकॉर्डिंग|इंग्लिश|अंग्रेजी|अंग्रेज़ी|हिंदी|हिन्दी)/iu,
];

/**
 * Patterns for clearly unrelated / off-topic conversation (weather, sports,
 * movies, food, politics, jokes, casual chitchat, shopping, etc.).
 */
const EXPLICIT_OFF_TOPIC_PATTERNS: RegExp[] = [
  /\b(weather|mausam|barish|baarish|rain|raining|garmi|sardi|thandi|temperature|sunny|cloudy|dhoop)\b/i,
  /\b(cricket|ipl|match|score|virat|kohli|rohit|dhoni|football|world cup|stadium|sixer|wicket|batting|bowling)\b/i,
  /\b(movie|movies|film|films|cinema|bollywood|hollywood|song|songs|gaana|gana|youtube|netflix|instagram|reel|reels|serial|hero|heroine|actor|actress|concert)\b/i,
  /\b(pizza|burger|biryani|chowmein|momos|samosa|chai|coffee|recipe|restaurant|zomato|swiggy|khana|khaana|bhookh|khila|khaya|lunch|dinner|breakfast|nashta|mithai|ice cream|cake)\b/i,
  /\b(politics|election|minister|prime minister|government|vote|voting|parliament|news|headline|rally)\b/i,
  /\b(joke|jokes|chutkula|shayari|poem|kavita|story|kahani|riddle|timepass|bored|bore|kya kar rahi|kya kar rahe|kaisi ho|kaise ho|shaadi|girlfriend|boyfriend|love you|marry me|dating)\b/i,
  /\b(stock market|share market|nifty|sensex|crypto|bitcoin|trading|lottery|gambling|pubg|bgmi|free fire|video game|play station|ps5)\b/i,
  /\b(amazon|flipkart|shopping|kapde|shoes|iphone|laptop|car|bike|petrol|diesel|train|flight|holiday|vacation|goa|manali|shimla|picnic)\b/i,
  /(मौसम|बारिश|क्रिकेट|मैच|आईपीएल|फिल्म|गाना|पिज़्ज़ा|बिरयानी|चाय|खाना|चुनाव|राजनीति|चुटकुला|शायरी|कहानी|टाइमपास|बोर|क्या कर रही|कैसी हो|शादी|शॉपिंग)/u,
];

const FOLLOWUP_CONTEXT_PATTERNS: RegExp[] = [
  /\b(traffic|busy|vyast|late|der|deri|bhool|bhul|forgot|forget|office|work|kaam|kam|meeting|travel|bahar|out of town|family|emergency|nahi aa|aa nahi|cannot come|couldn'?t come|missed|miss|sorry|maaf|later|baad|next week|reschedule|cancel|shift|fine|theek|thik|alright|ok|okay|haan|han|yes|ji|no|nahi|nahin)\b/i,
  /(ट्रैफिक|व्यस्त|लेट|देर|भूल|ऑफिस|काम|मीटिंग|बाहर|नहीं आ|सॉरी|माफ|बाद|अगले|ठीक|हाँ|जी|नहीं)/u,
];

const NAME_INTRO_PATTERNS: RegExp[] = [
  /\b(my name|mera naam|meri naam|naam hai|name is|myself|i am|i'm|this is|call me|patient name|patient is|beta|beti|father|mother|wife|husband|son|daughter|papa|mummy|bhai|behen|mr|mrs|ms|shri|smt|kumar|sharma|gupta|verma|patel|singh|rao|menon|iyer|nair|joshi|kulkarni|deshmukh|khan|ali|roy|das|mehta|jain|agarwal|mishra|tiwari|yadav|kapoor|malhotra|bhatia|choudhary|reddy)\b/i,
  /(मेरा नाम|नाम है|मैं .* हूँ|मरीज का नाम)/u,
];

const AGE_ANSWER_PATTERNS: RegExp[] = [
  /\b\d{1,3}\b/,
  /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|year|years|yrs|old|month|months|saal|sal|varsh|umar|umra|age|bees|bis|pachis|pachees|tees|tis|paitis|chalis|pachas|saath|sattar|assi|nabbe|atharah|unnis|ikkis|bais|teis|chaubis|chhabbis|sattais|atthais|untis)\b/i,
  /(साल|वर्ष|उम्र|महीने|बीस|तीस|चालीस|पचास|साठ|पच्चीस|अठारह)/u,
];

const PHONE_ANSWER_PATTERNS: RegExp[] = [
  /\d{2,}/,
  /\b(zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple|shunya|sunya|sifer|sifar|ek|do|teen|char|chaar|paanch|panch|chhe|che|chhah|chah|chay|saat|sat|aath|ath|nau|nav|plus|phone|number|mobile|contact|whatsapp|digit|digits|same|yahi|wahi)\b/i,
  /(नंबर|फोन|मोबाइल|शून्य|सून्य|जीरो|ज़ीरो|सिफर|एक|दो|तीन|चार|पांच|पाँच|छह|छः|छे|सात|आठ|नौ|नव|डबल|ट्रिपल|प्लस)/u,
];

const DATE_ANSWER_PATTERNS: RegExp[] = [
  /\b\d{1,2}\b/,
  /\b(today|tomorrow|day after|aaj|aj|kal|parso|parson|tarso|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|somvar|mangalvar|budhvar|guruvar|shukravar|shanivar|ravivar|jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|september|oct|october|nov|november|dec|december|next|week|hafta|din|date|tarikh|tareekh|subah|shaam|evening|morning|afternoon|any|koi bhi)\b/i,
  /(आज|कल|परसों|सोमवार|मंगलवार|बुधवार|गुरुवार|शुक्रवार|शनिवार|रविवार|तारीख|दिन|हफ्ता)/u,
];

const TIME_ANSWER_PATTERNS: RegExp[] = [
  /\b\d{1,2}(:\d{2})?\b/,
  /\b(am|pm|o'clock|oclock|baje|morning|afternoon|evening|night|noon|subah|dopahar|shaam|sham|raat|savere|saade|sava|paune|half past|quarter|slot|anytime|kabhi|available|free|earliest|jaldi|first|last|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|ek|do|teen|char|paanch|chhe|saat|aath|nau|das|gyarah|barah)\b/i,
  /(बजे|सुबह|दोपहर|शाम|रात|स्लॉट|साढ़े|सवा|पौने)/u,
];

const CONFIRM_OR_CONTROL_PATTERNS: RegExp[] = [
  /\b(yes|yeah|yep|yup|correct|right|confirm|confirmed|sure|fine|ok|okay|alright|good|perfect|go ahead|book it|proceed|done|haan|han|ha|ji|bilkul|sahi|theek|thik|kar do|kar dijiye|kardo|kardijiye|no|nope|nahi|nahin|galat|wrong|change|badal|edit|update|wait|ruko|rukiye|repeat|dobara|phir se|samajh|sunai|ek minute|one minute|hold on|hello|hindi|english|kya|pardon|aawaz|awaz|bataiye|batayein)\b/i,
  /(हाँ|हां|जी|सही|ठीक|कन्फर्म|कर दो|कर दीजिए|नहीं|गलत|बदल|रुको|दोबारा|फिर से|हिंदी|हिन्दी|इंग्लिश|हेलो|हैलो|क्या|आवाज|आवाज़|बताइए|बताएं|समझ|सुनाई)/u,
];

function stripNonSpeechTags(raw: string): string {
  return String(raw || '')
    .replace(/\[[^\]]*\]|\([^)]*\)|<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getFilteredWords(rawTranscript: string): string[] {
  return extractMeaningfulWords(rawTranscript).filter(
    (word) => !EXTRA_NOISE_TOKENS.has(word.toLowerCase())
  );
}

/**
 * Returns true if the raw ASR transcript chunk contains at least one real
 * non-noise, non-filler spoken word (rejects `[noise]`, `(music)`, `uh`, `hmm`,
 * breathing/fan/TV tags so ambient noise never triggers caller-activity resets).
 */
export function hasNonNoiseSpeechContent(rawTranscript: string): boolean {
  const cleaned = stripNonSpeechTags(rawTranscript);
  if (!cleaned) return false;
  return getFilteredWords(cleaned).length > 0;
}

/**
 * Classifies a caller utterance into:
 * - 'noise_or_empty': background noise, coughs, claps, TV audio tags, fillers -> NEVER resets timer
 * - 'related_question': clinic/doctor/fees/timing/address/booking inquiry -> ALWAYS resets timer
 * - 'meaningful_answer': plausible answer to current question or booking flow -> ALWAYS resets timer
 * - 'off_topic': spoken words clearly unrelated to current question or clinic flow -> does NOT reset timer
 */
export function classifyCallerUtterance(
  rawTranscript: string,
  currentField: WatchdogIntakeField,
  mode: CallMode = 'inbound'
): CallerUtteranceClassification {
  const cleanedText = stripNonSpeechTags(rawTranscript);
  const words = getFilteredWords(cleanedText);

  if (words.length === 0) {
    return {
      category: 'noise_or_empty',
      resetsWatchdog: false,
      cleanedText: '',
      reason: 'no_meaningful_words',
    };
  }

  // Clear goodbye or explicit flow-control / interrupt commands count as meaningful caller input
  if (matchesClearGoodbye(cleanedText) || matchesInterruptCommand(cleanedText)) {
    return {
      category: 'meaningful_answer',
      resetsWatchdog: true,
      cleanedText,
      reason: 'flow_control_or_goodbye',
    };
  }

  // 1. Related questions / clinic & booking keywords ALWAYS reset the watchdog
  if (RELATED_FLOW_PATTERNS.some((p) => p.test(cleanedText))) {
    return {
      category: 'related_question',
      resetsWatchdog: true,
      cleanedText,
      reason: 'related_clinic_or_booking_topic',
    };
  }

  // 2. Follow-up call context (reason for missing appointment, busy, traffic, etc.)
  if (
    mode === 'followup' &&
    FOLLOWUP_CONTEXT_PATTERNS.some((p) => p.test(cleanedText))
  ) {
    return {
      category: 'meaningful_answer',
      resetsWatchdog: true,
      cleanedText,
      reason: 'followup_relevant_reply',
    };
  }

  // 3. Explicit off-topic chatter (weather, sports, movies, food, jokes, etc.)
  if (EXPLICIT_OFF_TOPIC_PATTERNS.some((p) => p.test(cleanedText))) {
    return {
      category: 'off_topic',
      resetsWatchdog: false,
      cleanedText,
      reason: 'explicit_off_topic_chatter',
    };
  }

  // 3b. Cross-field booking answers (Latin + Devanagari: age "मेरी उम्र 19 साल है" / "19 साल",
  // phone number, date/time, or explicit name intro) MUST ALWAYS count as meaningful and never off-topic.
  const normalizedDigitsText = cleanedText.replace(/[०-९]/g, (ch) =>
    String('०१२३४५६७८९'.indexOf(ch))
  );
  const explicitNameIntro = NAME_INTRO_PATTERNS.some((p) => p.test(cleanedText));
  const explicitAgeAnswer =
    /\b(?:umar|umr|age)\b/i.test(normalizedDigitsText) ||
    /\b\d{1,3}\s*(?:saal|sal|varsh|years?|yrs?|old)\b/i.test(normalizedDigitsText) ||
    /(?:उम्र|उमर|साल|वर्ष|बरस)/u.test(normalizedDigitsText);
  const explicitPhoneAnswer =
    normalizedDigitsText.replace(/\D/g, '').length >= 10 ||
    /(?:फोन|मोबाइल|नंबर)/u.test(normalizedDigitsText);
  const explicitDateTimeAnswer =
    /\b(?:aaj|kal|parso|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(
      normalizedDigitsText
    ) ||
    /\b\d{1,2}(?::\d{2})?\s*(?:am|pm|baje)\b/i.test(normalizedDigitsText) ||
    /(?:आज|कल|परसों|सुबह|दोपहर|शाम|बजे|तारीख)/u.test(normalizedDigitsText);

  if (
    explicitNameIntro ||
    explicitAgeAnswer ||
    explicitPhoneAnswer ||
    explicitDateTimeAnswer
  ) {
    return {
      category: 'meaningful_answer',
      resetsWatchdog: true,
      cleanedText,
      reason: 'explicit_booking_field_answer',
    };
  }

  // 4. Field-specific relevance checks
  switch (currentField) {
    case 'greeting': {
      // At greeting, polite acknowledgements or short intent phrases are meaningful
      if (CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText))) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'greeting_response',
        };
      }
      if (words.length >= 2) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'greeting_utterance',
        };
      }
      return {
        category: 'noise_or_empty',
        resetsWatchdog: false,
        cleanedText,
        reason: 'isolated_short_fragment',
      };
    }

    case 'name': {
      if (NAME_INTRO_PATTERNS.some((p) => p.test(cleanedText))) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'name_introduction',
        };
      }
      if (CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText))) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'caller_clarification',
        };
      }
      // Plausible standalone name: 1-4 alphabetic words (Latin OR Devanagari including combining marks \p{M})
      const mostlyLetters = words.every((w) => /^[\p{L}\p{M}.'-]+$/u.test(w));
      if (mostlyLetters && words.length >= 1 && words.length <= 4) {
        if (words.length === 1 && words[0].length < 3) {
          return {
            category: 'noise_or_empty',
            resetsWatchdog: false,
            cleanedText,
            reason: 'too_short_single_token',
          };
        }
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'plausible_person_name',
        };
      }
      return {
        category: 'off_topic',
        resetsWatchdog: false,
        cleanedText,
        reason: 'unrelated_for_name_field',
      };
    }

    case 'age': {
      if (
        AGE_ANSWER_PATTERNS.some((p) => p.test(cleanedText)) ||
        CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText))
      ) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'age_value_or_clarification',
        };
      }
      return {
        category: 'off_topic',
        resetsWatchdog: false,
        cleanedText,
        reason: 'unrelated_for_age_field',
      };
    }

    case 'phone': {
      if (
        PHONE_ANSWER_PATTERNS.some((p) => p.test(cleanedText)) ||
        CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText))
      ) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'phone_digits_or_clarification',
        };
      }
      return {
        category: 'off_topic',
        resetsWatchdog: false,
        cleanedText,
        reason: 'unrelated_for_phone_field',
      };
    }

    case 'service': {
      // Almost any non-off-topic health concern or service description (2+ words or a clear word >= 4 chars) is meaningful
      if (words.length >= 2 || words[0].length >= 4) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'service_or_symptom_description',
        };
      }
      return {
        category: 'noise_or_empty',
        resetsWatchdog: false,
        cleanedText,
        reason: 'too_short_for_service',
      };
    }

    case 'doctor': {
      if (
        CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText)) ||
        words.length >= 2 ||
        words[0].length >= 3
      ) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'doctor_choice_or_clarification',
        };
      }
      return {
        category: 'noise_or_empty',
        resetsWatchdog: false,
        cleanedText,
        reason: 'too_short_for_doctor',
      };
    }

    case 'date': {
      if (
        DATE_ANSWER_PATTERNS.some((p) => p.test(cleanedText)) ||
        CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText))
      ) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'date_or_clarification',
        };
      }
      return {
        category: 'off_topic',
        resetsWatchdog: false,
        cleanedText,
        reason: 'unrelated_for_date_field',
      };
    }

    case 'time': {
      if (
        TIME_ANSWER_PATTERNS.some((p) => p.test(cleanedText)) ||
        CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText))
      ) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'time_or_clarification',
        };
      }
      return {
        category: 'off_topic',
        resetsWatchdog: false,
        cleanedText,
        reason: 'unrelated_for_time_field',
      };
    }

    case 'confirm': {
      if (
        CONFIRM_OR_CONTROL_PATTERNS.some((p) => p.test(cleanedText)) ||
        DATE_ANSWER_PATTERNS.some((p) => p.test(cleanedText)) ||
        TIME_ANSWER_PATTERNS.some((p) => p.test(cleanedText)) ||
        PHONE_ANSWER_PATTERNS.some((p) => p.test(cleanedText))
      ) {
        return {
          category: 'meaningful_answer',
          resetsWatchdog: true,
          cleanedText,
          reason: 'confirmation_or_correction',
        };
      }
      return {
        category: 'off_topic',
        resetsWatchdog: false,
        cleanedText,
        reason: 'unrelated_for_confirm_field',
      };
    }
  }
}

export function getOffTopicRedirectLine(
  field: WatchdogIntakeField,
  mode: CallMode = 'inbound'
): string {
  if (mode === 'followup') {
    return 'Ji, main aapki aaj ki missed appointment ke baare me baat kar rahi hoon — kya sab theek hai, aur kya aap naya time reschedule karwana chahenge?';
  }
  return OFF_TOPIC_REDIRECT_BY_FIELD[field];
}
