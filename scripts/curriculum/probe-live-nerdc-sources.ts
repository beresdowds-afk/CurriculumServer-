/**
 * Live Official NERDC Portal & Document Acquisition Probe.
 *
 * Executes REAL read-only HTTPS GET requests against official public NERDC
 * sources (https://www.nerdc.org.ng and https://nerdc.gov.ng), stores downloaded
 * documents into an ephemeral verification directory, validates SHA-256 hashes,
 * runs the real HTML/PDF extractor, records login-gate boundaries honestly, and
 * emits a truthful JSON report.
 *
 * Strictly separate from repeatable offline/fixture unit tests.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildOfficialNerdcSeedSources,
} from '../../server/curriculum/acquisition/nerdcSourceRegistry';
import {
  NerdcHttpClient,
  NerdcHttpRetrievalError,
} from '../../server/curriculum/acquisition/nerdcHttpClient';
import {
  extractCurriculumFromDocument,
  validateExtractedArtifact,
} from '../../server/curriculum/acquisition/nerdcPortalDiscoveryAndExtractor';
import {
  LocalDevTestCurriculumDocumentStore,
} from '../../server/curriculum/acquisition/curriculumDocumentStore';
import {
  ALL_NIGERIAN_CLASS_LEVELS,
  type AcquiredSourceDocumentRecord,
} from '../../server/curriculum/acquisition/curriculumAcquisitionTypes';

interface LiveProbeEntry {
  sourceId: string;
  url: string;
  status: 'SUCCEEDED' | 'AUTH_REQUIRED' | 'FAILED';
  httpStatus: number | null;
  finalResolvedUrl: string | null;
  contentType: string | null;
  contentLength: number | null;
  sha256Checksum: string | null;
  documentFormat: string | null;
  validationStatus: string | null;
  extractionConfidence: number | null;
  discoveredClassCount: number;
  discoveredClasses: string[];
  discoveredSubjectCount: number;
  discoveredPdfLinks: string[];
  authGatedLinksCount: number;
  extractedTextChars: number;
  notes: string[];
}

async function main(): Promise<void> {
  const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nerdc-live-probe-'));
  const docStore = new LocalDevTestCurriculumDocumentStore({ rootDir: probeDir });
  const httpClient = new NerdcHttpClient({
    timeoutMs: 25000,
    maxRetries: 2,
    baseBackoffMs: 500,
    minDelayBetweenHostRequestsMs: 300,
  });

  const seeds = buildOfficialNerdcSeedSources();
  const results: LiveProbeEntry[] = [];
  const discoveredPdfUrls = new Set<string>();
  const allDiscoveredClasses = new Set<string>();
  const allDiscoveredSubjects = new Set<string>();

  try {
    for (const seed of seeds) {
      const targetUrl = seed.discoveredDocumentUrl || seed.sourcePageUrl;
      try {
        const res = await httpClient.retrieve(targetUrl);
        const stored = await docStore.putImmutableDocument({
          sha256Checksum: res.sha256Checksum,
          originalFilename: res.originalFilename,
          contentType: res.contentType,
          rawBytes: res.rawBytes,
        });
        const verified = await docStore.verifyDocumentChecksum(
          stored.storageObjectKey,
          res.sha256Checksum,
        );

        const nowIso = new Date().toISOString();
        const docRecord: AcquiredSourceDocumentRecord = {
          id: crypto.randomUUID(),
          sourceId: seed.sourceId,
          acquisitionJobId: null,
          authorityId: seed.authorityId,
          frameworkId: null,
          curriculumVersionId: null,
          originalFilename: res.originalFilename,
          originalUrl: res.originalUrl,
          finalResolvedUrl: res.finalResolvedUrl,
          sourcePageUrl: seed.sourcePageUrl,
          retrievedAt: res.retrievedAt,
          publicationDate: null,
          httpStatus: res.httpStatus,
          contentType: res.contentType,
          contentLength: res.contentLength,
          sha256Checksum: res.sha256Checksum,
          documentFormat: res.documentFormat,
          educationLevelCode: seed.educationLevelCode,
          classGradeName: seed.classGradeName,
          subjectName: seed.subjectName,
          storageProvider: stored.storageProvider,
          storageBucket: stored.storageBucket,
          storageObjectKey: stored.storageObjectKey,
          processingStatus: 'STORED',
          extractedTextStorageKey: null,
          extractionMethod: null,
          extractionConfidence: null,
          validationErrors: [],
          metadata: {},
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const extracted = extractCurriculumFromDocument(docRecord, res.rawBytes);
        const validated = validateExtractedArtifact(docRecord, extracted.artifact, res.rawBytes);
        const ns = validated.normalizedStructure;

        for (const cls of ns.discoveredClasses) allDiscoveredClasses.add(cls);
        for (const sub of ns.discoveredSubjects) allDiscoveredSubjects.add(sub);
        const pdfLinks = ns.discoveredDocumentLinks
          .filter(l => l.url.toLowerCase().endsWith('.pdf'))
          .map(l => l.url);
        for (const pdfUrl of pdfLinks) discoveredPdfUrls.add(pdfUrl);

        results.push({
          sourceId: seed.sourceId,
          url: targetUrl,
          status: 'SUCCEEDED',
          httpStatus: res.httpStatus,
          finalResolvedUrl: res.finalResolvedUrl,
          contentType: res.contentType,
          contentLength: res.contentLength,
          sha256Checksum: res.sha256Checksum,
          documentFormat: res.documentFormat,
          validationStatus: validated.validationStatus,
          extractionConfidence: validated.extractionConfidence,
          discoveredClassCount: ns.discoveredClasses.length,
          discoveredClasses: ns.discoveredClasses,
          discoveredSubjectCount: ns.discoveredSubjects.length,
          discoveredPdfLinks: pdfLinks.slice(0, 10),
          authGatedLinksCount: ns.authGatedLinks.length,
          extractedTextChars: extracted.rawExtractedText.length,
          notes: [
            `Immutable storage verified=${verified.verified} (${verified.byteLength} bytes)`,
            ...ns.documentNotes.slice(0, 2),
            ...validated.validationAnomalies.slice(0, 3),
          ],
        });
      } catch (err: unknown) {
        if (err instanceof NerdcHttpRetrievalError && err.code === 'NERDC_AUTH_REQUIRED') {
          results.push({
            sourceId: seed.sourceId,
            url: targetUrl,
            status: 'AUTH_REQUIRED',
            httpStatus: err.httpStatus ?? null,
            finalResolvedUrl: err.finalUrl ?? null,
            contentType: null,
            contentLength: null,
            sha256Checksum: null,
            documentFormat: null,
            validationStatus: 'FAILED',
            extractionConfidence: null,
            discoveredClassCount: 0,
            discoveredClasses: [],
            discoveredSubjectCount: 0,
            discoveredPdfLinks: [],
            authGatedLinksCount: 0,
            extractedTextChars: 0,
            notes: [err.message],
          });
        } else {
          results.push({
            sourceId: seed.sourceId,
            url: targetUrl,
            status: 'FAILED',
            httpStatus: err instanceof NerdcHttpRetrievalError ? err.httpStatus ?? null : null,
            finalResolvedUrl: err instanceof NerdcHttpRetrievalError ? err.finalUrl ?? null : null,
            contentType: null,
            contentLength: null,
            sha256Checksum: null,
            documentFormat: null,
            validationStatus: 'FAILED',
            extractionConfidence: null,
            discoveredClassCount: 0,
            discoveredClasses: [],
            discoveredSubjectCount: 0,
            discoveredPdfLinks: [],
            authGatedLinksCount: 0,
            extractedTextChars: 0,
            notes: [err instanceof Error ? err.message : String(err)],
          });
        }
      }
    }

    const summary = {
      executedAt: new Date().toISOString(),
      probeMode: 'LIVE_OFFICIAL_NERDC_PUBLIC_PORTALS',
      totalProbed: results.length,
      succeededCount: results.filter(r => r.status === 'SUCCEEDED').length,
      authRequiredCount: results.filter(r => r.status === 'AUTH_REQUIRED').length,
      failedCount: results.filter(r => r.status === 'FAILED').length,
      all12ClassesDiscovered: ALL_NIGERIAN_CLASS_LEVELS.every(c => allDiscoveredClasses.has(c)),
      discoveredClasses: [...allDiscoveredClasses],
      discoveredSubjectCount: allDiscoveredSubjects.size,
      sampleDiscoveredSubjects: [...allDiscoveredSubjects].slice(0, 25),
      discoveredPdfUrlsCount: discoveredPdfUrls.size,
      entries: results,
    };

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await fs.rm(probeDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error('Live NERDC probe failed:', err);
  process.exit(1);
});
