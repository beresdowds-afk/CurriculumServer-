import { createHash } from 'node:crypto';
import type {
  CentralWebsiteConfiguration,
  CentralWebsiteKey,
  CentralWebsitePermissionKey,
  CentralWebsitePermissions,
  HomepageConfiguration,
  WebsiteMediaAssetKind,
  WebsiteScope
} from '../../src/types/homepageEngine';

export class WebsiteValidationError extends Error {
  public readonly httpStatus = 400 as const;
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WebsiteValidationError';
    this.code = code;
  }
}

export class WebsiteAuthorizationError extends Error {
  public readonly httpStatus = 403 as const;
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WebsiteAuthorizationError';
    this.code = code;
  }
}

export class WebsiteConcurrencyConflictError extends Error {
  public readonly httpStatus = 409 as const;
  public readonly code = 'WEBSITE_CONCURRENCY_CONFLICT' as const;
  public readonly expectedRevision: number;
  public readonly actualRevision: number;

  constructor(expectedRevision: number, actualRevision: number, entityLabel = 'website configuration') {
    super(
      `Concurrent modification conflict on ${entityLabel}: expected revision ${expectedRevision}, but current revision is ${actualRevision}. Refresh the latest draft before saving.`
    );
    this.name = 'WebsiteConcurrencyConflictError';
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

const UNSAFE_HTML_SCRIPT_PATTERN =
  /<\s*\/?\s*(?:script|iframe|object|embed|style|svg|math|form|base|meta|link)\b|on[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i;

const SAFE_URL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:', 'tel:']);

const ALLOWED_MEDIA_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/avif',
  'video/mp4',
  'video/webm'
]);

const ALLOWED_MEDIA_KINDS = new Set<WebsiteMediaAssetKind>([
  'logo',
  'hero_image',
  'screenshot',
  'video_poster',
  'gallery',
  'badge'
]);

export const MAX_WEBSITE_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB

export function assertSafeTextValue(value: string, fieldName: string, maxLength = 4000): string {
  const trimmed = String(value ?? '').trim();
  if (trimmed.length > maxLength) {
    throw new WebsiteValidationError(
      'FIELD_TOO_LONG',
      `${fieldName} exceeds maximum length of ${maxLength} characters.`
    );
  }
  if (UNSAFE_HTML_SCRIPT_PATTERN.test(trimmed)) {
    throw new WebsiteValidationError(
      'UNSAFE_CONTENT_BLOCKED',
      `${fieldName} contains disallowed script or executable HTML content.`
    );
  }
  return trimmed;
}

export function assertSafeOptionalUrl(
  value: string | undefined,
  fieldName: string,
  options?: { allowRelativeHash?: boolean }
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  if (!trimmed) return '';

  if (UNSAFE_HTML_SCRIPT_PATTERN.test(trimmed)) {
    throw new WebsiteValidationError(
      'UNSAFE_URL_BLOCKED',
      `${fieldName} contains an unsafe URL scheme or executable content.`
    );
  }

  if (trimmed.startsWith('#')) {
    if (options?.allowRelativeHash !== false) return trimmed;
    throw new WebsiteValidationError('INVALID_URL', `${fieldName} must be an absolute HTTPS URL or app asset path.`);
  }

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      throw new WebsiteValidationError('UNSAFE_URL_BLOCKED', `${fieldName} may not use protocol-relative URLs.`);
    }
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebsiteValidationError('INVALID_URL', `${fieldName} is not a valid URL.`);
  }

  if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) {
    throw new WebsiteValidationError(
      'UNSAFE_URL_BLOCKED',
      `${fieldName} uses disallowed protocol '${parsed.protocol}'.`
    );
  }

  return trimmed;
}

