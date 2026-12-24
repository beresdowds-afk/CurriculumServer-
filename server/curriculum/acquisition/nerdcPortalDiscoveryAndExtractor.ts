import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  ALL_NIGERIAN_CLASS_LEVELS,
  educationLevelForClass,
  normalizeClassGrade,
  normalizeEducationLevelCode,
  type AcquiredSourceDocumentRecord,
  type CanonicalNigerianClassGrade,
  type CurriculumSourceDocumentType,
  type ExtractedCurriculumArtifact,
  type ExtractedNormalizedCurriculumStructure,
  type ExtractedSubjectNode,
  type ExtractedThemeNode,
  type ExtractedTopicNode,
  type NigerianEducationLevelCode,
} from './curriculumAcquisitionTypes';
import {
  assertOfficialNerdcUrl,
  inferLevelFromUrlOrTitle,
  isNerdcLoginGateUrl,
  type OfficialUrlValidationOptions,
} from './nerdcSourceRegistry';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(
    input
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
}

function slugifySubjectCode(subjectName: string, levelCode: NigerianEducationLevelCode): string {
  const base = subjectName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return `${levelCode.toUpperCase()}_${base || 'SUBJECT'}`;
}

function uniqueOrdered<T>(items: T[]): T[] {
  return Array.from(new Set(items));
}

function extractClassesMentionedInText(text: string): CanonicalNigerianClassGrade[] {
  const found: CanonicalNigerianClassGrade[] = [];
  const lower = text.toLowerCase();

  // Explicit range helpers (e.g., "Primary 1-3", "Primary 4-6", "Primary 1-6", "JSS 1-3", "SSS 1-3")
  if (/primary\s*1\s*[-–to]+\s*6/.test(lower)) {
    found.push('Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6');
  } else {
    if (/primary\s*1\s*[-–to]+\s*3/.test(lower)) {
      found.push('Primary 1', 'Primary 2', 'Primary 3');
    }
    if (/primary\s*4\s*[-–to]+\s*6/.test(lower)) {
      found.push('Primary 4', 'Primary 5', 'Primary 6');
    }
  }
  if (/(?:jss|js)\s*1\s*[-–to]+\s*3/.test(lower)) {
    found.push('JSS 1', 'JSS 2', 'JSS 3');
  }
  if (/(?:sss|ss)\s*1\s*[-–to]+\s*3/.test(lower)) {
    found.push('SSS 1', 'SSS 2', 'SSS 3');
  }

  // Individual class mentions
  const individualRegex = /\b((?:Primary|Pry|Basic|JSS|SSS|SS)\s*[1-9])\b/gi;
  let match: RegExpExecArray | null;
  while ((match = individualRegex.exec(text)) !== null) {
    const normalized = normalizeClassGrade(match[1]);
    if (normalized) found.push(normalized);
  }

  // Keep canonical Nigerian class ordering
  return ALL_NIGERIAN_CLASS_LEVELS.filter((c) => found.includes(c));
}

/**
 * Extracts Telerik RadComboBox items (used on official https://www.nerdc.org.ng/CurriculumView.aspx)
 * as well as standard HTML <select><option> items.
 */
function extractDropdownOptions(html: string, idFragment: string): string[] {
  const results: string[] = [];

  // Telerik RadComboBox DropDown <div id="...cboClassLevel_DropDown"...><ul class="rcbList"><li class="rcbItem">...</li></ul></div>
  const telerikRegex = new RegExp(
    `id=["'][^"']*${idFragment}[^"']*["'][\\s\\S]{0,40000}?<ul[^>]*class=["'][^"']*rcbList[^"']*["'][^>]*>([\\s\\S]*?)<\\/ul>`,
    'i',
  );
  const telerikMatch = html.match(telerikRegex);
  if (telerikMatch?.[1]) {
    const liRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
    let liMatch: RegExpExecArray | null;
    while ((liMatch = liRegex.exec(telerikMatch[1])) !== null) {
      const label = stripHtmlTags(liMatch[1]);
      if (label && !/^select\b/i.test(label) && !/^--/.test(label)) {
        results.push(label);
      }
    }
  }

  // Standard <select id="...idFragment...">
  const selectRegex = new RegExp(
    `<select[^>]*(?:id|name)=["'][^"']*${idFragment}[^"']*["'][^>]*>([\\s\\S]*?)<\\/select>`,
    'i',
  );
  const selectMatch = html.match(selectRegex);
  if (selectMatch?.[1]) {
    const optRegex = /<option[^>]*>([\s\S]*?)<\/option>/gi;
    let optMatch: RegExpExecArray | null;
    while ((optMatch = optRegex.exec(selectMatch[1])) !== null) {
      const label = stripHtmlTags(optMatch[1]);
      if (label && !/^select\b/i.test(label) && !/^--/.test(label)) {
        results.push(label);
      }
    }
  }

  return uniqueOrdered(results);
}

/**
 * Extracts anchor links from official NERDC HTML pages, categorizing downloadable
 * official curriculum documents vs authentication-gated school login pages.
 */
