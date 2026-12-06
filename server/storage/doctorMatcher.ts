import type { DoctorRecord } from '../../shared/types';
import { normalizeDoctorKey } from './slotUtils';

/**
 * Generic Hindi/Hinglish <-> English symptom synonyms so callers speaking
 * Hindi/Hinglish ("bukhaar", "twacha", "daant", "aankh", "haddi") match
 * doctors tagged in English or Hindi inside the admin portal.
 * Contains ZERO clinic names, doctor names, or clinic-specific assumptions.
 */
const SYMPTOM_SYNONYMS: Record<string, string[]> = {
  fever: ['bukhaar', 'bukhar', 'bukar', 'viral', 'tap', 'temperature', 'cold', 'cough', 'khansi', 'zukam'],
  skin: ['twacha', 'chamdi', 'dermatology', 'dermatologist', 'acne', 'pimple', 'rash', 'allergy', 'khujli', 'daag', 'eczema', 'hair'],
  eye: ['aankh', 'aankhon', 'nazar', 'vision', 'ophthalmology', 'ophthalmologist', 'cataract', 'chashma', 'motiyabind'],
  orthopedic: ['haddi', 'jod', 'joint', 'bone', 'knee', 'ghutna', 'kamar', 'back', 'fracture', 'ortho'],
  dental: ['daant', 'dant', 'tooth', 'teeth', 'molar', 'masuda', 'gums', 'cavity', 'root canal', 'scaling', 'cleaning'],
  heart: ['dil', 'cardiology', 'cardiologist', 'cardiac', 'chest', 'chhati', 'bp', 'blood pressure'],
  child: ['bachcha', 'bacha', 'pediatric', 'pediatrician', 'kids', 'baby'],
  women: ['gynecology', 'gynecologist', 'pregnancy', 'maternity', 'mahila'],
  general: ['checkup', 'physician', 'medicine', 'consult', 'consultation', 'follow', 'pain', 'dard'],
};

function expandQueryTokens(rawQuery: string): string[] {
  const normalized = String(rawQuery || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return [];

  const rawTokens = normalized.split(' ').filter((t) => t.length >= 2);
  const expanded = new Set<string>(rawTokens);

  for (const [canonical, aliases] of Object.entries(SYMPTOM_SYNONYMS)) {
    const allTerms = [canonical, ...aliases];
    const matched = allTerms.some(
      (term) =>
        normalized.includes(term) ||
        rawTokens.some((tok) => tok === term || tok.startsWith(term))
    );
    if (matched) {
      expanded.add(canonical);
      for (const alias of aliases) {
        expanded.add(alias);
      }
    }
  }

  return Array.from(expanded);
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
  const activeDoctors = doctors.filter((d) => d.active);
  const tokens = expandQueryTokens(problemOrSpecialization);
  if (tokens.length === 0) {
    return [];
  }

  const scored: { doctor: DoctorRecord; score: number }[] = [];

  for (const doctor of activeDoctors) {
    const haystack = [
      doctor.doctor_name,
      doctor.specializations_text,
      ...doctor.specialization_tags,
    ]
      .join(' ')
      .toLowerCase();

    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) {
        // Exact tag match scores highest
        const inTags = doctor.specialization_tags.some((tag) =>
          tag.toLowerCase().includes(token)
        );
        score += inTags ? 3 : 1;
      }
    }

    if (score > 0) {
      scored.push({ doctor, score });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.doctor.doctor_name.localeCompare(b.doctor.doctor_name))
    .map((entry) => entry.doctor);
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
