import {
  INITIAL_COLLECTED_DETAILS,
  type CollectedDetails,
  type DoctorRecord,
} from '../../shared/types.ts';
import {
  formatPhoneDisplay,
  formatReadableCalendarDate,
  formatReadableCalendarDateWithWeekday,
  formatRelativeDates,
  getIstDateParts,
  isFullName,
  isValidFutureIsoDate,
  isValidPhone,
  isValidRealIsoDate,
  mergeCollectedDetails,
  normalizePhoneDigits,
  parseAge,
} from './detailExtractor.ts';

/** Masks a phone number for logs so only the last 4 digits are visible (e.g., ******6305). */
export function maskPhoneLast4(rawPhone: string): string {
  const digits = normalizePhoneDigits(rawPhone || '');
  if (!digits) return '';
  const tail = digits.slice(-4);
  return `${'*'.repeat(Math.max(0, digits.length - tail.length))}${tail}`;
}
import type { IntakeFieldKey } from './conversationController.ts';
import {
  formatSpokenTimeEnglish,
  formatSpokenTimeHindi,
  isNightTimeForOpd,
  isUnusualClinicTime,
  parseHindiTime,
  resolveAmbiguousTimeQualifier,
} from './hindiTimeParser.ts';
import {
  doctorNamePartsMatchToken,
  transliterateDevanagariToLatin,
} from '../storage/doctorMatcher.ts';

export type LockableField =
  | 'name'
  | 'age'
  | 'phone'
  | 'service'
  | 'doctor_name'
  | 'date'
  | 'time';

export interface PendingFieldChange {
  field: LockableField;
  previousValue: string;
  newValue: string;
}

export interface PendingTimeClarification {
  kind: 'ambiguous_12' | 'ambiguous_11' | 'unusual_early_am';
  hour: number;
  minute: number;
  candidateTime?: string;
  questionHi: string;
  questionEn: string;
}

const LEADING_NAME_FILLERS = new Set([
  'ji',
  'haan',
  'han',
  'ha',
  'yes',
  'hello',
  'namaste',
  'namaskar',
  'hi',
  'hey',
  'actually',
  'well',
  'um',
  'uh',
  'mera',
  'meri',
  'my',
  'full',
  'poora',
  'pura',
  'naam',
  'name',
  'is',
  'hai',
  'he',
  'hoon',
  'hu',
  'hun',
  'this',
  'myself',
  'i',
  'am',
  'patient',
  'ka',
  'ki',
  'mr',
  'mrs',
  'ms',
  'shri',
  'smt',
  // Devanagari leading fillers
  'जी',
  'हाँ',
  'हां',
  'नमस्ते',
  'नमस्कार',
  'मेरा',
  'मेरी',
  'पूरा',
  'नाम',
  'है',
  'हूँ',
  'हूं',
  'मैं',
  'मरीज',
  'का',
  'की',
]);

const TRAILING_NAME_FILLERS = new Set([
  'hai',
  'he',
  'hain',
  'hey',
  'hoon',
  'hu',
  'hun',
  'haa',
  'haan',
  'ji',
  'jee',
  'sir',
  'mam',
  'maam',
  'madam',
  'bol',
  'raha',
  'rahi',
  'speaking',
  'naam',
  'name',
  // Devanagari trailing fillers & copulas
  'है',
  'हैं',
  'हूँ',
  'हूं',
  'हाँ',
  'हां',
  'था',
  'थी',
  'थे',
  'जी',
  'बोल',
  'रहा',
  'रही',
  'नाम',
]);

const NON_NAME_WORDS = new Set([
  'appointment',
  'book',
  'booking',
  'doctor',
  'hospital',
  'clinic',
  'cancel',
  'reschedule',
  'phone',
  'number',
  'mobile',
  'umar',
  'umr',
  'age',
  'saal',
  'years',
  'pain',
  'dard',
  'daant',
  'dant',
  'dental',
  'pair',
  'chot',
  'foot',
  'injury',
  'tomorrow',
  'today',
  'kal',
  'aaj',
  'parso',
  'baje',
  'am',
  'pm',
  'subah',
  'shaam',
  'morning',
  'evening',
  'thank',
  'thanks',
  'dhanyavaad',
  'sahi',
  'theek',
  'thik',
  'bilkul',
  'accha',
  'achha',
  'bahut',
  'badhiya',
  'confirm',
  'okay',
  'ok',
  'mujhe',
  'mujhko',
  'mere',
  'humko',
  'ek',
  'karna',
  'karni',
  'karwana',
  'karwani',
  'chahiye',
  'haan',
  'han',
  'nahi',
  'nahin',
  'kya',
  'kab',
  'kaise',
  'kaun',
  'parcha',
  'parchi',
  'lagana',
  'lagwana',
  'hello',
  'helo',
  'hlo',
  'hallo',
  'aap',
  'pooch',
  'puch',
  'poochh',
  'rahi',
  'rahe',
  'raha',
  'hain',
  'bol',
  'bolo',
  'boliye',
  'kaha',
  'sunai',
  'diya',
  'samajh',
  'whatsapp',
  'sms',
  'message',
  'bla',
  'blah',
  'dummy',
  'sample',
  'unknown',
  'caller',
  'patient',
  'abc',
  'xyz',
  'asdf',
  'none',
  'null',
  // Devanagari non-name words (including greetings, questions, pronouns & verbs)
  'हेलो',
  'हैलो',
  'हलो',
  'नमस्ते',
  'नमस्कार',
  'आप',
  'आपका',
  'आपकी',
  'क्या',
  'क्यों',
  'कैसे',
  'कहां',
  'कहाँ',
  'कौन',
  'कब',
  'पूछ',
  'पूछना',
  'पूछते',
  'रही',
  'रहे',
  'रहा',
  'हैं',
  'है',
  'बताइए',
  'बताएं',
  'बोलिए',
  'सुन',
  'सुनाई',
  'आवाज',
  'आवाज़',
  'कॉल',
  'दोबारा',
  'फिर',
  'हिंदी',
  'हिन्दी',
  'समझ',
  'मदद',
  'व्हाट्सऐप',
  'व्हाट्सएप',
  'पर्चा',
  'पर्ची',
  'लगाना',
  'लगवाना',
  'अपॉइंटमेंट',
  'अपाइंटमेंट',
  'बुक',
  'बुकिंग',
  'डॉक्टर',
  'अस्पताल',
  'हॉस्पिटल',
  'क्लिनिक',
  'उम्र',
  'उमर',
  'साल',
  'वर्ष',
  'नंबर',
  'फोन',
  'मोबाइल',
  'मुझे',
  'मुझको',
  'एक',
  'करना',
  'करनी',
  'करवाना',
  'चाहिए',
  'दांत',
  'दाँत',
  'पैर',
  'चोट',
  'इलाज',
  'दर्द',
  'बुखार',
  'आज',
  'कल',
  'परसों',
  'बजे',
  'सुबह',
  'शाम',
  'हाँ',
  'हां',
  'नहीं',
  'सही',
  'ठीक',
  'बिल्कुल',
  'कन्फर्म',
  'ब्ला',
  'डमी',
]);

const SPOKEN_DIGIT_WORDS: Record<string, string> = {
  zero: '0',
  oh: '0',
  o: '0',
  shunya: '0',
  sunya: '0',
  sifer: '0',
  sifar: '0',
  cipher: '0',
  one: '1',
  ek: '1',
  two: '2',
  do: '2',
  three: '3',
  teen: '3',
  four: '4',
  char: '4',
  chaar: '4',
  five: '5',
  fivee: '5',
  paanch: '5',
  panch: '5',
  six: '6',
  chhe: '6',
  che: '6',
  chhah: '6',
  chah: '6',
  chay: '6',
  chha: '6',
  seven: '7',
  saat: '7',
  sat: '7',
  eight: '8',
  aath: '8',
  ath: '8',
  nine: '9',
  nau: '9',
  nav: '9',
  no: '9',
  // Devanagari spoken phone digits (incl. common Hindi/Hinglish ASR variants)
  'शून्य': '0',
  'शुन्य': '0',
  'शुण्य': '0',
  'शुन': '0',
  'जीरो': '0',
  'ज़ीरो': '0',
  'जिरो': '0',
  'ज़िरो': '0',
  'ज़ीरों': '0',
  'सून्य': '0',
  'सिफर': '0',
  'सिफ़र': '0',
  'सीफर': '0',
  'ओ': '0',
  'एक': '1',
  'इक': '1',
  'वन': '1',
  'दो': '2',
  'दू': '2',
  'टू': '2',
  'टु': '2',
  'तीन': '3',
  'थ्री': '3',
  'चार': '4',
  'फोर': '4',
  'फ़ोर': '4',
  'फॉर': '4',
  'पांच': '5',
  'पाँच': '5',
  'पांचों': '5',
  'पच': '5',
  'पञ्च': '5',
  'फाइव': '5',
  'फ़ाइव': '5',
  'छह': '6',
  'छः': '6',
  'छे': '6',
  'छै': '6',
  'छ': '6',
  'चे': '6',
  'सिक्स': '6',
  'सात': '7',
  'सांत': '7',
  'सेवन': '7',
  'सेवेन': '7',
  'आठ': '8',
  'आट': '8',
  'एट': '8',
  'एठ': '8',
  'नौ': '9',
  'नव': '9',
  'नो': '9',
  'नाइन': '9',
  'नाईन': '9',
};

const SPOKEN_TWO_DIGIT_PHONE_WORDS: Record<string, string> = {
  das: '10',
  gyarah: '11',
  barah: '12',
  terah: '13',
  chaudah: '14',
  pandrah: '15',
  solah: '16',
  satrah: '17',
  atharah: '18',
  unnis: '19',
  bees: '20',
  bis: '20',
  ikkis: '21',
  bais: '22',
  teis: '23',
  chaubis: '24',
  pachis: '25',
  pachees: '25',
  chhabbis: '26',
  sattais: '27',
  atthais: '28',
  untis: '29',
  tees: '30',
  tis: '30',
  chalis: '40',
  chaalis: '40',
  pachas: '50',
  pachaas: '50',
  saath: '60',
  sath: '60',
  sattar: '70',
  assi: '80',
  nabbe: '90',
  ikyanve: '91',
  baanve: '92',
  tiranve: '93',
  chauranve: '94',
  pachanve: '95',
  pachaanve: '95',
  chhiyanve: '96',
  chhiyaanve: '96',
  sattanve: '97',
  sattaanve: '97',
  atthanve: '98',
  atthaanve: '98',
  ninyanve: '99',
  ninyaanve: '99',
  'दस': '10',
  'ग्यारह': '11',
  'बारह': '12',
  'तेरह': '13',
  'चौदह': '14',
  'पंद्रह': '15',
  'सोलह': '16',
  'सत्रह': '17',
  'अठारह': '18',
  'उन्नीस': '19',
  'बीस': '20',
  'इक्कीस': '21',
  'बाईस': '22',
  'तेईस': '23',
  'चौबीस': '24',
  'पच्चीस': '25',
  'छब्बीस': '26',
  'सत्ताईस': '27',
  'अट्ठाईस': '28',
  'उनतीस': '29',
  'तीस': '30',
  'इकतीस': '31',
  'बत्तीस': '32',
  'तैंतीस': '33',
  'चौंतीस': '34',
  'पैंतीस': '35',
  'छत्तीस': '36',
  'सैंतीस': '37',
  'अड़तीस': '38',
  'उनतालीस': '39',
  'चालीस': '40',
  'इकतालीस': '41',
  'बयालीस': '42',
  'तैंतालीस': '43',
  'चवालीस': '44',
  'पैंतालीस': '45',
  'छियालीस': '46',
  'सैंतालीस': '47',
  'अड़तालीस': '48',
  'उनचास': '49',
  'पचास': '50',
  'इक्यावन': '51',
  'बावन': '52',
  'तिरपन': '53',
  'चौवन': '54',
  'पचपन': '55',
  'छप्पन': '56',
  'सत्तावन': '57',
  'अट्ठावन': '58',
  'उनसठ': '59',
  'साठ': '60',
  'इकसठ': '61',
  'बासठ': '62',
  'तिरसठ': '63',
  'चौंसठ': '64',
  'पैंसठ': '65',
  'छियासठ': '66',
  'सड़सठ': '67',
  'अड़सठ': '68',
  'उनहत्तर': '69',
  'सत्तर': '70',
  'इकहत्तर': '71',
  'बहत्तर': '72',
  'तिहत्तर': '73',
  'चौहत्तर': '74',
  'पचहत्तर': '75',
  'छहत्तर': '76',
  'सतहत्तर': '77',
  'अठहत्तर': '78',
  'उनासी': '79',
  'अस्सी': '80',
  'इक्यासी': '81',
  'बयासी': '82',
  'तिरासी': '83',
  'चौरासी': '84',
  'पचासी': '85',
  'छियासी': '86',
  'सतासी': '87',
  'अठासी': '88',
  'नवासी': '89',
  'नब्बे': '90',
  'इक्यानवे': '91',
  'बानवे': '92',
  'तिरानवे': '93',
  'चौरानवे': '94',
  'पचानवे': '95',
  'छियानवे': '96',
  'सत्तानवे': '97',
  'अट्ठानवे': '98',
  'निन्यानवे': '99',
};

const SPOKEN_AGE_WORDS: Record<string, number> = {
  ten: 10,
  das: 10,
  eleven: 11,
  gyarah: 11,
  twelve: 12,
  barah: 12,
  thirteen: 13,
  terah: 13,
  fourteen: 14,
  chaudah: 14,
  fifteen: 15,
  pandrah: 15,
  sixteen: 16,
  solah: 16,
  seventeen: 17,
  satrah: 17,
  eighteen: 18,
  atharah: 18,
  nineteen: 19,
  unnis: 19,
  twenty: 20,
  bees: 20,
  bis: 20,
  ikkis: 21,
  bais: 22,
  teis: 23,
  chaubis: 24,
  pachis: 25,
  pachees: 25,
  chhabbis: 26,
  sattais: 27,
  atthais: 28,
  untis: 29,
  thirty: 30,
  tees: 30,
  tis: 30,
  paitis: 35,
  paintis: 35,
  forty: 40,
  chalis: 40,
  chaalis: 40,
  paitalis: 45,
  fifty: 50,
  pachas: 50,
  pachaas: 50,
  sixty: 60,
  saath: 60,
  seventy: 70,
  sattar: 70,
  eighty: 80,
  assi: 80,
  ninety: 90,
  nabbe: 90,
  // Devanagari spoken age words
  'दस': 10,
  'ग्यारह': 11,
  'बारह': 12,
  'तेरह': 13,
  'चौदह': 14,
  'पंद्रह': 15,
  'सोलह': 16,
  'सत्रह': 17,
  'अठारह': 18,
  'उन्नीस': 19,
  'बीस': 20,
  'इक्कीस': 21,
  'बाईस': 22,
  'तेईस': 23,
  'चौबीस': 24,
  'पच्चीस': 25,
  'तीस': 30,
  'पैंतीस': 35,
  'चालीस': 40,
  'पैंतालीस': 45,
  'पचास': 50,
  'साठ': 60,
  'सत्तर': 70,
  'अस्सी': 80,
  'नब्बे': 90,
};

const DEVANAGARI_DIGITS: Record<string, string> = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

function convertDevanagariDigits(raw: string): string {
  return String(raw || '').replace(/[०-९]/g, (ch) => DEVANAGARI_DIGITS[ch] ?? ch);
}

/**
 * Cleans caller filler words from a spoken person name:
 * - "Mera naam hai Krishna Gupta" -> "Krishna Gupta"
 * - "Haan ji mera poora naam Rahul Verma hai" -> "Rahul Verma"
 * - "My name is Priya Sharma" -> "Priya Sharma"
 */