function discoverLinksFromHtml(
  html: string,
  baseUrl: string,
  urlValidationOptions?: OfficialUrlValidationOptions,
): {
  discoveredDocumentLinks: ExtractedNormalizedCurriculumStructure['discoveredDocumentLinks'];
  authGatedLinks: ExtractedNormalizedCurriculumStructure['authGatedLinks'];
} {
  const discoveredDocumentLinks: ExtractedNormalizedCurriculumStructure['discoveredDocumentLinks'] = [];
  const authGatedLinks: ExtractedNormalizedCurriculumStructure['authGatedLinks'] = [];
  const seenUrls = new Set<string>();

  const anchorRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const rawHref = match[1].trim();
    if (
      !rawHref ||
      rawHref.startsWith('#') ||
      rawHref.startsWith('javascript:') ||
      rawHref.startsWith('mailto:') ||
      rawHref.startsWith('tel:')
    ) {
      continue;
    }

    let resolvedUrl: string;
    try {
      resolvedUrl = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }

    if (seenUrls.has(resolvedUrl)) continue;
    seenUrls.add(resolvedUrl);

    const label = stripHtmlTags(match[2]) || resolvedUrl;

    if (isNerdcLoginGateUrl(resolvedUrl)) {
      authGatedLinks.push({
        url: resolvedUrl,
        label,
        reason: 'Official portal login boundary — respected without authentication bypass.',
      });
      continue;
    }

    // Only keep links belonging to allowlisted official NERDC domains (or local test host)
    try {
      assertOfficialNerdcUrl(resolvedUrl, urlValidationOptions);
    } catch {
      continue;
    }

    const lower = resolvedUrl.toLowerCase();
    let docType: CurriculumSourceDocumentType | null = null;
    if (lower.endsWith('.pdf')) docType = 'pdf_document';
    else if (lower.endsWith('.docx') || lower.endsWith('.doc')) docType = 'docx_document';
    else if (lower.endsWith('.json')) docType = 'structured_json';
    else if (lower.endsWith('.xml')) docType = 'structured_xml';
    else if (
      /curriculum|subject|syllabus|scheme|basic|senior|primary|jss|sss/i.test(lower) ||
      /curriculum|subject|primary|jss|sss|basic education|senior secondary/i.test(label)
    ) {
      docType = lower.includes('curriculumview')
        ? 'html_curriculum_viewer'
        : lower.includes('structure') || lower.includes('subjectgroup')
          ? 'html_structure_table'
          : 'html_portal';
    }

    if (docType) {
      const classes = extractClassesMentionedInText(`${label} ${resolvedUrl}`);
      discoveredDocumentLinks.push({
        url: resolvedUrl,
        label,
        documentType: docType,
        educationLevelCode: inferLevelFromUrlOrTitle(`${label} ${resolvedUrl}`),
        classGradeName: classes.length === 1 ? classes[0] : null,
      });
    }
  }

  return { discoveredDocumentLinks, authGatedLinks };
}

/**
 * Parses HTML curriculum tables (e.g. NERDC CurriculumView topic tables,
 * CurriculumSTructure subject tables, or structured official HTML pages).
 */
