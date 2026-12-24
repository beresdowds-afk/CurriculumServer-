import crypto from 'node:crypto';
import {
  ALL_NIGERIAN_CLASS_LEVELS,
  educationLevelForClass,
  normalizeClassGrade,
  type AcquiredSourceDocumentRecord,
  type CanonicalNigerianClassGrade,
  type ClassCoverageMatrixReport,
  type ClassCoverageStatus,
  type CurriculumChangeClassification,
  type CurriculumChangeRecord,
  type CurriculumSourceRegistryRecord,
  type ExtractedCurriculumArtifact,
  type ExtractedSubjectNode,
  type ExtractedTopicNode,
  type NigerianEducationLevelCode,
} from './curriculumAcquisitionTypes';

export interface BaselineTopicSnapshot {
  topicId: string;
  themeTitle: string;
  classGradeName: CanonicalNigerianClassGrade;
  title: string;
  objectives: string[];
  competencies: string[];
  assessmentGuidance: string[];
}

export interface BaselineSubjectSnapshot {
  subjectId: string;
  subjectCode: string;
  subjectName: string;
  educationLevelCode: Exclude<NigerianEducationLevelCode, 'all'>;
  classGrades: CanonicalNigerianClassGrade[];
  themes: string[];
  topics: BaselineTopicSnapshot[];
}

export interface CurriculumBaselineSnapshot {
  versionId: string | null;
  educationLevelsPresent: Array<Exclude<NigerianEducationLevelCode, 'all'>>;
  classesPresent: CanonicalNigerianClassGrade[];
  subjects: BaselineSubjectSnapshot[];
}

function normKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function deterministicChangeId(parts: string[]): string {
  const hash = crypto
    .createHash('sha256')
    .update(parts.join('||'))
    .digest('hex')
    .slice(0, 20);
  return `chg-${hash}`;
}

function sortedStringSet(values: string[]): string[] {
  return Array.from(new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))).sort();
}

function arraysDiffer(a: string[], b: string[]): boolean {
  const sa = sortedStringSet(a);
  const sb = sortedStringSet(b);
  if (sa.length !== sb.length) return true;
  for (let i = 0; i < sa.length; i++) {
    if (normKey(sa[i]) !== normKey(sb[i])) return true;
  }
  return false;
}

export interface CompareSnapshotsInput {
  acquisitionJobId: string | null;
  baseline: CurriculumBaselineSnapshot;
  proposedVersionId: string | null;
  extractedSubjects: ExtractedSubjectNode[];
  sourceDocument: AcquiredSourceDocumentRecord;
  /**
   * When comparing partial/single-subject extractions, set `isFullBaselineComparison: false`
   * so untouched baseline subjects are not falsely marked REMOVED_SUBJECT.
   */
  isFullBaselineComparison?: boolean;
  /**
   * Optional second extracted subject list from another official source in the same run
   * to detect conflicting official source versions.
   */
  peerExtractedSubjects?: Array<{
    sourceDocumentId: string;
    subject: ExtractedSubjectNode;
  }>;
}

/**
 * Deterministic structural diff engine comparing genuinely extracted NERDC curriculum
 * snapshots against the latest approved/published baseline version.
 *
 * All resulting change records enter `AWAITING_EDITORIAL_REVIEW` and link to exact
 * source document provenance + SHA-256 evidence checksum.
 */
