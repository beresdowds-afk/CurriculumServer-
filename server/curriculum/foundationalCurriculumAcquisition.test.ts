/**
 * Foundational NERDC Curriculum Acquisition, Storage, Versioning & Platform-Wide
 * Distribution — Repeatable Automated Test Suite (Suites 17.1 – 17.6).
 *
 * Uses a real local HTTP fixture server (zero external network flakiness) + real
 * FlateDecode PDF bytes + durable filesystem storage + in-memory/mocked ports so
 * every requirement is deterministically verified on every CI/CD run.
 *
 * NOTE: Live external probing against https://www.nerdc.org.ng and https://nerdc.gov.ng
 * is strictly separated in scripts/curriculum/probe-live-nerdc-sources.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';

import {
  ALL_NIGERIAN_CLASS_LEVELS,
  PRIMARY_CLASS_LEVELS,
  JSS_CLASS_LEVELS,
  SSS_CLASS_LEVELS,
  normalizeClassGrade,
  educationLevelForClass,
  toCompatibleClassGradeAliases,
  type AcquiredSourceDocumentRecord,
  type CurriculumChangeClassification,
} from './acquisition/curriculumAcquisitionTypes';
import {
  assertOfficialNerdcUrl,
  buildOfficialNerdcSeedSources,
  isNerdcLoginGateUrl,
} from './acquisition/nerdcSourceRegistry';
import {
  NerdcHttpClient,
  NerdcHttpRetrievalError,
} from './acquisition/nerdcHttpClient';
import {
  extractCurriculumFromDocument,
  extractTextFromPdfBuffer,
  validateExtractedArtifact,
} from './acquisition/nerdcPortalDiscoveryAndExtractor';
import {
  LocalDevTestCurriculumDocumentStore,
  SupabasePostgresBlobCurriculumDocumentStore,
  SupabaseStorageCurriculumDocumentStore,
  createCurriculumDocumentStoreFromEnv,
} from './acquisition/curriculumDocumentStore';
import {
  compareCurriculumSnapshots,
  buildClassCoverageMatrix,
  type CurriculumBaselineSnapshot,
} from './acquisition/curriculumDiffEngine';
import {
  CurriculumAcquisitionOrchestrator,
  InMemoryCurriculumAcquisitionStore,
} from './acquisition/curriculumAcquisitionOrchestrator';
import { buildOrchestratedPrompt } from '../ai/promptOrchestrator';
import { CentralTextbookRetrievalAdapter } from '../assessments/centralTextbookRetrievalAdapter';
import { LessonPlanningService, LessonPlanningError } from '../lessonPlanning/lessonPlanningService';
import { CentralCurriculumError, CentralCurriculumRepository } from './centralCurriculumRepository';
import { CurriculumRetrievalAdapter, type CurriculumRetrievalPort } from './centralCurriculumAdapters';
import { NerdcAnnualUpdateWorkerService } from '../../src/services/nerdcAnnualUpdateWorker';
import { serverNerdcUpdateManager } from '../serverNerdcUpdateManager';
import type { DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';

function buildValidFlatePdfFixture(lines: string[]): Buffer {
  const escapedOps = lines
    .map(line => `(${line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')}) Tj T*`)
    .join('\n');
  const streamText = `BT\n/F1 12 Tf\n72 720 Td\n14 TL\n${escapedOps}\nET\n`;
  const compressed = zlib.deflateSync(Buffer.from(streamText, 'utf8'));

  const header = Buffer.from('%PDF-1.4\n', 'binary');
  const obj1 = Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'binary');
  const obj2 = Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'binary');
  const obj3 = Buffer.from(
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n',
    'binary',
  );
  const obj4Head = Buffer.from(
    `4 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
    'binary',
  );
  const obj4Tail = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'binary');
  return Buffer.concat([header, obj1, obj2, obj3, obj4Head, compressed, obj4Tail]);
}

function makeDocRecord(params: {
  id: string;
  sourceId: string;
  url: string;
  format: AcquiredSourceDocumentRecord['documentFormat'];
  rawBytes: Buffer;
  contentType: string;
  storageObjectKey: string;
}): AcquiredSourceDocumentRecord {
  const now = new Date().toISOString();
  const sha256 = crypto.createHash('sha256').update(params.rawBytes).digest('hex');
  return {
    id: params.id,
    sourceId: params.sourceId,
    acquisitionJobId: 'job-fixture',
    authorityId: 'auth-nerdc',
    frameworkId: 'fw-nerdc-national',
    curriculumVersionId: null,
    originalFilename: path.basename(new URL(params.url).pathname) || 'document.bin',
    originalUrl: params.url,
    finalResolvedUrl: params.url,
    sourcePageUrl: params.url,
    retrievedAt: now,
    publicationDate: null,
    httpStatus: 200,
    contentType: params.contentType,
    contentLength: params.rawBytes.length,
    sha256Checksum: sha256,
    documentFormat: params.format,
    educationLevelCode: 'all',
    classGradeName: null,
    subjectName: null,
    storageProvider: 'local_dev_test',
    storageBucket: null,
    storageObjectKey: params.storageObjectKey,
    processingStatus: 'STORED',
    extractedTextStorageKey: null,
    extractionMethod: null,
    extractionConfidence: null,
    validationErrors: [],
    metadata: {},
    createdAt: now,
    updatedAt: now,
  };
}

function buildCurriculumViewerHtmlFixture(options?: {
  classes?: readonly string[];
  subjects?: string[];
  pdfHref?: string;
}): string {
  const classes = options?.classes ?? ALL_NIGERIAN_CLASS_LEVELS;
  const subjects = options?.subjects ?? [
    'Mathematics',
    'English Studies',
    'Basic Science',
    'Civic Education',
    'Physics',
    'Chemistry',
  ];
  const classOptions = classes
    .map((c, idx) => `<li class="rcbItem" value="${idx + 1}">${c}</li>`)
    .join('\n');
  const subjectOptions = subjects
    .map((s, idx) => `<li class="rcbItem" value="${idx + 100}">${s}</li>`)
    .join('\n');
  const pdfLink = options?.pdfHref
    ? `<a href="${options.pdfHref}">Download Official NERDC Curriculum Offerings PDF</a>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head><title>NERDC e-Curriculum Portal - CurriculumView</title></head>
<body>
  <h1>NERDC National Curriculum Viewer (Primary 1 to SSS 3)</h1>
  <div id="cboClass_DropDown" class="RadComboBoxDropDown">
    <ul class="rcbList">${classOptions}</ul>
  </div>
  <div id="cboSubject_DropDown" class="RadComboBoxDropDown">
    <ul class="rcbList">${subjectOptions}</ul>
  </div>
  ${pdfLink}
  <table>
    <thead>
      <tr><th>Class</th><th>Subject</th><th>Theme</th><th>Topic</th><th>Performance Objectives</th></tr>
    </thead>
    <tbody>
      <tr>
        <td>Primary 1</td><td>Mathematics</td><td>Number and Numeration</td><td>Whole Numbers 1-5</td>
        <td>Pupils should be able to: 1. Sort and classify numbers of objects in a group; 2. Identify number of objects in a group.</td>
      </tr>
      <tr>
        <td>Primary 4</td><td>Basic Science</td><td>Learning About Our Environment</td><td>Changes in Nature</td>
        <td>Pupils should be able to: 1. State the meaning of change; 2. Describe temporary and permanent changes.</td>
      </tr>
      <tr>
        <td>JSS 1</td><td>Mathematics</td><td>Basic Operations</td><td>Fractions and Decimals</td>
        <td>Students should be able to: 1. Convert fractions to decimals; 2. Solve everyday quantitative problems.</td>
      </tr>
      <tr>
        <td>SSS 2</td><td>Physics</td><td>Waves and Optics</td><td>Simple Harmonic Motion</td>
        <td>Students should be able to: 1. Define simple harmonic motion; 2. Derive period and frequency formulas.</td>
      </tr>
    </tbody>
  </table>
</body>
</html>`;
}

async function startFixtureServer(): Promise<{
  server: http.Server;
  baseUrl: string;
  close: () => Promise<void>;
  setFailMode: (path: string, mode: 'ok' | '500' | '429') => void;
}> {
  const failModes = new Map<string, 'ok' | '500' | '429'>();
  const validPdf = buildValidFlatePdfFixture([
    'NERDC Basic and Senior Secondary Education Curriculum Offerings',
    'Education Level: Primary 1 - Primary 6, JSS 1 - JSS 3, SSS 1 - SSS 3',
    'Subject: Mathematics (Primary 1, Primary 2, Primary 3, Primary 4, Primary 5, Primary 6)',
    'Theme: Number and Numeration',
    'Topic: Whole Numbers and Place Value',
    'Performance Objectives: Pupils should be able to count, read, and write whole numbers accurately.',
    'Subject: English Studies (JSS 1, JSS 2, JSS 3)',
    'Theme: Reading and Comprehension',
    'Topic: Main Ideas and Supporting Details',
    'Performance Objectives: Students should be able to identify main ideas from selected passages.',
    'Subject: Physics (SSS 1, SSS 2, SSS 3)',
    'Theme: Interaction of Matter, Space and Time',
    'Topic: Motion and Kinematics',
    'Performance Objectives: Students should be able to distinguish speed, velocity, and acceleration.',
  ]);
  const largeBuffer = Buffer.alloc(1024 * 64, 'A');

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const mode = failModes.get(reqUrl.pathname) ?? 'ok';
    if (mode === '500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Simulated transient upstream server error');
      return;
    }
    if (mode === '429') {
      res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '1' });
      res.end('Too Many Requests');
      return;
    }

    if (reqUrl.pathname === '/CurriculumView.aspx') {
      const html = buildCurriculumViewerHtmlFixture({
        pdfHref: '/docs/Basic-and-Senior-Secondary-Curriculum.pdf',
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        ETag: '"nerdc-view-v1"',
      });
      res.end(html);
      return;
    }

    if (reqUrl.pathname === '/docs/Basic-and-Senior-Secondary-Curriculum.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="Basic-and-Senior-Secondary-Curriculum.pdf"',
      });
      res.end(validPdf);
      return;
    }

    if (reqUrl.pathname === '/redirect-to-login') {
      res.writeHead(302, { Location: '/Account/Login.aspx?ReturnUrl=%2FProtectedCurriculum.aspx' });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/Account/Login.aspx') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Subscriber Login</h1><form><input type="password" name="pwd"/></form></body></html>');
      return;
    }

    if (reqUrl.pathname === '/redirect-to-evil') {
      res.writeHead(302, { Location: 'https://evil-untrusted-domain.example/payload.pdf' });
      res.end();
      return;
    }

    if (reqUrl.pathname === '/invalid-content-type') {
      res.writeHead(200, { 'Content-Type': 'application/x-msdownload' });
      res.end(Buffer.from('MZfake-executable'));
      return;
    }

    if (reqUrl.pathname === '/oversize') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(largeBuffer);
      return;
    }

    if (reqUrl.pathname === '/structured-curriculum.json') {
      const payload = {
        authority: 'NERDC',
        educationLevel: 'primary',
        subjects: [
          {
            subjectCode: 'MTH-PRI',
            subjectName: 'Mathematics',
            educationLevelCode: 'primary',
            classGrades: ['Primary 1', 'Primary 2', 'Primary 3', 'Primary 4', 'Primary 5', 'Primary 6'],
            themes: [
              {
                themeNumber: 1,
                title: 'Number and Numeration',
                topics: [
                  {
                    title: 'Whole Numbers',
                    classGradeName: 'Primary 1',
                    performanceObjectives: ['Count objects 1-20', 'Write numerals 1-20'],
                    competencies: ['Numeracy fluency'],
                    assessmentGuidance: ['Oral counting drill'],
                  },
                ],
              },
            ],
          },
        ],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    server,
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
    setFailMode: (p, m) => failModes.set(p, m),
  };
}

const LOCAL_TEST_URL_OPTS = {
  additionalAllowedHosts: ['127.0.0.1'],
  allowHttpForAllowedHosts: true,
};

// ============================================================================
// SUITE 17.1: SOURCE RETRIEVAL, SECURITY GUARDRAILS, PDF DOWNLOAD & CHECKSUMS
// ============================================================================
test('17.1 Source retrieval: SSRF, allowlist, redirects, login-gate respect, HTML & FlateDecode PDF extraction', async () => {
  const seeds = buildOfficialNerdcSeedSources();
  assert.ok(seeds.length >= 4, 'Must seed real official NERDC public sources');
  for (const seed of seeds) {
    assert.ok(
      seed.officialDomain === 'www.nerdc.org.ng' || seed.officialDomain === 'nerdc.gov.ng',
      `Unexpected domain in seed source: ${seed.officialDomain}`,
    );
    assert.doesNotMatch(seed.sourcePageUrl, /\.json$/i, 'Seed sources must never fabricate .json endpoints');
    assert.notEqual(seed.verificationStatus, 'OFFICIAL_VERIFIED', 'Unfetched seeds must never be pre-marked OFFICIAL_VERIFIED');
  }

  // SSRF, metadata, private IP, non-allowlist, and protocol rejection
  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:8080/internal',
    'http://10.0.0.5/secret',
    'http://192.168.1.1/admin',
    'http://[::1]/local',
    'https://evil.example.com/fake-nerdc.pdf',
    'file:///etc/passwd',
    'ftp://www.nerdc.org.ng/file.pdf',
  ];
  for (const url of blockedUrls) {
    assert.throws(() => assertOfficialNerdcUrl(url), `Must reject unsafe/unapproved URL: ${url}`);
  }

  const okUrl = assertOfficialNerdcUrl('https://www.nerdc.org.ng/CurriculumView.aspx');
  assert.equal(okUrl.hostname, 'www.nerdc.org.ng');
  assert.equal(isNerdcLoginGateUrl('https://www.nerdc.org.ng/Account/Login.aspx?ReturnUrl=/Curriculum'), true);

  const fixture = await startFixtureServer();
  try {
    const client = new NerdcHttpClient({
      minDelayBetweenHostRequestsMs: 0,
      maxRetries: 1,
      baseBackoffMs: 10,
      maxBytes: 16 * 1024,
      urlValidationOptions: LOCAL_TEST_URL_OPTS,
    });

    // 1. HTML portal retrieval + discovery of all 12 classes + real SHA-256
    const htmlRes = await client.retrieve(`${fixture.baseUrl}/CurriculumView.aspx`);
    assert.equal(htmlRes.httpStatus, 200);
    assert.equal(htmlRes.documentFormat, 'html');
    assert.equal(
      htmlRes.sha256Checksum,
      crypto.createHash('sha256').update(htmlRes.rawBytes).digest('hex'),
    );

    const htmlDoc = makeDocRecord({
      id: 'doc-html-1',
      sourceId: 'src-html-1',
      url: htmlRes.finalResolvedUrl,
      format: 'html',
      rawBytes: htmlRes.rawBytes,
      contentType: htmlRes.contentType,
      storageObjectKey: `nerdc-curriculum/raw/${htmlRes.sha256Checksum}/CurriculumView.aspx`,
    });
    const extractedHtml = extractCurriculumFromDocument(htmlDoc, htmlRes.rawBytes, {
      urlValidationOptions: LOCAL_TEST_URL_OPTS,
    });
    assert.equal(
      extractedHtml.artifact.normalizedStructure.discoveredClasses.length,
      12,
      'Must discover all 12 classes from NERDC viewer HTML',
    );
    assert.ok(extractedHtml.artifact.normalizedStructure.discoveredSubjects.length >= 6);
    assert.ok(
      extractedHtml.artifact.normalizedStructure.discoveredDocumentLinks.some(l =>
        l.url.endsWith('/docs/Basic-and-Senior-Secondary-Curriculum.pdf'),
      ),
      'Must discover linked official PDF URL',
    );

    // 2. Real FlateDecode PDF download + text extraction + validation lifecycle
    const pdfRes = await client.retrieve(
      `${fixture.baseUrl}/docs/Basic-and-Senior-Secondary-Curriculum.pdf`,
    );
    assert.equal(pdfRes.documentFormat, 'pdf');
    assert.equal(pdfRes.rawBytes.subarray(0, 5).toString('ascii'), '%PDF-');
    const pdfText = extractTextFromPdfBuffer(pdfRes.rawBytes);
    assert.ok(pdfText.isValidPdf);
    assert.ok(pdfText.extractedText.includes('Whole Numbers and Place Value'), 'FlateDecode stream text must extract cleanly');
    assert.ok(pdfText.extractedText.includes('Motion and Kinematics'));

    const pdfDoc = makeDocRecord({
      id: 'doc-pdf-1',
      sourceId: 'src-pdf-1',
      url: pdfRes.finalResolvedUrl,
      format: 'pdf',
      rawBytes: pdfRes.rawBytes,
      contentType: pdfRes.contentType,
      storageObjectKey: `nerdc-curriculum/raw/${pdfRes.sha256Checksum}/Basic-and-Senior-Secondary-Curriculum.pdf`,
    });
    const extractedPdf = extractCurriculumFromDocument(pdfDoc, pdfRes.rawBytes, {
      urlValidationOptions: LOCAL_TEST_URL_OPTS,
    });
    const validatedPdf = validateExtractedArtifact(pdfDoc, extractedPdf.artifact, pdfRes.rawBytes, {
      urlValidationOptions: LOCAL_TEST_URL_OPTS,
    });
    assert.equal(validatedPdf.validationStatus, 'AWAITING_EDITORIAL_REVIEW');
    assert.equal(validatedPdf.requiresHumanReview, true);

    // 3. Login gate respect (never bypass authentication!)
    await assert.rejects(
      () => client.retrieve(`${fixture.baseUrl}/redirect-to-login`),
      (err: unknown) => err instanceof NerdcHttpRetrievalError && err.code === 'NERDC_AUTH_REQUIRED',
      'Must detect and respect login-gated portal redirects without bypassing auth',
    );

    // 4. Redirect to untrusted domain blocked
    await assert.rejects(
      () => client.retrieve(`${fixture.baseUrl}/redirect-to-evil`),
      (err: unknown) => err instanceof NerdcHttpRetrievalError && err.code === 'NERDC_URL_REJECTED',
      'Must reject redirects to non-NERDC domains',
    );

    // 5. Invalid executable content-type rejected
    await assert.rejects(
      () => client.retrieve(`${fixture.baseUrl}/invalid-content-type`),
      (err: unknown) => err instanceof NerdcHttpRetrievalError && err.code === 'NERDC_CONTENT_TYPE_REJECTED',
      'Must reject disallowed binary content types',
    );

    // 6. Oversize document rejected cleanly
    await assert.rejects(
      () => client.retrieve(`${fixture.baseUrl}/oversize`),
      (err: unknown) => err instanceof NerdcHttpRetrievalError && err.code === 'NERDC_DOCUMENT_TOO_LARGE',
      'Must enforce maximum download size limit',
    );
  } finally {
    await fixture.close();
  }
});

// ============================================================================
// SUITE 17.2: ALL 12 NIGERIAN CLASS LEVELS & HONEST COVERAGE REPORTING
// ============================================================================
test('17.2 All 12 Nigerian school class levels (Primary 1-6, JSS 1-3, SSS 1-3) + honest coverage matrix', () => {
  assert.equal(PRIMARY_CLASS_LEVELS.length, 6);
  assert.equal(JSS_CLASS_LEVELS.length, 3);
  assert.equal(SSS_CLASS_LEVELS.length, 3);
  assert.equal(ALL_NIGERIAN_CLASS_LEVELS.length, 12);

  const expectedMappings: Array<[string, string, 'primary' | 'jss' | 'sss']> = [
    ['Primary 1', 'Primary 1', 'primary'],
    ['Pry 2', 'Primary 2', 'primary'],
    ['BASIC 3', 'Primary 3', 'primary'],
    ['primary 4', 'Primary 4', 'primary'],
    ['Primary 5', 'Primary 5', 'primary'],
    ['Basic 6', 'Primary 6', 'primary'],
    ['JSS 1', 'JSS 1', 'jss'],
    ['JS2', 'JSS 2', 'jss'],
    ['Junior Secondary 3', 'JSS 3', 'jss'],
    ['SS 1', 'SSS 1', 'sss'],
    ['SSS 2', 'SSS 2', 'sss'],
    ['Senior Secondary 3', 'SSS 3', 'sss'],
  ];
  for (const [input, canonical, level] of expectedMappings) {
    const norm = normalizeClassGrade(input);
    assert.equal(norm, canonical, `Expected "${input}" -> "${canonical}"`);
    assert.equal(educationLevelForClass(norm!), level);
  }

  assert.ok(toCompatibleClassGradeAliases('SSS 1').includes('SS 1'));
  assert.ok(toCompatibleClassGradeAliases('SSS 1').includes('SSS 1'));
  assert.ok(toCompatibleClassGradeAliases('Primary 3').includes('Primary 3'));

  // Honest coverage matrix: partial coverage MUST NEVER claim full 12-class completion
  const partialMatrix = buildClassCoverageMatrix({
    sources: buildOfficialNerdcSeedSources(),
    documents: [],
    artifacts: [],
    publishedStatsByClass: {
      'JSS 1': { subjectCount: 4, topicCount: 20 },
      'SSS 1': { subjectCount: 5, topicCount: 25 },
    },
  });
  assert.equal(partialMatrix.perClass.length, 12, 'Coverage matrix must always report all 12 classes explicitly');
  assert.equal(partialMatrix.isCompleteAcrossAll12Classes, false, 'Partial coverage must NEVER report complete');
  assert.equal(partialMatrix.classesWithPublishedContent, 2);
  assert.equal(
    partialMatrix.perClass.filter(c => c.status !== 'PUBLISHED_VERIFIED').length,
    10,
  );
  assert.ok(
    partialMatrix.perClass.some(c => c.classGradeName === 'Primary 1' && c.status !== 'PUBLISHED_VERIFIED'),
  );
  assert.ok(
    partialMatrix.perClass.some(c => c.classGradeName === 'Primary 6' && c.status !== 'PUBLISHED_VERIFIED'),
  );
});

// ============================================================================
// SUITE 17.3: CHANGE DETECTION (ALL CLASSIFICATIONS) & DURABLE JOB RELIABILITY
// ============================================================================
test('17.3 Change detection covers all diff classifications, partial failures, duplicates, retries & reprocessing', async () => {
  const baseline: CurriculumBaselineSnapshot = {
    versionId: 'NERDC-BASE-2024',
    educationLevelsPresent: ['jss', 'sss'],
    classesPresent: ['JSS 1', 'SSS 1'],
    subjects: [
      {
        subjectId: 'sub-mth-jss',
        subjectCode: 'MTH',
        subjectName: 'Mathematics',
        educationLevelCode: 'jss',
        classGrades: ['JSS 1'],
        themes: ['Number and Numeration', 'Geometry'],
        topics: [
          {
            topicId: 'T1',
            title: 'Whole Numbers',
            classGradeName: 'JSS 1',
            themeTitle: 'Number and Numeration',
            objectives: ['Count numbers', 'Add integers'],
            competencies: ['Basic numeracy'],
            assessmentGuidance: ['Written quiz'],
          },
          {
            topicId: 'T2',
            title: 'Deprecated Geometry Unit',
            classGradeName: 'JSS 1',
            themeTitle: 'Geometry',
            objectives: ['Draw legacy nets'],
            competencies: [],
            assessmentGuidance: [],
          },
        ],
      },
      {
        subjectId: 'sub-bst-jss',
        subjectCode: 'BST',
        subjectName: 'Basic Science',
        educationLevelCode: 'jss',
        classGrades: ['JSS 1'],
        themes: [],
        topics: [],
      },
      {
        subjectId: 'sub-civ-jss',
        subjectCode: 'CIV',
        subjectName: 'Legacy Civic Studies',
        educationLevelCode: 'jss',
        classGrades: ['JSS 1'],
        themes: [],
        topics: [],
      },
    ],
  };

  const dummyDoc = makeDocRecord({
    id: 'doc-diff-test',
    sourceId: 'src-diff-test',
    url: 'https://www.nerdc.org.ng/CurriculumView.aspx',
    format: 'html',
    rawBytes: Buffer.from('<html>nerdc</html>'),
    contentType: 'text/html',
    storageObjectKey: 'nerdc-curriculum/raw/test/CurriculumView.aspx',
  });

  const changes = compareCurriculumSnapshots({
    acquisitionJobId: 'job-diff-test',
    baseline,
    proposedVersionId: null,
    sourceDocument: dummyDoc,
    isFullBaselineComparison: true,
    extractedSubjects: [
      {
        subjectCode: 'MTH',
        subjectName: 'Mathematics',
        subjectGroup: 'Core',
        educationLevelCode: 'jss',
        classGrades: ['JSS 1'],
        isCompulsory: false, // CHANGED_SUBJECT_STRUCTURE
        generalObjectives: [],
        themes: [
          {
            themeNumber: 1,
            title: 'Number and Numeration',
            description: '',
            sourceLocation: 'table:1',
            topics: [
              {
                topicCode: 'T1',
                title: 'Whole Numbers',
                classGradeName: 'JSS 1',
                subtopics: [],
                performanceObjectives: ['Count numbers', 'Multiply decimals'], // REMOVED + ADDED objective
                learningObjectives: [],
                competencies: ['Applied quantitative reasoning'], // CHANGED_COMPETENCY
                contentDetails: [],
                teacherActivities: [],
                studentActivities: [],
                teachingMaterials: [],
                assessmentGuidance: ['Project rubric'], // CHANGED_ASSESSMENT
                sourceLocation: 'row:1',
              },
            ],
          },
          {
            themeNumber: 2,
            title: 'Algebraic Processes', // ADDED_THEME
            description: '',
            sourceLocation: 'table:2',
            topics: [
              {
                topicCode: 'T3',
                title: 'Linear Equations', // ADDED_TOPIC
                classGradeName: 'JSS 1',
                subtopics: [],
                performanceObjectives: ['Solve 1-variable linear equations'],
                learningObjectives: [],
                competencies: [],
                contentDetails: [],
                teacherActivities: [],
                studentActivities: [],
                teachingMaterials: [],
                assessmentGuidance: [],
                sourceLocation: 'row:2',
              },
            ],
          },
        ],
        sourceLocation: 'sec:1',
      },
      {
        subjectCode: 'BST',
        subjectName: 'Basic Science and Technology', // RENAMED_SUBJECT
        subjectGroup: 'Core',
        educationLevelCode: 'jss',
        classGrades: ['JSS 1'],
        isCompulsory: true,
        generalObjectives: [],
        themes: [],
        sourceLocation: 'sec:2',
      },
      {
        subjectCode: 'DIG',
        subjectName: 'Digital Literacy', // ADDED_SUBJECT + ADDED_EDUCATION_LEVEL + ADDED_CLASS
        subjectGroup: 'Trade',
        educationLevelCode: 'primary',
        classGrades: ['Primary 1'],
        isCompulsory: false,
        generalObjectives: [],
        themes: [],
        sourceLocation: 'sec:3',
      },
    ],
  });

  const types = new Set<CurriculumChangeClassification>(changes.map(c => c.changeClassification));
  for (const requiredType of [
    'ADDED_EDUCATION_LEVEL',
    'ADDED_CLASS',
    'ADDED_SUBJECT',
    'REMOVED_SUBJECT',
    'RENAMED_SUBJECT',
    'ADDED_THEME',
    'REMOVED_THEME',
    'ADDED_TOPIC',
    'REMOVED_TOPIC',
    'MODIFIED_OBJECTIVE',
    'CHANGED_COMPETENCY',
    'CHANGED_ASSESSMENT',
  ] as CurriculumChangeClassification[]) {
    assert.ok(types.has(requiredType), `Expected diff to classify ${requiredType}; got ${[...types].join(', ')}`);
  }
  assert.ok(changes.every(c => c.editorialReviewStatus === 'AWAITING_EDITORIAL_REVIEW'));

  // Durable job reliability: partial failure, duplicate SHA-256 skip, idempotency, retry, and document reprocessing
  const fixture = await startFixtureServer();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nerdc-acq-test-'));
  try {
    const store = new InMemoryCurriculumAcquisitionStore();
    const docStore = new LocalDevTestCurriculumDocumentStore({ rootDir: tmpDir });
    const httpClient = new NerdcHttpClient({
      minDelayBetweenHostRequestsMs: 0,
      maxRetries: 0,
      baseBackoffMs: 5,
      urlValidationOptions: LOCAL_TEST_URL_OPTS,
    });
    const orchestrator = new CurriculumAcquisitionOrchestrator({
      store,
      documentStore: docStore,
      httpClient,
      urlValidationOptions: LOCAL_TEST_URL_OPTS,
      getBaselineSnapshot: async () => baseline,
    });

    await orchestrator.registerOfficialSource({
      sourceId: 'src-test-viewer',
      sourcePageUrl: `${fixture.baseUrl}/CurriculumView.aspx`,
      educationLevelCode: 'all',
      documentType: 'html_curriculum_viewer',
      retrievalMethod: 'http_html_get',
      sourceNotes: 'Test Viewer',
    });
    await orchestrator.registerOfficialSource({
      sourceId: 'src-test-pdf',
      sourcePageUrl: `${fixture.baseUrl}/docs/Basic-and-Senior-Secondary-Curriculum.pdf`,
      educationLevelCode: 'all',
      documentType: 'pdf_document',
      retrievalMethod: 'http_document_download',
      sourceNotes: 'Test PDF',
    });
    await orchestrator.registerOfficialSource({
      sourceId: 'src-test-failing',
      sourcePageUrl: `${fixture.baseUrl}/structured-curriculum.json`,
      educationLevelCode: 'primary',
      documentType: 'structured_json',
      retrievalMethod: 'http_structured_api',
      sourceNotes: 'Transiently Failing Source',
    });

    // Simulate one failing source -> job MUST report PARTIAL_SUCCESS, never COMPLETED
    fixture.setFailMode('/structured-curriculum.json', '500');
    const partialJob = await orchestrator.runAcquisitionJob({
      jobType: 'ANNUAL_FULL_ACQUISITION',
      triggerMode: 'MANUAL_ADMIN',
      actor: 'qa-admin@curriculumserver.local',
      idempotencyKey: 'idem-job-1',
    });
    assert.equal(partialJob.status, 'PARTIAL_SUCCESS', 'Partial failures must honestly report PARTIAL_SUCCESS');
    assert.equal(partialJob.partialFailures.length, 1);
    assert.ok(partialJob.downloadedCount >= 2);

    // Same idempotency key returns existing job without creating duplicate run
    const idemRepeat = await orchestrator.runAcquisitionJob({
      jobType: 'ANNUAL_FULL_ACQUISITION',
      triggerMode: 'MANUAL_ADMIN',
      actor: 'qa-admin@curriculumserver.local',
      idempotencyKey: 'idem-job-1',
    });
    assert.equal(idemRepeat.jobId, partialJob.jobId);

    // Recover failing source and retry/resume the job -> completes remaining source cleanly
    fixture.setFailMode('/structured-curriculum.json', 'ok');
    const retriedJob = await orchestrator.resumeOrRetryJob(partialJob.jobId, 'qa-admin@curriculumserver.local');
    assert.equal(retriedJob.status, 'COMPLETED', 'Resumed job should finish once transient source recovers');
    const docsAfterFirstFull = await orchestrator.listDocuments();

    // Second full run over unchanged sources detects duplicate SHA-256 and skips redundant re-writes
    const secondRun = await orchestrator.runAcquisitionJob({
      jobType: 'ANNUAL_FULL_ACQUISITION',
      triggerMode: 'ANNUAL_SCHEDULE',
      actor: 'qa-admin@curriculumserver.local',
      idempotencyKey: 'idem-job-2',
    });
    assert.equal(secondRun.status, 'COMPLETED');
    const docsAfterSecondFull = await orchestrator.listDocuments();
    assert.equal(
      docsAfterSecondFull.length,
      docsAfterFirstFull.length,
      'Unchanged documents must be deduplicated by SHA-256 without creating duplicate records',
    );

    // Document reprocessing from durable immutable storage works without re-fetching network
    const docs = await orchestrator.listDocuments();
    assert.ok(docs.length >= 2);
    const integrity = await orchestrator.verifyDocumentIntegrity(docs[0].id);
    assert.equal(integrity.verified, true);
    const reprocessed = await orchestrator.reprocessAcquiredDocument(docs[0].id, 'qa-admin@curriculumserver.local');
    assert.equal(reprocessed.document.id, docs[0].id);
    assert.ok(reprocessed.artifact.id);
  } finally {
    await fixture.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// SUITE 17.4: IMMUTABLE STORAGE, TAMPER DETECTION & PRODUCTION FAIL-CLOSED
// ============================================================================
test('17.4 Storage immutability, overwrite/delete prevention, tamper detection & production fail-closed', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nerdc-store-test-'));
  try {
    const store = new LocalDevTestCurriculumDocumentStore({ rootDir: tmpDir });
    const originalBytes = buildValidFlatePdfFixture(['Immutable NERDC Original PDF Content']);
    const sha256 = crypto.createHash('sha256').update(originalBytes).digest('hex');

    const stored = await store.putImmutableDocument({
      sha256Checksum: sha256,
      originalFilename: 'nerdc-primary1-math.pdf',
      contentType: 'application/pdf',
      rawBytes: originalBytes,
    });
    assert.equal(stored.alreadyExisted, false);
    assert.equal(stored.sha256Checksum, sha256);

    const duplicate = await store.putImmutableDocument({
      sha256Checksum: sha256,
      originalFilename: 'nerdc-primary1-math.pdf',
      contentType: 'application/pdf',
      rawBytes: originalBytes,
    });
    assert.equal(duplicate.alreadyExisted, true);

    await assert.rejects(
      () => store.deleteImmutableDocument(stored.storageObjectKey),
      /IMMUTABLE_DOCUMENT_DELETE_FORBIDDEN/,
    );

    const okCheck = await store.verifyDocumentChecksum(stored.storageObjectKey, sha256);
    assert.equal(okCheck.verified, true);

    const diskPath = path.join(tmpDir, stored.storageObjectKey);
    await fs.writeFile(diskPath, Buffer.from('TAMPERED_BYTES'));
    const tamperedCheck = await store.verifyDocumentChecksum(stored.storageObjectKey, sha256);
    assert.equal(tamperedCheck.verified, false, 'Checksum verification MUST detect tampering/corruption');

    // Central Curriculum Server MUST reject Google Cloud Storage bucket provisioning
    // (Supabase is the central database/storage authority; Cloud SQL & GCS are reserved for standalone school instances and SCME)
    assert.throws(
      () =>
        createCurriculumDocumentStoreFromEnv({
          NODE_ENV: 'production',
          CURRICULUM_ARTIFACTS_GCS_BUCKET: 'forbidden-central-gcs-bucket',
        }),
      /CENTRAL_CURRICULUM_GCS_FORBIDDEN/,
      'Central curriculum acquisition must reject GCS bucket configuration',
    );

    assert.throws(
      () =>
        createCurriculumDocumentStoreFromEnv({
          NODE_ENV: 'production',
        }),
      /PRODUCTION_SUPABASE_STORAGE_REQUIRED/,
      'Production must fail closed without Supabase Storage or central Supabase PostgreSQL pool',
    );

    // Supabase PostgreSQL immutable blob store (zero GCS / zero extra bucket required)
    const pgBlobTable = new Map<string, Buffer>();
    const fakeSupabasePool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO central_curriculum.curriculum_document_blobs')) {
          const key = String(params[0]);
          const bytes = params[4] as Buffer;
          if (pgBlobTable.has(key)) {
            return { rowCount: 0, rows: [] };
          }
          pgBlobTable.set(key, Buffer.from(bytes));
          return { rowCount: 1, rows: [{ storage_object_key: key }] };
        }
        if (sql.includes('SELECT raw_bytes')) {
          const key = String(params[0]);
          const bytes = pgBlobTable.get(key);
          return { rowCount: bytes ? 1 : 0, rows: bytes ? [{ raw_bytes: bytes }] : [] };
        }
        return { rowCount: 0, rows: [] };
      },
    };
    const pgStore = createCurriculumDocumentStoreFromEnv(
      { NODE_ENV: 'production' },
      { pool: fakeSupabasePool as never },
    );
    assert.ok(pgStore instanceof SupabasePostgresBlobCurriculumDocumentStore);
    assert.equal(pgStore.provider, 'supabase_postgres');

    const pgFirst = await pgStore.putImmutableDocument({
      sha256Checksum: sha256,
      originalFilename: 'nerdc-primary1-math.pdf',
      contentType: 'application/pdf',
      rawBytes: originalBytes,
    });
    assert.equal(pgFirst.alreadyExisted, false);
    assert.equal(pgFirst.storageProvider, 'supabase_postgres');
    const pgDup = await pgStore.putImmutableDocument({
      sha256Checksum: sha256,
      originalFilename: 'nerdc-primary1-math.pdf',
      contentType: 'application/pdf',
      rawBytes: originalBytes,
    });
    assert.equal(pgDup.alreadyExisted, true);
    assert.equal((await pgStore.verifyDocumentChecksum(pgFirst.storageObjectKey, sha256)).verified, true);
    await assert.rejects(
      () => pgStore.deleteImmutableDocument(pgFirst.storageObjectKey),
      /IMMUTABLE_DOCUMENT_DELETE_FORBIDDEN/,
    );

    // Supabase Storage immutable object store (x-upsert: false)
    const sbObjects = new Map<string, Buffer>();
    const sbFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers['x-upsert'], 'false', 'Supabase Storage upload must enforce x-upsert: false');
        if (sbObjects.has(url)) {
          return new Response(JSON.stringify({ error: 'Duplicate', message: 'The resource already exists' }), {
            status: 409,
          });
        }
        const body = init?.body as Uint8Array;
        sbObjects.set(url, Buffer.from(body));
        return new Response(JSON.stringify({ Key: url }), { status: 200 });
      }
      const existing = sbObjects.get(url);
      if (!existing) return new Response('Not Found', { status: 404 });
      return new Response(new Uint8Array(existing), { status: 200 });
    };
    const sbStore = createCurriculumDocumentStoreFromEnv(
      {
        NODE_ENV: 'production',
        SUPABASE_URL: 'https://example-project.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'supabase_test_service_role_key_1234567890',
        CURRICULUM_ARTIFACTS_SUPABASE_BUCKET: 'central-curriculum-artifacts',
      },
      { fetchImpl: sbFetch },
    );
    assert.ok(sbStore instanceof SupabaseStorageCurriculumDocumentStore);
    assert.equal(sbStore.provider, 'supabase_storage');
    const sbFirst = await sbStore.putImmutableDocument({
      sha256Checksum: sha256,
      originalFilename: 'nerdc-primary1-math.pdf',
      contentType: 'application/pdf',
      rawBytes: originalBytes,
    });
    assert.equal(sbFirst.alreadyExisted, false);
    const sbDup = await sbStore.putImmutableDocument({
      sha256Checksum: sha256,
      originalFilename: 'nerdc-primary1-math.pdf',
      contentType: 'application/pdf',
      rawBytes: originalBytes,
    });
    assert.equal(sbDup.alreadyExisted, true);
    assert.equal((await sbStore.verifyDocumentChecksum(sbFirst.storageObjectKey, sha256)).verified, true);
    await assert.rejects(
      () => sbStore.deleteImmutableDocument(sbFirst.storageObjectKey),
      /IMMUTABLE_DOCUMENT_DELETE_FORBIDDEN/,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// SUITE 17.5: DOWNSTREAM EDUCATIONAL CONSUMERS (PRIMARY 1-6, JSS 1-3, SSS 1-3)
// ============================================================================
test('17.5 Downstream consumers integrate approved curriculum across all 12 classes & fail closed when missing', async () => {
  // 1. Prompt Orchestrator covers Primary 1-6, JSS 1-3, SSS 1-3 and prohibits fabricated NERDC objectives
  const primaryLessonPrompt = buildOrchestratedPrompt('lesson_note', {
    subjectName: 'Mathematics',
    classGrade: 'Primary 1',
    topicTitle: 'Whole Numbers 1-5',
  });
  assert.match(primaryLessonPrompt.systemInstruction, /Primary 1-6/i);
  assert.match(primaryLessonPrompt.systemInstruction, /never invent/i);

  const schemePrompt = buildOrchestratedPrompt('scheme_of_work', {
    subjectName: 'Basic Science',
    classGrade: 'Primary 5',
    term: 'Term 1',
  });
  assert.match(schemePrompt.systemInstruction, /Primary 1-6/i);
  assert.match(schemePrompt.systemInstruction, /Never fabricate/i);

  const advisorPrompt = buildOrchestratedPrompt('curriculum_tutor', {
    question: 'What are the NERDC themes for Primary 4 Mathematics?',
    classContext: 'Primary 4',
  });
  assert.match(advisorPrompt.systemInstruction, /Primary 1-6/i);
  assert.match(advisorPrompt.systemInstruction, /Never fabricate/i);

  // 2. CentralTextbookRetrievalAdapter normalizes SSS 2 -> ['sss 2', 'ss 2']
  const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
  const fakePool = {
    connect: async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        capturedQueries.push({ sql, params });
        return { rows: [] };
      },
      release: () => {},
    }),
  } as unknown as DatabasePool;

  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  if (!prevSecret || prevSecret.length < 32) {
    process.env.CONTROL_PLANE_SECRET = 'test_curriculum_server_verified_secret_key_2026_only';
  }
  try {
    const verifiedTeacher = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: '11111111-1111-4111-8111-111111111111',
        appId: 'app-test-school',
        schoolName: 'Test School',
        subscriptionTier: 'standard',
        status: 'ACTIVE',
        databaseName: 'tenant_test_school',
        storageNamespace: 'tenant-11111111',
        issuer: 'curriculum-server-test',
        audience: 'curriculum-server-api',
        userId: '22222222-2222-4222-8222-222222222222',
        email: 'teacher@school.ng',
        role: 'teacher',
        sessionId: 'sess-test-1',
        permissions: [PERMISSIONS.lessonPlansManage],
        issuedAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
        tokenSignature: 'test-sig',
      },
    });

    const adapter = new CentralTextbookRetrievalAdapter(fakePool);
    await assert.rejects(
      () =>
        adapter.retrieveApprovedTextbookPackage(verifiedTeacher, {
          subjectReferenceId: 'Mathematics',
          classGradeName: 'SSS 2',
        }),
      err => (err as { code?: string })?.code === 'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT',
    );
    const tbQuery = capturedQueries.find(q => q.sql.includes('FROM production.central_textbooks'));
    assert.ok(tbQuery, 'Textbook retrieval query should execute');
    assert.ok(
      Array.isArray(tbQuery.params[1]) &&
        (tbQuery.params[1] as string[]).includes('sss 2') &&
        (tbQuery.params[1] as string[]).includes('ss 2'),
      'Textbook retrieval must match both SSS 2 and legacy SS 2 aliases',
    );

    // 3. LessonPlanningService enforces approved published curriculum via CurriculumRetrievalPort & fails closed when unavailable
    const blockingCurriculumPort: CurriculumRetrievalPort = {
      getSubjectForApprovedPublishedCurriculum: async () => {
        throw new CentralCurriculumError(
          'VALIDATION_ERROR',
          'CURRICULUM_UNAVAILABLE_BLOCKED: No approved published curriculum found for Primary 2.',
        );
      },
      getCurriculumTopicAndObjectiveCounts: async () => ({ totalTopics: 0, totalLearningObjectives: 0 }),
    };

    const lessonSvc = new LessonPlanningService(fakePool, undefined, blockingCurriculumPort);
    const teacherActor = createAuthorizedPrincipal({
      tenant: verifiedTeacher,
      userId: '22222222-2222-4222-8222-222222222222',
      sessionId: 'sess-test-1',
      grants: [
        {
          roleCode: 'teacher',
          permissions: [PERMISSIONS.lessonPlansManage],
          scopes: [],
        },
      ],
    });

    await assert.rejects(
      () =>
        lessonSvc.createLessonPlan(teacherActor, '33333333-3333-4333-8333-333333333333', {
          assignmentId: '44444444-4444-4444-8444-444444444444',
          schoolId: '55555555-5555-4555-8555-555555555555',
          academicSession: '2026/2027',
          term: 'Term 1',
          classId: '66666666-6666-4666-8666-666666666666',
          classGradeName: 'Primary 2',
          subjectId: 'math-primary',
          topicTitle: 'Addition of 2-digit numbers',
          title: 'Primary 2 Addition Lesson',
          noteContent: { body: 'Lesson content' },
        }),
      err => err instanceof LessonPlanningError && err.code === 'CURRICULUM_UNAVAILABLE_BLOCKED',
      'LessonPlanningService must fail closed when approved published curriculum is unavailable',
    );
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
});

// ============================================================================
// SUITE 17.6: GOVERNANCE, EDITORIAL APPROVAL, SCHOOL ADOPTION & ZERO FABRICATION
// ============================================================================
test('17.6 Governance blocks unapproved curriculum, audits editorial review, protects school adoption & removes fake syncs', async () => {
  // 1. Unapproved / draft curriculum MUST be blocked by CurriculumRetrievalAdapter
  const draftRepo = {
    getSubjectDetail: async () => ({
      id: 'sub-pri1-math',
      frameworkId: 'fw-nerdc-9yr-basic',
      curriculumVersionId: 'ver-draft-2026',
      name: 'Mathematics',
      version: {
        id: 'ver-draft-2026',
        status: 'draft',
        editorialApprovalStatus: 'pending',
      },
      themes: [],
    }),
  } as unknown as CentralCurriculumRepository;
  const verifiedTenant = createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: '11111111-1111-4111-8111-111111111111',
      appId: 'app-test-school',
      schoolName: 'Test School',
      subscriptionTier: 'standard',
      status: 'ACTIVE',
      databaseName: 'tenant_test_school',
      storageNamespace: 'tenant-11111111',
      issuer: 'curriculum-server-test',
      audience: 'curriculum-server-api',
      userId: 'u1',
      email: 'u@s.ng',
      role: 'teacher',
      sessionId: 'sess-gov-1',
      permissions: [],
      issuedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      tokenSignature: 'test-sig',
    }
  });
  const retrievalAdapter = new CurriculumRetrievalAdapter(draftRepo);
  await assert.rejects(
    () =>
      retrievalAdapter.getSubjectForApprovedPublishedCurriculum(
        verifiedTenant,
        'sub-pri1-math',
        { classGrade: 'Primary 1' },
      ),
    /must be both 'approved' and 'published'/,
    'Draft/unapproved curriculum must never be served to production consumers',
  );

  // 2. Editorial review audit trail in CurriculumAcquisitionOrchestrator
  const store = new InMemoryCurriculumAcquisitionStore();
  await store.upsertChangeRecord({
    id: 'chg-review-1',
    acquisitionJobId: 'job-1',
    previousVersionId: 'NERDC-BASE-2024',
    proposedVersionId: null,
    educationLevelCode: 'primary',
    classGradeName: 'Primary 3',
    subjectId: 'sub-mth-pri3',
    subjectName: 'Mathematics',
    changeClassification: 'ADDED_TOPIC',
    entityPath: 'subject:MTH/theme:Measurement/topic:Perimeter of Rectangles',
    previousContent: null,
    newContent: { title: 'Perimeter of Rectangles' },
    sourceDocumentId: 'doc-1',
    sourceLocation: 'table:1',
    evidenceChecksum: 'a'.repeat(64),
    detectedAt: new Date().toISOString(),
    validationStatus: 'VALIDATED',
    editorialReviewStatus: 'AWAITING_EDITORIAL_REVIEW',
    reviewedBy: null,
    reviewedAt: null,
    reviewNotes: null,
  });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nerdc-gov-test-'));
  try {
    const orchestrator = new CurriculumAcquisitionOrchestrator({
      store,
      documentStore: new LocalDevTestCurriculumDocumentStore({ rootDir: tmpDir }),
      httpClient: new NerdcHttpClient({ minDelayBetweenHostRequestsMs: 0 }),
    });
    const reviewed = await orchestrator.reviewChangeRecord({
      changeId: 'chg-review-1',
      decision: 'APPROVED',
      reviewerId: 'rev-1',
      reviewerEmail: 'editorial.director@curriculumserver.ng',
      reviewerRole: 'editorial_director',
      notes: 'Verified against official NERDC Primary 3 Mathematics curriculum table.',
    });
    assert.equal(reviewed.editorialReviewStatus, 'APPROVED');
    assert.equal(reviewed.reviewedBy, 'editorial.director@curriculumserver.ng');
    const auditLogs = await store.listEditorialReviews('chg-review-1');
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].decision, 'APPROVED');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // 3. Remediated client worker has ZERO fabricated diffs, ZERO fake history, and autoApplyToTenants === false
  const worker = NerdcAnnualUpdateWorkerService.getInstance();
  assert.equal(worker.getConfig().autoApplyToTenants, false, 'autoApplyToTenants must always be false');
  assert.equal(worker.getSyncHistory().length, 0, 'Sync history must start empty with zero fabricated runs');
  assert.match(worker.getConfig().portalSourceUrl, /www\.nerdc\.org\.ng/);

  // 4. Server NERDC Update Manager has zero hardcoded school tenants and real NERDC source URLs
  const serverSources = serverNerdcUpdateManager.getSources();
  assert.ok(serverSources.length > 0);
  for (const s of serverSources) {
    assert.ok(s.officialUrl.includes('nerdc.org.ng') || s.officialUrl.includes('nerdc.gov.ng'));
    assert.doesNotMatch(s.officialUrl, /\.json$/i);
    assert.notEqual(s.verificationStatus, 'OFFICIAL_VERIFIED');
  }
  const versions = serverNerdcUpdateManager.getGovernedVersions();
  assert.ok(
    versions.every(v => v.sourceDocumentChecksum.length === 64 && v.integrityChecksum.length === 64),
    'Version checksums must be valid 64-hex SHA-256',
  );
});