function extractStructuredSubjectsFromHtml(
  html: string,
  pageUrl: string,
  fallbackLevel: NigerianEducationLevelCode,
  fallbackClass: CanonicalNigerianClassGrade | null,
  fallbackSubject: string | null,
): {
  subjects: ExtractedSubjectNode[];
  subjectGroups: ExtractedNormalizedCurriculumStructure['subjectGroups'];
} {
  const subjectsByKey = new Map<string, ExtractedSubjectNode>();
  const subjectGroups: ExtractedNormalizedCurriculumStructure['subjectGroups'] = [];

  // 1. Look for explicit semantic curriculum containers (e.g. data-curriculum-subject or structured topic tables)
  const tableRegex = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch: RegExpExecArray | null;
  let tableIndex = 0;

  while ((tableMatch = tableRegex.exec(html)) !== null) {
    tableIndex += 1;
    const tableHtml = tableMatch[1];
    const rows: string[][] = [];
    const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRegex.exec(tableHtml)) !== null) {
      const cells: string[] = [];
      const cellRegex = /<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
        cells.push(stripHtmlTags(cellMatch[1]));
      }
      if (cells.some((c) => c.length > 0)) {
        rows.push(cells);
      }
    }

    if (rows.length < 2) continue;
    const headerRow = rows[0].map((h) => h.toLowerCase());

    const topicCol = headerRow.findIndex((h) => /\btopic\b/.test(h));
    const objCol = headerRow.findIndex((h) => /objective|performance|outcome/.test(h));
    const contentCol = headerRow.findIndex((h) => /\bcontent\b|sub-?topic/.test(h));
    const themeCol = headerRow.findIndex((h) => /\btheme\b/.test(h));
    const classCol = headerRow.findIndex((h) => /\bclass\b|\bgrade\b|\blevel\b/.test(h));
    const subjectCol = headerRow.findIndex((h) => /\bsubject\b/.test(h));
    const teacherCol = headerRow.findIndex((h) => /teacher/.test(h));
    const studentCol = headerRow.findIndex((h) => /student|pupil|learner/.test(h));
    const evalCol = headerRow.findIndex((h) => /evaluation|assessment/.test(h));
    const competencyCol = headerRow.findIndex((h) => /competenc|skill/.test(h));

    // Case A: Full NERDC syllabus table (Topic + Objectives / Content)
    if (topicCol >= 0 && (objCol >= 0 || contentCol >= 0)) {
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        const topicTitle = row[topicCol]?.trim();
        if (!topicTitle) continue;

        const rowClass =
          (classCol >= 0 ? normalizeClassGrade(row[classCol]) : null) ?? fallbackClass;
        const rowLevel: NigerianEducationLevelCode = rowClass
          ? educationLevelForClass(rowClass)
          : fallbackLevel;
        const rowSubject =
          (subjectCol >= 0 && row[subjectCol]?.trim()) || fallbackSubject || 'General Curriculum Subject';
        const themeTitle =
          (themeCol >= 0 && row[themeCol]?.trim()) || 'Core Theme';

        const subjectKey = `${rowLevel}::${rowSubject.toLowerCase()}`;
        let subjectNode = subjectsByKey.get(subjectKey);
        if (!subjectNode) {
          subjectNode = {
            subjectCode: slugifySubjectCode(rowSubject, rowLevel),
            subjectName: rowSubject,
            subjectGroup: null,
            educationLevelCode: rowLevel,
            classGrades: rowClass ? [rowClass] : [],
            isCompulsory: null,
            generalObjectives: [],
            themes: [],
            sourceLocation: `${pageUrl}#table-${tableIndex}`,
          };
          subjectsByKey.set(subjectKey, subjectNode);
        }
        if (rowClass && !subjectNode.classGrades.includes(rowClass)) {
          subjectNode.classGrades.push(rowClass);
        }

        let themeNode = subjectNode.themes.find(
          (t) => t.title.toLowerCase() === themeTitle.toLowerCase(),
        );
        if (!themeNode) {
          themeNode = {
            themeNumber: subjectNode.themes.length + 1,
            title: themeTitle,
            description: themeTitle,
            topics: [],
            sourceLocation: `${pageUrl}#table-${tableIndex}-row-${r}`,
          };
          subjectNode.themes.push(themeNode);
        }

        const splitList = (raw: string | undefined): string[] =>
          (raw ?? '')
            .split(/[;\n•]+/)
            .map((s) => s.replace(/^\d+[.)]\s*/, '').trim())
            .filter((s) => s.length >= 3);

        const topicNode: ExtractedTopicNode = {
          title: topicTitle,
          classGradeName: rowClass,
          subtopics: [],
          performanceObjectives: objCol >= 0 ? splitList(row[objCol]) : [],
          learningObjectives: objCol >= 0 ? splitList(row[objCol]) : [],
          competencies: competencyCol >= 0 ? splitList(row[competencyCol]) : [],
          contentDetails: contentCol >= 0 ? splitList(row[contentCol]) : [],
          teacherActivities: teacherCol >= 0 ? splitList(row[teacherCol]) : [],
          studentActivities: studentCol >= 0 ? splitList(row[studentCol]) : [],
          teachingMaterials: [],
          assessmentGuidance: evalCol >= 0 ? splitList(row[evalCol]) : [],
          sourceLocation: `${pageUrl}#table-${tableIndex}-row-${r}`,
        };
        themeNode.topics.push(topicNode);
      }
      continue;
    }

    // Case B: NERDC CurriculumSTructure / SubjectGroups table listing subject groups per level band
    const hasBandHeaders = headerRow.some((h) =>
      /primary|basic|jss|junior|senior|sss|compulsory|elective|trade|subject/i.test(h),
    );
    if (hasBandHeaders) {
      for (let c = 0; c < headerRow.length; c++) {
        const colHeader = rows[0][c];
        if (!colHeader || /^s\/?n$/i.test(colHeader) || /^no\.?$/i.test(colHeader)) continue;
        const subjectsInCol = rows
          .slice(1)
          .map((row) => row[c]?.trim() ?? '')
          .filter((val) => val.length >= 2 && !/^\d+$/.test(val));
        if (subjectsInCol.length > 0) {
          subjectGroups.push({
            levelBand: colHeader,
            groupName: colHeader,
            subjects: uniqueOrdered(subjectsInCol),
          });
        }
      }
    }
  }

  return {
    subjects: Array.from(subjectsByKey.values()),
    subjectGroups,
  };
}

/**
 * Pure-Node PDF text extraction for official NERDC PDF documents.
 * Validates `%PDF-` signature, decompresses FlateDecode streams safely, and extracts
 * literal text strings `(text) Tj` and `[ (a) -10 (b) ] TJ`.
 * Never fabricates text for scanned image-only PDFs — returns honest low confidence.
 */
