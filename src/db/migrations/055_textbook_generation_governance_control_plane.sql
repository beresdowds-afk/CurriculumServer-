-- 055_textbook_generation_governance_control_plane.sql
-- Migration 055: Centralized Gemini Textbook Generation Governance & Control Plane
-- Non-destructively extends central_textbooks.* and production.central_textbooks*
-- while preserving existing NERDC central curriculum database and production data.

CREATE SCHEMA IF NOT EXISTS central_textbooks;

-- =========================================================================
-- 1. CENTRALIZED TEXTBOOK GENERATION POLICIES (Global / Class / Subject-Class)
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_textbooks.textbook_generation_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_level TEXT NOT NULL
    CHECK (scope_level IN ('global', 'class_level', 'subject_class')),
  education_level_id TEXT REFERENCES production.curriculum_education_levels(id) ON DELETE RESTRICT,
  class_grade_id TEXT REFERENCES production.curriculum_class_grades(id) ON DELETE RESTRICT,
  subject_id TEXT REFERENCES production.curriculum_subjects(id) ON DELETE RESTRICT,
  curriculum_version_id TEXT REFERENCES production.curriculum_versions(id) ON DELETE RESTRICT,
  academic_session TEXT NOT NULL DEFAULT '',
  policy_code TEXT NOT NULL UNIQUE CHECK (length(trim(policy_code)) BETWEEN 3 AND 120),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 240),
  enabled BOOLEAN NOT NULL DEFAULT true,
  active_version_id UUID,
  current_version_number INTEGER NOT NULL DEFAULT 0 CHECK (current_version_number >= 0),
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT textbook_policy_scope_integrity_chk CHECK (
    (scope_level = 'global' AND education_level_id IS NULL AND class_grade_id IS NULL AND subject_id IS NULL)
    OR (scope_level = 'class_level' AND education_level_id IS NOT NULL AND class_grade_id IS NOT NULL AND subject_id IS NULL)
    OR (scope_level = 'subject_class' AND education_level_id IS NOT NULL AND class_grade_id IS NOT NULL AND subject_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS central_textbooks_policy_scope_uq
  ON central_textbooks.textbook_generation_policies (
    scope_level,
    COALESCE(education_level_id, ''),
    COALESCE(class_grade_id, ''),
    COALESCE(subject_id, ''),
    COALESCE(curriculum_version_id, ''),
    academic_session
  );

CREATE INDEX IF NOT EXISTS central_textbooks_policy_lookup_idx
  ON central_textbooks.textbook_generation_policies (scope_level, class_grade_id, subject_id, enabled);

-- =========================================================================
-- 2. IMMUTABLE POLICY VERSIONS & ACTIVATION / ROLLBACK HISTORY
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_textbooks.textbook_policy_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id UUID NOT NULL REFERENCES central_textbooks.textbook_generation_policies(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  previous_version_id UUID REFERENCES central_textbooks.textbook_policy_versions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'superseded', 'deactivated')),
  rules JSONB NOT NULL CHECK (jsonb_typeof(rules) = 'object'),
  changed_fields JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(changed_fields) = 'array'),
  change_reason TEXT NOT NULL CHECK (length(trim(change_reason)) >= 3),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (policy_id, version_number)
);

CREATE INDEX IF NOT EXISTS central_textbooks_policy_versions_idx
  ON central_textbooks.textbook_policy_versions (policy_id, version_number DESC);

-- Prevent mutation or deletion of historical policy version payload/reason/author.
-- Only status transitions (draft -> active -> superseded/deactivated) are permitted.
CREATE OR REPLACE FUNCTION central_textbooks.prevent_textbook_policy_version_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Textbook generation policy versions are immutable and cannot be deleted.';
  END IF;
  IF OLD.policy_id <> NEW.policy_id
     OR OLD.version_number <> NEW.version_number
     OR OLD.previous_version_id IS DISTINCT FROM NEW.previous_version_id
     OR OLD.rules IS DISTINCT FROM NEW.rules
     OR OLD.changed_fields IS DISTINCT FROM NEW.changed_fields
     OR OLD.change_reason <> NEW.change_reason
     OR OLD.created_by <> NEW.created_by
     OR OLD.created_at <> NEW.created_at THEN
    RAISE EXCEPTION 'Historical textbook generation policy version content is immutable; create a new version instead.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_textbook_policy_version_mutation
  ON central_textbooks.textbook_policy_versions;