export function sanitizeSchoolHomepageConfig(config: HomepageConfiguration): HomepageConfiguration {
  const sanitizedBranding = {
    ...config.branding,
    institutionName: assertSafeTextValue(config.branding.institutionName, 'branding.institutionName', 200),
    shortName: assertSafeTextValue(config.branding.shortName, 'branding.shortName', 80),
    tagline: assertSafeTextValue(config.branding.tagline, 'branding.tagline', 300),
    logoUrl: assertSafeOptionalUrl(config.branding.logoUrl, 'branding.logoUrl', { allowRelativeHash: false }),
    faviconUrl: assertSafeOptionalUrl(config.branding.faviconUrl, 'branding.faviconUrl', { allowRelativeHash: false })
  };

  const sanitizedHero = {
    ...config.hero,
    headline: assertSafeTextValue(config.hero.headline, 'hero.headline', 300),
    subheadline: assertSafeTextValue(config.hero.subheadline, 'hero.subheadline', 1000),
    ctaPrimaryText: assertSafeTextValue(config.hero.ctaPrimaryText, 'hero.ctaPrimaryText', 100),
    ctaPrimaryLink: assertSafeOptionalUrl(config.hero.ctaPrimaryLink, 'hero.ctaPrimaryLink') || '#portal-login',
    ctaSecondaryText: config.hero.ctaSecondaryText
      ? assertSafeTextValue(config.hero.ctaSecondaryText, 'hero.ctaSecondaryText', 100)
      : undefined,
    ctaSecondaryLink: assertSafeOptionalUrl(config.hero.ctaSecondaryLink, 'hero.ctaSecondaryLink'),
    backgroundImageUrl: assertSafeOptionalUrl(config.hero.backgroundImageUrl, 'hero.backgroundImageUrl', {
      allowRelativeHash: false
    }),
    backgroundVideoUrl: assertSafeOptionalUrl(config.hero.backgroundVideoUrl, 'hero.backgroundVideoUrl', {
      allowRelativeHash: false
    }),
    badgeText: config.hero.badgeText ? assertSafeTextValue(config.hero.badgeText, 'hero.badgeText', 120) : undefined
  };

  const sanitizedSections = (config.sections || []).map((section, idx) => ({
    ...section,
    title: assertSafeTextValue(section.title, `sections[${idx}].title`, 200),
    subtitle: section.subtitle
      ? assertSafeTextValue(section.subtitle, `sections[${idx}].subtitle`, 500)
      : undefined,
    content: {
      ...section.content,
      description: section.content?.description
        ? assertSafeTextValue(section.content.description, `sections[${idx}].content.description`, 3000)
        : undefined,
      bulletPoints: section.content?.bulletPoints?.map((b, bIdx) =>
        assertSafeTextValue(b, `sections[${idx}].content.bulletPoints[${bIdx}]`, 400)
      ),
      videoUrl: assertSafeOptionalUrl(section.content?.videoUrl, `sections[${idx}].content.videoUrl`, {
        allowRelativeHash: false
      }),
      videoPosterUrl: assertSafeOptionalUrl(
        section.content?.videoPosterUrl,
        `sections[${idx}].content.videoPosterUrl`,
        { allowRelativeHash: false }
      ),
      items: section.content?.items?.map((item, iIdx) => ({
        ...item,
        title: assertSafeTextValue(item.title, `sections[${idx}].items[${iIdx}].title`, 200),
        description: item.description
          ? assertSafeTextValue(item.description, `sections[${idx}].items[${iIdx}].description`, 1500)
          : undefined,
        imageUrl: assertSafeOptionalUrl(item.imageUrl, `sections[${idx}].items[${iIdx}].imageUrl`, {
          allowRelativeHash: false
        }),
        videoUrl: assertSafeOptionalUrl(item.videoUrl, `sections[${idx}].items[${iIdx}].videoUrl`, {
          allowRelativeHash: false
        }),
        linkUrl: assertSafeOptionalUrl(item.linkUrl, `sections[${idx}].items[${iIdx}].linkUrl`)
      }))
    }
  }));

  const sanitizedContact = {
    ...config.contact,
    addressText: assertSafeTextValue(config.contact.addressText, 'contact.addressText', 400),
    primaryEmail: assertSafeTextValue(config.contact.primaryEmail, 'contact.primaryEmail', 200),
    primaryPhone: assertSafeTextValue(config.contact.primaryPhone, 'contact.primaryPhone', 80),
    copyrightText: config.contact.copyrightText
      ? assertSafeTextValue(config.contact.copyrightText, 'contact.copyrightText', 300)
      : undefined
  };

  return {
    ...config,
    branding: sanitizedBranding,
    hero: sanitizedHero,
    sections: sanitizedSections,
    contact: sanitizedContact
  };
}

