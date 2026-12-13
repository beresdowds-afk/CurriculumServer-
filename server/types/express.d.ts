import type { CsTameWorkloadClass } from '../../packages/shared-types/src/cstame';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type {
  VerifiedInternalServicePrincipal,
  VerifiedPlatformPrincipal
} from '../authorization/middleware';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { VerifiedPrivilegedMfaEvidence } from '../security/privilegedMfaAssurance';
import type { SharedServiceAccessDecision } from '../sharedServices/authorization';

export interface PlatformAdminSessionContext {
  readonly sessionId: string;
  readonly adminId: string;
  readonly email: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly surface?: 'curriculum_server' | 'curriculum_flow';
  readonly centralSessionGroupId?: string;
  readonly canAccessCurriculumServer?: boolean;
  readonly canAccessCurriculumFlow?: boolean;
  readonly mfaVerified?: boolean;
}

export interface VerifiedTokenResult {
  readonly valid: boolean;
  readonly context?: TenantSecurityContext;
  readonly error?: string;
}

declare global {
  namespace Express {
    interface Request {
      correlationId?: string;
      trustedTenantContext?: VerifiedTenantPrincipal;
      authorizedPrincipal?: AuthorizedPrincipal;
      tenantContext?: TenantSecurityContext;
      rawBody?: Buffer | string;
      internalServiceIdentity?: VerifiedInternalServicePrincipal;
      applicationInstanceId?: string;
      csTameWorkloadClass?: CsTameWorkloadClass;
      csTameVerifiedTenantId?: string;
      csTameGoverned?: boolean;
      csTameLeaseId?: string;
      platformAdminSession?: PlatformAdminSessionContext;
      verifiedToken?: VerifiedTokenResult;
      platformPrincipal?: VerifiedPlatformPrincipal;
      sharedServiceDecision?: SharedServiceAccessDecision;
      privilegedMfaEvidence?: Readonly<VerifiedPrivilegedMfaEvidence>;
      user?: Partial<TenantSecurityContext> & { subject?: string; name?: string };
    }
  }
}