export function compareCurriculumSnapshots(
  input: CompareSnapshotsInput,
): CurriculumChangeRecord[] {
  const nowIso = new Date().toISOString();
  const changes: CurriculumChangeRecord[] = [];
  const baselineLevels = new Set(input.baseline.educationLevelsPresent);
  const baselineClasses = new Set(input.baseline.classesPresent);

  const baselineByCode = new Map<string, BaselineSubjectSnapshot>();
  const baselineByNameAndLevel = new Map<string, BaselineSubjectSnapshot>();
  for (const subj of input.baseline.subjects) {
    baselineByCode.set(normKey(subj.subjectCode), subj);
    baselineByNameAndLevel.set(
      `${subj.educationLevelCode}::${normKey(subj.subjectName)}`,
      subj,
    );
  }

  const pushChange = (params: {
    educationLevelCode: NigerianEducationLevelCode;
    classGradeName: string;
    subjectId: string;
    subjectName: string;
    changeClassification: CurriculumChangeClassification;
    entityPath: string;
    previousContent: Record<string, unknown> | null;
    newContent: Record<string, unknown> | null;
    sourceLocation: string;
    validationStatus?: CurriculumChangeRecord['validationStatus'];
  }) => {
    const id = deterministicChangeId([
      input.baseline.versionId ?? 'none',
      input.proposedVersionId ?? 'proposed',
      input.sourceDocument.id,
      params.changeClassification,
      params.entityPath,
      params.classGradeName,
    ]);
    changes.push({
      id,
      acquisitionJobId: input.acquisitionJobId,
      previousVersionId: input.baseline.versionId,
      proposedVersionId: input.proposedVersionId,
      educationLevelCode: params.educationLevelCode,
      classGradeName: params.classGradeName,
      subjectId: params.subjectId,
      subjectName: params.subjectName,
      changeClassification: params.changeClassification,
      entityPath: params.entityPath,
      previousContent: params.previousContent,
      newContent: params.newContent,
      sourceDocumentId: input.sourceDocument.id,
      sourceLocation: params.sourceLocation,
      evidenceChecksum: input.sourceDocument.sha256Checksum,
      detectedAt: nowIso,
      validationStatus: params.validationStatus ?? 'VALIDATED',
      editorialReviewStatus: 'AWAITING_EDITORIAL_REVIEW',
      reviewedBy: null,
      reviewedAt: null,
      reviewNotes: null,
    });
  };

  // Track newly introduced education levels & classes
  const emittedLevels = new Set<string>();
  const emittedClasses = new Set<string>();
  const matchedBaselineSubjectIds = new Set<string>();

  for (const extracted of input.extractedSubjects) {
    const level: Exclude<NigerianEducationLevelCode, 'all'> =
      extracted.educationLevelCode === 'all'
        ? extracted.classGrades[0]
          ? educationLevelForClass(extracted.classGrades[0])
          : 'primary'
        : extracted.educationLevelCode;

    if (!baselineLevels.has(level) && !emittedLevels.has(level)) {
      emittedLevels.add(level);
      pushChange({
        educationLevelCode: level,
        classGradeName: extracted.classGrades[0] ?? level.toUpperCase(),
        subjectId: extracted.subjectCode,
        subjectName: extracted.subjectName,
        changeClassification: 'ADDED_EDUCATION_LEVEL',
        entityPath: `level:${level}`,
        previousContent: null,
        newContent: { educationLevelCode: level },
        sourceLocation: extracted.sourceLocation,
      });
    }

    for (const cls of extracted.classGrades) {
      if (!baselineClasses.has(cls) && !emittedClasses.has(cls)) {
        emittedClasses.add(cls);
        pushChange({
          educationLevelCode: educationLevelForClass(cls),
          classGradeName: cls,
          subjectId: extracted.subjectCode,
          subjectName: extracted.subjectName,
          changeClassification: 'ADDED_CLASS',
          entityPath: `class:${cls}`,
          previousContent: null,
          newContent: { classGradeName: cls, educationLevelCode: educationLevelForClass(cls) },
          sourceLocation: extracted.sourceLocation,
        });
      }
    }

    // Match baseline subject by exact level+name or by subjectCode (detecting rename!)
    const nameKey = `${level}::${normKey(extracted.subjectName)}`;
    const matchedByName = baselineByNameAndLevel.get(nameKey);
    const matchedByCode = baselineByCode.get(normKey(extracted.subjectCode));
    const baselineSubject = matchedByName ?? matchedByCode ?? null;

    if (!baselineSubject) {
      pushChange({
        educationLevelCode: level,
        classGradeName: extracted.classGrades[0] ?? 'ALL',
        subjectId: extracted.subjectCode,
        subjectName: extracted.subjectName,
        changeClassification: 'ADDED_SUBJECT',
        entityPath: `subject:${level}:${extracted.subjectCode}`,
        previousContent: null,
        newContent: {
          subjectCode: extracted.subjectCode,
          subjectName: extracted.subjectName,
          classGrades: extracted.classGrades,
          themeCount: extracted.themes.length,
        },
        sourceLocation: extracted.sourceLocation,
      });
      continue;
    }

    matchedBaselineSubjectIds.add(baselineSubject.subjectId);

    // Renamed subject detection
    if (normKey(baselineSubject.subjectName) !== normKey(extracted.subjectName)) {
      pushChange({
        educationLevelCode: level,
        classGradeName: extracted.classGrades[0] ?? baselineSubject.classGrades[0] ?? 'ALL',
        subjectId: baselineSubject.subjectId,
        subjectName: extracted.subjectName,
        changeClassification: 'RENAMED_SUBJECT',
        entityPath: `subject:${baselineSubject.subjectId}:name`,
        previousContent: { subjectName: baselineSubject.subjectName },
        newContent: { subjectName: extracted.subjectName },
        sourceLocation: extracted.sourceLocation,
      });
    }

    // Subject class-grade structure change
    if (
      extracted.classGrades.length > 0 &&
      arraysDiffer(baselineSubject.classGrades, extracted.classGrades)
    ) {
      pushChange({
        educationLevelCode: level,
        classGradeName: extracted.classGrades.join(', '),
        subjectId: baselineSubject.subjectId,
        subjectName: extracted.subjectName,
        changeClassification: 'CHANGED_SUBJECT_STRUCTURE',
        entityPath: `subject:${baselineSubject.subjectId}:classGrades`,
        previousContent: { classGrades: baselineSubject.classGrades },
        newContent: { classGrades: extracted.classGrades },
        sourceLocation: extracted.sourceLocation,
      });
    }

    // Theme additions / removals
    const baselineThemes = new Map(baselineSubject.themes.map((t) => [normKey(t), t]));
    const extractedThemes = new Map(extracted.themes.map((t) => [normKey(t.title), t]));

    for (const [tKey, theme] of extractedThemes.entries()) {
      if (!baselineThemes.has(tKey)) {
        pushChange({
          educationLevelCode: level,
          classGradeName: extracted.classGrades[0] ?? baselineSubject.classGrades[0] ?? 'ALL',
          subjectId: baselineSubject.subjectId,
          subjectName: extracted.subjectName,
          changeClassification: 'ADDED_THEME',
          entityPath: `subject:${baselineSubject.subjectId}:theme:${theme.title}`,
          previousContent: null,
          newContent: { themeTitle: theme.title, topicCount: theme.topics.length },
          sourceLocation: theme.sourceLocation,
        });
      }
    }

    if (extracted.themes.length > 0) {
      for (const [tKey, prevThemeTitle] of baselineThemes.entries()) {
        if (!extractedThemes.has(tKey)) {
          pushChange({
            educationLevelCode: level,
            classGradeName: baselineSubject.classGrades[0] ?? 'ALL',
            subjectId: baselineSubject.subjectId,
            subjectName: extracted.subjectName,
            changeClassification: 'REMOVED_THEME',
            entityPath: `subject:${baselineSubject.subjectId}:theme:${prevThemeTitle}`,
            previousContent: { themeTitle: prevThemeTitle },
            newContent: null,
            sourceLocation: extracted.sourceLocation,
          });
        }
      }
    }

    // Flatten topics by (classGrade, topicTitle)
    const extractedTopics: Array<{ themeTitle: string; topic: ExtractedTopicNode }> = [];
    for (const theme of extracted.themes) {
      for (const topic of theme.topics) {
        extractedTopics.push({ themeTitle: theme.title, topic });
      }
    }

    const baselineTopicMap = new Map<string, BaselineTopicSnapshot>();
    for (const bt of baselineSubject.topics) {
      baselineTopicMap.set(`${bt.classGradeName}::${normKey(bt.title)}`, bt);
    }

    const extractedTopicKeys = new Set<string>();
    const touchedClasses = new Set<CanonicalNigerianClassGrade>();

    for (const { themeTitle, topic } of extractedTopics) {
      const cls = topic.classGradeName ?? extracted.classGrades[0] ?? baselineSubject.classGrades[0];
      if (!cls) continue;
      touchedClasses.add(cls);
      const tKey = `${cls}::${normKey(topic.title)}`;
      extractedTopicKeys.add(tKey);

      const baseTopic = baselineTopicMap.get(tKey);
      if (!baseTopic) {
        pushChange({
          educationLevelCode: educationLevelForClass(cls),
          classGradeName: cls,
          subjectId: baselineSubject.subjectId,
          subjectName: extracted.subjectName,
          changeClassification: 'ADDED_TOPIC',
          entityPath: `subject:${baselineSubject.subjectId}:class:${cls}:topic:${topic.title}`,
          previousContent: null,
          newContent: {
            themeTitle,
            topicTitle: topic.title,
            objectives: topic.performanceObjectives,
            competencies: topic.competencies,
          },
          sourceLocation: topic.sourceLocation,
        });
        continue;
      }

      // Compare objectives (added / removed / modified)
      const prevObjs = sortedStringSet(baseTopic.objectives);
      const nextObjs = sortedStringSet(
        topic.performanceObjectives.length > 0
          ? topic.performanceObjectives
          : topic.learningObjectives,
      );

      if (nextObjs.length > 0 || prevObjs.length > 0) {
        const prevNorm = new Set(prevObjs.map(normKey));
        const nextNorm = new Set(nextObjs.map(normKey));
        const added = nextObjs.filter((o) => !prevNorm.has(normKey(o)));
        const removed = prevObjs.filter((o) => !nextNorm.has(normKey(o)));

        if (added.length > 0 && removed.length > 0) {
          pushChange({
            educationLevelCode: educationLevelForClass(cls),
            classGradeName: cls,
            subjectId: baselineSubject.subjectId,
            subjectName: extracted.subjectName,
            changeClassification: 'MODIFIED_OBJECTIVE',
            entityPath: `subject:${baselineSubject.subjectId}:class:${cls}:topic:${topic.title}:objectives`,
            previousContent: { objectives: prevObjs },
            newContent: { objectives: nextObjs },
            sourceLocation: topic.sourceLocation,
          });
        } else if (added.length > 0) {
          pushChange({
            educationLevelCode: educationLevelForClass(cls),
            classGradeName: cls,
            subjectId: baselineSubject.subjectId,
            subjectName: extracted.subjectName,
            changeClassification: 'ADDED_OBJECTIVE',
            entityPath: `subject:${baselineSubject.subjectId}:class:${cls}:topic:${topic.title}:objectives:added`,
            previousContent: { objectives: prevObjs },
            newContent: { addedObjectives: added },
            sourceLocation: topic.sourceLocation,
          });
        } else if (removed.length > 0) {
          pushChange({
            educationLevelCode: educationLevelForClass(cls),
            classGradeName: cls,
            subjectId: baselineSubject.subjectId,
            subjectName: extracted.subjectName,
            changeClassification: 'REMOVED_OBJECTIVE',
            entityPath: `subject:${baselineSubject.subjectId}:class:${cls}:topic:${topic.title}:objectives:removed`,
            previousContent: { removedObjectives: removed },
            newContent: { objectives: nextObjs },
            sourceLocation: topic.sourceLocation,
          });
        }
      }

      // Compare competencies
      if (
        (topic.competencies.length > 0 || baseTopic.competencies.length > 0) &&
        arraysDiffer(baseTopic.competencies, topic.competencies)
      ) {
        pushChange({
          educationLevelCode: educationLevelForClass(cls),
          classGradeName: cls,
          subjectId: baselineSubject.subjectId,
          subjectName: extracted.subjectName,
          changeClassification: 'CHANGED_COMPETENCY',
          entityPath: `subject:${baselineSubject.subjectId}:class:${cls}:topic:${topic.title}:competencies`,
          previousContent: { competencies: baseTopic.competencies },
          newContent: { competencies: topic.competencies },
          sourceLocation: topic.sourceLocation,
        });
      }

      // Compare assessment/evaluation guidance
      if (
        (topic.assessmentGuidance.length > 0 || baseTopic.assessmentGuidance.length > 0) &&
        arraysDiffer(baseTopic.assessmentGuidance, topic.assessmentGuidance)
      ) {
        pushChange({
          educationLevelCode: educationLevelForClass(cls),
          classGradeName: cls,
          subjectId: baselineSubject.subjectId,
          subjectName: extracted.subjectName,
          changeClassification: 'CHANGED_ASSESSMENT',
          entityPath: `subject:${baselineSubject.subjectId}:class:${cls}:topic:${topic.title}:assessment`,
          previousContent: { assessmentGuidance: baseTopic.assessmentGuidance },
          newContent: { assessmentGuidance: topic.assessmentGuidance },
          sourceLocation: topic.sourceLocation,
        });
      }

      // Compare theme assignment change on existing topic -> MODIFIED_TOPIC
      if (normKey(baseTopic.themeTitle) !== normKey(themeTitle)) {
        pushChange({
          educationLevelCode: educationLevelForClass(cls),
          classGradeName: cls,
          subjectId: baselineSubject.subjectId,
          subjectName: extracted.subjectName,
          changeClassification: 'MODIFIED_TOPIC',
          entityPath: `subject:${baselineSubject.subjectId}:class:${cls}:topic:${topic.title}:theme`,
          previousContent: { themeTitle: baseTopic.themeTitle },
          newContent: { themeTitle },
          sourceLocation: topic.sourceLocation,
        });
      }
    }

    // Detect removed topics within classes actually covered by this extracted subject
    for (const [bKey, baseTopic] of baselineTopicMap.entries()) {
      if (touchedClasses.has(baseTopic.classGradeName) && !extractedTopicKeys.has(bKey)) {
        pushChange({
          educationLevelCode: educationLevelForClass(baseTopic.classGradeName),
          classGradeName: baseTopic.classGradeName,
          subjectId: baselineSubject.subjectId,
          subjectName: extracted.subjectName,
          changeClassification: 'REMOVED_TOPIC',
          entityPath: `subject:${baselineSubject.subjectId}:class:${baseTopic.classGradeName}:topic:${baseTopic.title}`,
          previousContent: {
            themeTitle: baseTopic.themeTitle,
            topicTitle: baseTopic.title,
            objectives: baseTopic.objectives,
          },
          newContent: null,
          sourceLocation: extracted.sourceLocation,
        });
      }
    }

    // Detect conflicting official source versions when peer sources report different topic lists for same subject+class
    if (input.peerExtractedSubjects && input.peerExtractedSubjects.length > 0) {
      for (const peer of input.peerExtractedSubjects) {
        if (peer.sourceDocumentId === input.sourceDocument.id) continue;
        if (normKey(peer.subject.subjectName) !== normKey(extracted.subjectName)) continue;

        const ownTopicTitles = extractedTopics.map((x) => `${x.topic.classGradeName}:${x.topic.title}`);
        const peerTopicTitles = peer.subject.themes.flatMap((th) =>
          th.topics.map((tp) => `${tp.classGradeName}:${tp.title}`),
        );
        if (arraysDiffer(ownTopicTitles, peerTopicTitles)) {
          pushChange({
            educationLevelCode: level,
            classGradeName: extracted.classGrades[0] ?? 'ALL',
            subjectId: baselineSubject.subjectId,
            subjectName: extracted.subjectName,
            changeClassification: 'CONFLICTING_SOURCE_VERSION',
            entityPath: `conflict:subject:${baselineSubject.subjectId}:${peer.sourceDocumentId}`,
            previousContent: {
              peerSourceDocumentId: peer.sourceDocumentId,
              peerTopics: sortedStringSet(peerTopicTitles),
            },
            newContent: {
              sourceDocumentId: input.sourceDocument.id,
              topics: sortedStringSet(ownTopicTitles),
            },
            sourceLocation: extracted.sourceLocation,
            validationStatus: 'CONFLICT',
          });
        }
      }
    }
  }

  // Detect removed subjects ONLY during a full baseline comparison
  if (input.isFullBaselineComparison) {
    for (const baseSubj of input.baseline.subjects) {
      if (!matchedBaselineSubjectIds.has(baseSubj.subjectId)) {
        pushChange({
          educationLevelCode: baseSubj.educationLevelCode,
          classGradeName: baseSubj.classGrades[0] ?? 'ALL',
          subjectId: baseSubj.subjectId,
          subjectName: baseSubj.subjectName,
          changeClassification: 'REMOVED_SUBJECT',
          entityPath: `subject:${baseSubj.subjectId}`,
          previousContent: {
            subjectCode: baseSubj.subjectCode,
            subjectName: baseSubj.subjectName,
            classGrades: baseSubj.classGrades,
          },
          newContent: null,
          sourceLocation: input.sourceDocument.finalResolvedUrl,
        });
      }
    }
  }

  return changes;
}

