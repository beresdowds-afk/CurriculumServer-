import type { SchoolHomepageAccessPolicy } from '../types/homepageEngine';

const ICT_STAFF_ROLES = new Set([
  'ict_system_admin',
  'ict_system_administrator',
  'ict_technician'
]);

const PRINCIPAL_ROLES = new Set([
  'principal',
  'principal_admin',
  'principal_administrator'
]);

export function normalizeRoleKey(role?: string | null): string {
  return typeof role === 'string' ? role.trim().toLowerCase() : '';
}

export function isSuperAdminRole(role?: string | null): boolean {
  return normalizeRoleKey(role) === 'super_admin';
}

export function isProprietorRole(role?: string | null): boolean {
  return normalizeRoleKey(role) === 'proprietor';
}

export function isIctStaffRole(role?: string | null): boolean {
  return ICT_STAFF_ROLES.has(normalizeRoleKey(role));
}

export function isPrincipalRole(role?: string | null): boolean {
  return PRINCIPAL_ROLES.has(normalizeRoleKey(role));
}

export interface EvaluateHomepageAccessInput {
  role?: string | null;
  email?: string | null;
  assignedAdminRoles?: string[] | null;
  isProprietorDoublingAsPrincipal?: boolean;
  proprietorEmail?: string | null;
}

/**
 * Authoritative footer & landing page access policy:
 * 1. Platform landing footers (Curriculum Server & Curriculum Flow): Super Admin ONLY.
 * 2. Provisioned school instance "Edit Footer" & landing page edits:
 *    - School Proprietor: direct edit & publish, plus approves/rejects ICT submissions.
 *    - ICT Staff: can edit footer & landing page drafts, ALWAYS subject to Proprietor approval before going public.
 *    - School Principal: DENIED, EXCEPT when the Proprietor doubles as the Principal (grants Proprietor authority).
 *    - All other roles (including standalone Principal, Super Admin, teachers, students, parents, visitors): DENIED on school-instance footer editing.
 */
export function evaluateSchoolHomepageAccess(
  input: EvaluateHomepageAccessInput
): SchoolHomepageAccessPolicy {
  const role = normalizeRoleKey(input.role);
  const assigned = new Set((input.assignedAdminRoles || []).map(r => normalizeRoleKey(r)));
  const actorEmail = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  const propEmail = typeof input.proprietorEmail === 'string' ? input.proprietorEmail.trim().toLowerCase() : '';

  const canEditPlatformFooters = isSuperAdminRole(role);

  const emailMatchesProprietor = Boolean(actorEmail && propEmail && actorEmail === propEmail);
  const holdsDualProprietorPrincipal =
    Boolean(input.isProprietorDoublingAsPrincipal) ||
    (isPrincipalRole(role) && (assigned.has('proprietor') || emailMatchesProprietor)) ||
    (isProprietorRole(role) && Array.from(PRINCIPAL_ROLES).some(r => assigned.has(r)));

  const hasProprietorAuthority =
    isProprietorRole(role) ||
    (isPrincipalRole(role) && holdsDualProprietorPrincipal);

  const isIctOnly = isIctStaffRole(role) && !hasProprietorAuthority;

  const canEditInstanceFooter = hasProprietorAuthority || isIctOnly;
  const canEditInstanceLandingPage = hasProprietorAuthority || isIctOnly;
  const requiresProprietorApproval = isIctOnly;
  const canApprovePendingChanges = hasProprietorAuthority;

  let denialReason: string | undefined;
  if (!canEditInstanceFooter) {
    if (isPrincipalRole(role)) {
      denialReason =
        'Access to Edit Footer for provisioned school instances is restricted to the School Proprietor and ICT staff, except when the Proprietor doubles as the Principal.';
    } else if (canEditPlatformFooters) {
      denialReason =
        'Platform Super Admins manage Curriculum Server and Curriculum Flow platform footers. Provisioned school instance footers are restricted to the School Proprietor and ICT staff.';
    } else {
      denialReason =
        'Access to Edit Footer for this school instance is restricted to the School Proprietor and ICT staff.';
    }
  }

  return {
    canEditPlatformFooters,
    canEditInstanceFooter,
    canEditInstanceLandingPage,
    requiresProprietorApproval,
    canApprovePendingChanges,
    isProprietorDoublingAsPrincipal: holdsDualProprietorPrincipal,
    denialReason
  };
}