CREATE TRIGGER trg_prevent_textbook_policy_version_mutation
  BEFORE UPDATE OR DELETE ON central_textbooks.textbook_policy_versions
  FOR EACH ROW
  EXECUTE FUNCTION central_textbooks.prevent_textbook_policy_version_mutation();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_textbooks_policies_active_version_fk'
  ) THEN
    ALTER TABLE central_textbooks.textbook_generation_policies
      ADD CONSTRAINT central_textbooks_policies_active_version_fk
      FOREIGN KEY (active_version_id)
      REFERENCES central_textbooks.textbook_policy_versions(id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS central_textbooks.textbook_policy_activation_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id UUID NOT NULL REFERENCES central_textbooks.textbook_generation_policies(id) ON DELETE RESTRICT,
  previous_version_id UUID REFERENCES central_textbooks.textbook_policy_versions(id) ON DELETE RESTRICT,
  new_version_id UUID REFERENCES central_textbooks.textbook_policy_versions(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('activated', 'deactivated', 'rolled_back', 'enabled', 'disabled')),
  reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_textbooks_policy_activation_idx
  ON central_textbooks.textbook_policy_activation_history (policy_id, recorded_at DESC);

-- =========================================================================
-- 3. RESOLVED GENERATION CONTEXTS (Bound to Every Generation Job)
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_textbooks.textbook_resolved_generation_contexts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  generation_job_id UUID REFERENCES production.central_textbook_generation_jobs(id) ON DELETE SET NULL,
  textbook_id TEXT REFERENCES production.central_textbooks(id) ON DELETE SET NULL,
  education_level_id TEXT NOT NULL,
  class_grade_id TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  curriculum_version_id TEXT NOT NULL,
  academic_session TEXT NOT NULL DEFAULT '',
  global_policy_version_id UUID NOT NULL REFERENCES central_textbooks.textbook_policy_versions(id) ON DELETE RESTRICT,
  class_policy_version_id UUID REFERENCES central_textbooks.textbook_policy_versions(id) ON DELETE RESTRICT,
  subject_class_policy_version_id UUID REFERENCES central_textbooks.textbook_policy_versions(id) ON DELETE RESTRICT,
  resolved_policy JSONB NOT NULL CHECK (jsonb_typeof(resolved_policy) = 'object'),
  compiled_system_instruction TEXT NOT NULL,
  curriculum_snapshot_checksum CHAR(64) NOT NULL,
  resolution_checksum CHAR(64) NOT NULL,
  is_test_generation BOOLEAN NOT NULL DEFAULT false,
  initiated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_textbooks_resolved_ctx_lookup_idx
  ON central_textbooks.textbook_resolved_generation_contexts (subject_id, class_grade_id, created_at DESC);

-- =========================================================================
-- 4. EXTEND CENTRAL TEXTBOOKS, JOBS, ILLUSTRATIONS & VALIDATION REPORTS
-- =========================================================================

ALTER TABLE production.central_textbooks
  ADD COLUMN IF NOT EXISTS is_test_generation BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS policy_version_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS curriculum_change_review_required BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS latest_qa_decision TEXT,
  ADD COLUMN IF NOT EXISTS latest_qa_score NUMERIC(5,2);

ALTER TABLE production.central_textbook_generation_jobs
  ADD COLUMN IF NOT EXISTS is_test_generation BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS resolved_context_id UUID REFERENCES central_textbooks.textbook_resolved_generation_contexts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS policy_version_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS token_usage JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE central_textbooks.textbook_illustrations
  ADD COLUMN IF NOT EXISTS topic_id TEXT,
  ADD COLUMN IF NOT EXISTS learning_objective_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS illustration_title TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS illustration_type TEXT NOT NULL DEFAULT 'diagram',
  ADD COLUMN IF NOT EXISTS visual_generation_spec JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS required_components JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS verbal_explanation TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS values_units_symbols JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS accessibility_description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS validation_status TEXT NOT NULL DEFAULT 'pending_validation',
  ADD COLUMN IF NOT EXISTS visual_verification_report JSONB,
  ADD COLUMN IF NOT EXISTS image_model TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_textbooks_illustrations_validation_status_chk'
  ) THEN
    ALTER TABLE central_textbooks.textbook_illustrations
      ADD CONSTRAINT central_textbooks_illustrations_validation_status_chk
      CHECK (validation_status IN ('pending_validation', 'verified', 'contradiction_detected', 'rejected'));
  END IF;
END $$;