export function cleanPersonName(raw: string): string {
  // Preserve Unicode letters AND combining marks (\p{M}) so Devanagari matras stay intact!
  let text = String(raw || '')
    .replace(/[^\p{L}\p{M}\s.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  // If an explicit name correction ("mera naam Gupta nahi hai, mera naam Krishna Gupta hai")
  // OR an earlier sentence precedes the final name intro, use the LAST explicit intro match!
  const midIntroLatinAll = Array.from(
    text.matchAll(
      /(?:mera\s+(?:poora\s+|pura\s+)?naam(?:\s+hai)?|patient\s+(?:ka\s+)?naam(?:\s+hai)?|my\s+(?:full\s+)?name(?:\s+is)?)\s+(.+?)(?=(?:,|\.|;|।|\s+(?:mera|my)\s+(?:poora\s+|pura\s+|full\s+)?(?:naam|name)|$))/gi
    )
  );
  const lastLatinIntro = midIntroLatinAll[midIntroLatinAll.length - 1];
  const trailingLatinIntro = text.match(
    /.*(?:mera\s+(?:poora\s+|pura\s+)?naam(?:\s+hai)?|patient\s+(?:ka\s+)?naam(?:\s+hai)?|my\s+(?:full\s+)?name(?:\s+is)?)\s+(.+)$/i
  );
  const trailingDevanagariIntro = text.match(
    /.*(?:मेरा\s+(?:पूरा\s+)?नाम(?:\s+है)?|मरीज\s+का\s+नाम(?:\s+है)?)\s+(.+)$/u
  );

  if (trailingDevanagariIntro?.[1]) {
    text = trailingDevanagariIntro[1].trim();
  } else if (trailingLatinIntro?.[1]) {
    text = trailingLatinIntro[1].trim();
  } else if (lastLatinIntro?.[1]) {
    text = lastLatinIntro[1].trim();
  } else {
    // Remove explicit Latin or Devanagari intro prefixes cleanly
    text = text.replace(
      /^(?:(?:ji|haan|han|yes|hello|namaste|actually)\s+)*(?:mera\s+(?:poora\s+|pura\s+)?naam(?:\s+hai)?|patient\s+(?:ka\s+)?naam(?:\s+hai)?|my\s+(?:full\s+)?name(?:\s+is)?|i\s+am|i'm|this\s+is|myself|naam(?:\s+hai)?)\s+/i,
      ''
    );
    text = text.replace(
      /^(?:(?:जी|हाँ|हां|नमस्ते)\s+)*(?:मेरा\s+(?:पूरा\s+)?नाम(?:\s+है)?|मरीज\s+का\s+नाम(?:\s+है)?|नाम(?:\s+है)?)\s+/u,
      ''
    );
  }

  // Handle "<old> nahi hai, <new> hai" without a repeated "mera naam" prefix
  const negationCorrectionSplit = text.match(
    /^.+?\s+(?:nahi|nahin|galat|not|नहीं|नही|गलत)(?:\s+(?:hai|hain|था|थी|है))?\s*[,।-]?\s*(?:actually|balki|बल्कि)?\s*(.+)$/iu
  );
  if (negationCorrectionSplit?.[1]?.trim()) {
    text = negationCorrectionSplit[1].trim();
    text = text.replace(
      /^(?:mera\s+(?:poora\s+|pura\s+)?naam(?:\s+hai)?|my\s+(?:full\s+)?name(?:\s+is)?|मेरा\s+(?:पूरा\s+)?नाम(?:\s+है)?)\s+/iu,
      ''
    );
  }

  const stripTokenPunct = (t: string): string =>
    t.replace(/^[.'-]+|[.'-]+$/g, '');

  const tokens = text.split(/\s+/).filter(Boolean);
  while (
    tokens.length > 0 &&
    LEADING_NAME_FILLERS.has(stripTokenPunct(tokens[0]).toLowerCase())
  ) {
    tokens.shift();
  }
  while (
    tokens.length > 0 &&
    TRAILING_NAME_FILLERS.has(
      stripTokenPunct(tokens[tokens.length - 1]).toLowerCase()
    )
  ) {
    tokens.pop();
  }

  // Stop before any non-name clause ("Krishna Gupta aur meri umr 20" / "कृष्णा गुप्ता और मेरी उम्र 19")
  const kept: string[] = [];
  for (const rawTok of tokens) {
    const tok = rawTok.length > 2 ? rawTok.replace(/\.+$/g, '') : rawTok;
    const stripped = stripTokenPunct(tok);
    if (!stripped) continue;
    const low = stripped.toLowerCase();
    if (
      NON_NAME_WORDS.has(low) ||
      low === 'aur' ||
      low === 'and' ||
      low === 'meri' ||
      low === 'mera' ||
      low === 'my' ||
      low === 'और' ||
      low === 'मेरी' ||
      low === 'मेरा'
    ) {
      break;
    }
    if (/^[a-zA-Z.'-]+$/.test(tok)) {
      kept.push(tok.charAt(0).toUpperCase() + tok.slice(1));
    } else if (/^[\p{L}\p{M}.'-]+$/u.test(tok)) {
      kept.push(tok);
    }
  }

  // Strip any trailing copula/filler left behind before a stopped clause or after punctuation
  // (e.g., "Meenu Gupta hai, meri umar 25" or "Meenu Gupta hai." -> "Meenu Gupta")
  while (
    kept.length > 0 &&
    TRAILING_NAME_FILLERS.has(
      stripTokenPunct(kept[kept.length - 1]).toLowerCase()
    )
  ) {
    kept.pop();
  }
  while (
    kept.length > 0 &&
    LEADING_NAME_FILLERS.has(stripTokenPunct(kept[0]).toLowerCase())
  ) {
    kept.shift();
  }

  if (kept.length < 1 || kept.length > 4) {
    return '';
  }
  const cleaned = kept.join(' ').replace(/\.+$/g, '').trim();
  return isFullName(cleaned) ? cleaned : '';
}

const GARBLED_NAME_POSTPOSITIONS_AND_NON_NAMES = new Set([
  // Hindi postpositions, verbs, and common ASR-garble words (e.g. "पानी में घुलती")
  'में',
  'मे',
  'से',
  'को',
  'पर',
  'तक',
  'ने',
  'का',
  'की',
  'के',
  'पानी',
  'घुलती',
  'घुलता',
  'घुल',
  'होता',
  'होती',
  'गया',
  'गई',
  'गये',
  'जाता',
  'जाती',
  'रहा',
  'रही',
  'रहे',
  'वाला',
  'वाली',
  'वाले',
  'करके',
  'करना',
  'करती',
  'करता',
  'कहना',
  'बोलता',
  'बोलती',
  'mein',
  'me',
  'se',
  'ko',
  'par',
  'tak',
  'pani',
  'paani',
  'ghulti',
  'ghulta',
  'hota',
  'hoti',
  'gaya',
  'gayi',
  'wala',
  'wali',
  'in',
  'on',
  'of',
  'for',
  'with',
  'from',
  'the',
  'water',
  'dissolving',
]);

/**
 * Returns true when a captured person name looks ASR-garbled or uncertain
 * (e.g. "पानी में घुलती", mixed Arabic/Urdu + Devanagari script like "پانی में घुलती",
 * grammar postpositions/verbs inside the name, or corrupted tokens) so the agent
 * confirms it once ("Aapka naam ... hai, sahi hai?") instead of silently saving it.
 */
export function isNameUncertainOrGarbled(
  cleanedName: string,
  rawUtterance = ''
): boolean {
  const candidate = String(cleanedName || '').trim();
  if (!candidate) return false;

  const hasArabicUrdu = /[\u0600-\u06FF]/.test(candidate) || /[\u0600-\u06FF]/.test(rawUtterance);
  const hasDevanagari = /[\u0900-\u097F]/.test(candidate);
  const hasLatin = /[A-Za-z]/.test(candidate);

  // Mixed scripts inside the name (e.g. Urdu "پانی" + Devanagari "में घुलती") or Urdu ASR drift
  if (hasArabicUrdu) return true;
  if (hasDevanagari && hasLatin) return true;

  const tokens = candidate.split(/\s+/).filter(Boolean);
  if (tokens.length >= 4) return true;

  const seenNormalized = new Set<string>();
  for (const tok of tokens) {
    const low = tok.toLowerCase().replace(/^[.'-]+|[.'-]+$/g, '');
    if (!low) continue;
    if (GARBLED_NAME_POSTPOSITIONS_AND_NON_NAMES.has(low) || NON_NAME_WORDS.has(low)) {
      return true;
    }
    // Repeated identical tokens (e.g. "Bla Bla", "Test Test", "Rohan Rohan")
    if (seenNormalized.has(low)) {
      return true;
    }
    seenNormalized.add(low);
    // Suspicious repeated identical characters (e.g. "aaaa")
    if (/(.)\1{3,}/u.test(low)) {
      return true;
    }
  }

  return false;
}

/**
 * Formats a 10-digit (or partial) phone number cleanly digit-by-digit for spoken readback:
 * "98765 43210" -> "9-8-7-6-5, 4-3-2-1-0"
 */
export function formatPhoneDigitByDigit(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length <= 5) {
    return digits.split('').join('-');
  }
  const first = digits.slice(0, 5).split('').join('-');
  const rest = digits.slice(5).split('').join('-');
  return `${first}, ${rest}`;
}

/**
 * Extracts a clean integer age (1-120) from Hindi (Devanagari/Hinglish) or English speech:
 * - "मेरी उम्र 19 साल है।" -> 19
 * - "19 साल" -> 19
 * - "Meri umr hai 20 saal" -> 20
 * - "bees saal" / "उन्नीस साल" -> 20 / 19
 */
export function extractSpokenAge(
  raw: string,
  allowBareNumber = false
): number | null {
  const text = convertDevanagariDigits(String(raw || '').trim());
  if (!text) return null;

  // Never confuse a 10-digit phone number or a time like "11:00 AM" / "11 baje" / "11 बजे" with an age
  const withoutPhoneAndTime = text
    .replace(/\b\d{6,}\b/g, ' ')
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm|baje|बजे)\b/giu, ' ');

  const explicitLatin = withoutPhoneAndTime.match(
    /(?:umar|umr|age)(?:\s+(?:hai|he|is))?\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:saal|sal|varsh|years?|yrs?|old)\b/i
  );
  if (explicitLatin) {
    return parseAge(explicitLatin[1] || explicitLatin[2]);
  }

  const explicitDevanagari = withoutPhoneAndTime.match(
    /(?:उम्र|उमर)(?:\s+(?:है))?\s*(\d{1,3})|(\d{1,3})\s*(?:साल|वर्ष|बरस)/u
  );
  if (explicitDevanagari) {
    return parseAge(explicitDevanagari[1] || explicitDevanagari[2]);
  }

  // Check spoken Hindi/English/Devanagari age words (e.g. "bees saal", "उन्नीस साल", "twenty five years")
  const low = withoutPhoneAndTime.toLowerCase();
  const hasAgeCue =
    allowBareNumber ||
    /\b(umar|umr|age|saal|sal|varsh|years?|yrs?|old)\b/i.test(low) ||
    /(?:उम्र|उमर|साल|वर्ष|बरस)/u.test(withoutPhoneAndTime);
  if (hasAgeCue) {
    // Compound English ("twenty five", "thirty two")
    const compound = low.match(
      /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b/i
    );
    if (compound) {
      const tens = SPOKEN_AGE_WORDS[compound[1].toLowerCase()] ?? 0;
      const onesMap: Record<string, number> = {
        one: 1,
        two: 2,
        three: 3,
        four: 4,
        five: 5,
        six: 6,
        seven: 7,
        eight: 8,
        nine: 9,
      };
      const val = tens + (onesMap[compound[2].toLowerCase()] ?? 0);
      if (val >= 1 && val <= 120) return val;
    }

    for (const tok of withoutPhoneAndTime
      .toLowerCase()
      .split(/[^\p{L}\p{M}]+/u)
      .filter(Boolean)) {
      if (tok in SPOKEN_AGE_WORDS) {
        return SPOKEN_AGE_WORDS[tok];
      }
    }
  }

  if (allowBareNumber) {
    return parseAge(withoutPhoneAndTime);
  }

  return null;
}

/**
 * Extracts phone digits from numeric OR spoken Hindi/English digit sequences
 * (supports "98765 43210", "nine eight seven...", "nau aath saat...", "double 8", Devanagari digits).
 *
 * Phone integrity guarantee:
 * - NEVER silently slices off leading digits via `.slice(-10)` on garbled >10-digit inputs
 *   (e.g. "9410460640 55" must NOT become "1046064055"!).
 * - Strips non-phone numeric patterns (times like "5:00 PM", dates like "2026-12-08") first.
 * - Returns exact 10 digits only when a clean 10-digit phone number (or +91/0 prefixed 10 digits)
 *   is unambiguously present; otherwise returns the raw normalized count so `isValidPhone` fails
 *   and triggers digit-by-digit re-confirmation.
 */
export function extractSpokenPhoneDigits(raw: string): string {
  const nfc = String(raw || '').normalize('NFC');
  const converted = convertDevanagariDigits(nfc);

  // Remove unambiguous non-phone numbers (ISO dates, clock times, explicit ages) before digit extraction
  const scrubbed = converted
    .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}\s*(?:a\.?m\.?|p\.?m\.?)?\b/gi, ' ')
    .replace(/\b\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?|baje|बजे|saal|sal|years?|yrs?|tareek|tareekh|tarikh|तारीख)\b/giu, ' ');

  // Strip explicit +91 / "plus 91" / "plus nine one" / "प्लस 91" country prefix so split-chunk
  // first halves like "+91 nau aath saat chhe paanch" cleanly produce "98765" instead of "9198765"
  const withoutExplicitCountryCode = scrubbed.replace(
    /(?:^|[\s,])(?:\+\s*91|plus\s+(?:91|nine\s+one|nau\s+ek)|प्लस\s*(?:91|नौ\s+एक))(?=\s|$|\d)/giu,
    ' '
  );

  const directDigits = normalizePhoneDigits(withoutExplicitCountryCode);
  const hasSpokenNumberWords = /\b(?:zero|oh|shunya|sunya|sifer|sifar|one|ek|two|do|three|teen|four|char|chaar|five|paanch|panch|six|chhe|che|chhah|chah|chay|seven|saat|sat|eight|aath|ath|nine|nau|nav|double|triple)\b|(?:शून्य|शुन्य|शुण्य|जीरो|ज़ीरो|जिरो|ज़िरो|सून्य|सिफर|सिफ़र|सीफर|एक|इक|वन|दो|टू|टु|तीन|थ्री|चार|फोर|फ़ोर|फॉर|पांच|पाँच|फाइव|फ़ाइव|छह|छः|छे|छै|सिक्स|सात|सांत|सेवन|सेवेन|आठ|आट|एट|एठ|नौ|नव|नाइन|नाईन|डबल|ट्रिपल)/iu.test(
    withoutExplicitCountryCode
  );
  if (directDigits.length === 10 && !hasSpokenNumberWords) {
    return directDigits;
  }

  // If the utterance had extra stray digits outside a clear standalone 10-digit phone token
  // (e.g. "9410460640 55" -> extract the standalone "9410460640", NEVER "1046064055";
  // but if mashed together as "941046064055" with 12 non-+91 digits -> reject so caller re-confirms!)
  if (directDigits.length > 10 && !hasSpokenNumberWords) {
    const standaloneMatches = Array.from(
      withoutExplicitCountryCode.matchAll(
        /(?<!\d)(?:\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5}|[6-9]\d{9})(?!\d)/g
      )
    ).map((m) => normalizePhoneDigits(m[1]));
    if (standaloneMatches.length === 1 && standaloneMatches[0].length === 10) {
      return standaloneMatches[0];
    }
    return directDigits;
  }

  // Walk token-by-token combining raw digit runs and spoken Latin/Devanagari digit words
  const tokens = withoutExplicitCountryCode
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\d\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  let built = '';
  let repeatNext = 1;

  for (const tok of tokens) {
    if (tok === 'double' || tok === 'डबल') {
      repeatNext = 2;
      continue;
    }
    if (tok === 'triple' || tok === 'ट्रिपल') {
      repeatNext = 3;
      continue;
    }
    if (/^\d+$/.test(tok)) {
      built += tok.repeat(repeatNext);
      repeatNext = 1;
      continue;
    }
    // Avoid treating "no" / "नो" as 9 unless already building phone digits
    if ((tok === 'no' || tok === 'नो') && built.length === 0) {
      repeatNext = 1;
      continue;
    }
    if (tok in SPOKEN_DIGIT_WORDS) {
      built += SPOKEN_DIGIT_WORDS[tok].repeat(repeatNext);
      repeatNext = 1;
      continue;
    }
    if (tok in SPOKEN_TWO_DIGIT_PHONE_WORDS) {
      built += SPOKEN_TWO_DIGIT_PHONE_WORDS[tok];
      repeatNext = 1;
      continue;
    }
    repeatNext = 1;
  }

  return normalizePhoneDigits(built);
}

/**
 * Extracts explicit active doctor mentions from a transcript line (Latin or Devanagari).
 * Supports full name, "Dr. <part>", surname, AND unique bare first names ("Rohan", "रोहन").
 * Returns ALL active doctors mentioned in the utterance.
 */
export function findMentionedActiveDoctors(
  text: string,
  activeDoctors: DoctorRecord[],
  options?: { allowBareFirstName?: boolean }
): DoctorRecord[] {
  const raw = String(text || '').trim();
  if (!raw || activeDoctors.length === 0) return [];
  const allowBareFirstName = options?.allowBareFirstName ?? true;

  const low = raw.toLowerCase();
  const transliterated = transliterateDevanagariToLatin(raw);
  const utteranceTokens = Array.from(
    new Set([
      ...low.split(/[^\p{L}a-z0-9]+/iu).filter((w) => w.length >= 3),
      ...transliterated.split(/[^a-z0-9]+/i).filter((w) => w.length >= 3),
    ])
  );

  const matched: DoctorRecord[] = [];
  for (const doc of activeDoctors) {
    if (!doc.active) continue;
    const fullClean = doc.doctor_name
      .toLowerCase()
      .replace(/^dr\.?\s*/i, '')
      .trim();
    const parts = fullClean.split(/\s+/).filter((p) => p.length >= 3);
    const fullHit = low.includes(fullClean) || transliterated.includes(fullClean);
    // Match "Dr./Doctor/डॉ./डॉक्टर <part>" in Latin or Devanagari transliteration
    const drPartHit = parts.some((p) =>
      new RegExp(`\\b(?:dr\\.?|doctor|doktar|daktar)\\s+${p}\\b`, 'i').test(transliterated) ||
      new RegExp(`\\b(?:dr\\.?|doctor)\\s+${p}\\b`, 'i').test(low)
    );
    const surname = parts[parts.length - 1];
    const surnameHit =
      surname &&
      surname.length >= 3 &&
      utteranceTokens.some((tok) => doctorNamePartsMatchToken(surname, tok));
    const barePartHit =
      allowBareFirstName &&
      parts.some(
        (p) =>
          p.length >= 4 &&
          utteranceTokens.some((tok) => doctorNamePartsMatchToken(p, tok))
      );

    if (fullHit || drPartHit || surnameHit || barePartHit) {
      matched.push(doc);
    }
  }
  return matched;
}

