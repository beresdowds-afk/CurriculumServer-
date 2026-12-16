import fs from 'fs';
import path from 'path';
import { lazySingleton } from './lazySingleton';
import { TenantSchoolApp } from '../src/types';
import { INITIAL_PROVISIONED_TENANTS, INITIAL_CLONED_TENANTS, INITIAL_SAAS_METRICS } from '../src/mockCurriculumServerData';
import { MOCK_STUDENT_PROFILES } from '../src/data/curriculumFlowData';
import { SchoolStudentSummary, SchoolInstanceProfileResponse } from '../packages/shared-types/src/apiContracts';
import { TamperEvidentAuditService } from '../src/services/tamperEvidentAuditService';
import { StorageAndDatabaseManager } from './storageAndDatabaseManager';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from './security/durablePersistenceGuard';

const DEFAULT_DATA_DIR = path.join(process.cwd(), 'data');

export interface ServerSchoolManagerOptions {
  baseDir?: string;
}

export class ServerSchoolManager {
  private static instance: ServerSchoolManager;
  private readonly dataDir: string;
  private readonly tenantsFile: string;
  private readonly studentsFile: string;
  private tenants: TenantSchoolApp[] = [];
  private students: SchoolStudentSummary[] = [];

  public constructor(options?: ServerSchoolManagerOptions) {
    this.dataDir = options?.baseDir ? path.resolve(options.baseDir) : DEFAULT_DATA_DIR;
    this.tenantsFile = path.join(this.dataDir, 'tenants.json');
    this.studentsFile = path.join(this.dataDir, 'students.json');
    this.loadPersistence();
  }

  public static getInstance(): ServerSchoolManager {
    if (!ServerSchoolManager.instance) {
      ServerSchoolManager.instance = new ServerSchoolManager();
    }
    return ServerSchoolManager.instance;
  }

  private loadPersistence(): void {
    if (isProductionPersistenceMode()) {
      this.tenants = [];
      this.students = [];
      return;
    }
    try {
      if (fs.existsSync(this.tenantsFile)) {
        const rawTenants: TenantSchoolApp[] = JSON.parse(fs.readFileSync(this.tenantsFile, 'utf8'));
        const seen = new Set<string>();
        this.tenants = rawTenants.filter(t => {
          if (!t.id || seen.has(t.id)) return false;
          seen.add(t.id);
          return true;
        });
        if (this.tenants.length !== rawTenants.length) {
          this.saveTenants();
        }
      } else {
        const seen = new Set<string>();
        this.tenants = [...INITIAL_PROVISIONED_TENANTS, ...INITIAL_CLONED_TENANTS]
          .filter(t => {
            if (!t.id || seen.has(t.id)) return false;
            seen.add(t.id);
            return true;
          })
          .map(t => JSON.parse(JSON.stringify(t)));
        this.saveTenants();
      }

      if (fs.existsSync(this.studentsFile)) {
        this.students = JSON.parse(fs.readFileSync(this.studentsFile, 'utf8'));
      } else {
        // Seed default students mapped to initial tenants
        const initialTenantId = this.tenants[0]?.id || 'tenant_apex_001';
        this.students = (MOCK_STUDENT_PROFILES as Array<{
          studentId?: string;
          id?: string;
          admissionNumber?: string;
          studentName?: string;
          name?: string;
          classGrade?: string;
          gender?: string;
          parentName?: string;
          parentPhone?: string;
          parentGuardian?: { name?: string; phone?: string };
          bursaryStatus?: { outstandingBalanceNgn?: number };
        }>).map((s, idx) => ({
          id: s.studentId || s.id || `stu_${idx + 1}`,
          tenantId: initialTenantId,
          admissionNumber: s.admissionNumber || `ADM-2026-${1000 + idx}`,
          fullName: s.studentName || s.name || `Student ${idx + 1}`,
          classGrade: s.classGrade || 'SS 2',
          gender: s.gender || (idx % 2 === 0 ? 'Female' : 'Male'),
          parentName: s.parentName || s.parentGuardian?.name || 'Alhaji & Mrs. Mustapha',
          parentPhone: s.parentPhone || s.parentGuardian?.phone || '+234 803 123 4567',
          status: 'Active' as const,
          feeStatus: (s.bursaryStatus?.outstandingBalanceNgn === 0 ? 'Paid' : 'Pending') as 'Paid' | 'Pending'
        }));
        this.saveStudents();
      }

    } catch (e) {
      console.error('Error loading ServerSchoolManager persistence:', e);
      this.tenants = INITIAL_PROVISIONED_TENANTS.map(t => JSON.parse(JSON.stringify(t)));
    }
  }