export function extractTextFromPdfBuffer(rawBytes: Buffer): {
  isValidPdf: boolean;
  extractedText: string;
  streamCount: number;
  decodedStreamCount: number;
  warnings: string[];
} {
  const warnings: string[] = [];
  if (rawBytes.length < 5 || rawBytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return {
      isValidPdf: false,
      extractedText: '',
      streamCount: 0,
      decodedStreamCount: 0,
      warnings: ['Document does not start with a valid %PDF- binary signature.'],
    };
  }

  const latin1 = rawBytes.toString('latin1');
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const textFragments: string[] = [];
  let streamCount = 0;
  let decodedStreamCount = 0;
  const MAX_INFLATED_BYTES = 4 * 1024 * 1024;

  const unescapePdfString = (raw: string): string => {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[++i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '(' || next === ')' || next === '\\') out += next;
        else if (/[0-7]/.test(next)) {
          let oct = next;
          while (oct.length < 3 && i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) {
            oct += raw[++i];
          }
          out += String.fromCharCode(parseInt(oct, 8));
        } else {
          out += next;
        }
      } else {
        out += ch;
      }
    }
    return out;
  };

  const extractOperatorsFromStreamText = (content: string) => {
    // Match TJ arrays: [(Hello) -20 ( World)] TJ
    const tjArrayRegex = /\[([\s\S]*?)\]\s*TJ/g;
    let m: RegExpExecArray | null;
    while ((m = tjArrayRegex.exec(content)) !== null) {
      const inner = m[1];
      const strRegex = /\(((?:\\.|[^\\()])*)\)/g;
      let sm: RegExpExecArray | null;
      let line = '';
      while ((sm = strRegex.exec(inner)) !== null) {
        line += unescapePdfString(sm[1]);
      }
      if (line.trim().length > 0) textFragments.push(line.trim());
    }

    // Match simple Tj / ' / " text operators: (Text) Tj
    const tjSingleRegex = /\(((?:\\.|[^\\()])*)\)\s*(?:Tj|'|")/g;
    while ((m = tjSingleRegex.exec(content)) !== null) {
      const decoded = unescapePdfString(m[1]).trim();
      if (decoded.length > 0) textFragments.push(decoded);
    }
  };

  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(latin1)) !== null) {
    streamCount += 1;
    const streamBodyLatin1 = match[1];
    const streamBuf = Buffer.from(streamBodyLatin1, 'latin1');

    // Look back up to 240 chars before `stream` to see if `/FlateDecode` is declared
    const dictWindowStart = Math.max(0, match.index - 240);
    const dictWindow = latin1.slice(dictWindowStart, match.index);
    const isFlate = /\/FlateDecode\b/.test(dictWindow);

    if (isFlate) {
      try {
        const inflated = zlib.inflateSync(streamBuf, { maxOutputLength: MAX_INFLATED_BYTES });
        decodedStreamCount += 1;
        extractOperatorsFromStreamText(inflated.toString('latin1'));
      } catch {
        // Some PDF streams use zlib raw deflate or predictor filters; try inflateRawSync safely
        try {
          const inflatedRaw = zlib.inflateRawSync(streamBuf, {
            maxOutputLength: MAX_INFLATED_BYTES,
          });
          decodedStreamCount += 1;
          extractOperatorsFromStreamText(inflatedRaw.toString('latin1'));
        } catch {
          // Non-text or predictor-encoded stream (e.g. embedded font/image); skip safely
        }
      }
    } else {
      decodedStreamCount += 1;
      extractOperatorsFromStreamText(streamBodyLatin1);
    }
  }

  const cleanedText = Array.from(textFragments.join('\n'))
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126) ? ch : ' ';
    })
    .join('')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (cleanedText.length < 40) {
    warnings.push(
      'PDF text extraction yielded minimal readable text; document may use custom font encodings or scanned pages and requires OCR/human editorial review.',
    );
  }

  return {
    isValidPdf: true,
    extractedText: cleanedText,
    streamCount,
    decodedStreamCount,
    warnings,
  };
}

