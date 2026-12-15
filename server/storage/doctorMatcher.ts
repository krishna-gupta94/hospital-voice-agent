import type { DoctorRecord } from '../../shared/types.ts';
import { normalizeDoctorKey } from './slotUtils.ts';

/**
 * Generic Hindi/Hinglish/Devanagari <-> English symptom synonyms so callers
 * describing any medical problem match the right active doctor(s) across ALL
 * hospital specialties (Dental, Orthopedics, General Medicine, Skin, Eye, Heart,
 * Pediatrics, Gynecology, ENT, Neurology, etc.).
 * Contains ZERO hospital names or doctor names.
 */
const SYMPTOM_SYNONYMS: Record<string, string[]> = {
  orthopedics: [
    'orthopedic',
    'orthopedics',
    'orthopaedic',
    'orthopaedics',
    'ortho',
    'haddi',
    'haddiyan',
    'jod',
    'jodon',
    'joint',
    'joints',
    'bone',
    'bones',
    'knee',
    'ghutna',
    'ghutne',
    'kamar',
    'back',
    'spine',
    'reedh',
    'fracture',
    'pair',
    'pao',
    'paon',
    'pairo',
    'pairon',
    'foot',
    'feet',
    'leg',
    'legs',
    'taang',
    'tang',
    'ankle',
    'takhna',
    'chot',
    'injury',
    'injured',
    'sprain',
    'moch',
    'swelling',
    'sujan',
    'soojan',
    'shoulder',
    'kandha',
    'arm',
    'haath',
    'hath',
    'wrist',
    'kalai',
    'elbow',
    'kohni',
    'muscle',
    'ligament',
    'पैर',
    'चोट',
    'हड्डी',
    'घुटने',
    'मोच',
    'कमर',
  ],
  dental: [
    'dental',
    'dentist',
    'daant',
    'dant',
    'daanton',
    'tooth',
    'teeth',
    'molar',
    'masuda',
    'masude',
    'gums',
    'gum',
    'cavity',
    'root canal',
    'rct',
    'scaling',
    'cleaning',
    'filling',
    'braces',
    'crown',
    'jaw',
    'jabda',
    'दांत',
    'दंत',
    'मसूड़े',
  ],
  fever: [
    'fever',
    'bukhaar',
    'bukhar',
    'bukar',
    'viral',
    'tap',
    'temperature',
    'cold',
    'cough',
    'khansi',
    'zukam',
    'jukam',
    'flu',
    'बुखार',
    'खांसी',
    'जुकाम',
  ],
  skin: [
    'skin',
    'twacha',
    'chamdi',
    'dermatology',
    'dermatologist',
    'acne',
    'pimple',
    'rash',
    'allergy',
    'khujli',
    'daag',
    'eczema',
    'hair',
    'fungal',
    'त्वचा',
    'खुजली',
  ],
  eye: [
    'eye',
    'eyes',
    'aankh',
    'aankhon',
    'nazar',
    'vision',
    'ophthalmology',
    'ophthalmologist',
    'cataract',
    'chashma',
    'motiyabind',
    'आंख',
    'नजर',
  ],
  heart: [
    'heart',
    'dil',
    'cardiology',
    'cardiologist',
    'cardiac',
    'chest',
    'chhati',
    'palpitation',
    'bp',
    'blood pressure',
    'हृदय',
    'दिल',
  ],
  child: [
    'child',
    'children',
    'bachcha',
    'bacha',
    'bachche',
    'pediatric',
    'pediatrician',
    'kids',
    'baby',
    'infant',
    'बच्चा',
  ],
  women: [
    'women',
    'gynecology',
    'gynecologist',
    'obstetrics',
    'pregnancy',
    'pregnant',
    'maternity',
    'mahila',
    'periods',
    'pcod',
    'pcos',
    'महिला',
  ],
  ent: [
    'ent',
    'ear',
    'kaan',
    'nose',
    'naak',
    'throat',
    'gala',
    'sinus',
    'tonsil',
    'कान',
    'नाक',
    'गला',
  ],
  neuro: [
    'neuro',
    'neurology',
    'neurologist',
    'brain',
    'migraine',
    'nerve',
    'seizure',
    'vertigo',
    'chakkar',
  ],
  general: [
    'general',
    'physician',
    'internal',
    'medicine',
    'checkup',
    'check-up',
    'weakness',
    'kamzori',
    'stomach',
    'stomach ache',
    'pet',
    'pait',
    'abdomen',
    'abdominal',
    'gastro',
    'gastric',
    'digestion',
    'indigestion',
    'vomiting',
    'vomit',
    'ulti',
    'nausea',
    'diarrhea',
    'loose motion',
    'constipation',
    'acidity',
    'gas',
    'sugar',
    'diabetes',
    'thyroid',
    'headache',
    'sir dard',
    'पेट',
    'एसिडिटी',
    'गैस',
    'उल्टी',
    'दस्त',
    'पाचन',
    'गैस्ट्रो',
    'सिरदर्द',
    'कमजोरी',
    'शुगर',
    'थायरॉइड',
  ],
};