const SPOKEN_DAY_OF_MONTH_WORDS: Record<string, number> = {
  ek: 1, one: 1, first: 1, pehli: 1, 'एक': 1, 'पहली': 1,
  do: 2, two: 2, second: 2, doosri: 2, 'दो': 2, 'दूसरी': 2,
  teen: 3, three: 3, third: 3, teesri: 3, 'तीन': 3,
  char: 4, chaar: 4, four: 4, fourth: 4, 'चार': 4,
  paanch: 5, panch: 5, five: 5, fifth: 5, 'पांच': 5, 'पाँच': 5,
  chhe: 6, che: 6, six: 6, sixth: 6, 'छह': 6, 'छे': 6,
  saat: 7, sat: 7, seven: 7, seventh: 7, 'सात': 7,
  aath: 8, ath: 8, eight: 8, eighth: 8, 'आठ': 8,
  nau: 9, nine: 9, ninth: 9, 'नौ': 9,
  das: 10, ten: 10, tenth: 10, 'दस': 10,
  gyarah: 11, eleven: 11, eleventh: 11, 'ग्यारह': 11,
  barah: 12, twelve: 12, twelfth: 12, 'बारह': 12,
  terah: 13, thirteen: 13, 'तेरह': 13,
  chaudah: 14, fourteen: 14, 'चौदह': 14,
  pandrah: 15, fifteen: 15, 'पंद्रह': 15,
  solah: 16, sixteen: 16, 'सोलह': 16,
  satrah: 17, seventeen: 17, 'सत्रह': 17,
  atharah: 18, eighteen: 18, 'अठारह': 18,
  unnis: 19, nineteen: 19, 'उन्नीस': 19,
  bees: 20, bis: 20, twenty: 20, 'बीस': 20,
  ikkis: 21, 'इक्कीस': 21,
  bais: 22, 'बाईस': 22,
  teis: 23, 'तेईस': 23,
  chaubis: 24, 'चौबीस': 24,
  pachis: 25, pachees: 25, 'पच्चीस': 25,
  chhabbis: 26, 'छब्बीस': 26,
  sattais: 27, 'सत्ताईस': 27,
  atthais: 28, 'अट्ठाईस': 28,
  untis: 29, 'उनतीस': 29,
  tees: 30, tis: 30, thirty: 30, 'तीस': 30,
  ikattis: 31, 'इकतीस': 31,
};