function parseSubjectsAndTopicsFromPlainText(
  text: string,
  sourceUrl: string,
  fallbackLevel: NigerianEducationLevelCode,
  fallbackClass: CanonicalNigerianClassGrade | null,
  fallbackSubject: string | null,
): {
  discoveredClasses: CanonicalNigerianClassGrade[];
  subjects: ExtractedSubjectNode[];
} {
  const discoveredClasses = extractClassesMentionedInText(text);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let currentClass: CanonicalNigerianClassGrade | null = fallbackClass ?? (discoveredClasses.length === 1 ? discoveredClasses[0] : null);
  let currentSubjectName = fallbackSubject;
  let currentThemeTitle = 'Core Theme';
  let currentTopic: ExtractedTopicNode | null = null;
  const subjectsMap = new Map<string, ExtractedSubjectNode>();

  const ensureSubject = (subjName: string, cls: CanonicalNigerianClassGrade | null): ExtractedSubjectNode => {
    const lvl: NigerianEducationLevelCode = cls ? educationLevelForClass(cls) : fallbackLevel;
    const key = `${lvl}::${subjName.toLowerCase()}`;
    let node = subjectsMap.get(key);
    if (!node) {
      node = {
        subjectCode: slugifySubjectCode(subjName, lvl),
        subjectName: subjName,
        subjectGroup: null,
        educationLevelCode: lvl,
        classGrades: cls ? [cls] : [],
        isCompulsory: null,
        generalObjectives: [],
        themes: [],
        sourceLocation: sourceUrl,
      };
      subjectsMap.set(key, node);
    }
    if (cls && !node.classGrades.includes(cls)) {
      node.classGrades.push(cls);
    }
    return node;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const classLine = line.match(/^(?:Class|Grade|Level)\s*[:-]\s*(.+)$/i);
    if (classLine) {
      const parsed = normalizeClassGrade(classLine[1]);
      if (parsed) currentClass = parsed;
      continue;
    }

    const subjectLine = line.match(/^Subject\s*[:-]\s*(.+)$/i);
    if (subjectLine) {
      currentSubjectName = subjectLine[1].trim();
      currentTopic = null;
      ensureSubject(currentSubjectName, currentClass);
      continue;
    }

    const themeLine = line.match(/^Theme\s*(?:\d+)?\s*[:-]\s*(.+)$/i);
    if (themeLine) {
      currentThemeTitle = themeLine[1].trim();
      currentTopic = null;
      continue;
    }

    const topicLine = line.match(/^Topic\s*(?:\d+)?\s*[:-]\s*(.+)$/i);
    if (topicLine) {
      const subj = ensureSubject(currentSubjectName ?? 'General Curriculum Subject', currentClass);
      let theme = subj.themes.find((t) => t.title.toLowerCase() === currentThemeTitle.toLowerCase());
      if (!theme) {
        theme = {
          themeNumber: subj.themes.length + 1,
          title: currentThemeTitle,
          description: currentThemeTitle,
          topics: [],
          sourceLocation: `${sourceUrl}#line-${i + 1}`,
        };
        subj.themes.push(theme);
      }
      currentTopic = {
        title: topicLine[1].trim(),
        classGradeName: currentClass,
        subtopics: [],
        performanceObjectives: [],
        learningObjectives: [],
        competencies: [],
        contentDetails: [],
        teacherActivities: [],
        studentActivities: [],
        teachingMaterials: [],
        assessmentGuidance: [],
        sourceLocation: `${sourceUrl}#line-${i + 1}`,
      };
      theme.topics.push(currentTopic);
      continue;
    }

    const objectiveLine = line.match(/^(?:Objective|Performance Objective|Learning Objective)\s*(?:\d+)?\s*[:-]\s*(.+)$/i);
    if (objectiveLine && currentTopic) {
      const objText = objectiveLine[1].trim();
      currentTopic.performanceObjectives.push(objText);
      currentTopic.learningObjectives.push(objText);
      continue;
    }

    const competencyLine = line.match(/^Competenc(?:y|ies)\s*[:-]\s*(.+)$/i);
    if (competencyLine && currentTopic) {
      currentTopic.competencies.push(competencyLine[1].trim());
      continue;
    }

    const assessmentLine = line.match(/^(?:Assessment|Evaluation)\s*[:-]\s*(.+)$/i);
    if (assessmentLine && currentTopic) {
      currentTopic.assessmentGuidance.push(assessmentLine[1].trim());
      continue;
    }
  }

  return {
    discoveredClasses,
    subjects: Array.from(subjectsMap.values()),
  };
}

