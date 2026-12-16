import fs from 'fs';
import path from 'path';
import { lazySingleton } from './lazySingleton';
import { ClassGrade } from '../src/types';
import { TamperEvidentAuditService } from '../src/services/tamperEvidentAuditService';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from './security/durablePersistenceGuard';

const DEFAULT_TRANSFER_DIR = path.join(process.cwd(), 'data', 'transfers');

export interface InterSchoolTransferManagerOptions {
  baseDir?: string;
}

export interface InterSchoolTransferApplication {
  transferId: string;
  studentName: string;
  currentClass: ClassGrade;
  targetSchoolName: string;
  previousSchoolName: string;
  previousSchoolState: string;
  reasonForTransfer: string;
  parentPhone: string;
  parentEmail: string;
  previousAdmissionNo?: string;
  transferCertificateCode: string;
  status: 'pending_clearance' | 'approved' | 'rejected' | 'enrolled';
  submittedAt: string;
  reviewedAt?: string;
  reviewerNotes?: string;
}

/**
 * @deprecated RETIRED — Curriculum Server does NOT handle interschool student transfers.
 * Student school lifecycles end strictly via (Route A) full school cycle completion or
 * (Route B) Principal-approved official transcript (server/students/studentTranscriptService.ts).
 * Retained unmounted solely for legacy WP5 filesystem-persistence guard unit tests.
 */
export class InterSchoolTransferManager {
  public static readonly RETIRED_PRODUCT_BOUNDARY = 'INTERSCHOOL_TRANSFER_NOT_SUPPORTED';
  private static instance: InterSchoolTransferManager;
  private readonly transferDir: string;
  private readonly transferStoreFile: string;
  private applications: InterSchoolTransferApplication[] = [];

  public constructor(options?: InterSchoolTransferManagerOptions) {
    this.transferDir = options?.baseDir ? path.resolve(options.baseDir) : DEFAULT_TRANSFER_DIR;
    this.transferStoreFile = path.join(this.transferDir, 'inter_school_transfers.json');
    if (!isProductionPersistenceMode()) {
      this.ensureStorage();
      this.loadPersistence();
    }
  }

  public static getInstance(): InterSchoolTransferManager {
    if (!InterSchoolTransferManager.instance) {
      InterSchoolTransferManager.instance = new InterSchoolTransferManager();
    }
    return InterSchoolTransferManager.instance;
  }

  private ensureStorage(): void {
    if (!fs.existsSync(this.transferDir)) {
      fs.mkdirSync(this.transferDir, { recursive: true, mode: 0o700 });
    }
  }

  private loadPersistence(): void {
    try {
      if (fs.existsSync(this.transferStoreFile)) {
        this.applications = JSON.parse(fs.readFileSync(this.transferStoreFile, 'utf8'));
      }
    } catch (_e) {
      this.applications = [];
    }
  }

  private savePersistence(): void {
    assertDurablePersistenceAllowed('InterSchoolTransferManager', this.transferStoreFile);
    try {
      this.ensureStorage();
      fs.writeFileSync(this.transferStoreFile, JSON.stringify(this.applications, null, 2), 'utf8');
    } catch (e) {
      console.error('Failed to save inter-school transfer applications:', e);
    }
  }

  public submitTransfer(data: {
    studentName: string;
    currentClass: ClassGrade;
    targetSchoolName: string;
    previousSchoolName: string;
    previousSchoolState: string;
    reasonForTransfer: string;
    parentPhone: string;
    parentEmail: string;
    previousAdmissionNo?: string;
  }): InterSchoolTransferApplication {
    assertDurablePersistenceAllowed('InterSchoolTransferManager', this.transferStoreFile);
    const transferId = `TRF-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;
    const transferCertificateCode = `CERT-TRF-${Math.floor(100000 + Math.random() * 900000)}`;

    const newApp: InterSchoolTransferApplication = {
      transferId,
      studentName: data.studentName,
      currentClass: data.currentClass,
      targetSchoolName: data.targetSchoolName,
      previousSchoolName: data.previousSchoolName,
      previousSchoolState: data.previousSchoolState,
      reasonForTransfer: data.reasonForTransfer,
      parentPhone: data.parentPhone,
      parentEmail: data.parentEmail,
      previousAdmissionNo: data.previousAdmissionNo,
      transferCertificateCode,
      status: 'pending_clearance',
      submittedAt: new Date().toISOString()
    };

    this.applications.unshift(newApp);
    this.savePersistence();

    TamperEvidentAuditService.logPlatformAction({
      actor: data.parentPhone,
      actorRole: 'parent',
      tenantId: 'platform_control_plane',
      action: 'security_profile_applied',
      target: `transfer:${transferId}:submitted`,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Inter-school transfer application submitted for student ${data.studentName} (${data.currentClass}) from ${data.previousSchoolName} to ${data.targetSchoolName}`,
      ipAddress: '127.0.0.1'
    });

    return newApp;
  }

  public getTransfers(): InterSchoolTransferApplication[] {
    return this.applications;
  }

  public getTransferById(transferId: string): InterSchoolTransferApplication | undefined {
    return this.applications.find(t => t.transferId === transferId);
  }

  public reviewTransfer(transferId: string, status: 'approved' | 'rejected' | 'enrolled', reviewerNotes?: string): InterSchoolTransferApplication | null {
    assertDurablePersistenceAllowed('InterSchoolTransferManager', this.transferStoreFile);
    const app = this.getTransferById(transferId);
    if (!app) return null;

    app.status = status;
    app.reviewedAt = new Date().toISOString();
    if (reviewerNotes) app.reviewerNotes = reviewerNotes;

    this.savePersistence();
    return app;
  }
}

export const interSchoolTransferManager = lazySingleton(() => InterSchoolTransferManager.getInstance());