export function sanitizeCentralWebsiteConfig(
  config: CentralWebsiteConfiguration
): CentralWebsiteConfiguration {
  return {
    ...config,
    displayName: assertSafeTextValue(config.displayName, 'displayName', 160),
    brandName: assertSafeTextValue(config.brandName, 'brandName', 120),
    tagline: assertSafeTextValue(config.tagline, 'tagline', 300),
    logoUrl: assertSafeOptionalUrl(config.logoUrl, 'logoUrl', { allowRelativeHash: false }) || '',
    header: {
      brandLabel: assertSafeTextValue(config.header.brandLabel, 'header.brandLabel', 120),
      secondaryCtaLabel: assertSafeTextValue(config.header.secondaryCtaLabel, 'header.secondaryCtaLabel', 80),
      primaryCtaLabel: assertSafeTextValue(config.header.primaryCtaLabel, 'header.primaryCtaLabel', 80),
      navLinks: (config.header.navLinks || []).map((link, idx) => ({
        id: assertSafeTextValue(link.id, `header.navLinks[${idx}].id`, 60),
        label: assertSafeTextValue(link.label, `header.navLinks[${idx}].label`, 80),
        href: assertSafeOptionalUrl(link.href, `header.navLinks[${idx}].href`) || '#top'
      }))
    },
    hero: {
      badgeText: assertSafeTextValue(config.hero.badgeText, 'hero.badgeText', 200),
      headline: assertSafeTextValue(config.hero.headline, 'hero.headline', 300),
      subheadline: assertSafeTextValue(config.hero.subheadline, 'hero.subheadline', 1000),
      primaryCtaLabel: assertSafeTextValue(config.hero.primaryCtaLabel, 'hero.primaryCtaLabel', 100),
      secondaryCtaLabel: assertSafeTextValue(config.hero.secondaryCtaLabel, 'hero.secondaryCtaLabel', 100),
      supportingNote: config.hero.supportingNote
        ? assertSafeTextValue(config.hero.supportingNote, 'hero.supportingNote', 240)
        : undefined,
      heroImageUrl: assertSafeOptionalUrl(config.hero.heroImageUrl, 'hero.heroImageUrl', {
        allowRelativeHash: false
      }),
      trustHighlights: (config.hero.trustHighlights || []).map((item, idx) => ({
        label: assertSafeTextValue(item.label, `hero.trustHighlights[${idx}].label`, 80),
        sublabel: assertSafeTextValue(item.sublabel, `hero.trustHighlights[${idx}].sublabel`, 160)
      }))
    },
    sections: (config.sections || []).map((section, idx) => ({
      ...section,
      id: assertSafeTextValue(section.id, `sections[${idx}].id`, 80),
      eyebrow: section.eyebrow ? assertSafeTextValue(section.eyebrow, `sections[${idx}].eyebrow`, 120) : undefined,
      title: assertSafeTextValue(section.title, `sections[${idx}].title`, 240),
      subtitle: section.subtitle
        ? assertSafeTextValue(section.subtitle, `sections[${idx}].subtitle`, 600)
        : undefined,
      ctaLabel: section.ctaLabel
        ? assertSafeTextValue(section.ctaLabel, `sections[${idx}].ctaLabel`, 100)
        : undefined,
      secondaryCtaLabel: section.secondaryCtaLabel
        ? assertSafeTextValue(section.secondaryCtaLabel, `sections[${idx}].secondaryCtaLabel`, 100)
        : undefined,
      mediaUrl: assertSafeOptionalUrl(section.mediaUrl, `sections[${idx}].mediaUrl`, {
        allowRelativeHash: false
      }),
      items: (section.items || []).map((item, iIdx) => ({
        id: assertSafeTextValue(item.id, `sections[${idx}].items[${iIdx}].id`, 80),
        title: assertSafeTextValue(item.title, `sections[${idx}].items[${iIdx}].title`, 200),
        subtitle: item.subtitle
          ? assertSafeTextValue(item.subtitle, `sections[${idx}].items[${iIdx}].subtitle`, 200)
          : undefined,
        badge: item.badge ? assertSafeTextValue(item.badge, `sections[${idx}].items[${iIdx}].badge`, 80) : undefined,
        description: assertSafeTextValue(item.description, `sections[${idx}].items[${iIdx}].description`, 2000),
        imageUrl: assertSafeOptionalUrl(item.imageUrl, `sections[${idx}].items[${iIdx}].imageUrl`, {
          allowRelativeHash: false
        }),
        videoUrl: assertSafeOptionalUrl(item.videoUrl, `sections[${idx}].items[${iIdx}].videoUrl`, {
          allowRelativeHash: false
        }),
        linkUrl: assertSafeOptionalUrl(item.linkUrl, `sections[${idx}].items[${iIdx}].linkUrl`)
      }))
    })),
    legalLinks: (config.legalLinks || []).map((link, idx) => ({
      label: assertSafeTextValue(link.label, `legalLinks[${idx}].label`, 100),
      href: assertSafeOptionalUrl(link.href, `legalLinks[${idx}].href`) || '#'
    })),
    footer: {
      ...config.footer,
      appKey: config.siteKey,
      copyrightText: assertSafeTextValue(config.footer.copyrightText, 'footer.copyrightText', 300),
      institutionalAddress: assertSafeTextValue(config.footer.institutionalAddress, 'footer.institutionalAddress', 400),
      email: assertSafeTextValue(config.footer.email, 'footer.email', 200),
      phoneNumber: assertSafeTextValue(config.footer.phoneNumber, 'footer.phoneNumber', 80)
    }
  };
}