function extractFromStructuredJson(
  rawText: string,
  sourceUrl: string,
  fallbackLevel: NigerianEducationLevelCode,
): {
  discoveredClasses: CanonicalNigerianClassGrade[];
  discoveredSubjects: string[];
  subjects: ExtractedSubjectNode[];
  warnings: string[];
} {
  const warnings: string[] = [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch (err) {
    return {
      discoveredClasses: [],
      discoveredSubjects: [],
      subjects: [],
      warnings: [`Invalid JSON document: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const rawSubjects = Array.isArray(parsed.subjects) ? parsed.subjects : [];
  const subjects: ExtractedSubjectNode[] = [];
  const classesSet = new Set<CanonicalNigerianClassGrade>();

  for (let idx = 0; idx < rawSubjects.length; idx++) {
    const s = rawSubjects[idx] as Record<string, unknown>;
    const subjectName = String(s.subjectName ?? s.name ?? '').trim();
    if (!subjectName) continue;

    const rawGrades = Array.isArray(s.classGrades)
      ? s.classGrades
      : Array.isArray(s.targetGrades)
        ? s.targetGrades
        : s.classGrade
          ? [s.classGrade]
          : [];
    const normalizedGrades = rawGrades
      .map((g) => normalizeClassGrade(String(g)))
      .filter((g): g is CanonicalNigerianClassGrade => g !== null);

    normalizedGrades.forEach((g) => classesSet.add(g));
    const levelCode =
      normalizeEducationLevelCode(String(s.educationLevelCode ?? s.level ?? '')) ??
      (normalizedGrades[0] ? educationLevelForClass(normalizedGrades[0]) : fallbackLevel);

    const rawThemes = Array.isArray(s.themes) ? s.themes : [];
    const themes: ExtractedThemeNode[] = rawThemes.map((tRaw, tIdx) => {
      const t = tRaw as Record<string, unknown>;
      const rawTopics = Array.isArray(t.topics) ? t.topics : [];
      const topics: ExtractedTopicNode[] = rawTopics.map((tpRaw, tpIdx) => {
        const tp = tpRaw as Record<string, unknown>;
        const tpClass = normalizeClassGrade(String(tp.classGradeName ?? tp.classGrade ?? '')) ?? normalizedGrades[0] ?? null;
        if (tpClass) classesSet.add(tpClass);
        const objectives = Array.isArray(tp.performanceObjectives)
          ? tp.performanceObjectives.map(String)
          : Array.isArray(tp.objectives)
            ? tp.objectives.map(String)
            : [];
        return {
          topicCode: tp.topicCode ? String(tp.topicCode) : undefined,
          title: String(tp.title ?? `Topic ${tpIdx + 1}`),
          classGradeName: tpClass,
          term: tp.term ? String(tp.term) : null,
          week: typeof tp.week === 'number' ? tp.week : null,
          subtopics: Array.isArray(tp.subtopics) ? tp.subtopics.map(String) : [],
          performanceObjectives: objectives,
          learningObjectives: Array.isArray(tp.learningObjectives)
            ? tp.learningObjectives.map(String)
            : objectives,
          competencies: Array.isArray(tp.competencies) ? tp.competencies.map(String) : [],
          contentDetails: Array.isArray(tp.contentDetails) ? tp.contentDetails.map(String) : [],
          teacherActivities: Array.isArray(tp.teacherActivities) ? tp.teacherActivities.map(String) : [],
          studentActivities: Array.isArray(tp.studentActivities) ? tp.studentActivities.map(String) : [],
          teachingMaterials: Array.isArray(tp.teachingMaterials) ? tp.teachingMaterials.map(String) : [],
          assessmentGuidance: Array.isArray(tp.assessmentGuidance)
            ? tp.assessmentGuidance.map(String)
            : Array.isArray(tp.evaluationGuide)
              ? tp.evaluationGuide.map(String)
              : [],
          sourceLocation: `${sourceUrl}#subjects[${idx}].themes[${tIdx}].topics[${tpIdx}]`,
        };
      });

      return {
        themeNumber: typeof t.themeNumber === 'number' ? t.themeNumber : tIdx + 1,
        title: String(t.title ?? `Theme ${tIdx + 1}`),
        description: String(t.description ?? t.title ?? ''),
        topics,
        sourceLocation: `${sourceUrl}#subjects[${idx}].themes[${tIdx}]`,
      };
    });

    subjects.push({
      subjectCode: String(s.subjectCode ?? s.code ?? slugifySubjectCode(subjectName, levelCode)),
      subjectName,
      subjectGroup: s.subjectGroup ? String(s.subjectGroup) : null,
      educationLevelCode: levelCode,
      classGrades: normalizedGrades,
      isCompulsory: typeof s.isCompulsory === 'boolean' ? s.isCompulsory : null,
      generalObjectives: Array.isArray(s.generalObjectives) ? s.generalObjectives.map(String) : [],
      themes,
      sourceLocation: `${sourceUrl}#subjects[${idx}]`,
    });
  }

  return {
    discoveredClasses: ALL_NIGERIAN_CLASS_LEVELS.filter((c) => classesSet.has(c)),
    discoveredSubjects: uniqueOrdered(subjects.map((s) => s.subjectName)),
    subjects,
    warnings,
  };
}

export interface ExtractionResult {
  artifact: ExtractedCurriculumArtifact;
  rawExtractedText: string;
}

/**
 * Extracts and normalizes official NERDC curriculum content from downloaded raw bytes
 * (HTML portal/viewer/tables, PDF documents, structured JSON/XML, or plain text).
 *
 * Strictly preserves provenance and NEVER fabricates missing curriculum content.
 */