/**
 * Computes an honest per-class coverage matrix across all 12 Nigerian school classes
 * (Primary 1–6, JSS 1–3, SSS 1–3).
 *
 * Never reports `isCompleteAcrossAll12Classes = true` when any class lacks published verified content.
 */
export function buildClassCoverageMatrix(input: {
  sources: CurriculumSourceRegistryRecord[];
  documents: AcquiredSourceDocumentRecord[];
  artifacts: ExtractedCurriculumArtifact[];
  publishedStatsByClass?: Record<
    string,
    { subjectCount: number; topicCount: number }
  >;
}): ClassCoverageMatrixReport {
  const generatedAt = new Date().toISOString();
  const perClass: ClassCoverageStatus[] = [];
  const summaryWarnings: string[] = [];

  for (const classGradeName of ALL_NIGERIAN_CLASS_LEVELS) {
    const level = educationLevelForClass(classGradeName);

    const matchingSources = input.sources.filter(
      (s) =>
        s.isActive &&
        (s.classGradeName === classGradeName ||
          s.educationLevelCode === level ||
          s.educationLevelCode === 'all'),
    );

    const matchingDocs = input.documents.filter(
      (d) =>
        d.processingStatus !== 'FAILED' &&
        (d.classGradeName === classGradeName ||
          d.educationLevelCode === level ||
          d.educationLevelCode === 'all'),
    );

    let extractedSubjectCount = 0;
    let validatedTopicCount = 0;
    let discoveredInArtifacts = false;

    for (const artifact of input.artifacts) {
      if (artifact.validationStatus === 'FAILED' || artifact.validationStatus === 'REJECTED') {
        continue;
      }
      if (artifact.normalizedStructure.discoveredClasses.includes(classGradeName)) {
        discoveredInArtifacts = true;
      }
      for (const subj of artifact.normalizedStructure.subjects) {
        const coversClass =
          subj.classGrades.includes(classGradeName) ||
          subj.themes.some((th) => th.topics.some((tp) => tp.classGradeName === classGradeName));
        if (coversClass) {
          extractedSubjectCount += 1;
          for (const th of subj.themes) {
            for (const tp of th.topics) {
              if (
                tp.classGradeName === classGradeName ||
                (tp.classGradeName === null && subj.classGrades.includes(classGradeName))
              ) {
                validatedTopicCount += 1;
              }
            }
          }
        }
      }
    }

    const published = input.publishedStatsByClass?.[classGradeName] ?? {
      subjectCount: 0,
      topicCount: 0,
    };

    const gaps: string[] = [];
    if (matchingSources.length === 0) {
      gaps.push(`No active official NERDC source registered for ${classGradeName}.`);
    }
    if (matchingDocs.length === 0) {
      gaps.push(`No official NERDC source document has been downloaded & stored for ${classGradeName}.`);
    }
    if (validatedTopicCount === 0) {
      gaps.push(
        `No validated official syllabus topics/objectives extracted yet for ${classGradeName} (public NERDC portal may require official PDF syllabus ingestion or editorial review).`,
      );
    }
    if (published.topicCount === 0) {
      gaps.push(
        `No editorially approved & published central curriculum topics available yet for ${classGradeName}.`,
      );
    }

    let status: ClassCoverageStatus['status'];
    if (published.subjectCount > 0 && published.topicCount > 0) {
      status = 'PUBLISHED_VERIFIED';
    } else if (extractedSubjectCount > 0 && validatedTopicCount > 0) {
      status = 'EXTRACTED_AWAITING_REVIEW';
    } else if (discoveredInArtifacts || matchingDocs.length > 0) {
      status = 'DISCOVERED_METADATA_ONLY';
    } else {
      status = 'MISSING_OFFICIAL_CONTENT';
    }

    perClass.push({
      classGradeName,
      educationLevelCode: level,
      discoveredSourceCount: matchingSources.length,
      downloadedDocumentCount: matchingDocs.length,
      extractedSubjectCount,
      validatedTopicCount,
      publishedSubjectCount: published.subjectCount,
      publishedTopicCount: published.topicCount,
      status,
      gaps,
    });
  }

  const classesWithPublishedContent = perClass.filter(
    (c) => c.status === 'PUBLISHED_VERIFIED',
  ).length;
  const classesWithExtractedAwaitingReview = perClass.filter(
    (c) => c.status === 'EXTRACTED_AWAITING_REVIEW',
  ).length;
  const classesWithDiscoveredMetadataOnly = perClass.filter(
    (c) => c.status === 'DISCOVERED_METADATA_ONLY',
  ).length;
  const classesMissingOfficialContent = perClass.filter(
    (c) => c.status === 'MISSING_OFFICIAL_CONTENT',
  ).length;

  const isCompleteAcrossAll12Classes = classesWithPublishedContent === 12;

  if (!isCompleteAcrossAll12Classes) {
    const missingNames = perClass
      .filter((c) => c.status !== 'PUBLISHED_VERIFIED')
      .map((c) => `${c.classGradeName} (${c.status})`);
    summaryWarnings.push(
      `Incomplete national curriculum coverage: ${classesWithPublishedContent}/12 classes have published verified content. Remaining classes: ${missingNames.join(', ')}.`,
    );
  }

  return {
    generatedAt,
    totalRequiredClasses: 12,
    classesWithPublishedContent,
    classesWithExtractedAwaitingReview,
    classesWithDiscoveredMetadataOnly,
    classesMissingOfficialContent,
    isCompleteAcrossAll12Classes,
    perClass,
    summaryWarnings,
  };
}

export function normalizeBaselineClass(raw: string): CanonicalNigerianClassGrade | null {
  return normalizeClassGrade(raw);
}