  private saveTenants(): void {
    assertDurablePersistenceAllowed('ServerSchoolManager', this.tenantsFile);
    try {
      if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.tenantsFile, JSON.stringify(this.tenants, null, 2), 'utf8');
    } catch (e) {
      console.error('Error saving tenants:', e);
    }
  }

  private saveStudents(): void {
    assertDurablePersistenceAllowed('ServerSchoolManager', this.studentsFile);
    try {
      if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.studentsFile, JSON.stringify(this.students, null, 2), 'utf8');
    } catch (e) {
      console.error('Error saving students:', e);
    }
  }

  // =============================================================
  // TENANT MANAGEMENT METHODS
  // =============================================================

  public getTenants(): TenantSchoolApp[] {
    return this.tenants;
  }

  public getTenantById(tenantId: string): TenantSchoolApp | undefined {
    return this.tenants.find(t => t.id === tenantId || t.appId === tenantId);
  }

  public getSchoolProfile(tenantId: string): SchoolInstanceProfileResponse | undefined {
    const tenant = this.getTenantById(tenantId);
    if (!tenant) return undefined;

    return {
      tenantId: tenant.id,
      appId: tenant.appId,
      schoolName: tenant.schoolName,
      tagline: tenant.brandProfile?.motto || 'Excellence in Academics & Moral Guidance',
      subdomain: tenant.subdomain,
      domain: (tenant as TenantSchoolApp & { domain?: string }).domain || tenant.customDomain || `${tenant.subdomain}.curriculumflow.com.ng`,
      principalName: tenant.principalName,
      studentCapacity: tenant.studentCapacity,
      enrolledStudentsCount: tenant.activeStudentsCount,
      facultyCount: tenant.facultyCount,
      enabledFeatures: tenant.enabledFeatures,
      storageStrategy: 'unverified',
      databaseIsolation: 'unverified',
      status: tenant.status === 'active' ? 'ACTIVE' : 'SUSPENDED'
    };
  }

  public provisionTenant(data: {
    schoolName: string;
    subdomain: string;
    state: string;
    lga: string;
    businessModel: 'monthly' | 'yearly' | 'lease_to_own';
    studentCapacity: number;
    principalName: string;
    principalEmail: string;
    principalPhone: string;
    enabledModules: string[];
    storageStrategy?: 'private_drive' | 'platform_storage' | 'hybrid';
    databaseStrategy?: 'shared_schema_isolated' | 'dedicated_database' | 'dedicated_customer_gcp_project';
    provisionedByRole?: 'proprietor' | 'principal';
    proprietorName?: string;
    proprietorEmail?: string;
    proprietorPhone?: string;
    isPrincipalAlsoIctTechnician?: boolean;
    ictTechnicianAppointedBy?: 'proprietor' | 'principal';
    ictTechnicianAppointedByName?: string;
    principalAppointedBy?: 'proprietor' | 'self_provisioned';
  }): TenantSchoolApp {
    assertDurablePersistenceAllowed('ServerSchoolManager', this.tenantsFile);
    const id = `tenant_${data.subdomain.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}_${Date.now().toString(36)}`;
    const randNum = Math.floor(100 + Math.random() * 900);
    const appId = `CF-${data.state.slice(0, 3).toUpperCase()}-${randNum}`;

    const enabledFeaturesMap: Record<string, boolean> = {
      ai_curriculum_advisor: data.enabledModules.includes('ai_curriculum_advisor'),
      adaptive_remedial_engine: data.enabledModules.includes('adaptive_remedial_engine'),
      biometric_rfid_gate: data.enabledModules.includes('biometric_rfid_gate'),
      secure_cbt_lockdown: data.enabledModules.includes('secure_cbt_lockdown'),
      bursary_psp_multi_split: data.enabledModules.includes('bursary_psp_multi_split'),
      parent_ward_security_hub: data.enabledModules.includes('parent_ward_security_hub'),
      custom_domain_whitelabel: data.enabledModules.includes('custom_domain_whitelabel'),
      hybrid_offline_sync: data.enabledModules.includes('hybrid_offline_sync'),
      whatsapp_sms_broadcast: data.enabledModules.includes('whatsapp_sms_broadcast'),
      spanner_audit_trail: data.enabledModules.includes('spanner_audit_trail')
    };

    const newTenant = {
      id,
      appId,
      schoolName: data.schoolName,
      subdomain: `${data.subdomain}.curriculumflow.com.ng`,
      domain: `${data.subdomain}.sch.ng`,
      locationState: data.state,
      lga: data.lga,
      studentCapacity: data.studentCapacity,
      activeStudentsCount: 0,
      facultyCount: 15,
      principalName: data.principalName,
      principalEmail: data.principalEmail,
      principalPhone: data.principalPhone,
      businessModel: data.businessModel,
      billingCycle: data.businessModel === 'yearly' ? 'yearly' : 'monthly',
      status: 'active',
      subscriptionTier: data.businessModel === 'lease_to_own' ? 'Apex Enterprise' : 'Pro College',
      enabledFeatures: enabledFeaturesMap as unknown as TenantSchoolApp['enabledFeatures'],
      provisionedAt: new Date().toISOString(),
      provisionedByRole: data.provisionedByRole || 'proprietor',
      proprietorName: data.proprietorName || (data.provisionedByRole === 'proprietor' ? data.principalName : undefined),
      proprietorEmail: data.proprietorEmail || (data.provisionedByRole === 'proprietor' ? data.principalEmail : undefined),
      proprietorPhone: data.proprietorPhone || (data.provisionedByRole === 'proprietor' ? data.principalPhone : undefined),
      isPrincipalAlsoIctTechnician: data.isPrincipalAlsoIctTechnician ?? false,
      principalAppointedBy: data.principalAppointedBy || (data.provisionedByRole === 'proprietor' ? 'proprietor' : 'self_provisioned'),
      ictTechnicianAppointedBy: data.ictTechnicianAppointedBy || (data.isPrincipalAlsoIctTechnician ? 'principal' : undefined),
      ictTechnicianAppointedByName: data.ictTechnicianAppointedByName,
      shardNodeId: `shard-${data.state.slice(0, 3).toLowerCase()}-01`,
      databaseIsolationStrategy: data.databaseStrategy || 'dedicated_database',
      storageStrategy: data.storageStrategy || 'hybrid',
      brandProfile: {
        id: `brand_${id}`,
        schoolName: data.schoolName,
        shortName: data.schoolName.split(' ')[0],
        motto: 'Empowering Next-Generation Scholars',
        establishedYear: 2026,
        schoolType: 'Secondary School',
        accreditationNumber: `NERDC/${data.state.toUpperCase().substring(0, 3)}/2026/PROV`,
        examCentreNumbers: {
          waec: `WAEC/${Math.floor(1000000 + Math.random() * 9000000)}`,
          neco: `NECO/${Math.floor(1000000 + Math.random() * 9000000)}`
        },
        crestLogoUrl: '',
        logoShape: 'shield',
        logoIconType: 'school',
        crestBadgePreset: 'emerald_prestige',
        principalSignatureUrl: '',
        principalName: data.principalName,
        principalTitle: 'Principal & Executive Director',
        stampSealUrl: '',
        watermarkText: `${data.schoolName.toUpperCase()} • OFFICIAL`,
        brandTheme: {
          primaryColor: '#059669',
          secondaryColor: '#0284c7',
          accentColor: '#d97706',
          presetKey: 'emerald_prestige'
        },
        contact: {
          primaryEmail: data.principalEmail,
          admissionsEmail: `admissions@${data.subdomain}.sch.ng`,
          bursaryEmail: `bursar@${data.subdomain}.sch.ng`,
          principalEmail: data.principalEmail,
          primaryPhone: data.principalPhone,
          alternatePhone: '+234 800 000 0000',
          whatsappSupport: data.principalPhone,
          emergencyHelpline: '+234 800 911 0000',
          officialWebsite: `https://${data.subdomain}.sch.ng`,
          studentPortalUrl: `https://${data.subdomain}.curriculumflow.com.ng`
        }
      }
    } as unknown as TenantSchoolApp;

    this.tenants.unshift(newTenant);
    this.saveTenants();

    // Auto-configure storage & database isolation in Phase 7 engine
    StorageAndDatabaseManager.configureDatabaseIsolation(
      newTenant.id,
      newTenant.id,
      newTenant.schoolName,
      data.databaseStrategy || 'dedicated_database'
    );

    StorageAndDatabaseManager.configureCustomerStorage(
      newTenant.id,
      newTenant.id,
      newTenant.schoolName,
      data.storageStrategy || 'hybrid',
      data.storageStrategy === 'private_drive' ? 'google_drive' : 'google_cloud_storage',
      data.storageStrategy === 'hybrid' ? 'google_cloud_storage' : undefined,
      undefined,
      50,
      1825,
      data.principalEmail
    );

    TamperEvidentAuditService.logPlatformAction({
      actor: 'platform_control_plane',
      actorRole: 'super_admin',
      tenantId: newTenant.id,
      tenantSchoolName: newTenant.schoolName,
      action: 'tenant_provisioned',
      target: newTenant.appId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Provisioned instance with ${data.databaseStrategy || 'dedicated_database'} and ${data.storageStrategy || 'hybrid'} storage.`
    });

    return newTenant;
  }

  public toggleTenantStatus(tenantId: string): TenantSchoolApp | undefined {
    assertDurablePersistenceAllowed('ServerSchoolManager', this.tenantsFile);
    const tenant = this.getTenantById(tenantId);
    if (!tenant) return undefined;

    tenant.status = tenant.status === 'active' ? 'suspended' : 'active';
    this.saveTenants();

    TamperEvidentAuditService.logPlatformAction({
      actor: 'platform_control_plane',
      actorRole: 'super_admin',
      tenantId: tenant.id,
      tenantSchoolName: tenant.schoolName,
      action: tenant.status === 'active' ? 'tenant_reactivated' : 'tenant_suspended',
      target: tenant.id,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Instance status updated to: ${tenant.status.toUpperCase()}`
    });

    return tenant;
  }

  public setTenantStatus(tenantId: string, status: 'active' | 'suspended'): TenantSchoolApp | undefined {
    assertDurablePersistenceAllowed('ServerSchoolManager', this.tenantsFile);
    const tenant = this.getTenantById(tenantId);
    if (!tenant) return undefined;

    tenant.status = status;
    this.saveTenants();
    return tenant;
  }

  // =============================================================
  // STUDENT & ATTENDANCE METHODS (TENANT-SCOPED)
  // =============================================================

  public getStudentsByTenant(tenantId: string): SchoolStudentSummary[] {
    const cleanId = tenantId.trim().toLowerCase();
    const matches = this.students.filter(s => s.tenantId.toLowerCase() === cleanId);
    if (matches.length > 0) return matches;
    if (isProductionPersistenceMode()) return [];

    // If tenant has no specific students yet, synthesize a seeded directory for that tenant
    const seeded: SchoolStudentSummary[] = (MOCK_STUDENT_PROFILES as Array<{
      studentName?: string;
      name?: string;
      classGrade?: string;
      gender?: string;
      parentName?: string;
      parentPhone?: string;
      parentGuardian?: { name?: string; phone?: string };
    }>).map((s, idx) => ({
      id: `stu_${cleanId.slice(0, 8)}_${idx + 1}`,
      tenantId: cleanId,
      admissionNumber: `ADM-${new Date().getFullYear()}-${1000 + idx}`,
      fullName: s.studentName || s.name || `Student ${idx + 1}`,
      classGrade: s.classGrade || 'SS 2',
      gender: s.gender || (idx % 2 === 0 ? 'Female' : 'Male'),
      parentName: s.parentName || s.parentGuardian?.name || 'Guardian Records',
      parentPhone: s.parentPhone || s.parentGuardian?.phone || '+234 803 000 0000',
      status: 'Active' as const,
      feeStatus: (idx % 3 === 0 ? 'Pending' : 'Paid') as 'Paid' | 'Pending'
    }));

    this.students.push(...seeded);
    this.saveStudents();
    return seeded;
  }

  public getMetrics() {
    const active = this.tenants.filter(t => t.status === 'active').length;
    const suspended = this.tenants.filter(t => t.status === 'suspended').length;
    const pending = this.tenants.filter(t => (t.status as string) === 'pending' || t.status === 'trialing').length;
    const leaseToOwn = this.tenants.filter(t => t.businessModel === 'lease_to_own').length;
    const studentsTotal = this.tenants.reduce((acc, t) => acc + (t.activeStudentsCount || 800), 0);
    const facultyTotal = this.tenants.reduce((acc, t) => acc + (t.facultyCount || 25), 0);

    return {
      totalTenants: this.tenants.length,
      totalProvisionedTenants: this.tenants.length,
      activeTenants: active,
      trialingTenants: pending,
      leaseToOwnTenants: leaseToOwn,
      totalManagedStudents: studentsTotal,
      activeStudentsAcrossFleet: studentsTotal,
      totalManagedFaculty: facultyTotal,
      monthlyRecurringRevenueNGN: INITIAL_SAAS_METRICS.monthlyRecurringRevenueNGN,
      annualRecurringRevenueNGN: INITIAL_SAAS_METRICS.annualRecurringRevenueNGN,
      totalLeaseEquityPoolNGN: INITIAL_SAAS_METRICS.totalLeaseEquityPoolNGN,
      databaseHealth: 'healthy',
      storageHealth: 'healthy',
      globalUptimePercent: 99.98,
      platformVersion: 'Curriculum Server Multi-Tenant Core v3.0',
      activeInstances: {
        active,
        suspended,
        pending
      }
    };
  }
}

export const serverSchoolManager = lazySingleton(() => ServerSchoolManager.getInstance());