// Broad umbrella words that should only activate general/physician matching if no
// specific specialty matched (so "tooth pain" or "foot injury pain" doesn't dilute
// dental/orthopedics results with unrelated specialties).
const BROAD_SYMPTOM_TOKENS = new Set([
  'pain',
  'dard',
  'consult',
  'consultation',
  'ilaaj',
  'ilaj',
  'treatment',
  'problem',
  'issue',
  'dikkat',
  'takleef',
  'follow',
  'followup',
  'check',
  'mujhe',
  'mera',
  'meri',
  'mere',
  'hai',
  'hain',
  'karana',
  'karwana',
  'chahiye',
  'mein',
  'me',
  'ka',
  'ki',
  'ke',
  'aur',
  'and',
  'with',
  'for',
  'need',
  'have',
]);

// Map specialty canonical group -> representative tokens that appear in doctor tags/text
const SPECIALTY_HAYSTACK_KEYWORDS: Record<string, string[]> = {
  orthopedics: ['orthopedic', 'orthopedics', 'orthopaedic', 'ortho', 'bone', 'joint', 'spine', 'fracture', 'trauma'],
  dental: ['dental', 'dentist', 'tooth', 'teeth', 'scaling', 'root canal', 'oral'],
  fever: ['general', 'physician', 'internal', 'medicine', 'fever', 'viral'],
  skin: ['skin', 'dermatology', 'dermatologist', 'acne'],
  eye: ['eye', 'ophthalmology', 'ophthalmologist', 'vision'],
  heart: ['heart', 'cardiology', 'cardiologist', 'cardiac'],
  child: ['pediatric', 'pediatrician', 'child'],
  women: ['gynecology', 'gynecologist', 'obstetrics', 'maternity'],
  ent: ['ent', 'ear', 'nose', 'throat'],
  neuro: ['neurology', 'neurologist', 'neuro'],
  general: ['general', 'physician', 'internal', 'medicine'],
};

