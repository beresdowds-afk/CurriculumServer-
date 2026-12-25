import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  QuestionDifficulty,
  QuestionSourceType,
  QuestionType
} from './instanceQuestionBankTypes';

export type ProvenanceCategory =
  | 'officially_sourced_past_exam'
  | 'licensed_exam_material'
  | 'school_authorized_sample'
  | 'teacher_authored'
  | 'editorially_curated_sample'
  | 'ai_generated';

export type CopyrightStatus =
  | 'cleared_original_editorial'
  | 'school_owned'
  | 'licensed_authorized'
  | 'public_official_specimen'
  | 'rights_review_required'
  | 'restricted';

export interface DatasetVerificationRecord {
  verified: boolean;
  verifiedBy: string | null;
  verifiedRole: string | null;
  verifiedAt: string | null;
  sourceEvidence: string;
}

export interface SampleDatasetQuestionOption {
  key: string;
  text: string;
}

export interface SampleDatasetRubricStep {
  stepDescription: string;
  marksAwarded: number;
  keywords?: string[];
}

export interface SampleDatasetQuestionItem {
  itemKey: string;
  subjectReferenceId: string;
  classGradeName: string;
  curriculumVersionId: string;
  examType: string;
  academicSession: string;
  topicReferenceId: string;
  topicTitle: string;
  subtopic?: string;
  learningObjectives: string[];
  questionType: QuestionType;
  stem: string;
  options: SampleDatasetQuestionOption[] | null;
  correctAnswer: string;
  explanation: string;
  markingRubric: SampleDatasetRubricStep[] | null;
  marks: number;
  difficulty: QuestionDifficulty;
  cognitiveDemand: string;
  recommendedDurationMinutes: number;
  sourceCategory: ProvenanceCategory;
  sourceReference: string;
  copyrightStatus: CopyrightStatus;
  verificationRecord: DatasetVerificationRecord;
}

export interface SampleExamDatasetPackage {
  datasetId: string;
  datasetName: string;
  datasetVersion: string;
  publishedAt: string;
  curriculumAuthority: string;
  curriculumVersionDefault: string;
  provenanceSummary: string;
  copyrightNotice: string;
  editorialSignOff: {
    reviewedBy: string;
    reviewerRole: string;
    verifiedAt: string;
    rightsClearanceStatus: CopyrightStatus;
    verificationNotes: string;
  };
  revisionHistory: Array<{
    version: string;
    date: string;
    author: string;
    summary: string;
  }>;
  items: SampleDatasetQuestionItem[];
}

export interface DatasetValidationResult {
  valid: boolean;
  datasetSha256: string;
  itemCount: number;
  errors: Array<{ itemKey: string | null; code: string; message: string }>;
}

export interface DatasetCatalogSummary {
  datasetId: string;
  datasetName: string;
  datasetVersion: string;
  publishedAt: string;
  curriculumAuthority: string;
  provenanceSummary: string;
  copyrightNotice: string;
  itemCount: number;
  subjects: string[];
  classGrades: string[];
  questionTypes: QuestionType[];
  datasetSha256: string;
}

const VALID_QUESTION_TYPES = new Set<string>([
  'objective',
  'true_false',
  'fill_in_the_gap',
  'short_answer',
  'structured',
  'theory',
  'essay',
  'calculation',
  'practical',
  'diagram',
  'application'
]);
const VALID_DIFFICULTIES = new Set<string>(['Easy', 'Medium', 'Hard']);
const VALID_PROVENANCE_CATEGORIES = new Set<string>([
  'officially_sourced_past_exam',
  'licensed_exam_material',
  'school_authorized_sample',
  'teacher_authored',
  'editorially_curated_sample',
  'ai_generated'
]);
const VALID_COPYRIGHT_STATUSES = new Set<string>([
  'cleared_original_editorial',
  'school_owned',
  'licensed_authorized',
  'public_official_specimen',
  'rights_review_required',
  'restricted'
]);

const OFFICIAL_EXAM_CLAIM_RE = /\b(official|authentic|actual)\s+(waec|neco|jamb|bece|nabteb)\s+(?:\d{4}\s+)?(past\s+)?(question|paper|exam)\b/i;

export function mapProvenanceCategoryToSourceType(
  category: ProvenanceCategory,
  verified: boolean,
  copyrightStatus: CopyrightStatus
): QuestionSourceType {
  if (copyrightStatus === 'rights_review_required' || copyrightStatus === 'restricted') {
    return 'imported_unverified';
  }
  if (category === 'officially_sourced_past_exam') {
    return verified ? 'verified_past_question' : 'imported_unverified';
  }
  if (category === 'licensed_exam_material' || category === 'editorially_curated_sample' || category === 'school_authorized_sample') {
    return 'official_sample';
  }
  if (category === 'teacher_authored') {
    return 'teacher_authored';
  }
  return 'ai_practice';
}

