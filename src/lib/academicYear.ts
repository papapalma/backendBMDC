export interface AcademicYearConfig {
  label: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
}

export const DEFAULT_ACADEMIC_YEAR: AcademicYearConfig = {
  label: 'AY 2026–2027',
  startDate: '2026-06-01',
  endDate: '2027-05-31',
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value?: string | null): value is string {
  if (!value || !ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

export function validateAcademicYearConfig(
  input: Partial<AcademicYearConfig> | null | undefined
): string | null {
  if (!input) return 'Academic year configuration is required';
  if (input.label !== undefined && input.label.trim().length === 0) {
    return 'Academic year label must not be empty';
  }
  if (input.label !== undefined && input.label.trim().length > 60) {
    return 'Academic year label must not exceed 60 characters';
  }
  if (input.startDate !== undefined && !isValidIsoDate(input.startDate)) {
    return 'Academic year startDate must be a valid YYYY-MM-DD date';
  }
  if (input.endDate !== undefined && !isValidIsoDate(input.endDate)) {
    return 'Academic year endDate must be a valid YYYY-MM-DD date';
  }
  const start = input.startDate ?? DEFAULT_ACADEMIC_YEAR.startDate;
  const end = input.endDate ?? DEFAULT_ACADEMIC_YEAR.endDate;
  if (start > end) {
    return 'Academic year startDate must be on or before endDate';
  }
  return null;
}

export function normalizeAcademicYearConfig(
  raw?: Partial<AcademicYearConfig> | null
): AcademicYearConfig {
  const label =
    typeof raw?.label === 'string' && raw.label.trim().length > 0
      ? raw.label.trim()
      : DEFAULT_ACADEMIC_YEAR.label;
  const startDate = isValidIsoDate(raw?.startDate)
    ? raw!.startDate!
    : DEFAULT_ACADEMIC_YEAR.startDate;
  const endDate = isValidIsoDate(raw?.endDate)
    ? raw!.endDate!
    : DEFAULT_ACADEMIC_YEAR.endDate;

  if (startDate > endDate) {
    return { ...DEFAULT_ACADEMIC_YEAR };
  }

  return { label, startDate, endDate };
}

export function toIsoDateOnly(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length >= 10 && ISO_DATE_RE.test(trimmed.slice(0, 10))) {
    return trimmed.slice(0, 10);
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

export function isDateWithinRange(
  value: string | null | undefined,
  startDate: string,
  endDate: string
): boolean {
  const iso = toIsoDateOnly(value);
  if (!iso) return false;
  return iso >= startDate && iso <= endDate;
}

export interface EnrollmentDateRow {
  trainee_id?: string | null;
  status?: string | null;
  enrollment_date?: string | null;
  created_at?: string | null;
}

export interface TraineeDateRow {
  id?: string | null;
  status?: string | null;
  enrollment_date?: string | null;
  created_at?: string | null;
}

export interface AcademicYearEnrollmentSummary {
  enrolledCount: number;
  activeCount: number;
  completedCount: number;
}

/**
 * Counts trainee enrollments whose enrollment_date (or fallback created_at) falls
 * within [startDate, endDate] inclusive. Deduplicates trainees that appear in both
 * enrollments and trainees tables so the count never double-counts or misses trainees
 * created without an enrollment row.
 */
export function countAcademicYearEnrollments(
  enrollments: EnrollmentDateRow[],
  trainees: TraineeDateRow[],
  startDate: string,
  endDate: string
): AcademicYearEnrollmentSummary {
  const validStatuses = new Set(['enrolled', 'active', 'completed']);
  const enrolledTraineeIds = new Set<string>();
  const activeTraineeIds = new Set<string>();
  const completedTraineeIds = new Set<string>();

  for (const row of enrollments) {
    const status = (row.status || '').toLowerCase();
    if (status && !validStatuses.has(status)) continue;
    const dateVal = row.enrollment_date || row.created_at;
    if (!isDateWithinRange(dateVal, startDate, endDate)) continue;
    const key = row.trainee_id ? `t:${row.trainee_id}` : `e:${enrolledTraineeIds.size}`;
    enrolledTraineeIds.add(key);
    if (status === 'completed') {
      completedTraineeIds.add(key);
    } else {
      activeTraineeIds.add(key);
    }
  }

  for (const trainee of trainees) {
    const key = trainee.id ? `t:${trainee.id}` : null;
    if (key && enrolledTraineeIds.has(key)) continue;
    const dateVal = trainee.enrollment_date || trainee.created_at;
    if (!isDateWithinRange(dateVal, startDate, endDate)) continue;
    const effectiveKey = key ?? `tr:${enrolledTraineeIds.size}`;
    enrolledTraineeIds.add(effectiveKey);
    if ((trainee.status || '').toLowerCase() === 'completed') {
      completedTraineeIds.add(effectiveKey);
    } else if ((trainee.status || '').toLowerCase() !== 'inactive') {
      activeTraineeIds.add(effectiveKey);
    }
  }

  return {
    enrolledCount: enrolledTraineeIds.size,
    activeCount: activeTraineeIds.size,
    completedCount: completedTraineeIds.size,
  };
}