function normalizeQuery(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectSpecialtyGroups(rawQuery: string): string[] {
  const normalized = normalizeQuery(rawQuery);
  if (!normalized) return [];

  const rawTokens = normalized.split(' ').filter((t) => t.length >= 2);
  const matchedGroups: string[] = [];

  for (const [group, aliases] of Object.entries(SYMPTOM_SYNONYMS)) {
    const matched = aliases.some((term) => {
      if (term.includes(' ')) {
        return normalized.includes(term);
      }
      return rawTokens.some(
        (tok) =>
          tok === term ||
          (term.length >= 4 && tok.startsWith(term)) ||
          (tok.length >= 4 && term.startsWith(tok))
      );
    });
    if (matched) {
      matchedGroups.push(group);
    }
  }

  return matchedGroups;
}

function scoreDoctorForSingleQuery(
  doctor: DoctorRecord,
  rawQuery: string,
  specificGroups: string[]
): number {
  const normalized = normalizeQuery(rawQuery);
  if (!normalized) return 0;

  const haystack = [
    doctor.doctor_name,
    doctor.specializations_text,
    ...doctor.specialization_tags,
  ]
    .join(' ')
    .toLowerCase();

  let score = 0;

  // 1. Direct specialty-group match (strongest signal — handles Hindi/Hinglish/English synonyms)
  for (const group of specificGroups) {
    const keywords = SPECIALTY_HAYSTACK_KEYWORDS[group] ?? [group];
    const hit = keywords.some((kw) => haystack.includes(kw));
    if (hit) {
      score += 10;
    }
  }

  // 2. Direct token match (excluding generic filler words when specific specialty matched)
  const rawTokens = normalized
    .split(' ')
    .filter((t) => t.length >= 2 && !BROAD_SYMPTOM_TOKENS.has(t));

  for (const tok of rawTokens) {
    if (haystack.includes(tok)) {
      const inTags = doctor.specialization_tags.some((tag) =>
        tag.toLowerCase().includes(tok)
      );
      score += inTags ? 4 : 2;
    }
  }

  // 3. Also match expanded synonym aliases for any detected group
  for (const group of specificGroups) {
    const aliases = SYMPTOM_SYNONYMS[group] ?? [];
    for (const alias of aliases) {
      if (alias.length >= 3 && haystack.includes(alias)) {
        score += 2;
      }
    }
  }

  return score;
}

export interface ProblemDoctorGroup {
  problem: string;
  doctors: DoctorRecord[];
}

export interface MultiProblemMatchResult {
  doctors: DoctorRecord[];
  problemGroups: ProblemDoctorGroup[];
  unmatchedProblems: string[];
}

const SPECIALTY_LABELS: Record<string, string> = {
  orthopedics: 'Orthopedics (Bone / Joint / Injury)',
  dental: 'Dental',
  fever: 'General Medicine / Fever',
  skin: 'Dermatology / Skin',
  eye: 'Ophthalmology / Eye',
  heart: 'Cardiology / Heart',
  child: 'Pediatrics / Child',
  women: 'Gynecology',
  ent: 'ENT',
  neuro: 'Neurology',
  general: 'General Physician / Internal Medicine',
};

/**
 * Matches a caller's spoken problem(s) per problem across ALL specialties in the
 * hospital's ACTIVE doctors directory.
 *
 * Example: "Mujhe daant ka ilaaj karana hai aur pair mein chot hai"
 * -> matches BOTH Dental doctors (Dr. Meera Deshmukh, Dr. Rohan Kulkarni)
 *    AND Orthopedics doctor (Dr. Vikram Patel), grouped cleanly per problem.
 * If one of the caller's problems has no matching active doctor, reports it in
 * `unmatchedProblems` so the agent addresses it explicitly (e.g. callback) and never drops it.
 */
export function matchActiveDoctorsByProblems(
  doctors: DoctorRecord[],
  problemOrSpecialization: string
): MultiProblemMatchResult {
  const activeDoctors = doctors.filter((d) => d.active);
  const cleaned = String(problemOrSpecialization || '').trim();
  if (!cleaned || activeDoctors.length === 0) {
    return {
      doctors: [],
      problemGroups: [],
      unmatchedProblems: cleaned ? [cleaned] : [],
    };
  }

  // Split multi-problem phrases ("daant ka ilaaj aur pair mein chot", "दांत में दर्द और पैर में चोट", etc.)
  const clauses = cleaned
    .split(
      /\b(?:aur|and|plus|also|saath\s+hi|saath\s+mein|saath\s+me)\b|(?:^|\s)(?:और|तथा|साथ\s+ही|साथ\s+में)(?:\s|$)|[,;&/+]/iu
    )
    .map((c) => c.trim())
    .filter((c) => c.length >= 2);

  const detectedGroupsAll = detectSpecialtyGroups(cleaned);
  const problemGroups: ProblemDoctorGroup[] = [];
  const unmatchedProblems: string[] = [];
  const seenDoctorIds = new Set<string>();
  const combinedDoctors: DoctorRecord[] = [];

  const addGroup = (label: string, matched: DoctorRecord[]) => {
    if (matched.length === 0) return;
    const existing = problemGroups.find((g) => g.problem === label);
    if (existing) {
      for (const doc of matched) {
        if (!existing.doctors.some((d) => d.id === doc.id)) {
          existing.doctors.push(doc);
        }
      }
    } else {
      problemGroups.push({ problem: label, doctors: [...matched] });
    }
    for (const doc of matched) {
      if (!seenDoctorIds.has(doc.id)) {
        seenDoctorIds.add(doc.id);
        combinedDoctors.push(doc);
      }
    }
  };

  // Strategy A: If multiple distinct specialty groups are detected (e.g. dental + orthopedics),
  // match EVERY specialty group independently so no specialty is drowned out by another!
  if (detectedGroupsAll.length >= 2) {
    for (const group of detectedGroupsAll) {
      const scored = activeDoctors
        .map((doctor) => ({
          doctor,
          score: scoreDoctorForSingleQuery(doctor, group, [group]),
        }))
        .filter((e) => e.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score ||
            a.doctor.doctor_name.localeCompare(b.doctor.doctor_name)
        )
        .map((e) => e.doctor);

      const label = SPECIALTY_LABELS[group] ?? group;
      if (scored.length > 0) {
        addGroup(label, scored);
      } else if (!unmatchedProblems.includes(label)) {
        unmatchedProblems.push(label);
      }
    }
  }

  // Strategy B: Also score each clause individually (catches custom hospital tags not in synonym map
  // and identifies unmatched secondary problems when caller names two problems)
  const unitsToCheck = clauses.length > 1 ? clauses : [cleaned];
  for (const unit of unitsToCheck) {
    const unitGroups = detectSpecialtyGroups(unit);
    const scored = activeDoctors
      .map((doctor) => ({
        doctor,
        score: scoreDoctorForSingleQuery(doctor, unit, unitGroups),
      }))
      .filter((e) => e.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.doctor.doctor_name.localeCompare(b.doctor.doctor_name)
      )
      .map((e) => e.doctor);

    if (scored.length > 0) {
      const label =
        unitGroups.length === 1
          ? SPECIALTY_LABELS[unitGroups[0]] ?? unit
          : unit;
      // Only add if this clause found doctors not already captured, or no groups exist yet
      const hasNewDoctor = scored.some((d) => !seenDoctorIds.has(d.id));
      if (hasNewDoctor || problemGroups.length === 0) {
        addGroup(label, scored);
      }
    } else if (clauses.length > 1) {
      const label =
        unitGroups.length === 1
          ? SPECIALTY_LABELS[unitGroups[0]] ?? unit
          : unit;
      if (!unmatchedProblems.includes(label) && !problemGroups.some((g) => g.problem === label)) {
        unmatchedProblems.push(label);
      }
    }
  }

  // Strategy C: If still nothing matched and the query contains broad pain/consultation terms,
  // check for general/physician doctors
  if (combinedDoctors.length === 0) {
    const normalized = normalizeQuery(cleaned);
    if (/\b(pain|dard|consult|consultation|checkup|treatment|ilaaj|ilaj)\b/i.test(normalized)) {
      const fallbackGeneral = activeDoctors.filter((doctor) => {
        const hay = `${doctor.specializations_text} ${doctor.specialization_tags.join(' ')}`.toLowerCase();
        return /\b(general|physician|internal|medicine)\b/.test(hay);
      });
      addGroup(SPECIALTY_LABELS.general, fallbackGeneral);
    }
  }

  return { doctors: combinedDoctors, problemGroups, unmatchedProblems };
}

/**
 * Matches a caller's spoken problem or specialization strictly against ACTIVE
 * doctors in the clinic's database. Returns empty array if nothing matches —
 * never fabricates a fallback doctor.
 */
export function matchActiveDoctorsForProblem(
  doctors: DoctorRecord[],
  problemOrSpecialization: string
): DoctorRecord[] {
  return matchActiveDoctorsByProblems(doctors, problemOrSpecialization).doctors;
}

/**
 * Finds an active doctor by name (flexible matching on "Dr. Suresh", "Suresh", etc.).
 */
export function findActiveDoctorByName(
  doctors: DoctorRecord[],
  doctorNameQuery: string
): DoctorRecord | undefined {
  const queryKey = normalizeDoctorKey(doctorNameQuery);
  if (!queryKey) return undefined;

  const activeDoctors = doctors.filter((d) => d.active);

  // 1. Exact normalized match
  const exact = activeDoctors.find(
    (d) => normalizeDoctorKey(d.doctor_name) === queryKey
  );
  if (exact) return exact;

  // 2. Substring match
  return activeDoctors.find((d) => {
    const key = normalizeDoctorKey(d.doctor_name);
    return key.includes(queryKey) || queryKey.includes(key);
  });
}

const GENERAL_TRIAGE_SPECIALTY_RE =
  /\b(general|physician|internal|medicine|family|opd|mbbs|md)\b/i;

/**
 * When no exact specialty doctor matches a caller's problem, ranks the hospital's
 * real ACTIVE doctors so the receptionist can suggest the nearest/alternative
 * available doctor(s) FIRST before ever falling back to a hospital callback.
 *
 * Priority:
 *  1. General Physician / Internal Medicine / Family Medicine active doctors
 *  2. Remaining active doctors in deterministic name order
 *
 * NEVER fabricates or invents a doctor — returns [] if zero active doctors exist.
 */
export function findNearestAlternativeDoctors(
  doctors: DoctorRecord[],
  _problemOrSpecialization?: string
): DoctorRecord[] {
  const activeDoctors = doctors.filter((d) => d.active);
  if (activeDoctors.length === 0) return [];

  const generalTriage: DoctorRecord[] = [];
  const otherSpecialists: DoctorRecord[] = [];

  for (const doc of activeDoctors) {
    const haystack = [doc.specializations_text, ...doc.specialization_tags].join(' ');
    if (GENERAL_TRIAGE_SPECIALTY_RE.test(haystack)) {
      generalTriage.push(doc);
    } else {
      otherSpecialists.push(doc);
    }
  }

  generalTriage.sort((a, b) => a.doctor_name.localeCompare(b.doctor_name));
  otherSpecialists.sort((a, b) => a.doctor_name.localeCompare(b.doctor_name));

  // If general physician / internal medicine doctors exist, suggest them first as the nearest fit;
  // otherwise surface the available active doctors from the clinic directory.
  return generalTriage.length > 0 ? generalTriage : otherSpecialists;
}