ALTER TABLE central_textbooks.textbook_validation_reports
  ADD COLUMN IF NOT EXISTS resolved_context_id UUID REFERENCES central_textbooks.textbook_resolved_generation_contexts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS qa_decision TEXT NOT NULL DEFAULT 'reject',
  ADD COLUMN IF NOT EXISTS weighted_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS dimension_scores JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS critical_failures JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS curriculum_coverage JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS requires_human_approval BOOLEAN NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_textbooks_validation_qa_decision_chk'
  ) THEN
    ALTER TABLE central_textbooks.textbook_validation_reports
      ADD CONSTRAINT central_textbooks_validation_qa_decision_chk
      CHECK (qa_decision IN ('reject', 'correction_required', 'eligible_for_academic_review', 'eligible_for_review_and_approval'));
  END IF;
END $$;

-- Database-level publication safety trigger:
-- 1. Test-generation textbooks can NEVER be published.
-- 2. Published AI-generated textbooks must have editorial_approval_status = 'approved' and validation_passed = true.
CREATE OR REPLACE FUNCTION central_textbooks.enforce_textbook_publication_governance()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.publication_status = 'published' THEN
    IF COALESCE(NEW.is_test_generation, false) = true THEN
      RAISE EXCEPTION 'Controlled test-generation textbooks cannot be published.';
    END IF;
    IF NEW.editorial_approval_status <> 'approved' OR NEW.approved_by IS NULL OR NEW.approved_at IS NULL THEN
      RAISE EXCEPTION 'Textbook cannot be published without authorized human academic approval.';
    END IF;
    IF NEW.provenance_kind = 'ai_generated' AND COALESCE(NEW.validation_passed, false) = false THEN
      RAISE EXCEPTION 'AI-generated textbook cannot be published without passing independent quality assurance validation.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_textbook_publication_governance
  ON production.central_textbooks;
CREATE TRIGGER trg_enforce_textbook_publication_governance
  BEFORE INSERT OR UPDATE ON production.central_textbooks
  FOR EACH ROW
  EXECUTE FUNCTION central_textbooks.enforce_textbook_publication_governance();

-- =========================================================================
-- 5. TEXTBOOK GOVERNANCE AUDIT LOGS (Append-Only)
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_textbooks.textbook_governance_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  correlation_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_textbooks_gov_audit_idx
  ON central_textbooks.textbook_governance_audit_logs (recorded_at DESC, entity_type);

-- =========================================================================
-- 6. FORCED ROW-LEVEL SECURITY (Super Admin Control Plane Exclusively)
-- =========================================================================