export function extractCurriculumFromDocument(
  document: AcquiredSourceDocumentRecord,
  rawBytes: Buffer,
  options: { urlValidationOptions?: OfficialUrlValidationOptions } = {},
): ExtractionResult {
  const nowIso = new Date().toISOString();
  const validationAnomalies: string[] = [];
  let extractionMethod = 'unknown';
  let extractionConfidence = 0;
  let rawExtractedText = '';

  const normalizedStructure: ExtractedNormalizedCurriculumStructure = {
    authorityCode: 'NERDC',
    frameworkCode: 'NERDC-NATIONAL',
    discoveredClasses: [],
    discoveredSubjects: [],
    subjectGroups: [],
    subjects: [],
    authGatedLinks: [],
    discoveredDocumentLinks: [],
    documentNotes: [],
  };

  if (document.documentFormat === 'html') {
    extractionMethod = 'html_dom_portal_and_table_parser';
    const html = rawBytes.toString('utf8');
    rawExtractedText = stripHtmlTags(html);

    // 1. Discover links (PDFs, curriculum subpages, and auth-gated login links)
    const { discoveredDocumentLinks, authGatedLinks } = discoverLinksFromHtml(
      html,
      document.finalResolvedUrl,
      options.urlValidationOptions,
    );
    normalizedStructure.discoveredDocumentLinks = discoveredDocumentLinks;
    normalizedStructure.authGatedLinks = authGatedLinks;

    // 2. Parse NERDC Telerik / select class & subject dropdowns (e.g. CurriculumView.aspx)
    const classOptions = extractDropdownOptions(html, 'cboClassLevel');
    const normalizedDropdownClasses = classOptions
      .map((label) => normalizeClassGrade(label))
      .filter((g): g is CanonicalNigerianClassGrade => g !== null);

    const subjectOptions = extractDropdownOptions(html, 'cboSubject');

    // 3. Parse HTML syllabus/structure tables
    const tableParsed = extractStructuredSubjectsFromHtml(
      html,
      document.finalResolvedUrl,
      document.educationLevelCode,
      document.classGradeName,
      document.subjectName,
    );
    normalizedStructure.subjects = tableParsed.subjects;
    normalizedStructure.subjectGroups = tableParsed.subjectGroups;

    // 4. Combine discovered classes & subjects cleanly
    const textClasses = extractClassesMentionedInText(rawExtractedText);
    const allClasses = uniqueOrdered([
      ...normalizedDropdownClasses,
      ...textClasses,
      ...tableParsed.subjects.flatMap((s) => s.classGrades),
    ]);
    normalizedStructure.discoveredClasses = ALL_NIGERIAN_CLASS_LEVELS.filter((c) =>
      allClasses.includes(c),
    );
    normalizedStructure.discoveredSubjects = uniqueOrdered([
      ...subjectOptions,
      ...tableParsed.subjects.map((s) => s.subjectName),
      ...tableParsed.subjectGroups.flatMap((g) => g.subjects),
    ]);

    const topicCount = tableParsed.subjects.reduce(
      (sum, s) => sum + s.themes.reduce((tSum, t) => tSum + t.topics.length, 0),
      0,
    );

    if (topicCount > 0) {
      extractionConfidence = 0.92;
    } else if (
      normalizedStructure.discoveredClasses.length > 0 ||
      normalizedStructure.discoveredSubjects.length > 0 ||
      normalizedStructure.discoveredDocumentLinks.length > 0
    ) {
      extractionConfidence = 0.72;
      normalizedStructure.documentNotes.push(
        'HTML portal provided class/subject catalog or document discovery links without inline topic/objective rows.',
      );
    } else {
      extractionConfidence = 0.25;
      validationAnomalies.push(
        'HTML document did not contain recognizable Nigerian curriculum classes, subjects, or syllabus tables.',
      );
    }
  } else if (document.documentFormat === 'pdf') {
    extractionMethod = 'pdf_stream_flate_text_extractor';
    const pdf = extractTextFromPdfBuffer(rawBytes);
    if (!pdf.isValidPdf) {
      validationAnomalies.push(...pdf.warnings);
      extractionConfidence = 0;
    } else {
      rawExtractedText = pdf.extractedText;
      validationAnomalies.push(...pdf.warnings);
      const parsed = parseSubjectsAndTopicsFromPlainText(
        rawExtractedText,
        document.finalResolvedUrl,
        document.educationLevelCode,
        document.classGradeName,
        document.subjectName,
      );
      normalizedStructure.discoveredClasses = parsed.discoveredClasses;
      normalizedStructure.subjects = parsed.subjects;
      normalizedStructure.discoveredSubjects = uniqueOrdered(
        parsed.subjects.map((s) => s.subjectName),
      );

      const topicCount = parsed.subjects.reduce(
        (sum, s) => sum + s.themes.reduce((tSum, t) => tSum + t.topics.length, 0),
        0,
      );
      if (topicCount > 0) {
        extractionConfidence = 0.85;
      } else if (rawExtractedText.length >= 200) {
        extractionConfidence = 0.58;
        normalizedStructure.documentNotes.push(
          'Readable official PDF text extracted; structured topic/objective breakdown requires editorial review or specialized parser.',
        );
      } else {
        extractionConfidence = 0.2;
      }
    }
  } else if (document.documentFormat === 'json') {
    extractionMethod = 'structured_json_curriculum_parser';
    rawExtractedText = rawBytes.toString('utf8');
    const parsed = extractFromStructuredJson(
      rawExtractedText,
      document.finalResolvedUrl,
      document.educationLevelCode,
    );
    validationAnomalies.push(...parsed.warnings);
    normalizedStructure.discoveredClasses = parsed.discoveredClasses;
    normalizedStructure.discoveredSubjects = parsed.discoveredSubjects;
    normalizedStructure.subjects = parsed.subjects;
    extractionConfidence = parsed.warnings.length === 0 && parsed.subjects.length > 0 ? 0.96 : 0.2;
  } else if (document.documentFormat === 'xml' || document.documentFormat === 'txt') {
    extractionMethod = `${document.documentFormat}_text_parser`;
    rawExtractedText =
      document.documentFormat === 'xml'
        ? stripHtmlTags(rawBytes.toString('utf8'))
        : rawBytes.toString('utf8');
    const parsed = parseSubjectsAndTopicsFromPlainText(
      rawExtractedText,
      document.finalResolvedUrl,
      document.educationLevelCode,
      document.classGradeName,
      document.subjectName,
    );
    normalizedStructure.discoveredClasses = parsed.discoveredClasses;
    normalizedStructure.subjects = parsed.subjects;
    normalizedStructure.discoveredSubjects = uniqueOrdered(
      parsed.subjects.map((s) => s.subjectName),
    );
    extractionConfidence = rawExtractedText.length >= 40 ? 0.65 : 0.2;
  } else {
    extractionMethod = 'unsupported_binary_format';
    validationAnomalies.push(
      `Document format "${document.documentFormat}" requires a dedicated parser before structured extraction.`,
    );
    extractionConfidence = 0.1;
  }

  const rawTextSha256 = crypto
    .createHash('sha256')
    .update(rawExtractedText, 'utf8')
    .digest('hex');

  const artifact: ExtractedCurriculumArtifact = {
    id: `ext-${document.id}`,
    acquiredDocumentId: document.id,
    acquisitionJobId: document.acquisitionJobId,
    authorityCode: 'NERDC',
    frameworkCode: 'NERDC-NATIONAL',
    educationLevelCode: document.educationLevelCode,
    classGradeName: document.classGradeName,
    subjectName: document.subjectName,
    subjectGroup: normalizedStructure.subjectGroups[0]?.groupName ?? null,
    extractionMethod,
    extractionConfidence: Number(extractionConfidence.toFixed(3)),
    rawTextSha256,
    rawTextExcerpt: rawExtractedText.slice(0, 2000),
    normalizedStructure,
    validationStatus: 'EXTRACTED',
    validationAnomalies,
    requiresHumanReview: true, // Always requires human editorial review before publication
    extractedAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    artifact: validateExtractedArtifact(document, artifact, rawBytes, options),
    rawExtractedText,
  };
}