export function normalizeCanonicalStem(stem: string): string {
  return String(stem || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeCanonicalStemSha256(stem: string): string {
  return crypto.createHash('sha256').update(normalizeCanonicalStem(stem)).digest('hex');
}

export function validateSampleDatasetPackage(pkg: SampleExamDatasetPackage): DatasetValidationResult {
  const errors: Array<{ itemKey: string | null; code: string; message: string }> = [];
  const rawPayload = JSON.stringify(pkg);
  const datasetSha256 = crypto.createHash('sha256').update(rawPayload).digest('hex');

  if (!pkg || typeof pkg !== 'object') {
    return {
      valid: false,
      datasetSha256,
      itemCount: 0,
      errors: [{ itemKey: null, code: 'INVALID_DATASET', message: 'Dataset package must be a JSON object.' }]
    };
  }
  if (!pkg.datasetId || !pkg.datasetVersion || !pkg.datasetName) {
    errors.push({ itemKey: null, code: 'MISSING_DATASET_METADATA', message: 'datasetId, datasetName, and datasetVersion are required.' });
  }
  if (!Array.isArray(pkg.items) || pkg.items.length === 0) {
    errors.push({ itemKey: null, code: 'EMPTY_DATASET', message: 'Dataset must contain at least one curated item.' });
    return { valid: false, datasetSha256, itemCount: 0, errors };
  }

  const seenKeys = new Set<string>();
  const seenStems = new Set<string>();

  for (const item of pkg.items) {
    const key = String(item?.itemKey || '').trim();
    if (!key) {
      errors.push({ itemKey: null, code: 'MISSING_ITEM_KEY', message: 'Every dataset item requires a unique itemKey.' });
      continue;
    }
    if (seenKeys.has(key)) {
      errors.push({ itemKey: key, code: 'DUPLICATE_ITEM_KEY', message: `Duplicate itemKey "${key}" in dataset.` });
    }
    seenKeys.add(key);

    if (!item.subjectReferenceId?.trim() || !item.classGradeName?.trim() || !item.curriculumVersionId?.trim() || !item.topicReferenceId?.trim()) {
      errors.push({
        itemKey: key,
        code: 'MISSING_CURRICULUM_ALIGNMENT',
        message: 'subjectReferenceId, classGradeName, curriculumVersionId, and topicReferenceId are required.'
      });
    }

    if (!VALID_QUESTION_TYPES.has(item.questionType)) {
      errors.push({ itemKey: key, code: 'INVALID_QUESTION_TYPE', message: `Unsupported questionType "${item.questionType}".` });
    }
    if (!VALID_DIFFICULTIES.has(item.difficulty)) {
      errors.push({ itemKey: key, code: 'INVALID_DIFFICULTY', message: `Unsupported difficulty "${item.difficulty}".` });
    }
    if (!VALID_PROVENANCE_CATEGORIES.has(item.sourceCategory)) {
      errors.push({ itemKey: key, code: 'INVALID_PROVENANCE_CATEGORY', message: `Invalid sourceCategory "${item.sourceCategory}".` });
    }
    if (!VALID_COPYRIGHT_STATUSES.has(item.copyrightStatus)) {
      errors.push({ itemKey: key, code: 'INVALID_COPYRIGHT_STATUS', message: `Invalid copyrightStatus "${item.copyrightStatus}".` });
    }

    const stem = String(item.stem || '').trim();
    if (stem.length < 10) {
      errors.push({ itemKey: key, code: 'INVALID_STEM', message: 'Question stem must be at least 10 characters.' });
    } else {
      const stemHash = computeCanonicalStemSha256(stem);
      if (seenStems.has(stemHash)) {
        errors.push({ itemKey: key, code: 'DUPLICATE_STEM', message: `Duplicate question stem detected for "${key}".` });
      }
      seenStems.add(stemHash);
    }

    if (!Number.isInteger(item.marks) || item.marks <= 0) {
      errors.push({ itemKey: key, code: 'INVALID_MARKS', message: 'marks must be a positive integer.' });
    }
    if (!Number.isInteger(item.recommendedDurationMinutes) || item.recommendedDurationMinutes <= 0) {
      errors.push({ itemKey: key, code: 'INVALID_DURATION', message: 'recommendedDurationMinutes must be a positive integer.' });
    }

    // Provenance honesty check: never misrepresent illustrative/curated items as official external past exams
    if (
      item.sourceCategory !== 'officially_sourced_past_exam' &&
      (OFFICIAL_EXAM_CLAIM_RE.test(stem) || OFFICIAL_EXAM_CLAIM_RE.test(String(item.sourceReference || '')))
    ) {
      errors.push({
        itemKey: key,
        code: 'MISREPRESENTED_PROVENANCE',
        message: 'Curated or teacher-authored item must not claim to be an official external past examination paper.'
      });
    }

    // Verification record checks
    const vr = item.verificationRecord;
    if (!vr || typeof vr !== 'object') {
      errors.push({ itemKey: key, code: 'MISSING_VERIFICATION_RECORD', message: 'verificationRecord is required.' });
    } else if (vr.verified) {
      if (!vr.verifiedBy?.trim() || !vr.verifiedAt?.trim() || !vr.sourceEvidence?.trim()) {
        errors.push({
          itemKey: key,
          code: 'INCOMPLETE_VERIFICATION_RECORD',
          message: 'Verified items must specify verifiedBy, verifiedAt, and sourceEvidence.'
        });
      }
      if (item.copyrightStatus === 'rights_review_required' || item.copyrightStatus === 'restricted') {
        errors.push({
          itemKey: key,
          code: 'UNVERIFIABLE_RIGHTS_STATUS',
          message: 'Items requiring rights review or restricted copyright cannot be marked verified.'
        });
      }
    }

    if (item.questionType === 'objective') {
      if (!Array.isArray(item.options) || item.options.length < 2) {
        errors.push({ itemKey: key, code: 'INVALID_OPTIONS', message: 'Objective questions must include at least 2 options.' });
      } else {
        const optionKeys = new Set<string>();
        const optionTexts = new Set<string>();
        for (const opt of item.options) {
          const optKey = String(opt?.key || '').trim().toUpperCase();
          const optText = String(opt?.text || '').trim();
          if (!optKey || !optText) {
            errors.push({ itemKey: key, code: 'INVALID_OPTION_ENTRY', message: 'Every option requires non-empty key and text.' });
          } else {
            if (optionKeys.has(optKey)) {
              errors.push({ itemKey: key, code: 'DUPLICATE_OPTION_KEY', message: `Duplicate option key "${optKey}".` });
            }
            if (optionTexts.has(optText.toLowerCase())) {
              errors.push({ itemKey: key, code: 'DUPLICATE_OPTION_TEXT', message: `Duplicate option text "${optText}".` });
            }
            optionKeys.add(optKey);
            optionTexts.add(optText.toLowerCase());
          }
        }
        const normalizedCorrect = String(item.correctAnswer || '').trim().toUpperCase();
        if (!optionKeys.has(normalizedCorrect)) {
          errors.push({
            itemKey: key,
            code: 'INVALID_ANSWER_KEY',
            message: `Objective correctAnswer "${item.correctAnswer}" does not match any option key.`
          });
        }
      }
    } else {
      if (!String(item.correctAnswer || '').trim()) {
        errors.push({ itemKey: key, code: 'MISSING_EXPECTED_ANSWER', message: 'Non-objective questions require expected/model correctAnswer.' });
      }
      if (!Array.isArray(item.markingRubric) || item.markingRubric.length === 0) {
        errors.push({ itemKey: key, code: 'MISSING_MARKING_RUBRIC', message: 'Theory, practical, and calculation questions require markingRubric steps.' });
      } else {
        const sum = item.markingRubric.reduce((acc, s) => acc + Number(s.marksAwarded || 0), 0);
        if (sum !== item.marks) {
          errors.push({
            itemKey: key,
            code: 'RUBRIC_MARK_MISMATCH',
            message: `Marking rubric total (${sum}) does not equal question marks (${item.marks}).`
          });
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    datasetSha256,
    itemCount: pkg.items.length,
    errors
  };
}

let cachedDefaultDataset: SampleExamDatasetPackage | null = null;

export function loadCuratedSampleExamDataset(customPath?: string): SampleExamDatasetPackage {
  if (!customPath && cachedDefaultDataset) {
    return JSON.parse(JSON.stringify(cachedDefaultDataset)) as SampleExamDatasetPackage;
  }
  const datasetPath = customPath || path.resolve(process.cwd(), 'data/seed-datasets/sample-examination-papers.v1.json');
  const raw = fs.readFileSync(datasetPath, 'utf8');
  const parsed = JSON.parse(raw) as SampleExamDatasetPackage;
  const validation = validateSampleDatasetPackage(parsed);
  if (!validation.valid) {
    throw new Error(
      `Curated sample examination dataset failed schema validation: ${validation.errors
        .slice(0, 5)
        .map(e => `${e.itemKey || 'package'}:${e.code}:${e.message}`)
        .join('; ')}`
    );
  }
  if (!customPath) {
    cachedDefaultDataset = parsed;
  }
  return JSON.parse(JSON.stringify(parsed)) as SampleExamDatasetPackage;
}

export function listCuratedSampleDatasets(): DatasetCatalogSummary[] {
  const pkg = loadCuratedSampleExamDataset();
  const validation = validateSampleDatasetPackage(pkg);
  return [
    {
      datasetId: pkg.datasetId,
      datasetName: pkg.datasetName,
      datasetVersion: pkg.datasetVersion,
      publishedAt: pkg.publishedAt,
      curriculumAuthority: pkg.curriculumAuthority,
      provenanceSummary: pkg.provenanceSummary,
      copyrightNotice: pkg.copyrightNotice,
      itemCount: pkg.items.length,
      subjects: Array.from(new Set(pkg.items.map(i => i.subjectReferenceId))).sort(),
      classGrades: Array.from(new Set(pkg.items.map(i => i.classGradeName))),
      questionTypes: Array.from(new Set(pkg.items.map(i => i.questionType))),
      datasetSha256: validation.datasetSha256
    }
  ];
}

export function getCuratedSampleDatasetById(datasetId: string): SampleExamDatasetPackage | null {
  const pkg = loadCuratedSampleExamDataset();
  return pkg.datasetId === datasetId ? pkg : null;
}