function formatDateIsoFromParts(year: number, monthIdx: number, day: number): string | null {
  if (year < 2000 || year > 2100) return null;
  const candidate = new Date(Date.UTC(year, monthIdx, day));
  if (
    Number.isNaN(candidate.getTime()) ||
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== monthIdx ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function resolveUpcomingDayOfMonth(day: number, now: Date): string | null {
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const ist = getIstDateParts(now);
  let year = ist.year;
  let month = ist.month - 1;
  if (day < ist.day) {
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  // If target month doesn't have that day (e.g., 31st in Feb), advance until a valid month matches
  for (let i = 0; i < 12; i++) {
    const iso = formatDateIsoFromParts(year, month, day);
    if (iso) return iso;
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return null;
}

const DATE_MONTH_MAP: Record<string, number> = {
  jan: 0, january: 0, 'जनवरी': 0,
  feb: 1, february: 1, 'फरवरी': 1,
  mar: 2, march: 2, 'मार्च': 2,
  apr: 3, april: 3, 'अप्रैल': 3,
  may: 4, 'मई': 4,
  jun: 5, june: 5, 'जून': 5,
  jul: 6, july: 6, 'जुलाई': 6,
  aug: 7, august: 7, 'अगस्त': 7,
  sep: 8, sept: 8, september: 8, 'सितंबर': 8, 'सितम्बर': 8,
  oct: 9, october: 9, 'अक्टूबर': 9, 'अक्तूबर': 9,
  nov: 10, november: 10, 'नवंबर': 10, 'नवम्बर': 10,
  dec: 11, december: 11, 'दिसंबर': 11, 'दिसम्बर': 11,
};

const DATE_MONTH_PATTERN =
  '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|जनवरी|फरवरी|मार्च|अप्रैल|मई|जून|जुलाई|अगस्त|सितंबर|सितम्बर|अक्टूबर|अक्तूबर|नवंबर|नवम्बर|दिसंबर|दिसम्बर)';

function hasImpossibleCalendarDateMention(text: string, now: Date = new Date()): boolean {
  const low = convertDevanagariDigits(String(text || '')).toLowerCase();
  const iso = low.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso && !isValidRealIsoDate(iso[1])) return true;

  const ist = getIstDateParts(now);
  const dmy = low.match(
    new RegExp(
      `(?:^|[^\\d])(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${DATE_MONTH_PATTERN}(?:[,\\s]+(20\\d{2}))?(?:$|[^\\p{L}\\p{M}])`,
      'iu'
    )
  );
  if (dmy) {
    const day = Number(dmy[1]);
    const month = DATE_MONTH_MAP[dmy[2].toLowerCase()];
    const year = dmy[3] ? Number(dmy[3]) : ist.year;
    if (month !== undefined && !formatDateIsoFromParts(year, month, day)) {
      if (dmy[3] || month !== 1 || day !== 29) return true;
      // 29 Feb with no year: impossible only if neither current nor next year is a leap year
      if (
        !formatDateIsoFromParts(ist.year, 1, 29) &&
        !formatDateIsoFromParts(ist.year + 1, 1, 29)
      ) {
        return true;
      }
    }
  }
  const mdy = low.match(
    new RegExp(
      `(?:^|[^\\p{L}\\p{M}])${DATE_MONTH_PATTERN}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:[,\\s]+(20\\d{2}))?(?:$|[^\\d])`,
      'iu'
    )
  );
  if (mdy) {
    const month = DATE_MONTH_MAP[mdy[1].toLowerCase()];
    const day = Number(mdy[2]);
    const year = mdy[3] ? Number(mdy[3]) : ist.year;
    if (month !== undefined && !formatDateIsoFromParts(year, month, day)) {
      if (mdy[3] || month !== 1 || day !== 29) return true;
      if (
        !formatDateIsoFromParts(ist.year, 1, 29) &&
        !formatDateIsoFromParts(ist.year + 1, 1, 29)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Resolves spoken Hindi, Hinglish, Devanagari, or English dates to ISO `YYYY-MM-DD`:
 * - Relative: "aaj"/"आज", "kal"/"कल"/"tomorrow", "parso"/"परसों"/"day after tomorrow"
 * - Day + tareekh: "10 tareek", "10 tareekh", "10 tarikh", "10 तारीख", "das tareek", "दस तारीख", "10th"
 * - Named months: "10 December", "December 10", "10 Dec 2026", "10 दिसंबर", "दिसंबर 10"
 * - Weekdays: "Monday", "Somvar", etc.
 */
export function resolveDateFromSpeech(
  text: string,
  now: Date = new Date()
): string | null {
  const dates = formatRelativeDates(now);
  const low = convertDevanagariDigits(String(text || '')).toLowerCase();

  const isoMatch = low.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) return isoMatch[1];

  if (/\b(parso|parson|day\s+after\s+tomorrow)\b|(?:परसों|परसो)/iu.test(low)) {
    return dates.dayAfterIso;
  }
  const isPastYesterdayCue =
    /\b(?:yesterday|beete\s+kal|pichle\s+kal|last\s+day)\b|(?:बीते\s+कल|पिछले\s+कल|कल\s+(?:गया|गयी|गई|था|थी|हुआ|हुई))/iu.test(
      low
    );
  if (!isPastYesterdayCue && (/\b(kal|tomorrow)\b|(?:कल)/iu.test(low))) {
    return dates.tomorrowIso;
  }
  if (/\b(aaj|aj|today)\b|(?:आज)/iu.test(low)) {
    return dates.todayIso;
  }

  // Named month + day ("7 December 2026", "December 7", "10 Dec", "10 दिसंबर", "दिसंबर 10")
  // Resolved against Asia/Kolkata current year, rolling over to next year when month+day has passed without explicit year.
  const ist = getIstDateParts(now);

  const dmy = low.match(
    new RegExp(
      `(?:^|[^\\d])(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${DATE_MONTH_PATTERN}(?:[,\\s]+(20\\d{2}))?(?:$|[^\\p{L}\\p{M}])`,
      'iu'
    )
  );
  if (dmy) {
    const day = Number(dmy[1]);
    const month = DATE_MONTH_MAP[dmy[2].toLowerCase()];
    const hasExplicitYear = Boolean(dmy[3]);
    let year = hasExplicitYear ? Number(dmy[3]) : ist.year;
    if (month !== undefined && day >= 1 && day <= 31) {
      let iso = formatDateIsoFromParts(year, month, day);
      if (!hasExplicitYear && (!iso || iso < dates.todayIso)) {
        const nextIso = formatDateIsoFromParts(year + 1, month, day);
        if (nextIso && nextIso >= dates.todayIso) iso = nextIso;
      }
      if (iso) return iso;
    }
  }

  const mdy = low.match(
    new RegExp(
      `(?:^|[^\\p{L}\\p{M}])${DATE_MONTH_PATTERN}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:[,\\s]+(20\\d{2}))?(?:$|[^\\d])`,
      'iu'
    )
  );
  if (mdy) {
    const month = DATE_MONTH_MAP[mdy[1].toLowerCase()];
    const day = Number(mdy[2]);
    const hasExplicitYear = Boolean(mdy[3]);
    let year = hasExplicitYear ? Number(mdy[3]) : ist.year;
    if (month !== undefined && day >= 1 && day <= 31) {
      let iso = formatDateIsoFromParts(year, month, day);
      if (!hasExplicitYear && (!iso || iso < dates.todayIso)) {
        const nextIso = formatDateIsoFromParts(year + 1, month, day);
        if (nextIso && nextIso >= dates.todayIso) iso = nextIso;
      }
      if (iso) return iso;
    }
  }

  // Hindi/Hinglish/Devanagari day-of-month ("10 tareek", "10 tareekh", "10 tarikh", "10 तारीख", "10th")
  const numericTareek = low.match(
    /(?:^|[^\d])(\d{1,2})\s*(?:tareekh|tareek|tarikh|tarik|date|तारीख|तारीक)(?:$|[^\p{L}\p{M}])/iu
  );
  if (numericTareek) {
    const iso = resolveUpcomingDayOfMonth(Number(numericTareek[1]), now);
    if (iso) return iso;
  }

  const ordinalDay = low.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/i);
  if (ordinalDay) {
    const iso = resolveUpcomingDayOfMonth(Number(ordinalDay[1]), now);
    if (iso) return iso;
  }

  // Spoken word + tareekh ("das tareek", "दस तारीख", "barah tarikh")
  const spokenTareek = low.match(
    /([\p{L}\p{M}]+)\s+(?:tareekh|tareek|tarikh|tarik|तारीख|तारीक)/iu
  );
  if (spokenTareek) {
    const dayWord = spokenTareek[1].toLowerCase();
    const dayNum = SPOKEN_DAY_OF_MONTH_WORDS[dayWord];
    if (dayNum) {
      const iso = resolveUpcomingDayOfMonth(dayNum, now);
      if (iso) return iso;
    }
  }

  // Weekday resolution (English, Hinglish, and Devanagari) -> next upcoming occurrence
  const weekdays: Record<string, number> = {
    sunday: 0, sun: 0, ravivar: 0, raviwar: 0, itvaar: 0, itwar: 0,
    'संडे': 0, 'रविवार': 0, 'इतवार': 0,
    monday: 1, mon: 1, somvar: 1, somwar: 1,
    'मंडे': 1, 'सोमवार': 1,
    tuesday: 2, tues: 2, tue: 2, mangalvar: 2, mangalwar: 2,
    'ट्यूजडे': 2, 'ट्यूज़डे': 2, 'मंगलवार': 2,
    wednesday: 3, wed: 3, budhvar: 3, budhwar: 3,
    'वेडनेसडे': 3, 'बुधवार': 3,
    thursday: 4, thurs: 4, thu: 4, guruvar: 4, guruwar: 4, brihaspativar: 4, brihaspatiwar: 4, veervar: 4, veerwar: 4,
    'थर्सडे': 4, 'गुरुवार': 4, 'गुरूवार': 4, 'बृहस्पतिवार': 4, 'वीरवार': 4,
    friday: 5, fri: 5, shukravar: 5, shukrawar: 5,
    'फ्राइडे': 5, 'शुक्रवार': 5,
    saturday: 6, sat: 6, shanivar: 6, shaniwar: 6,
    'सैटरडे': 6, 'शनिवार': 6,
  };
  for (const [name, targetDay] of Object.entries(weekdays)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[\\s,.;:!?।()/-])${escaped}(?:$|[\\s,.;:!?।()/-])`, 'iu');
    if (re.test(low)) {
      const base = new Date(Date.UTC(ist.year, ist.month - 1, ist.day));
      const diff = (targetDay - base.getUTCDay() + 7) % 7 || 7;
      base.setUTCDate(base.getUTCDate() + diff);
      const y = base.getUTCFullYear();
      const m = String(base.getUTCMonth() + 1).padStart(2, '0');
      const d = String(base.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }

  return null;
}

/**
 * Builds a clean confirmation summary STRICTLY from THIS call's `collectedState`
 * (never from previous bookings or defaults), including readable calendar date.
 */
export function buildConfirmationSummary(details: CollectedDetails): string {
  const parts: string[] = [];
  if (details.name.trim()) parts.push(`Name: ${details.name.trim()}`);
  if (details.age.trim()) parts.push(`Age: ${details.age.trim()}`);
  if (details.phone.trim()) parts.push(`Phone: ${details.phone.trim()}`);
  if (details.service.trim()) parts.push(`Problem: ${details.service.trim()}`);
  if (details.doctor_name.trim()) parts.push(`Doctor: ${details.doctor_name.trim()}`);
  if (details.date.trim()) {
    const readable = formatReadableCalendarDate(details.date.trim());
    parts.push(`Date: ${readable} (${details.date.trim()})`);
  }
  if (details.time.trim()) parts.push(`Time: ${details.time.trim()}`);
  return parts.join(', ');
}

/**
 * Builds a natural spoken confirmation readback STRICTLY from THIS call's
 * captured state, rendering the stored canonical time ("12:00 PM" -> "dopahar ke baarah baje")
 * so spoken readback and captured state can NEVER disagree.
 */
export function buildSpokenConfirmationSummary(
  details: CollectedDetails,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const readableDate = details.date.trim()
    ? formatReadableCalendarDateWithWeekday(details.date.trim())
    : '';
  const spokenTime = details.time.trim()
    ? language === 'english'
      ? formatSpokenTimeEnglish(details.time.trim())
      : formatSpokenTimeHindi(details.time.trim())
    : '';
  const rawService = details.service.trim();
  const conciseService =
    rawService.length > 56
      ? rawService.slice(0, 56).replace(/\s+\S*$/, '').trim()
      : rawService;

  const digitByDigitPhone = details.phone.trim()
    ? formatPhoneDigitByDigit(details.phone.trim())
    : '';

  if (language === 'english') {
    const parts: string[] = [];
    if (details.name.trim()) parts.push(`name ${details.name.trim()}`);
    if (details.age.trim()) parts.push(`age ${details.age.trim()}`);
    if (digitByDigitPhone) parts.push(`mobile number ${digitByDigitPhone}`);
    if (conciseService) parts.push(`concern ${conciseService}`);
    if (details.doctor_name.trim()) parts.push(`doctor ${details.doctor_name.trim()}`);
    if (readableDate) parts.push(`date ${readableDate}`);
    if (spokenTime) parts.push(`time ${spokenTime}`);
    return `Please confirm your details: ${parts.join(', ')}. Is everything correct?`;
  }

  const parts: string[] = [];
  if (details.name.trim()) parts.push(`naam ${details.name.trim()}`);
  if (details.age.trim()) parts.push(`umar ${details.age.trim()} saal`);
  if (digitByDigitPhone) parts.push(`mobile number ${digitByDigitPhone}`);
  if (conciseService) parts.push(`pareshani ${conciseService}`);
  if (details.doctor_name.trim()) parts.push(`doctor ${details.doctor_name.trim()}`);
  if (readableDate) parts.push(`tareekh ${readableDate}`);
  if (spokenTime) parts.push(`samay ${spokenTime}`);
  return `Ek baar jaankari confirm kar lijiye: ${parts.join(', ')}. Kya ye jaankari sahi hai?`;
}

const HINDI_NUMBER_WORDS: readonly string[] = [
  'शून्य', 'एक', 'दो', 'तीन', 'चार', 'पांच', 'छह', 'सात', 'आठ', 'नौ',
  'दस', 'ग्यारह', 'बारह', 'तेरह', 'चौदह', 'पंद्रह', 'सोलह', 'सत्रह', 'अठारह', 'उन्नीस',
  'बीस', 'इक्कीस', 'बाईस', 'तेईस', 'चौबीस', 'पच्चीस', 'छब्बीस', 'सत्ताईस', 'अट्ठाईस', 'उनतीस',
  'तीस', 'इकतीस', 'बत्तीस', 'तैंतीस', 'चौंतीस', 'पैंतीस', 'छत्तीस', 'सैंतीस', 'अड़तीस', 'उनतालीस',
  'चालीस', 'इकतालीस', 'बयालीस', 'तैंतालीस', 'चवालीस', 'पैंतालीस', 'छियालीस', 'सैंतालीस', 'अड़तालीस', 'उनचास',
  'पचास', 'इक्यावन', 'बावन', 'तिरेपन', 'चौवन', 'पचपन', 'छप्पन', 'सत्तावन', 'अट्ठावन', 'उनसठ',
  'साठ', 'इकसठ', 'बासठ', 'तिरेसठ', 'चौंसठ', 'पैंसठ', 'छियासठ', 'सड़सठ', 'अड़सठ', 'उनहत्तर',
  'सत्तर', 'इकहत्तर', 'बहत्तर', 'तिहत्तर', 'चौहत्तर', 'पचहत्तर', 'छिहत्तर', 'सतहत्तर', 'अठहत्तर', 'उनासी',
  'अस्सी', 'इक्यासी', 'बयासी', 'तिरासी', 'चौरासी', 'पचासी', 'छियासी', 'सत्तासी', 'अट्ठासी', 'नवासी',
  'नब्बे', 'इक्यानवे', 'बानवे', 'तिरानवे', 'चौरानवे', 'पचानवे', 'छियानवे', 'सत्तानवे', 'अट्ठानवे', 'निन्यानवे',
  'सौ',
];

const ENGLISH_NUMBER_WORDS_1_TO_19: readonly string[] = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
];

export function formatNumberInWords(
  num: number,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const n = Math.floor(num);
  if (!Number.isFinite(n) || n < 0) return String(num);
  if (language === 'english') {
    if (n < ENGLISH_NUMBER_WORDS_1_TO_19.length) {
      return ENGLISH_NUMBER_WORDS_1_TO_19[n];
    }
    return String(n);
  }
  if (n < HINDI_NUMBER_WORDS.length) {
    return HINDI_NUMBER_WORDS[n];
  }
  return String(n);
}

/**
 * Formats the daily serial from an appointment ID (`YYYYMMDD-DOC-SEQ`, e.g. `20261217-01-006`)
 * into a simple spoken sentence like `"आपका अपॉइंटमेंट नंबर छह है"` (or English equivalent).
 */
export function formatSpokenAppointmentNumber(
  bookingId: string,
  language: 'hindi' | 'english' = 'hindi'
): string {
  const m = String(bookingId || '')
    .trim()
    .match(/^\d{8}-\d{2}-(\d{3,})$/);
  if (!m) return '';
  const seq = Number.parseInt(m[1], 10);
  if (!Number.isFinite(seq) || seq <= 0) return '';
  const spoken = formatNumberInWords(seq, language);
  return language === 'english'
    ? `Your appointment number is ${spoken}.`
    : `आपका अपॉइंटमेंट नंबर ${spoken} है।`;
}

export function resolveTimeFromSpeech(text: string): string | null {
  const parsed = parseHindiTime(text);
  if (parsed.status === 'resolved' && parsed.canonicalTime) {
    return parsed.canonicalTime;
  }
  return null;
}

const CORRECTION_CUE =
  /\b(nahi|nahin|galat|wrong|change|badal|badalna|actually|sorry|correction|not|doosra|dusra)\b|(?:नहीं|गलत|बदल)/iu;

const SYMPTOM_OR_SERVICE_CUE =
  /\b(daant|dant|dental|tooth|teeth|pair|foot|leg|hand|haath|chot|injury|fracture|knee|ghutn[ae]|back|kamar|neck|gardan|shoulder|kandha|chest|seen[ae]|pet|stomach|head|sar|sir|migraine|ortho|orthopedic|fever|bukhaar|bukhar|cough|khansi|cold|jukam|zukam|vomit|ulti|diarrhea|dast|gas|acidity|skin|twacha|eye|aankh|ear|kaan|nose|naak|throat|gala|heart|dil|sugar|diabetes|bp|thyroid|checkup|consultation|cleaning|scaling|root\s*canal|pain|dard|ilaaj|ilaj|treatment|swelling|sujan|sprain|moch|allergy|rash|infection|bleeding|weakness|kamjori|kamzori|chakkar|dizzy|pregnancy|x-?ray|mri|ct\s*scan|scan|ultrasound|blood\s*test|test|report|follow\s*-?\s*up|general|dawa|medicine|surgery|operation|ent|cardio|neuro|pediatric|gynec|gynae|derma|uro|gastro|pulmo)\b|(?:दांत|दाँत|पैर|हाथ|चोट|हड्डी|घुटने|घुटना|कमर|गर्दन|कंधे|छाती|सीने|पेट|सिर|सर|माइग्रेन|बुखार|खांसी|खाँसी|जुकाम|उल्टी|दस्त|गैस|एसिडिटी|त्वचा|आंख|आँख|कान|नाक|गले|गला|दिल|शुगर|बीपी|थायरॉइड|चेकअप|सफाई|दर्द|इलाज|सूजन|मोच|एलर्जी|इन्फेक्शन|चक्कर|कमजोरी|जांच|जाँच|रिपोर्ट|एक्स-?रे|स्कैन|दवा|परामर्श|फॉलोअप|ऑपरेशन|जनरल|प्रेग्नेंसी|बच्चे)/iu;

const PERSONAL_DATA_INTRO_CUE =
  /\b(?:mera\s+naam|my\s+name|i\s+am|this\s+is|naam\s+hai|bol\s+rah[ai]\s+h[ou]{1,2}n|speaking|umar|umr|age\s+is|saal\s+k[aei]|years?\s+old|mobile\s+number|phone\s+number|contact\s+number|number\s+hai|call\s+me)\b|(?:मेरा\s+नाम|नाम\s+है|बोल\s+रह[ाी]\s+हूँ|बोल\s+रह[ाी]\s+हूं|उम्र|उमर|साल\s+क[ाीे]|मोबाइल\s+नंबर|फोन\s+नंबर|फ़ोन\s+नंबर|नंबर\s+है)/iu;

const SERVICE_DATE_TIME_CLAUSE_CUE =
  /\b(?:kal|aaj|parso|today|tomorrow|subah|shaam|sham|dopahar|raat|baje|morning|evening|afternoon|night|appointment\s+(?:date|time)|tareekh|tarikh|date|time|slot|am|pm)\b|(?:कल|आज|परसों|सुबह|शाम|दोपहर|रात|बजे|तारीख़|तारीख|समय)/iu;

function escapeRegexLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripPatientNameFromText(text: string, patientName?: string): string {
  let out = text;
  const cleanName = (patientName || '').trim();
  if (!cleanName || cleanName.length < 3) return out;

  // Strip exact full patient name first
  const fullRe = new RegExp(
    `(?:^|[\\s,;:|।]+)${escapeRegexLiteral(cleanName)}(?:$|[\\s,;:|।]+)`,
    'giu'
  );
  out = out.replace(fullRe, ' ');

  // Strip multi-char individual name tokens ONLY when there are 2+ words in the name
  // and the token is clearly a name part (not a symptom word).
  const tokens = cleanName
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !SYMPTOM_OR_SERVICE_CUE.test(t));
  if (tokens.length >= 2) {
    for (const token of tokens) {
      const tokenRe = new RegExp(
        `(?:^|[\\s,;:|।]+)${escapeRegexLiteral(token)}(?:$|[\\s,;:|।]+)`,
        'giu'
      );
      out = out.replace(tokenRe, ' ');
    }
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Returns true if a problem/service string contains personal data such as the
 * patient's full name or a 10-digit phone number (digits or spoken words).
 */
export function isServiceContaminatedWithPersonalData(
  serviceText: string,
  patientName?: string
): boolean {
  const raw = String(serviceText || '').trim();
  if (!raw) return false;
  const digits = extractSpokenPhoneDigits(raw);
  if (digits.length >= 10 || /\d{10,}/.test(raw.replace(/[\s\-+.()]/g, ''))) {
    return true;
  }
  const cleanName = (patientName || '').trim().toLowerCase();
  if (cleanName.length >= 3 && raw.toLowerCase().includes(cleanName)) {
    return true;
  }
  if (PERSONAL_DATA_INTRO_CUE.test(raw) && !SYMPTOM_OR_SERVICE_CUE.test(raw)) {
    return true;
  }
  return false;
}

/**
 * Extracts ONLY clean, short symptom/problem text (never name, age, phone, date,
 * or full transcript sentences). Returns '' if only personal/filler data was present.
 */
export function extractCleanServiceText(
  rawInput: string,
  options?: { patientName?: string; currentField?: IntakeFieldKey }
): string {
  const raw = String(rawInput || '').trim();
  if (!raw) return '';
  const patientName = options?.patientName?.trim() || '';
  const currentField = options?.currentField;

  // Split multi-clause sentences / transcript dumps so name/age/phone/date clauses drop cleanly.
  const clauses = raw
    .split(/[।.!?;,\n]+|(?:\s+[-–—]\s+)/)
    .map((c) => c.trim())
    .filter(Boolean);

  const keptParts: string[] = [];
  for (const clause of clauses) {
    // Reject pure phone/digit-only or name-intro-only clauses unless they also carry a symptom
    const clauseDigits = extractSpokenPhoneDigits(clause);
    const hasPhoneDigits =
      clauseDigits.length >= 6 || /\d{6,}/.test(clause.replace(/[\s\-+.()]/g, ''));
    const hasSymptom = SYMPTOM_OR_SERVICE_CUE.test(clause);

    if (hasPhoneDigits && !hasSymptom) continue;
    if (PERSONAL_DATA_INTRO_CUE.test(clause) && !hasSymptom) continue;
    if (
      patientName &&
      patientName.length >= 3 &&
      clause.toLowerCase() === patientName.toLowerCase()
    ) {
      continue;
    }
    if (
      SERVICE_DATE_TIME_CLAUSE_CUE.test(clause) &&
      !hasSymptom &&
      clauses.length > 1
    ) {
      continue;
    }

    let cleaned = clause;

    // Strip embedded phone/mobile/number phrases & long digit sequences
    cleaned = cleaned
      .replace(
        /(?:\b(?:mera\s+)?(?:mobile|phone|contact|whatsapp)?\s*number\s*(?:hai)?\s*[:\-]?\s*)?(?:\+?91[\s\-]?)?(?:\d[\s\-]*){6,12}/giu,
        ' '
      )
      .replace(
        /\b(?:mera\s+naam|my\s+name\s+is|i\s+am|this\s+is)\s+[a-z\u0900-\u097F]+(?:\s+[a-z\u0900-\u097F]+){0,2}(?:\s+hai)?/giu,
        ' '
      )
      .replace(
        /(?:मेरा\s+नाम)\s+[\u0900-\u097Fa-z]+(?:\s+[\u0900-\u097Fa-z]+){0,2}(?:\s+है)?/giu,
        ' '
      )
      .replace(
        /\b(?:meri\s+)?(?:umar|umr|age)\s*(?:hai|is)?\s*\d{1,3}\s*(?:saal|sal|years?|yrs?)?\b/giu,
        ' '
      )
      .replace(
        /(?:मेरी\s+)?(?:उम्र|उमर)\s*\d{1,3}\s*(?:साल|वर्ष)?/giu,
        ' '
      )
      .replace(
        /\b\d{1,3}\s*(?:saal|sal|years?|yrs?)\s*(?:k[aei]|old)?\b/giu,
        ' '
      )
      .replace(/\d{1,3}\s*(?:साल|वर्ष)\s*(?:क[ाीे])?/giu, ' ')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
      .replace(/\b(?:subah|shaam|sham|dopahar|raat)\s+\d{1,2}(?::\d{2})?\s*(?:baje|am|pm)?\b/giu, ' ')
      .replace(/(?:सुबह|शाम|दोपहर|रात)\s+\d{1,2}(?::\d{2})?\s*(?:बजे)?/giu, ' ')
      .replace(/\b(?:kal|aaj|parso|tomorrow|today)\s+(?:ko|ki)?\b/giu, ' ')
      .replace(/(?:कल|आज|परसों)\s*(?:को|की)?/giu, ' ');

    if (patientName) {
      cleaned = stripPatientNameFromText(cleaned, patientName);
    }

    // Strip polite intros, trailing booking verbs, and leftover conjunctions
    cleaned = cleaned
      .replace(
        /^(?:(?:haan|han|yes|ji|actually|aur|and|mujhe|mere\s+ko|mer[ea]\s+naam\s+nahi|i\s+need|i\s+want|i\s+have|for|ke\s+liye|मुझे|मेरे\s+को|हाँ|हां|जी|और|अच्छा)(?:[\s,:\-]+|$))+/giu,
        ''
      )
      .replace(
        /[\s,:\-]*(?:(?:ke\s+liye\s+)?(?:appointment|booking|slot|parcha|parchi)\s+(?:chahiye|karna\s+hai|karwana\s+hai|lena\s+hai|book\s+kar(?:na|o| दीजिए| दो)?)|dikha(?:na|ni|wana|wani)\s+hai|karana\s+hai|karwana\s+hai|chahiye|ho\s+rahi\s+hai|ho\s+raha\s+hai|hai|hain|(?:के\s+लिए\s+)?(?:अपॉइंटमेंट|बुकिंग|पर्चा|पर्ची)\s*(?:चाहिए|करवाना\s+है|कराना\s+है|बुक\s+करनी\s+है)?|दिखाना\s+है|दिखानी\s+है|कराना\s+है|करवाना\s+है|चाहिए|हो\s+रहा\s+है|हो\s+रही\s+है|है|हैं)[.!?।]*$/giu,
        ''
      )
      .replace(/^[,;\s\-–—:|।]+|[,;\s\-–—:|।]+$/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (!cleaned || cleaned.length < 3) continue;

    // Never keep a clause that still holds a 10-digit phone or pure patient name
    if (isServiceContaminatedWithPersonalData(cleaned, patientName)) continue;

    // When a single multi-word non-symptom phrase looks like a person's name (and not at a service-only prompt), drop it
    const cleanedHasSymptom = SYMPTOM_OR_SERVICE_CUE.test(cleaned);
    if (!cleanedHasSymptom) {
      if (clauses.length > 1) continue;
      if (currentField !== 'service') continue;
      if (isFullName(cleaned) && (patientName && cleaned.toLowerCase() === patientName.toLowerCase())) {
        continue;
      }
      const words = cleaned.split(/\s+/).filter(Boolean);
      if (words.length > 6) continue;
      if (PERSONAL_DATA_INTRO_CUE.test(clause)) continue;
    }

    if (!keptParts.some((p) => p.toLowerCase() === cleaned.toLowerCase())) {
      keptParts.push(cleaned);
    }
  }

  const joined = keptParts.join('; ').trim().slice(0, 80);
  if (!joined || isServiceContaminatedWithPersonalData(joined, patientName)) {
    return '';
  }
  return joined;
}

/**
 * Single Source of Truth for a live call's collected patient details.
 *
 * Guarantees:
 * - Every captured field is cleaned BEFORE saving ("Mera naam hai Krishna Gupta" -> "Krishna Gupta").
 * - Once a core field (name, age, phone, service, date, time) is captured, it is LOCKED so the
 *   conversation state strictly moves forward and NEVER re-asks a locked field.
 * - Locked fields can still be updated if the caller explicitly requests a correction.
 * - Panel and agent always read from this exact same state object (zero lag, zero mismatch).
 */
export class CallCollectedState {
  private details: CollectedDetails;
  private readonly lockedFields = new Set<LockableField>();
  private pendingPhoneFragment = '';
  private lastCallerInvalidPhoneDigits = '';
  private phoneFailedAttempts = 0;
  private pendingPhoneReadbackConfirm = '';
  private phoneCaptureNeedsReadback = false;
  private pendingNameConfirmation = '';
  private earlierCallerName = '';
  private suggestedDoctorName = '';
  private suggestedDoctorIsAlternative = false;
  private suggestedDoctorDeclined = false;
  private reconfirmationRequired = false;
  private pendingFieldChange: PendingFieldChange | null = null;
  private pendingTimeClarification: PendingTimeClarification | null = null;

  constructor(initial?: Partial<CollectedDetails>) {
    this.details = mergeCollectedDetails(
      { ...INITIAL_COLLECTED_DETAILS },
      initial ?? {}
    );
    if (this.details.name) {
      const cleaned = cleanPersonName(this.details.name);
      if (cleaned) {
        this.details.name = cleaned;
      }
    }
    if (this.details.name && isFullName(this.details.name)) {
      this.lockedFields.add('name');
    }
    if (this.details.age && parseAge(this.details.age) !== null) {
      this.lockedFields.add('age');
    }
    if (this.details.phone && isValidPhone(this.details.phone)) {
      this.lockedFields.add('phone');
    }
    if (this.details.service) this.lockedFields.add('service');
    if (this.details.doctor_name) this.lockedFields.add('doctor_name');
    if (this.details.date && isValidRealIsoDate(this.details.date)) {
      this.lockedFields.add('date');
    } else if (this.details.date) {
      this.details.date = '';
    }
    if (this.details.time) this.lockedFields.add('time');
  }

  getDetails(): CollectedDetails {
    return { ...this.details };
  }

  isFieldLocked(field: LockableField): boolean {
    return this.lockedFields.has(field);
  }

  getLockedFields(): LockableField[] {
    return Array.from(this.lockedFields);
  }

  getLockedFieldSet(): ReadonlySet<LockableField> {
    return new Set(this.lockedFields);
  }

  isReconfirmationRequired(): boolean {
    return this.reconfirmationRequired;
  }

  getPendingFieldChange(): PendingFieldChange | null {
    return this.pendingFieldChange ? { ...this.pendingFieldChange } : null;
  }

  getPendingTimeClarification(): PendingTimeClarification | null {
    return this.pendingTimeClarification
      ? { ...this.pendingTimeClarification }
      : null;
  }

  needsTimeClarification(): boolean {
    return this.pendingTimeClarification !== null;
  }

  clearPendingTimeClarification(): void {
    this.pendingTimeClarification = null;
  }

  getPendingNameConfirmation(): string {
    return this.pendingNameConfirmation;
  }

  hasPendingNameConfirmation(): boolean {
    return this.pendingNameConfirmation.length > 0;
  }

  clearPendingNameConfirmation(): void {
    this.pendingNameConfirmation = '';
  }

  getPhoneFailedAttempts(): number {
    return this.phoneFailedAttempts;
  }

  getPendingPhoneFragment(): string {
    return this.pendingPhoneFragment;
  }

  getPendingPhoneReadbackConfirm(): string {
    return this.pendingPhoneReadbackConfirm;
  }

  /**
   * True ONLY when next_step should hold on 'phone' for a low-confidence retry,
   * stitched fragment, or caller-corrected number readback — never for a clean
   * first-try 10-digit capture (including clean Hindi-word digits).
   */
  needsPhoneReadbackHold(): boolean {
    return Boolean(this.pendingPhoneReadbackConfirm && this.phoneCaptureNeedsReadback);
  }

  clearPendingPhoneReadbackConfirm(): void {
    this.pendingPhoneReadbackConfirm = '';
    this.phoneCaptureNeedsReadback = false;
  }

  getLastCallerInvalidPhoneDigits(): string {
    return this.lastCallerInvalidPhoneDigits;
  }

  getSuggestedDoctorName(): string {
    return this.suggestedDoctorName;
  }

  isSuggestedDoctorAlternative(): boolean {
    return this.suggestedDoctorIsAlternative;
  }

  wasSuggestedDoctorDeclined(): boolean {
    return this.suggestedDoctorDeclined;
  }

  clearSuggestedDoctorDeclined(): void {
    this.suggestedDoctorDeclined = false;
  }

  setSuggestedDoctorName(doctorName: string, isAlternative = false): void {
    const trimmed = String(doctorName || '').trim();
    if (!trimmed || this.lockedFields.has('doctor_name')) return;
    this.suggestedDoctorName = trimmed;
    this.suggestedDoctorIsAlternative = isAlternative;
    this.suggestedDoctorDeclined = false;
  }

  clearSuggestedDoctor(): void {
    this.suggestedDoctorName = '';
    this.suggestedDoctorIsAlternative = false;
  }

  /**
   * If `details.date` is still empty when the agent speaks a date readback,
   * checks whether that spoken date matches what the caller just said
   * (e.g. caller said "Thursday" / "थर्सडे" and agent reads back "17 December").
   * If it matches, captures it into `details.date` immediately instead of blocking.
   */
  captureDateFromCallerIfMatch(
    agentSpokenDateIso: string,
    recentCallerText: string,
    now: Date = new Date()
  ): boolean {
    if (this.details.date.trim() || !agentSpokenDateIso || !recentCallerText.trim()) {
      return false;
    }
    const callerResolved = resolveDateFromSpeech(recentCallerText, now);
    if (callerResolved && callerResolved === agentSpokenDateIso) {
      this.details.date = callerResolved;
      this.lockedFields.add('date');
      return true;
    }
    return false;
  }

  /**
   * If `details.phone` is still empty when the agent reads back a 10-digit phone number,
   * checks whether that readback matches digits (numeric or Hindi/English words) the caller
   * just spoke (exact 10-digit match OR >= 7-digit ordered subsequence/prefix match when ASR
   * dropped 1-3 tokens while Gemini's native audio heard all 10 digits).
   * Persists the digits into `details.phone`, locks it, and queues readback confirmation
   * instead of falsely blocking a correct readback as `invented_phone_readback`.
   */
  capturePhoneFromCallerIfMatch(
    agentSpokenDigits: string,
    recentCallerText: string
  ): boolean {
    if (this.details.phone.trim() || !recentCallerText.trim()) {
      return false;
    }
    const candidate = normalizePhoneDigits(agentSpokenDigits);
    if (!isValidPhone(candidate)) {
      return false;
    }
    const callerDigits = extractSpokenPhoneDigits(recentCallerText);
    if (callerDigits.length < 6) {
      return false;
    }
    let matches = callerDigits === candidate;
    if (!matches && callerDigits.length >= 7) {
      // Check if caller's transcribed digits form a contiguous substring or ordered subsequence of candidate
      if (candidate.includes(callerDigits)) {
        matches = true;
      } else {
        let matched = 0;
        let ci = 0;
        for (let i = 0; i < callerDigits.length && ci < candidate.length; i += 1) {
          const idx = candidate.indexOf(callerDigits[i], ci);
          if (idx >= 0) {
            matched += 1;
            ci = idx + 1;
          }
        }
        if (matched >= 7 && matched >= callerDigits.length - 1) {
          matches = true;
        }
      }
    }
    if (!matches) {
      return false;
    }
    const formatted = formatPhoneDisplay(candidate);
    this.details.phone = formatted;
    this.lockedFields.add('phone');
    this.pendingPhoneFragment = '';
    this.lastCallerInvalidPhoneDigits = '';
    this.phoneFailedAttempts = 0;
    this.pendingPhoneReadbackConfirm = formatted;
    this.phoneCaptureNeedsReadback = true;
    return true;
  }

  /**
   * Marks the booking confirmed by the caller, locks EVERY captured field so
   * none can be re-asked, and clears any single-field pending change.
   */
  markConfirmedByCaller(): void {
    this.reconfirmationRequired = false;
    this.pendingFieldChange = null;
    this.details.confirmed = true;
    if (this.details.name) this.lockedFields.add('name');
    if (this.details.age) this.lockedFields.add('age');
    if (this.details.phone) this.lockedFields.add('phone');
    if (this.details.service) this.lockedFields.add('service');
    if (this.details.doctor_name) this.lockedFields.add('doctor_name');
    if (this.details.date) this.lockedFields.add('date');
    if (this.details.time) this.lockedFields.add('time');
  }

  /**
   * Builds a concise single-field re-confirmation line for a caller-volunteered
   * change to ONE locked/confirmed field — NEVER re-asking or recapping all 6 fields.
   */
  buildSingleFieldReconfirmPrompt(): string | null {
    const change = this.pendingFieldChange;
    if (!change) return null;
    switch (change.field) {
      case 'time':
        return `Theek hai, samay badal kar ${formatSpokenTimeHindi(change.newValue)} (${change.newValue}) kar doon?`;
      case 'date': {
        const readable = formatReadableCalendarDateWithWeekday(change.newValue);
        return `Theek hai, tareekh badal kar ${readable} kar doon?`;
      }
      case 'doctor_name':
        return `Theek hai, doctor badal kar ${change.newValue} kar doon?`;
      case 'phone':
        return `Theek hai, phone number update karke ${formatPhoneDigitByDigit(change.newValue)} kar doon?`;
      case 'age':
        return `Theek hai, umar update karke ${change.newValue} saal kar doon?`;
      case 'name':
        return `Theek hai, naam update karke ${change.newValue} kar doon?`;
      case 'service':
        return `Theek hai, problem update karke ${change.newValue} kar doon?`;
      default:
        return null;
    }
  }

  buildConfirmationSummary(): string {
    return buildConfirmationSummary(this.details);
  }

  buildSpokenConfirmationSummary(language: 'hindi' | 'english' = 'hindi'): string {
    return buildSpokenConfirmationSummary(this.details, language);
  }

  /** Returns the next unlocked intake field in strict forward-only order. */
  getNextUnlockedField(greetingDone: boolean): IntakeFieldKey {
    if (!greetingDone) return 'greeting';
    if (this.pendingNameConfirmation) return 'name';
    if (!this.lockedFields.has('name') && !this.details.name) return 'name';
    if (!this.lockedFields.has('age') && !this.details.age) return 'age';
    if (this.pendingPhoneReadbackConfirm && this.phoneCaptureNeedsReadback) return 'phone';
    if (!this.lockedFields.has('phone') && !isValidPhone(this.details.phone)) return 'phone';
    if (!this.lockedFields.has('service') && !this.details.service) return 'service';
    if (!this.lockedFields.has('doctor_name') && !this.details.doctor_name) return 'doctor';
    if (!this.lockedFields.has('date') && !this.details.date) return 'date';
    if (this.pendingTimeClarification !== null) return 'time';
    if (!this.lockedFields.has('time') && !this.details.time) return 'time';
    return 'confirm';
  }

  /** Compact human-readable summary of locked state for recovery / prompt anchoring. */
  formatLockedSummary(): string {
    const items: string[] = [];
    if (this.details.name) items.push(`name=${this.details.name}`);
    if (this.details.age) items.push(`age=${this.details.age}`);
    if (this.details.phone) items.push(`phone=${this.details.phone}`);
    if (this.details.service) items.push(`service=${this.details.service}`);
    if (this.details.doctor_name) items.push(`doctor=${this.details.doctor_name}`);
    if (this.details.date) items.push(`date=${this.details.date}`);
    if (this.details.time) items.push(`time=${this.details.time}`);
    if (this.details.noShowReason)
      items.push(`no_show_reason=${this.details.noShowReason}`);
    return items.length > 0 ? items.join(', ') : 'none yet';
  }

  /**
   * Merges a structured patch (e.g. from a tool call), cleaning values and locking
   * valid fields. Never overwrites a locked field with empty/garbage text.
   */
  applyToolPatch(
    patch: Partial<CollectedDetails>,
    options?: { allowOverwriteLocked?: boolean; lockDoctor?: boolean; now?: Date }
  ): boolean {
    const before = JSON.stringify(this.details);
    const cleanedPatch: Partial<CollectedDetails> = { ...patch };

    if (typeof cleanedPatch.name === 'string') {
      const cleaned = cleanPersonName(cleanedPatch.name);
      if (cleaned) {
        cleanedPatch.name = cleaned;
      } else {
        delete cleanedPatch.name;
      }
    }

    if (cleanedPatch.age !== undefined && cleanedPatch.age !== null) {
      const parsed = extractSpokenAge(String(cleanedPatch.age), true);
      if (parsed !== null) {
        cleanedPatch.age = String(parsed);
      } else if (this.lockedFields.has('age')) {
        delete cleanedPatch.age;
      }
    }

    if (typeof cleanedPatch.phone === 'string') {
      const digits = extractSpokenPhoneDigits(cleanedPatch.phone);
      if (isValidPhone(digits)) {
        cleanedPatch.phone = formatPhoneDisplay(digits);
      } else if (this.lockedFields.has('phone')) {
        delete cleanedPatch.phone;
      }
    }

    if (typeof cleanedPatch.service === 'string') {
      const knownName =
        (typeof cleanedPatch.name === 'string' && cleanedPatch.name.trim()) ||
        this.details.name ||
        this.earlierCallerName;
      const cleanedSvc = extractCleanServiceText(cleanedPatch.service, {
        patientName: knownName,
        currentField: 'service',
      });
      if (cleanedSvc) {
        cleanedPatch.service = cleanedSvc;
      } else {
        delete cleanedPatch.service;
      }
    }

    if (typeof cleanedPatch.date === 'string' && cleanedPatch.date.trim()) {
      const nowRef = options?.now ?? new Date();
      const rawDate = cleanedPatch.date.trim();
      const normalizedDate = isValidFutureIsoDate(rawDate, nowRef)
        ? rawDate
        : resolveDateFromSpeech(rawDate, nowRef);
      if (normalizedDate && isValidFutureIsoDate(normalizedDate, nowRef)) {
        cleanedPatch.date = normalizedDate;
      } else {
        delete cleanedPatch.date;
      }
    }

    if (typeof cleanedPatch.time === 'string' && cleanedPatch.time.trim()) {
      const parsedTime = parseHindiTime(cleanedPatch.time);
      if (parsedTime.status === 'resolved' && parsedTime.canonicalTime) {
        if (isNightTimeForOpd(parsedTime.canonicalTime)) {
          delete cleanedPatch.time;
        } else {
          cleanedPatch.time = parsedTime.canonicalTime;
        }
      } else if (parsedTime.status === 'ambiguous_noon_midnight') {
        delete cleanedPatch.time;
      }
    }

    const allow = options?.allowOverwriteLocked ?? false;
    const fieldsToCheck: LockableField[] = [
      'name',
      'age',
      'phone',
      'service',
      'doctor_name',
      'date',
      'time',
    ];
    for (const f of fieldsToCheck) {
      if (!allow && this.lockedFields.has(f) && f !== 'doctor_name') {
        delete cleanedPatch[f];
      }
    }

    this.details = mergeCollectedDetails(this.details, cleanedPatch);

    if (this.details.name && isFullName(this.details.name)) {
      this.lockedFields.add('name');
      this.pendingNameConfirmation = '';
    }
    if (this.details.age && parseAge(this.details.age) !== null) {
      this.lockedFields.add('age');
    }
    if (this.details.phone && isValidPhone(this.details.phone)) {
      this.lockedFields.add('phone');
      this.pendingPhoneFragment = '';
      this.lastCallerInvalidPhoneDigits = '';
      this.phoneFailedAttempts = 0;
    }
    if (this.details.service) this.lockedFields.add('service');
    if (this.details.doctor_name && options?.lockDoctor) {
      this.lockedFields.add('doctor_name');
    }
    const nowForLock = options?.now ?? new Date();
    if (this.details.date && isValidFutureIsoDate(this.details.date, nowForLock)) {
      this.lockedFields.add('date');
    } else if (this.details.date && !isValidRealIsoDate(this.details.date)) {
      this.details.date = '';
    }
    if (this.details.time && !this.pendingTimeClarification) {
      this.lockedFields.add('time');
    }

    return JSON.stringify(this.details) !== before;
  }

  /** Clear a rejected closed/leave date so the caller can pick the next open date. */
  clearDateForClosedDay(): void {
    this.details = { ...this.details, date: '', confirmed: false };
    this.lockedFields.delete('date');
    this.reconfirmationRequired = false;
  }

  /** Clear a contaminated problem/service value (e.g. containing name or phone) and unlock it for re-asking. */
  clearServiceForContamination(): void {
    this.details = { ...this.details, service: '', confirmed: false };
    this.lockedFields.delete('service');
    this.reconfirmationRequired = false;
  }

  /**
   * Immediately updates the single source of truth from a caller utterance.
   * Returns `{ changed, newlyCaptured }` so the server can push `{ type: 'details' }`
   * to the UI panel and sync `ConversationController` instantaneously.
   */
  ingestCallerUtterance(
    callerText: string,
    currentField: IntakeFieldKey,
    activeDoctors: DoctorRecord[] = [],
    now: Date = new Date(),
    options?: { lockFields?: boolean; cancelAlreadyCompleted?: boolean }
  ): {
    changed: boolean;
    newlyCaptured: LockableField[];
    rejectedFields: Array<{ field: LockableField; reason: string; raw?: string }>;
    volunteeredChange: PendingFieldChange | null;
    latestCorrection: PendingFieldChange | null;
    lastPhoneDigitCount: number;
  } {
    const text = String(callerText || '').trim();
    if (!text) {
      return {
        changed: false,
        newlyCaptured: [],
        rejectedFields: [],
        volunteeredChange: this.getPendingFieldChange(),
        latestCorrection: null,
        lastPhoneDigitCount: 0,
      };
    }

    const shouldLock = options?.lockFields ?? true;
    const lockIfAllowed = (field: LockableField) => {
      if (shouldLock) {
        this.lockedFields.add(field);
      }
    };

    const before = JSON.stringify(this.details);
    const wasConfirmedBefore = Boolean(this.details.confirmed);
    const newlyCaptured: LockableField[] = [];
    const rejectedFields: Array<{ field: LockableField; reason: string; raw?: string }> = [];
    const volunteeredChanges: PendingFieldChange[] = [];
    let lastPhoneDigitCount = 0;
    const isCorrection = CORRECTION_CUE.test(text);
    const scheduleChangeCue =
      /\b(?:kar\s+dijiye|kar\s+do|rakh\s+dijiye|shift|change|instead|make\s+it|move\s+to|reschedule)\b|(?:कर\s+दीजिए|कर\s+दो|रख\s+दीजिए|बदल)/iu.test(
        text
      );

    // Shared caller acknowledgement & meta-question detectors
    const isConfirmationOrAck =
      /^(?:(?:ji|haan|han|ha|yes|yeah|yep|yup|ok|okay|sure|fine|good|great|perfect|alright|bilkul|bilkool|ekdum|sahi|correct|right|theek|thik|accha|achha|pakka|pakki|final|finalize|fix|definitely|absolutely|done|confirm|confirmed|book|booking|appointment|proceed|go|ahead|do|it|now|ready|sounds|looks|please|pls|that'?s|that|this|it'?s|is|are|all|everything|information|info|my|the|sir|madam|ma'?am|mam|bhaiya|bhai|doctor|sahab|thanks|thank|you|chalo|arre|arey|kar\s+dijiye|kar\s+do|kar\s+den|kar\s+dijiye(?:ga)?|kar\s+doon|karna|karwa|bna|bana|laga|hai|hain|ho|gaya|saari|sari|details|jaankari|jankari|sab|sabhi|yahi|wahi|ye|yeh|meri|mera|ji|जी|हाँ|हां|बिल्कुल|बिलकुल|सही|ठीक|पक्का|पक्की|फिक्स|फाइनल|डन|बढ़िया|अच्छा|ओके|यस|यही|वही|ये|यह|मेरी|मेरा|है|हैं|हो|गया|कन्फर्म|कन्फ़र्म|कंफर्म|बुक|बुकिंग|अपॉइंटमेंट|अपाइंटमेंट|पर्चा|पर्ची|बना|लगा|कर\s+दीजिए|कर\s+दीजिएगा|कर\s+दो|कर\s+दें|कर\s+दूँ|दीजिए|लीजिए|धन्यवाद|शुक्रिया|भैया|भाई|सर|मैडम|डॉक्टर|साहब|जानकारी|डिटेल|डिटेल्स|सब|सभी|चलो|अरे)[,.\s!?।]*)+$/iu.test(
        text
      );
    const hasAffirmativeWord =
      /(?:^|[\s,।.!?])(?:ji|haan|han|ha|yes|yeah|yep|yup|ok|okay|sure|bilkul|bilkool|ekdum|sahi|correct|right|theek|thik|pakka|pakki|final|finalize|fix|done|confirm|confirmed|proceed|go\s+ahead|जी|हाँ|हां|बिल्कुल|बिलकुल|सही|ठीक|पक्का|पक्की|फिक्स|फाइनल|डन|ओके|यस|कन्फर्म|कन्फ़र्म|कंफर्म)(?:$|[\s,।.!?])/iu.test(
        text
      );
    const hasConfirmActionVerb =
      /(?:^|[\s,।.!?])(?:sab\s+(?:sahi|theek|thik)\s+hai|bilkul\s+sahi|bilkool\s+sahi|book\s+(?:it|kar|now|please)?|confirm\s*(?:it|kar|now|please)?|go\s+ahead|proceed|kar\s+do|kar\s+dijiye|kar\s+den|kar\s+dijiye(?:ga)?|kar\s+d[eo]|laga\s+do|laga\s+dijiye|bana\s+do|bana\s+dijiye|fix\s+kar|pakka\s+(?:hai|kar)|final\s+(?:hai|kar)|सब\s+(?:सही|ठीक)\s+है|बिल्कुल\s+सही|बिलकुल\s+सही|बुक\s*(?:कर|दीजिए|करें|करो)?|कन्फर्म\s*(?:कर|दीजिए|है)?|कन्फ़र्म\s*(?:कर|दीजिए|है)?|कंफर्म\s*(?:कर|दीजिए|है)?|कर\s+दो|कर\s+दीजिए|कर\s+दीजिएगा|कर\s+दें|लगा\s+दो|लगा\s+दीजिए|बना\s+दो|बना\s+दीजिए|पक्का\s+(?:है|कर)|फाइनल\s+(?:है|कर))(?:$|[\s,।.!?])/iu.test(
        text
      );
    const hasHoldOrCheckCue =
      /(?:^|[\s,।.!?])(?:check\s+kar|wait|hold\s+on|ruko|rukiye|ek\s+baar|bata\s+do|bata\s+dijiye|चेक\s+कर|रुको|रुकिए|एक\s+बार|बता\s+दो|बता\s+दीजिए)(?:$|[\s,।.!?])/iu.test(
        text
      );
    const hasLeadingExplicitAffirmClause =
      /^(?:(?:ji|haan|han|ha|yes|yeah|yep|जी|हाँ|हां|ओके|ok|okay)[,\s]+)+(?:(?:sab|bilkul|bilkool|सब|बिल्कुल|बिलकुल)\s+)?(?:theek|thik|sahi|correct|right|fine|ok|okay|ठीक|सही|पक्का|फाइनल)(?:\s+(?:hai|hain|है|हैं))?(?:$|[\s,।.!])/iu.test(
        text
      );
    const hasExplicitConfirmAtSummary =
      isConfirmationOrAck ||
      (!hasHoldOrCheckCue &&
        (hasLeadingExplicitAffirmClause ||
          (hasAffirmativeWord && hasConfirmActionVerb)));
    const isDoctorConfirmationCue =
      isConfirmationOrAck ||
      /\b(?:haan|han|yes|ji\s+haan|theek\s+hai|thik\s+hai|sahi\s+hai|ok|okay|book\s+kar|kar\s+dijiye|unke\s+saath|unse\s+milna|chalega|chaliye)\b|(?:हाँ|हां|जी\s+हाँ|जी\s+हां|ठीक\s+है|सही\s+है|बुक\s+कर|कर\s+दीजिए|उनके\s+साथ|उनसे\s+मिलना|चलेगा)/iu.test(
        text
      );
    const isExplicitDecline =
      /\b(?:nahi|nahin|no|nope|mat|galat|wrong|dusre|doosre|kisi\s+aur|other\s+doctor)\b|(?:नहीं|नही|मत|गलत|दूसरे|किसी\s+और)/iu.test(
        text
      );
    const isLineCheckOrMetaQuestion =
      /\b(?:hello|helo|hlo|hallo|are\s+you\s+there|can\s+you\s+hear|what\s+happened|call\s+cut|dropped|disconnected|repeat\s+please|speak\s+in\s+hindi)\b|(?:हेलो|हैलो|हलो|क्या\s+हुआ|कॉल\s+कट|आवाज\s+आ\s+रही|आवाज़\s+आ\s+रही|सुन\s+रहे|सुन\s+पा\s+रहे|रुक\s+क्यों|अटक\s+गए|बोल\s+नहीं\s+रहे|दोबारा\s+बोलिए|फिर\s+से\s+बताइए|हिंदी\s+में\s+बताइए|आप\s+क्या\s+पूछ)/iu.test(
        text
      );

    // 1. Intent (Latin + Devanagari including "पर्चा लगाना", reschedule, cancel, and checking existing appointments)
    //    Cancellation intent requires EXPLICIT cancellation phrasing — never triggered by booking details!
    const hasExplicitCancelCue =
      /\b(?:cancel|cancellation|radd|hatana|hata\s+do)\b|(?:कैंसल|कैंसिल|कॅन्सल|कॅन्सिल|केंसिल|केंसल|कैंसेल|रद्द|हटा(?:नी|ना|दो|दीजिए))/iu.test(
        text
      );
    const hasStrongRescheduleCue =
      /\b(?:reschedule|re-schedule|postpone|prepone|shift\s+(?:my\s+|the\s+)?(?:appointment|booking|slot)|change\s+(?:my\s+|the\s+)?(?:existing\s+)?(?:appointment|booking)|(?:appointment|booking)\s+(?:badal|change|shift))\b|(?:रीशेड्यूल|रिशेड्यूल|रिसेड्यूल|रीशेडूल|रिशेडूल|रीशिड्यूल|रिशीड्यूल|री-शेड्यूल|पोस्टपोन|प्रीपोन|(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग)\s+(?:बदल|चेंज|शिफ्ट|आगे\s+बढ़|आगे\s+खिसक)|(?:बदलना|बदलनी|चेंज\s+करन[ाी]|शिफ्ट\s+करन[ाी]).{0,24}(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग))/iu.test(
        text
      );
    const hasGeneralRescheduleCue =
      hasStrongRescheduleCue ||
      /\b(?:badal|badalna|badalni|shift|change\s+(?:my\s+)?(?:appointment|time|date))\b|(?:बदलना|बदलनी|बदल\s+दीजिए|चेंज\s+करन[ाी]|शिफ्ट\s+करन[ाी]|(?:टाइम|समय|तारीख|स्लॉट)\s+(?:बदल|चेंज|शिफ्ट))/iu.test(
        text
      );
    const hasCheckExistingCue =
      /\b(?:kitni\s+appointment|kaun\s*si\s+appointment|meri\s+(?:saari\s+|sari\s+)?appointments?|existing\s+appointments?|active\s+appointments?|my\s+appointments?|my\s+bookings?|check\s+(?:my\s+)?(?:appointment|booking)|view\s+(?:my\s+)?(?:appointment|booking))\b|(?:कितनी\s+(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग)|मेर[ाी]\s+(?:सारी\s+|कौन\s*सी\s+|एक्टिव\s+|पुरानी\s+)?(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग)|कौन[\s-]*कौन\s*सी\s+(?:अपॉइंटमेंट|अपाइंटमेंट)|एक्टिव\s+(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग)|चल\s+रही\s+(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग)|(?:अपॉइंटमेंट|अपाइंटमेंट|बुकिंग)\s+(?:चेक|देख|दिखा|स्टेटस|डिटेल|लिस्ट|बताओ|बताइए))/iu.test(
        text
      );
    const hasExplicitNewBookingCue =
      /\b(?:new\s+appointment|naya\s+appointment|nayi\s+appointment|book\s+(?:a\s+)?new|ek\s+aur\s+appointment|another\s+appointment)\b|(?:नया\s+अपॉइंटमेंट|नई\s+अपॉइंटमेंट|नया\s+पर्चा|एक\s+और\s+अपॉइंटमेंट)/iu.test(
        text
      );
    const hasAnyNewBookingIntakeProgress = Boolean(
      this.details.age ||
        this.details.service ||
        this.details.doctor_name ||
        this.details.date ||
        this.details.time
    );

    const hasAbandonExistingFlowCue =
      /\b(?:cancel\s+rehne\s+do|reschedule\s+rehne\s+do|chhodo|skip\s+cancel|nahi\s+cancel|cancel\s+mat)\b|(?:कैंसल\s+रहने\s+दो|रीशेड्यूल\s+रहने\s+दो|छोड़ो|कैंसल\s+मत)/iu.test(
        text
      );
    const hasPostCancelNewBookingCue =
      /\b(?:book|booking|appointment|slot|milna|dikha|parcha|parchi|new|naya|nayi|ab|ek\s+aur)\b|(?:पर्चा|पर्ची|अपॉइंटमेंट|अपाइंटमेंट|बुक|दिखाना|नया|नई|अब|एक\s+और)/iu.test(
        text
      ) || SYMPTOM_OR_SERVICE_CUE.test(text);

    if (
      options?.cancelAlreadyCompleted &&
      (this.details.intent === 'cancel' || this.details.intent === 'reschedule') &&
      hasPostCancelNewBookingCue
    ) {
      // Prior cancel/reschedule already completed — NEVER let mentioning "cancel" re-poison the new booking!
      this.details.intent = 'booking';
      this.details.confirmed = false;
      this.reconfirmationRequired = false;
      this.pendingFieldChange = null;
    } else if (
      (this.details.intent === 'cancel' || this.details.intent === 'reschedule') &&
      (hasAbandonExistingFlowCue || (hasExplicitNewBookingCue && !hasExplicitCancelCue))
    ) {
      // Caller explicitly abandoned the pending cancel/reschedule flow for a new booking.
      this.details.intent = 'booking';
      this.details.confirmed = false;
      this.reconfirmationRequired = false;
      this.pendingFieldChange = null;
    } else if (hasExplicitCancelCue) {
      this.details.intent = 'cancel';
    } else if (
      hasStrongRescheduleCue ||
      (hasGeneralRescheduleCue &&
        (this.details.intent === 'unknown' ||
          this.details.intent === 'inquiry' ||
          (this.details.intent === 'booking' && !hasAnyNewBookingIntakeProgress)))
    ) {
      this.details.intent = 'reschedule';
    } else if (hasExplicitNewBookingCue) {
      this.details.intent = 'booking';
    } else if (hasCheckExistingCue && !hasAnyNewBookingIntakeProgress) {
      this.details.intent = 'inquiry';
    } else if (this.details.intent === 'unknown') {
      if (
        /\b(?:book|booking|appointment|slot|milna|dikha|ilaaj|ilaj|parcha|parchi)\b|(?:पर्चा|पर्ची|लगाना|लगवाना|अपॉइंटमेंट|अपाइंटमेंट|बुक|दिखाना|इलाज)/iu.test(
          text
        )
      ) {
        this.details.intent = 'booking';
      }
    }

    // 2. Full Name (Latin + Devanagari; never capture intent sentences or caller questions like "हेलो आप क्या पूछ रही हैं?")
    //    If a captured name looks garbled/uncertain, stage it in `pendingNameConfirmation` and confirm once before locking/saving!
    const isQuestionOrMetaSentence =
      /[?？]/.test(text) ||
      /\b(?:hello|helo|hlo|hallo|aap\s+kya|kya\s+pooch|kya\s+puch|pooch\s+rahi|pooch\s+rahe|sunai|samajh|whatsapp|dobara|phir\s+se|kya\s+hua|are\s+you\s+(?:there|a\s+human|human|real|an?\s+ai|a\s+robot)|can\s+you\s+hear|real\s+person|insaan|insan|record|recording|recorded|speak\s+(?:in\s+)?(?:english|hindi)|in\s+(?:english|hindi)|english\s+please|hindi\s+please)\b|(?:हेलो|हैलो|हलो|आप\s+क्या|क्या\s+पूछ|पूछ\s+रही|पूछ\s+रहे|क्या\s+हुआ|सुनाई|दोबारा|व्हाट्सऐप|व्हाट्सएप|हिंदी\s+में|हिन्दी\s+में|इंग्लिश\s+में|अंग्रे[जज़]ी\s+में|इंसान|रिकॉर्ड|रिकॉर्डिंग)/iu.test(
        text
      );

    if (this.pendingNameConfirmation && shouldLock) {
      if (isConfirmationOrAck && !isExplicitDecline) {
        this.details.name = this.pendingNameConfirmation;
        this.pendingNameConfirmation = '';
        this.lockedFields.add('name');
        newlyCaptured.push('name');
      } else if (!isQuestionOrMetaSentence) {
        const strippedCorrection = text
          .replace(
            /^(?:nahi|nahin|no|nope|galat|wrong|actually|sorry|नहीं|नही|गलत)[,\s।]+/iu,
            ''
          )
          .trim();
        const cleaned = cleanPersonName(strippedCorrection || text);
        if (cleaned) {
          if (isNameUncertainOrGarbled(cleaned, strippedCorrection || text)) {
            this.pendingNameConfirmation = cleaned;
          } else {
            this.details.name = cleaned;
            this.pendingNameConfirmation = '';
            this.lockedFields.add('name');
            newlyCaptured.push('name');
          }
        } else if (isExplicitDecline) {
          // Caller said "nahi" without supplying the corrected name yet — clear pending so agent asks again cleanly.
          this.pendingNameConfirmation = '';
        }
      }
    } else if (
      !isQuestionOrMetaSentence &&
      (!this.lockedFields.has('name') ||
        (isCorrection &&
          (/naam|name|नाम/iu.test(text) ||
            (this.details.name.trim().length > 0 &&
              this.details.name
                .trim()
                .toLowerCase()
                .split(/\s+/)
                .some((tok) => tok.length >= 2 && text.toLowerCase().includes(tok))))) ||
        (scheduleChangeCue && /naam|name|नाम/iu.test(text)))
    ) {
      const hasNameIntro =
        /\b(?:mera\s+(?:poora\s+|pura\s+)?naam|my\s+(?:full\s+)?name|i\s+am|i'm|this\s+is|naam\s+hai)\b|(?:मेरा\s+(?:पूरा\s+)?नाम|नाम\s+है)|\b(?:main|mein)\s+[a-z]{2,}(?:\s+[a-z]{2,})?\s+bol\s+(?:raha|rahi)\b|(?:मैं)\s+[\p{L}\p{M}]{2,}(?:\s+[\p{L}\p{M}]{2,})?\s+बोल\s+(?:रहा|रही)/iu.test(
          text
        );
      const isIntentSentence =
        /\b(?:appointment|book|booking|reschedule|cancel|slot|doctor|ilaaj|ilaj|checkup|dard|pain|chot|injury|parcha|parchi)\b|(?:पर्चा|पर्ची|लगाना|अपॉइंटमेंट|अपाइंटमेंट|बुक|डॉक्टर|इलाज|दर्द|चोट|उम्र|उमर|साल|नंबर)/iu.test(
          text
        );
      const speakingCallerIntro = text.match(
        /(?:\b(?:main|mein)\s+([a-z]{2,}(?:\s+[a-z]{2,})?)\s+bol\s+(?:raha|rahi)|(?:मैं)\s+([\p{L}\p{M}]{2,}(?:\s+[\p{L}\p{M}]{2,})?)\s+बोल\s+(?:रहा|रही))/iu
      );
      if (speakingCallerIntro) {
        const extractedSpeakingName = cleanPersonName(
          speakingCallerIntro[1] || speakingCallerIntro[2] || ''
        );
        if (
          extractedSpeakingName &&
          !isNameUncertainOrGarbled(extractedSpeakingName, text)
        ) {
          this.earlierCallerName = extractedSpeakingName;
        }
      }
      if (
        hasNameIntro ||
        (currentField === 'name' && !isIntentSentence) ||
        (isCorrection &&
          (/naam|name|नाम/iu.test(text) ||
            (this.details.name.trim().length > 0 &&
              this.details.name
                .trim()
                .toLowerCase()
                .split(/\s+/)
                .some((tok) => tok.length >= 2 && text.toLowerCase().includes(tok))))) ||
        (scheduleChangeCue && /naam|name|नाम/iu.test(text))
      ) {
        const candidateRaw =
          speakingCallerIntro?.[1] || speakingCallerIntro?.[2] || text;
        const cleaned = cleanPersonName(candidateRaw);
        if (cleaned) {
          if (shouldLock && isNameUncertainOrGarbled(cleaned, text)) {
            this.pendingNameConfirmation = cleaned;
            rejectedFields.push({
              field: 'name',
              reason: 'uncertain_or_garbled_deferred_to_confirm',
              raw: cleaned,
            });
          } else {
            const prev = this.details.name;
            const changedAfterLock = Boolean(
              prev && prev !== cleaned && this.lockedFields.has('name')
            );
            this.details.name = cleaned;
            this.earlierCallerName = cleaned;
            this.pendingNameConfirmation = '';
            lockIfAllowed('name');
            newlyCaptured.push('name');
            if (changedAfterLock && shouldLock) {
              volunteeredChanges.push({
                field: 'name',
                previousValue: prev,
                newValue: cleaned,
              });
            }
          }
        } else if (currentField === 'name' && this.earlierCallerName) {
          // Reuse a valid caller name mentioned earlier in this same call!
          this.details.name = this.earlierCallerName;
          this.pendingNameConfirmation = '';
          lockIfAllowed('name');
          newlyCaptured.push('name');
        } else if (currentField === 'name' || hasNameIntro) {
          rejectedFields.push({
            field: 'name',
            reason: 'clean_person_name_empty',
            raw: text.slice(0, 80),
          });
        }
      } else if (currentField === 'name' && this.earlierCallerName && !this.details.name) {
        this.details.name = this.earlierCallerName;
        this.pendingNameConfirmation = '';
        lockIfAllowed('name');
        newlyCaptured.push('name');
      } else if (currentField === 'name') {
        rejectedFields.push({
          field: 'name',
          reason: isIntentSentence ? 'intent_sentence_at_name_step' : 'no_name_intro',
          raw: text.slice(0, 80),
        });
      }
    } else if (currentField === 'name' && this.earlierCallerName && !this.details.name) {
      this.details.name = this.earlierCallerName;
      this.pendingNameConfirmation = '';
      lockIfAllowed('name');
      newlyCaptured.push('name');
    } else if (currentField === 'name' && isQuestionOrMetaSentence && !this.details.name) {
      rejectedFields.push({
        field: 'name',
        reason: 'question_or_meta_sentence',
        raw: text.slice(0, 80),
      });
    }

    // 3. Age (Latin + Devanagari: "मेरी उम्र 19 साल है।", "19 साल", "Meri umr hai 20 saal")
    if (
      !this.lockedFields.has('age') ||
      ((isCorrection || scheduleChangeCue) &&
        /umar|umr|age|saal|उम्र|उमर|साल/iu.test(text))
    ) {
      const parsedAge = extractSpokenAge(text, currentField === 'age');
      if (parsedAge !== null) {
        const prev = this.details.age;
        const nextAge = String(parsedAge);
        const changedAfterLock = Boolean(
          prev && prev !== nextAge && this.lockedFields.has('age')
        );
        this.details.age = nextAge;
        lockIfAllowed('age');
        newlyCaptured.push('age');
        if (changedAfterLock && shouldLock) {
          volunteeredChanges.push({
            field: 'age',
            previousValue: prev,
            newValue: nextAge,
          });
        }
      }
    }

    // 4. Phone Number (numeric + Devanagari digits + Hindi/English spoken words + +91/0 + split-chunk accumulation)
    //    NEVER silently slice >10 digits from the left — require exact 10 digits!
    //    After 2 failed attempts, voiceSession slows down and asks digit-by-digit (first 5, then last 5)
    //    while keeping already-captured fields (name/age/service) strictly locked.
    const previousPhoneBeforeEdit = this.details.phone;
    const wasPhoneLockedBeforeEdit = this.lockedFields.has('phone');
    const hadPendingPhoneReadbackBefore = Boolean(this.pendingPhoneReadbackConfirm);

    if (this.pendingPhoneReadbackConfirm && shouldLock) {
      const correctionDigits = extractSpokenPhoneDigits(text);
      const isContinuationDetail =
        SYMPTOM_OR_SERVICE_CUE.test(text) ||
        currentField !== 'phone' ||
        Boolean(resolveDateFromSpeech(text, now)) ||
        parseHindiTime(text).status === 'resolved' ||
        findMentionedActiveDoctors(text, activeDoctors).length > 0;
      if (isConfirmationOrAck && !isExplicitDecline && correctionDigits.length < 2) {
        this.pendingPhoneReadbackConfirm = '';
        this.phoneCaptureNeedsReadback = false;
      } else if (isExplicitDecline || correctionDigits.length >= 2) {
        this.pendingPhoneReadbackConfirm = '';
        this.phoneCaptureNeedsReadback = false;
        this.lockedFields.delete('phone');
        this.details.phone = '';
        this.pendingPhoneFragment = '';
      } else if (isContinuationDetail) {
        // Caller moved on to another detail (problem/doctor/date/time) — treat phone as confirmed!
        this.pendingPhoneReadbackConfirm = '';
        this.phoneCaptureNeedsReadback = false;
      }
    }

    if (
      !this.lockedFields.has('phone') ||
      ((isCorrection || scheduleChangeCue) &&
        /phone|number|mobile|फोन|नंबर|मोबाइल/iu.test(text)) ||
      ((isCorrection || isExplicitDecline) &&
        isValidPhone(extractSpokenPhoneDigits(text)))
    ) {
      const chunkDigits = extractSpokenPhoneDigits(text);
      const usedSpokenDigitWords =
        /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple|shunya|sunya|sifer|sifar|ek|do|teen|chaar|char|paanch|panch|chhe|che|chhah|chay|saat|sat|aath|ath|nau|nav)\b|(?:शून्य|ज़ीरो|जीरो|सिफर|एक|दो|तीन|चार|पांच|पाँच|छह|छः|छे|सात|आठ|नौ|डबल|ट्रिपल)/iu.test(
          text
        );
      if (isValidPhone(chunkDigits)) {
        const formatted = formatPhoneDisplay(chunkDigits);
        const replacedExistingPhone = Boolean(
          previousPhoneBeforeEdit && previousPhoneBeforeEdit !== formatted
        );
        const changedAfterLock = Boolean(
          replacedExistingPhone &&
            wasPhoneLockedBeforeEdit &&
            (wasConfirmedBefore || currentField !== 'phone')
        );
        const hadPriorPhoneFails = this.phoneFailedAttempts > 0;
        this.details.phone = formatted;
        lockIfAllowed('phone');
        this.pendingPhoneFragment = '';
        this.lastCallerInvalidPhoneDigits = '';
        this.phoneFailedAttempts = 0;
        if (
          shouldLock &&
          (usedSpokenDigitWords ||
            hadPriorPhoneFails ||
            hadPendingPhoneReadbackBefore ||
            replacedExistingPhone)
        ) {
          // Keep pendingPhoneReadbackConfirm for single 5+5 readback when spoken/corrected,
          // but hold next_step on 'phone' ONLY for low-confidence retry or explicit replacement.
          this.pendingPhoneReadbackConfirm = formatted;
          this.phoneCaptureNeedsReadback =
            hadPriorPhoneFails || hadPendingPhoneReadbackBefore || replacedExistingPhone;
        }
        newlyCaptured.push('phone');
        if (changedAfterLock && shouldLock) {
          volunteeredChanges.push({
            field: 'phone',
            previousValue: previousPhoneBeforeEdit,
            newValue: formatted,
          });
        }
      } else if (
        shouldLock &&
        currentField === 'phone' &&
        chunkDigits.length >= 1 &&
        chunkDigits.length !== 10
      ) {
        lastPhoneDigitCount = chunkDigits.length;
        if (chunkDigits.length >= 6 && chunkDigits.length <= 12) {
          this.lastCallerInvalidPhoneDigits = chunkDigits;
        }
        const combinedRaw =
          this.pendingPhoneFragment.length >= 3
            ? `${this.pendingPhoneFragment}${chunkDigits}`
            : '';
        const combinedNormalized =
          combinedRaw && combinedRaw.length >= 10
            ? normalizePhoneDigits(combinedRaw)
            : '';
        if (
          combinedNormalized &&
          this.pendingPhoneFragment.length + chunkDigits.length >= 10 &&
          this.pendingPhoneFragment.length + chunkDigits.length <= 12 &&
          isValidPhone(combinedNormalized)
        ) {
          const formatted = formatPhoneDisplay(combinedNormalized);
          this.details.phone = formatted;
          this.lockedFields.add('phone');
          this.pendingPhoneFragment = '';
          this.lastCallerInvalidPhoneDigits = '';
          this.phoneFailedAttempts = 0;
          this.pendingPhoneReadbackConfirm = formatted;
          this.phoneCaptureNeedsReadback = true;
          newlyCaptured.push('phone');
        } else if (
          this.pendingPhoneFragment.length >= 3 &&
          chunkDigits.length >= 1 &&
          this.pendingPhoneFragment.length + chunkDigits.length <= 9 &&
          /^(?:91|0)?[6-9]/.test(combinedRaw)
        ) {
          // Stitch multi-part fragments (e.g. 5+3, 3+4) so we ask ONLY for remaining digits!
          this.pendingPhoneFragment = combinedRaw;
          this.phoneFailedAttempts += 1;
          rejectedFields.push({
            field: 'phone',
            reason: `partial_phone_prefix_${this.pendingPhoneFragment.length}`,
            raw: this.pendingPhoneFragment,
          });
        } else if (
          chunkDigits.length >= 3 &&
          chunkDigits.length <= 9 &&
          /^(?:91|0)?[6-9]/.test(chunkDigits)
        ) {
          // Save valid leading prefix (3..9 digits, e.g., 5+5 or 8+2) so we ask ONLY for the missing digits.
          // If a stale fragment couldn't combine to 10 digits (e.g., 8- or 9-digit mistake followed by a fresh
          // 5-digit restart), replace the stale fragment with the new prefix instead of discarding it.
          this.pendingPhoneFragment = chunkDigits;
          this.phoneFailedAttempts += 1;
          rejectedFields.push({
            field: 'phone',
            reason: `partial_phone_prefix_${chunkDigits.length}`,
            raw: chunkDigits,
          });
        } else {
          // Reject any non-10-digit capture cleanly rather than advancing or buffering junk
          this.pendingPhoneFragment = '';
          this.phoneFailedAttempts += 1;
          rejectedFields.push({
            field: 'phone',
            reason: `invalid_digit_count_${chunkDigits.length}`,
            raw: chunkDigits,
          });
        }
      } else if (
        shouldLock &&
        currentField === 'phone' &&
        !this.lockedFields.has('phone') &&
        !isQuestionOrMetaSentence &&
        !isConfirmationOrAck
      ) {
        this.pendingPhoneFragment = '';
        this.phoneFailedAttempts += 1;
        rejectedFields.push({
          field: 'phone',
          reason: `no_10_digit_phone_extracted_${chunkDigits.length}`,
          raw: text.slice(0, 80),
        });
      }
    }

    // 5. Doctor explicitly chosen/confirmed (or declined) by caller
    const hasDoctorContextCue =
      /\b(?:dr\.?|doctor|doktar|milna|dikha|dikhao|appointment|book|schedule|timings|available)\b|(?:डॉ\.?|डॉक्टर|मिलना|दिखा|अपॉइंटमेंट|बुक)/iu.test(
        text
      );
    const isCallerNameIntroOnly =
      (currentField === 'name' && !hasDoctorContextCue) ||
      /\b(?:mera\s+(?:poora\s+|pura\s+)?naam|my\s+(?:full\s+)?name)\b|(?:मेरा\s+(?:पूरा\s+)?नाम)/iu.test(
        text
      );
    const mentionedDoctors = findMentionedActiveDoctors(text, activeDoctors, {
      allowBareFirstName: !isCallerNameIntroOnly,
    });
    if (mentionedDoctors.length === 1) {
      const nextDoc = mentionedDoctors[0].doctor_name;
      this.suggestedDoctorName = '';
      this.suggestedDoctorIsAlternative = false;
      this.suggestedDoctorDeclined = false;
      if (this.details.doctor_name !== nextDoc) {
        const prev = this.details.doctor_name;
        const changedAfterLock = Boolean(
          prev && this.lockedFields.has('doctor_name')
        );
        this.details.doctor_name = nextDoc;
        lockIfAllowed('doctor_name');
        newlyCaptured.push('doctor_name');
        if (changedAfterLock && shouldLock) {
          volunteeredChanges.push({
            field: 'doctor_name',
            previousValue: prev,
            newValue: nextDoc,
          });
        }
      } else if (shouldLock) {
        this.lockedFields.add('doctor_name');
      }
    } else if (
      !this.details.doctor_name &&
      this.suggestedDoctorName &&
      (currentField === 'doctor' || currentField === 'service') &&
      isExplicitDecline &&
      !isQuestionOrMetaSentence
    ) {
      // Caller declined the suggested (exact or nearest-alternative) doctor — flag so voiceSession can offer callback!
      this.suggestedDoctorName = '';
      this.suggestedDoctorIsAlternative = false;
      this.suggestedDoctorDeclined = true;
    } else if (
      !this.details.doctor_name &&
      this.suggestedDoctorName &&
      (currentField === 'doctor' || currentField === 'service') &&
      isDoctorConfirmationCue &&
      !isExplicitDecline &&
      !isQuestionOrMetaSentence
    ) {
      // Caller explicitly said yes to the agent's suggested doctor — commit & lock NOW!
      this.details.doctor_name = this.suggestedDoctorName;
      this.suggestedDoctorName = '';
      this.suggestedDoctorIsAlternative = false;
      this.suggestedDoctorDeclined = false;
      lockIfAllowed('doctor_name');
      newlyCaptured.push('doctor_name');
    } else if (
      !this.details.doctor_name &&
      activeDoctors.length > 0 &&
      (currentField === 'doctor' ||
        (currentField === 'service' && Boolean(this.details.service))) &&
      !isExplicitDecline &&
      /(?:^|[\s,।.!?])(?:any\s+(?:available\s+)?doctor|any\s+available|anyone\s+available|whoever\s+(?:is\s+)?available|first\s+available|earliest\s+available|next\s+available|no\s+preference|you\s+choose|you\s+decide|doesn'?t\s+matter|koi\s+bhi\s+doctor|koi\s+bhi\s+chalega|koi\s+sa\s+bhi|jo\s+(?:bhi\s+)?available\s+ho|jo\s+(?:bhi\s+)?doctor\s+available|jo\s+pehle\s+mil|koi\s+bhi\s+available|कोई\s+भी\s+डॉक्टर|कोई\s+भी\s+चलेगा|कोई\s+सा\s+भी|जो\s+(?:भी\s+)?उपलब्ध\s+ह[ोों]|जो\s+(?:भी\s+)?डॉक्टर\s+उपलब्ध|जो\s+पहले\s+मिल|जो\s+खाली\s+ह[ोों]|जो\s+भी\s+मिल\s+जाय[ेें]|आप\s+ही\s+बता\s+दो|आप\s+खुद\s+तय)(?:$|[\s,।.!?])/iu.test(
        text
      )
    ) {
      // Caller said "any available doctor" / "jo available ho" — resolve deterministically to
      // suggested doctor, best specialization match for their problem, or first active doctor.
      let chosen = this.suggestedDoctorName
        ? activeDoctors.find(
            (d) =>
              d.doctor_name.toLowerCase() ===
              this.suggestedDoctorName.toLowerCase()
          )
        : undefined;
      if (!chosen && this.details.service) {
        const svcLower = this.details.service.toLowerCase();
        chosen = activeDoctors.find((d) =>
          [
            ...(d.specialization_tags || []),
            ...d.specializations_text.split(/[,;/]+/),
          ].some((tag) => {
            const t = tag.trim().toLowerCase();
            return t.length >= 3 && svcLower.includes(t);
          })
        );
      }
      if (!chosen) {
        chosen = activeDoctors[0];
      }
      this.details.doctor_name = chosen.doctor_name;
      this.suggestedDoctorName = '';
      this.suggestedDoctorIsAlternative = false;
      this.suggestedDoctorDeclined = false;
      lockIfAllowed('doctor_name');
      newlyCaptured.push('doctor_name');
    }

    // 6. Service / Problem (store ONLY short clean symptom/problem; NEVER name, age, phone, date, or transcript dumps!)
    const knownPatientName = (this.details.name || this.earlierCallerName || '').trim();
    // Self-heal: if an earlier turn somehow left patient name or a 10-digit phone in `service`, clear it so we re-ask cleanly.
    if (
      this.details.service &&
      isServiceContaminatedWithPersonalData(this.details.service, knownPatientName)
    ) {
      const resanitized = extractCleanServiceText(this.details.service, {
        patientName: knownPatientName,
        currentField: 'service',
      });
      if (resanitized) {
        this.details.service = resanitized;
      } else {
        this.details.service = '';
        this.lockedFields.delete('service');
        rejectedFields.push({
          field: 'service',
          reason: 'personal_data_in_problem',
          raw: 'cleared_contaminated_service',
        });
      }
    }

    const hasSymptomCue = SYMPTOM_OR_SERVICE_CUE.test(text);
    const hasOffTaskMetaOrTestCue =
      /\b(?:assistant|ai|bot|robot|system|software|agent|model|mic|microphone|speaker|audio|voice|sound|volume|network|internet|connection|server|screen|laptop|phone\s+check|test|testing|demo|sample|trial|bla|blah|script|prompt|repeat|wrong|galti|sahi\s+se|samjho|samajh|suno|sun\s+rahe|bol\s+rahi|bol\s+raha|pooch\s+rahi|number\s+note|naam\s+note|confirm\s+karo|save\s+karo|record|recording)\b|(?:असिस्टेंट|एआई|बॉट|सिस्टम|माइक|आवाज़|आवाज|नेटवर्क|टेस्ट|टेस्टिंग|डेमो|ब्ला|गलत|गलती|सही\s+से|समझो|समझना|समझनी|सुनो|सुन\s+रही|बोल\s+रही|बोल\s+रहा|पूछ\s+रही|नंबर\s+नोट|नाम\s+नोट|कन्फर्म\s+करो|रिकॉर्ड|रिकॉर्डिंग|तुम्हें\s+अभी|तुम\s+मेरी|मेरी\s+बात)/iu.test(
        text
      );
    const wordCountForService = text.split(/\s+/).filter(Boolean).length;
    const isLikelyServiceAnswer =
      !isConfirmationOrAck &&
      !isQuestionOrMetaSentence &&
      !hasOffTaskMetaOrTestCue &&
      (hasSymptomCue ||
        (!isLineCheckOrMetaQuestion &&
          currentField === 'service' &&
          wordCountForService >= 2 &&
          wordCountForService <= 8 &&
          !isValidPhone(extractSpokenPhoneDigits(text)) &&
          !PERSONAL_DATA_INTRO_CUE.test(text)));

    if (
      (!this.lockedFields.has('service') || isCorrection || hasSymptomCue) &&
      isLikelyServiceAnswer
    ) {
      const cleanedService = extractCleanServiceText(text, {
        patientName: knownPatientName,
        currentField,
      });
      if (cleanedService.length >= 3) {
        const prev = this.details.service.trim();
        let nextSvc = cleanedService.slice(0, 80);
        // If caller already named one problem and adds a second problem without rejecting the first,
        // keep BOTH in `details.service` instead of dropping either half!
        if (
          prev &&
          !isCorrection &&
          !isExplicitDecline &&
          !prev.toLowerCase().includes(nextSvc.toLowerCase()) &&
          !nextSvc.toLowerCase().includes(prev.toLowerCase()) &&
          currentField !== 'confirm'
        ) {
          nextSvc = `${prev}; ${nextSvc}`.slice(0, 80);
        }
        const changedAfterLock = Boolean(
          prev && prev !== nextSvc && this.lockedFields.has('service')
        );
        this.details.service = nextSvc;
        lockIfAllowed('service');
        newlyCaptured.push('service');
        if (changedAfterLock && shouldLock && (wasConfirmedBefore || currentField === 'confirm')) {
          volunteeredChanges.push({
            field: 'service',
            previousValue: prev,
            newValue: nextSvc,
          });
        }
      } else if (
        currentField === 'service' &&
        !this.details.service &&
        (isServiceContaminatedWithPersonalData(text, knownPatientName) ||
          PERSONAL_DATA_INTRO_CUE.test(text))
      ) {
        rejectedFields.push({
          field: 'service',
          reason: 'personal_data_in_problem',
          raw: text.slice(0, 60),
        });
      }
    } else if (
      currentField === 'service' &&
      !this.details.service &&
      (isServiceContaminatedWithPersonalData(text, knownPatientName) ||
        PERSONAL_DATA_INTRO_CUE.test(text))
    ) {
      rejectedFields.push({
        field: 'service',
        reason: 'personal_data_in_problem',
        raw: text.slice(0, 60),
      });
    }

    // 7. Date — resolve relative/Hindi/calendar dates; validate real FUTURE YYYY-MM-DD
    //    (reject past dates and never store symptom text); ALSO allow caller to change date
    //    during confirmation/post-confirmation and trigger single-field re-confirm!
    const rawResolvedDate = resolveDateFromSpeech(text, now);
    const resolvedDate =
      rawResolvedDate && isValidFutureIsoDate(rawResolvedDate, now)
        ? rawResolvedDate
        : null;
    if (
      rawResolvedDate &&
      !resolvedDate &&
      (!this.lockedFields.has('date') || currentField === 'date')
    ) {
      rejectedFields.push({
        field: 'date',
        reason: isValidRealIsoDate(rawResolvedDate)
          ? 'past_date_rejected'
          : 'invalid_date_rejected',
        raw: rawResolvedDate,
      });
    } else if (
      !rawResolvedDate &&
      currentField === 'date' &&
      !this.details.date &&
      hasImpossibleCalendarDateMention(text, now)
    ) {
      rejectedFields.push({
        field: 'date',
        reason: 'invalid_date_rejected',
        raw: text.slice(0, 80),
      });
    } else if (
      !rawResolvedDate &&
      currentField === 'date' &&
      !this.details.date &&
      (SYMPTOM_OR_SERVICE_CUE.test(text) ||
        PERSONAL_DATA_INTRO_CUE.test(text) ||
        (this.details.name.trim().length >= 3 &&
          text.toLowerCase().includes(this.details.name.trim().toLowerCase())))
    ) {
      rejectedFields.push({
        field: 'date',
        reason: SYMPTOM_OR_SERVICE_CUE.test(text)
          ? 'symptom_text_at_date_step'
          : 'invalid_date_rejected',
        raw: text.slice(0, 80),
      });
    }
    let scheduleChangedAfterLock = false;
    if (
      resolvedDate &&
      (!this.lockedFields.has('date') ||
        currentField === 'date' ||
        currentField === 'confirm' ||
        wasConfirmedBefore ||
        isCorrection ||
        scheduleChangeCue)
    ) {
      const hadPreviousDate = Boolean(this.details.date);
      const isDifferentDate = resolvedDate !== this.details.date;
      if (!hadPreviousDate || isDifferentDate) {
        const prev = this.details.date;
        if (hadPreviousDate && isDifferentDate && shouldLock) {
          scheduleChangedAfterLock = true;
          volunteeredChanges.push({
            field: 'date',
            previousValue: prev,
            newValue: resolvedDate,
          });
        }
        this.details.date = resolvedDate;
        lockIfAllowed('date');
        newlyCaptured.push('date');
      }
    }

    // 8. Time — unified Hindi/Hinglish/English AM/PM capture, bare "12 baje" clarification,
    //    and unusual early-morning (12:00 AM–5:59 AM) re-confirmation before advancing to confirm.
    const canAcceptTime =
      !this.lockedFields.has('time') ||
      this.pendingTimeClarification !== null ||
      currentField === 'time' ||
      currentField === 'confirm' ||
      wasConfirmedBefore ||
      isCorrection ||
      scheduleChangeCue;

    let resolvedTime: string | null = null;
    if (canAcceptTime) {
      // 8a. If waiting for caller to clarify an ambiguous "12 baje" or unusual early-AM time
      if (this.pendingTimeClarification) {
        const pending = this.pendingTimeClarification;
        const clarified = resolveAmbiguousTimeQualifier(
          text,
          pending.hour,
          pending.minute,
          pending.kind
        );
        if (clarified) {
          if (isNightTimeForOpd(clarified.canonicalTime)) {
            if (shouldLock) {
              this.pendingTimeClarification = null;
            }
            rejectedFields.push({
              field: 'time',
              reason: 'night_time_rejected',
              raw: clarified.canonicalTime,
            });
          } else {
            resolvedTime = clarified.canonicalTime;
            const hadPreviousTime = Boolean(this.details.time);
            const isDifferentTime =
              resolvedTime.toLowerCase() !== this.details.time.toLowerCase();
            if (!hadPreviousTime || isDifferentTime) {
              const prev = this.details.time;
              if (hadPreviousTime && isDifferentTime && shouldLock) {
                scheduleChangedAfterLock = true;
                volunteeredChanges.push({
                  field: 'time',
                  previousValue: prev,
                  newValue: resolvedTime,
                });
              }
              this.details.time = resolvedTime;
              if (shouldLock) {
                this.pendingTimeClarification = null;
                this.lockedFields.add('time');
              }
              newlyCaptured.push('time');
            } else if (shouldLock) {
              this.pendingTimeClarification = null;
              this.lockedFields.add('time');
            }
          }
        }
      } else {
        // 8b. Fresh time parsing via unified Hindi time parser
        const parsedTime = parseHindiTime(text);
        if (parsedTime.status === 'ambiguous_noon_midnight') {
          // NEVER silently store "12:00 AM" for bare "12 baje" or "11:00 PM" for bare "11 baje" — ask one short clarification!
          if (shouldLock) {
            this.pendingTimeClarification = {
              kind: parsedTime.ambiguityKind === 'am_pm' ? 'ambiguous_11' : 'ambiguous_12',
              hour: parsedTime.hour ?? 12,
              minute: parsedTime.minute ?? 0,
              questionHi:
                parsedTime.clarificationHi || 'Dopahar ke 12 baje, ya raat ke?',
              questionEn:
                parsedTime.clarificationEn || 'Do you mean 12 noon or 12 midnight?',
            };
          }
        } else if (parsedTime.status === 'resolved' && parsedTime.canonicalTime) {
          if (parsedTime.isUnusualClinicHour && isUnusualClinicTime(parsedTime.canonicalTime)) {
            // 12:00 AM – 5:59 AM for a normal clinic booking: confirm in words before locking/confirming!
            if (shouldLock) {
              const h = parsedTime.hour ?? 12;
              const min = parsedTime.minute ?? 0;
              const questionHi =
                h === 12 && min === 0
                  ? 'Dopahar ke baarah baje?'
                  : `Kya aapka matlab dopahar ya shaam ke ${h} baje hai?`;
              const questionEn =
                h === 12 && min === 0
                  ? 'Did you mean 12:00 PM noon, or 12:00 AM midnight?'
                  : `Did you mean ${h}:${String(min).padStart(2, '0')} PM, or ${parsedTime.canonicalTime}?`;
              this.pendingTimeClarification = {
                kind: 'unusual_early_am',
                hour: h,
                minute: min,
                candidateTime: parsedTime.canonicalTime,
                questionHi,
                questionEn,
              };
            }
          } else if (isNightTimeForOpd(parsedTime.canonicalTime)) {
            // Clinic OPD slots only — never save late-night times (e.g. 10:00 PM, 11:00 PM, 6:00 AM)
            rejectedFields.push({
              field: 'time',
              reason: 'night_time_rejected',
              raw: parsedTime.canonicalTime,
            });
          } else {
            resolvedTime = parsedTime.canonicalTime;
            const hadPreviousTime = Boolean(this.details.time);
            const isDifferentTime =
              resolvedTime.toLowerCase() !== this.details.time.toLowerCase();
            if (!hadPreviousTime || isDifferentTime) {
              const prev = this.details.time;
              if (hadPreviousTime && isDifferentTime && shouldLock) {
                scheduleChangedAfterLock = true;
                volunteeredChanges.push({
                  field: 'time',
                  previousValue: prev,
                  newValue: resolvedTime,
                });
              }
              this.details.time = resolvedTime;
              if (shouldLock) {
                this.pendingTimeClarification = null;
                this.lockedFields.add('time');
              }
              newlyCaptured.push('time');
            }
          }
        }
      }
    }

    if (
      shouldLock &&
      (scheduleChangedAfterLock ||
        (volunteeredChanges.length > 0 &&
          (wasConfirmedBefore || currentField === 'confirm')))
    ) {
      this.details.confirmed = false;
      this.reconfirmationRequired = true;
      this.pendingFieldChange = volunteeredChanges[volunteeredChanges.length - 1] ?? null;
    } else if (
      shouldLock &&
      !this.pendingTimeClarification &&
      !this.pendingNameConfirmation &&
      (currentField === 'confirm' || this.pendingFieldChange !== null) &&
      !isExplicitDecline &&
      !/[?？]/.test(text) &&
      !/(?:^|[\s,।.!?])(?:kya|kab|kahan|kaha|kaun|kitna|kaise|kyun|what|when|where|who|how|why|क्या|कब|कहाँ|कहां|कहा|कौन|कितना|कैसे|क्यों)(?:$|[\s,।.!?])/iu.test(
        text
      ) &&
      ((isConfirmationOrAck &&
        !newlyCaptured.includes('date') &&
        !newlyCaptured.includes('time')) ||
        hasExplicitConfirmAtSummary ||
        (!hasHoldOrCheckCue &&
          ((Boolean(resolvedTime) &&
            !newlyCaptured.includes('time') &&
            (hasAffirmativeWord ||
              /\b(?:ok|okay|sahi|theek|thik|yes|haan|han|ji|bilkul|pakka|final|done|chalega|achha|accha)\b|(?:सही|ठीक|हाँ|हां|जी|बिल्कुल|बिलकुल|पक्का|फाइनल|डन|ओके|अच्छा|चलेगा)/iu.test(
                text
              ))) ||
            (Boolean(resolvedDate) &&
              !newlyCaptured.includes('date') &&
              (hasAffirmativeWord ||
                /\b(?:ok|okay|sahi|theek|thik|yes|haan|han|ji|bilkul|pakka|final|done|chalega|achha|accha)\b|(?:सही|ठीक|हाँ|हां|जी|बिल्कुल|बिलकुल|पक्का|फाइनल|डन|ओके|अच्छा|चलेगा)/iu.test(
                  text
                )))))) &&
      volunteeredChanges.length === 0
    ) {
      this.pendingPhoneReadbackConfirm = '';
      this.markConfirmedByCaller();
    }

    // Default intent to 'booking' once any booking detail (name, age, phone, service, date, time)
    // is captured so the call stays firmly in the booking flow and NEVER drifts into cancellation.
    if (
      this.details.intent === 'unknown' &&
      (this.details.name ||
        this.details.age ||
        this.details.phone ||
        this.details.service ||
        this.details.date ||
        this.details.time)
    ) {
      this.details.intent = 'booking';
    }

    return {
      changed: JSON.stringify(this.details) !== before,
      newlyCaptured,
      rejectedFields,
      volunteeredChange: this.getPendingFieldChange(),
      latestCorrection:
        volunteeredChanges.length > 0
          ? { ...volunteeredChanges[volunteeredChanges.length - 1] }
          : null,
      lastPhoneDigitCount,
    };
  }

  /**
   * Records a doctor suggested by the agent WITHOUT silently setting/locking
   * `details.doctor_name` — the caller MUST say yes or explicitly choose the
   * doctor before `details.doctor_name` is committed.
   * NEVER copies phone numbers or overwrites a caller-selected doctor from agent speech.
   */
  ingestAgentUtterance(
    agentText: string,
    activeDoctors: DoctorRecord[] = []
  ): boolean {
    const text = String(agentText || '').trim();
    if (!text) return false;

    // Once the caller explicitly chose a doctor in THIS call, NEVER overwrite it from agent speech!
    if (this.lockedFields.has('doctor_name')) {
      return false;
    }

    const mentioned = findMentionedActiveDoctors(text, activeDoctors);
    if (mentioned.length === 1) {
      const prevSuggested = this.suggestedDoctorName;
      this.suggestedDoctorName = mentioned[0].doctor_name;
      return prevSuggested !== this.suggestedDoctorName;
    } else if (mentioned.length >= 2) {
      const hadAny = Boolean(this.suggestedDoctorName || this.details.doctor_name);
      this.suggestedDoctorName = '';
      this.details.doctor_name = '';
      return hadAny;
    }

    return false;
  }

  /** Clears stale unconfirmed doctor_name and suggestion when multiple doctors are offered. */
  clearUnconfirmedDoctor(): boolean {
    if (this.lockedFields.has('doctor_name')) {
      return false;
    }
    const hadAny = Boolean(this.details.doctor_name || this.suggestedDoctorName);
    this.details.doctor_name = '';
    this.suggestedDoctorName = '';
    return hadAny;
  }
}