/**
 * Validates extracted curriculum artifacts against source provenance, real checksum
 * integrity, readability, and structural consistency.
 *
 * CRITICAL: Never auto-assigns `APPROVED`, `PUBLISHED`, or `OFFICIAL_VERIFIED`.
 */
export function validateExtractedArtifact(
  document: AcquiredSourceDocumentRecord,
  artifact: ExtractedCurriculumArtifact,
  rawBytes: Buffer,
  options: { urlValidationOptions?: OfficialUrlValidationOptions } = {},
): ExtractedCurriculumArtifact {
  const anomalies = [...artifact.validationAnomalies];

  // 1. Official source domain verification
  try {
    assertOfficialNerdcUrl(document.finalResolvedUrl, options.urlValidationOptions);
  } catch (err) {
    anomalies.push(
      `OFFICIAL_DOMAIN_CHECK_FAILED: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 2. Durable storage provenance check
  if (!document.storageObjectKey || document.storageObjectKey.trim().length < 3) {
    anomalies.push('STORAGE_KEY_MISSING: Original document was not durably stored.');
  }

  // 3. Genuine SHA-256 verification against exact downloaded bytes
  const computedSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
  if (computedSha256 !== document.sha256Checksum) {
    anomalies.push(
      `CHECKSUM_MISMATCH: Expected ${document.sha256Checksum}, computed ${computedSha256}.`,
    );
  }

  // 4. Readability & hierarchy checks
  if (document.documentFormat === 'pdf' && artifact.extractionConfidence < 0.35) {
    anomalies.push(
      'LOW_CONFIDENCE_PDF_EXTRACTION: PDF requires OCR or manual editorial transcription.',
    );
  }

  for (const subject of artifact.normalizedStructure.subjects) {
    if (!subject.subjectName || subject.subjectName.trim().length < 2) {
      anomalies.push('INVALID_SUBJECT_NAME: Extracted subject has empty or invalid name.');
    }
    for (const theme of subject.themes) {
      for (const topic of theme.topics) {
        if (!topic.title || topic.title.trim().length < 2) {
          anomalies.push(`INVALID_TOPIC_TITLE in subject "${subject.subjectName}".`);
        }
      }
    }
  }

  const hasFatalError = anomalies.some(
    (a) =>
      a.startsWith('OFFICIAL_DOMAIN_CHECK_FAILED') ||
      a.startsWith('CHECKSUM_MISMATCH') ||
      a.startsWith('STORAGE_KEY_MISSING') ||
      a.includes('valid %PDF- binary signature') ||
      a.startsWith('Invalid JSON document'),
  );

  let validationStatus: ExtractedCurriculumArtifact['validationStatus'];
  if (hasFatalError) {
    validationStatus = 'FAILED';
  } else if (artifact.extractionConfidence < 0.4) {
    validationStatus = 'REQUIRES_REPROCESSING';
  } else {
    // Validated structurally -> moves to AWAITING_EDITORIAL_REVIEW (never auto-APPROVED/PUBLISHED!)
    validationStatus = 'AWAITING_EDITORIAL_REVIEW';
  }

  return {
    ...artifact,
    validationStatus,
    validationAnomalies: uniqueOrdered(anomalies),
    requiresHumanReview: true,
    updatedAt: new Date().toISOString(),
  };
}