export interface MediaAssetRegistrationInput {
  websiteId: string;
  scope: WebsiteScope;
  tenantId: string;
  assetKind: WebsiteMediaAssetKind;
  fileName: string;
  mimeType: string;
  byteSize: number;
  storageObjectKey: string;
  publicUrl: string;
  checksumSha256?: string;
}

export function validateMediaAssetRegistration(input: MediaAssetRegistrationInput): {
  fileName: string;
  mimeType: string;
  byteSize: number;
  storageObjectKey: string;
  publicUrl: string;
  checksumSha256: string;
} {
  if (!ALLOWED_MEDIA_KINDS.has(input.assetKind)) {
    throw new WebsiteValidationError('INVALID_MEDIA_KIND', `Unsupported media asset kind '${input.assetKind}'.`);
  }

  const fileName = assertSafeTextValue(input.fileName, 'fileName', 180);
  if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
    throw new WebsiteValidationError('INVALID_FILE_NAME', 'File name may not contain path traversal characters.');
  }

  const mimeType = String(input.mimeType || '').trim().toLowerCase();
  if (!ALLOWED_MEDIA_MIME_TYPES.has(mimeType)) {
    throw new WebsiteValidationError(
      'UNSUPPORTED_MEDIA_TYPE',
      `Media MIME type '${mimeType}' is not allowed. Allowed types: PNG, JPEG, WebP, AVIF, MP4, WebM.`
    );
  }

  const byteSize = Number(input.byteSize);
  if (!Number.isFinite(byteSize) || byteSize <= 0 || byteSize > MAX_WEBSITE_MEDIA_BYTES) {
    throw new WebsiteValidationError(
      'MEDIA_SIZE_OUT_OF_RANGE',
      `Media file size must be between 1 byte and ${MAX_WEBSITE_MEDIA_BYTES} bytes (10 MB).`
    );
  }

  const storageObjectKey = assertSafeTextValue(input.storageObjectKey, 'storageObjectKey', 400);
  if (storageObjectKey.includes('..') || storageObjectKey.startsWith('/')) {
    throw new WebsiteValidationError('INVALID_STORAGE_KEY', 'Storage object key contains invalid path segments.');
  }
  const expectedPrefix = `websites/${input.scope}/${input.tenantId}/`;
  if (!storageObjectKey.startsWith(expectedPrefix)) {
    throw new WebsiteAuthorizationError(
      'CROSS_TENANT_MEDIA_KEY_DENIED',
      `Storage object key must be strictly scoped under '${expectedPrefix}'.`
    );
  }

  const publicUrl = assertSafeOptionalUrl(input.publicUrl, 'publicUrl', { allowRelativeHash: false });
  if (!publicUrl) {
    throw new WebsiteValidationError('MISSING_PUBLIC_URL', 'Media asset publicUrl is required.');
  }

  const checksumSha256 =
    input.checksumSha256 && /^[a-f0-9]{64}$/i.test(input.checksumSha256.trim())
      ? input.checksumSha256.trim().toLowerCase()
      : createHash('sha256')
          .update(`${input.websiteId}|${storageObjectKey}|${byteSize}|${mimeType}`)
          .digest('hex');

  return {
    fileName,
    mimeType,
    byteSize,
    storageObjectKey,
    publicUrl,
    checksumSha256
  };
}