DO $$
DECLARE
  tbl TEXT;
  gov_tables TEXT[] := ARRAY[
    'central_textbooks.textbook_generation_policies',
    'central_textbooks.textbook_policy_versions',
    'central_textbooks.textbook_policy_activation_history',
    'central_textbooks.textbook_resolved_generation_contexts',
    'central_textbooks.textbook_governance_audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY gov_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS textbook_governance_control_plane_all ON %s', tbl);
    EXECUTE format('CREATE POLICY textbook_governance_control_plane_all ON %s
      FOR ALL
      USING (production.is_verified_control_plane_context())
      WITH CHECK (production.is_verified_control_plane_context())', tbl);
  END LOOP;
END $$;

-- =========================================================================
-- 7. IDEMPOTENT MANDATORY GLOBAL POLICY BOOTSTRAP
--    (Never overwrites Super Admin edits on routine re-runs)
-- =========================================================================

DO $$
DECLARE
  v_policy_id UUID;
  v_version_id UUID;
BEGIN
  SELECT id INTO v_policy_id
  FROM central_textbooks.textbook_generation_policies
  WHERE policy_code = 'POLICY-GLOBAL-CORE';

  IF v_policy_id IS NULL THEN
    INSERT INTO central_textbooks.textbook_generation_policies (
      scope_level,
      policy_code,
      title,
      enabled,
      current_version_number,
      created_by,
      updated_by
    ) VALUES (
      'global',
      'POLICY-GLOBAL-CORE',
      'Mandatory Global NERDC Textbook Governance Policy',
      true,
      1,
      'system_migration_055',
      'system_migration_055'
    )
    RETURNING id INTO v_policy_id;

    INSERT INTO central_textbooks.textbook_policy_versions (
      policy_id,
      version_number,
      status,
      rules,
      changed_fields,
      change_reason,
      created_by
    ) VALUES (
      v_policy_id,
      1,
      'active',
      '{
        "academicDepth": "intermediate",
        "contentComplexity": "guided_conceptual",
        "educationalContextGuidance": "Ground every textbook strictly in retrieved NERDC curriculum standards with authentic Nigerian environments, currency (Naira), institutions, and internationally accurate academic principles.",
        "chapterStructureGuidance": "Organize chapters sequentially across retrieved NERDC strands, topics, and subtopics with clear continuity and zero invented objectives.",
        "verbalRules": {
          "vocabularyLevel": "class_appropriate_progressive",
          "maxAverageSentenceWords": 20,
          "readingAgeRange": "Assigned class developmental band",
          "progressiveTechnicalTerminology": true,
          "requireClearDefinitions": true,
          "requireNigerianContextualExamples": true,
          "avoidExcessiveAbstraction": true,
          "expectedPriorKnowledge": "Activate prerequisite class knowledge before introducing new concepts",
          "toneAndRegister": "Clear, encouraging, authoritative academic textbook voice"
        },
        "pedagogicalRules": {
          "requiredLearningSequence": [
            "Introduction",
            "Activation of prior knowledge",
            "Introduction of new concepts",
            "Detailed explanations",
            "Demonstrations",
            "Worked examples",
            "Guided activities",
            "Independent exercises",
            "Practical applications",
            "Revision and assessment"
          ],
          "requiredSectionsPerChapter": [
            "Introduction and Prior Knowledge",
            "Core Concept Explanations and Definitions",
            "Worked Examples and Demonstrations",
            "Practical Activities and Guided Practice",
            "Chapter Summary and Revision Assessment"
          ],
          "minWorkedExamplesPerSection": 2,
          "requireStepByStepSolutions": true,
          "minPracticalActivitiesPerChapter": 1,
          "requireChapterSummary": true,
          "requireKeyVocabularyGlossary": true,
          "requireCommonMisconceptions": true
        },
        "illustrationRules": {
          "enabled": true,
          "requiredVisualTypes": ["labelled_diagram", "worked_visual_example"],
          "minIllustrationsPerChapter": 1,
          "maxIllustrationsPerChapter": 6,
          "requireLabelledDiagrams": true,
          "requireCaptionAndVerbalExplanation": true,
          "requireValuesUnitsSymbolsAgreement": true,
          "requireAccessibilityDescription": true,
          "requireMultimodalVerification": true,
          "styleGuidelines": "Clean, high-contrast educational textbook diagram with legible callout labels matching lesson prose."
        },
        "assessmentRules": {
          "requiredQuestionTypes": ["short_answer", "structured", "calculation"],
          "minQuestionsPerChapter": 4,
          "requireAnswerKeys": true,
          "requireMarkingGuides": true,
          "requireObjectiveTraceability": true,
          "assessmentComplexity": "Aligned with retrieved NERDC performance objectives"
        },
        "completenessRules": {
          "minSectionsPerChapter": 2,
          "minWordsPerSection": 120,
          "requireFullCurriculumObjectiveCoverage": true,
          "minObjectiveCoveragePercent": 100,
          "requireAuthoritativeCitations": true
        },
        "qaWeights": {
          "nerdcCurriculumAlignment": 25,
          "academicAccuracy": 20,
          "classLevelAppropriateness": 15,
          "contentCompleteness": 15,
          "graphicalVerbalConsistency": 10,
          "pedagogicalQuality": 10,
          "assessmentAlignment": 5
        },
        "qaThresholds": {
          "rejectBelow": 80,
          "correctionBelow": 90,
          "reviewEligibleMin": 90,
          "approvalRecommendedMin": 95
        },
        "globalSafeguards": {
          "enforceAcademicAccuracy": true,
          "enforceCurriculumGrounding": true,
          "enforceVisualVerbalConsistency": true,
          "forbidFabricatedCurriculum": true,
          "mandatoryIndependentValidation": true,
          "humanAcademicApprovalRequired": true,
          "forbidOfficialNerdcApprovalClaim": true,
          "minimumApprovalScoreFloor": 90,
          "minimumCorrectionScoreFloor": 80
        }
      }'::jsonb,
      '["initial_bootstrap"]'::jsonb,
      'Initial mandatory global textbook governance policy installed by migration 055.',
      'system_migration_055'
    )
    RETURNING id INTO v_version_id;

    UPDATE central_textbooks.textbook_generation_policies
    SET active_version_id = v_version_id
    WHERE id = v_policy_id;

    INSERT INTO central_textbooks.textbook_policy_activation_history (
      policy_id,
      previous_version_id,
      new_version_id,
      event_type,
      reason,
      actor
    ) VALUES (
      v_policy_id,
      NULL,
      v_version_id,
      'activated',
      'Mandatory global governance baseline activated by migration 055.',
      'system_migration_055'
    );
  END IF;
END $$;