export interface CentralWebsiteActor {
  email: string;
  role: string;
  isControlPlaneAdmin: boolean;
  tenantId?: string;
  permissions?: string[];
}

const ALL_CENTRAL_WEBSITE_PERMISSIONS: readonly CentralWebsitePermissionKey[] = [
  'website_management.view',
  'website_management.curriculum_server.edit',
  'website_management.curriculum_flow.edit',
  'website_management.draft.save',
  'website_management.preview',
  'website_management.publish',
  'website_management.rollback',
  'website_management.media.manage',
  'website_management.audit.read'
] as const;

export function evaluateCentralWebsitePermissions(
  actor: CentralWebsiteActor | null | undefined,
  siteKey: CentralWebsiteKey
): CentralWebsitePermissions {
  const empty: CentralWebsitePermissions = {
    canView: false,
    canEdit: false,
    canSaveDraft: false,
    canPreview: false,
    canPublish: false,
    canRollback: false,
    canManageMedia: false,
    canReadAudit: false,
    grantedPermissions: [],
    denialReason: 'Control Plane authentication is required to manage central EastForte websites.'
  };

  if (!actor || !actor.isControlPlaneAdmin) {
    return {
      ...empty,
      denialReason:
        'School-level or unauthenticated users are strictly prohibited from accessing or modifying Curriculum Server or Curriculum Flow central websites.'
    };
  }

  const normalizedRole = String(actor.role || '').trim().toLowerCase();
  const siteEditPerm: CentralWebsitePermissionKey =
    siteKey === 'curriculum_server'
      ? 'website_management.curriculum_server.edit'
      : 'website_management.curriculum_flow.edit';

  let grantedSet = new Set<CentralWebsitePermissionKey>();

  if (Array.isArray(actor.permissions) && actor.permissions.length > 0) {
    for (const p of actor.permissions) {
      if (p === '*' || p === 'website_management.*') {
        ALL_CENTRAL_WEBSITE_PERMISSIONS.forEach(k => grantedSet.add(k));
      } else if ((ALL_CENTRAL_WEBSITE_PERMISSIONS as readonly string[]).includes(p)) {
        grantedSet.add(p as CentralWebsitePermissionKey);
      }
    }
  } else if (
    normalizedRole === 'super_admin' ||
    normalizedRole === 'platform_super_admin' ||
    normalizedRole === 'eastforte_super_admin' ||
    normalizedRole === 'platform_admin' ||
    normalizedRole === 'control_plane_admin'
  ) {
    ALL_CENTRAL_WEBSITE_PERMISSIONS.forEach(k => grantedSet.add(k));
  } else if (normalizedRole === 'website_editor' || normalizedRole === 'content_editor') {
    grantedSet.add('website_management.view');
    grantedSet.add(siteEditPerm);
    grantedSet.add('website_management.draft.save');
    grantedSet.add('website_management.preview');
    grantedSet.add('website_management.media.manage');
    grantedSet.add('website_management.audit.read');
  } else if (normalizedRole === 'website_publisher') {
    grantedSet.add('website_management.view');
    grantedSet.add('website_management.preview');
    grantedSet.add('website_management.publish');
    grantedSet.add('website_management.rollback');
    grantedSet.add('website_management.audit.read');
  } else if (normalizedRole === 'website_viewer' || normalizedRole === 'auditor') {
    grantedSet.add('website_management.view');
    grantedSet.add('website_management.preview');
    grantedSet.add('website_management.audit.read');
  } else {
    return {
      ...empty,
      denialReason: `Control Plane role '${actor.role}' does not hold Website Management permissions.`
    };
  }

  const canView = grantedSet.has('website_management.view');
  const canEdit = grantedSet.has(siteEditPerm);

  return {
    canView,
    canEdit,
    canSaveDraft: canEdit && grantedSet.has('website_management.draft.save'),
    canPreview: canView && grantedSet.has('website_management.preview'),
    canPublish: canView && grantedSet.has('website_management.publish'),
    canRollback: canView && grantedSet.has('website_management.rollback'),
    canManageMedia: canEdit && grantedSet.has('website_management.media.manage'),
    canReadAudit: canView && grantedSet.has('website_management.audit.read'),
    grantedPermissions: Array.from(grantedSet),
    denialReason: canView ? undefined : 'Missing required website_management.view permission.'
  };
}

export function computeConfigChecksum(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
