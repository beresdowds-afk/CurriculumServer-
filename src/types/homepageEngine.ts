export type HomepageTemplateId = 
  | 'modern_minimalist'
  | 'premium_academic'
  | 'contemporary_corporate'
  | 'vibrant_community'
  | 'university_institutional'
  | 'tech_driven'
  | 'editorial_magazine';

export type InstitutionPresetType = 
  | 'primary_school'
  | 'secondary_school'
  | 'university'
  | 'college'
  | 'vocational'
  | 'examination_org'
  | 'custom_org';

export type HomepageSectionType = 
  | 'hero'
  | 'about'
  | 'academics'
  | 'features'
  | 'admissions'
  | 'statistics'
  | 'announcements'
  | 'events'
  | 'faculty'
  | 'student_life'
  | 'portal_access'
  | 'contact'
  | 'footer'
  | 'gallery'
  | 'video_hero';

export interface HomepageSectionConfig {
  id: string;
  type: HomepageSectionType;
  title: string;
  subtitle?: string;
  enabled: boolean;
  order: number;
  content: {
    description?: string;
    bulletPoints?: string[];
    videoUrl?: string; // Custom video URL for VideoHero or video banner (MP4, YouTube, Vimeo, CDN)
    videoPosterUrl?: string;
    videoAutoplay?: boolean;
    videoMuted?: boolean;
    videoLoop?: boolean;
    items?: Array<{
      title: string;
      description?: string;
      iconName?: string;
      imageUrl?: string;
      videoUrl?: string;
      date?: string;
      badge?: string;
      statValue?: string;
      statLabel?: string;
      linkUrl?: string;
    }>;
  };
  requiredFeatureKey?: string; // Optional feature entitlement requirement
}

export type TypographyFace = 
  | 'Plus Jakarta Sans'
  | 'Outfit'
  | 'DM Sans'
  | 'Playfair Display'
  | 'Cinzel'
  | 'Manrope';

export interface InstanceBrandingConfig {
  institutionName: string;
  shortName: string;
  tagline: string;
  logoUrl?: string;
  crestBadgePreset?: string;
  faviconUrl?: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textColor: string;
  typographyFace: TypographyFace;
  borderRadius: 'none' | 'sm' | 'md' | 'lg' | 'xl' | '2xl';
  headerStyle: 'floating_blur' | 'solid_border' | 'minimal_transparent';
  footerStyle: 'full_featured' | 'compact_centered' | 'academic_columns';
}

export interface InstanceHeroConfig {
  headline: string;
  subheadline: string;
  ctaPrimaryText: string;
  ctaPrimaryLink: string;
  ctaSecondaryText?: string;
  ctaSecondaryLink?: string;
  backgroundType: 'gradient' | 'image' | 'pattern' | 'mesh' | 'video';
  backgroundImageUrl?: string;
  backgroundVideoUrl?: string; // Custom video URL for hero banner
  layoutAlignment: 'left' | 'center' | 'split';
  imagePlacement?: 'right' | 'card_cluster' | 'floating_mockup' | 'none';
  badgeText?: string;
  showQuickAuthBox: boolean;
}

export interface InstanceAuthPresentationConfig {
  enabledUserGroups: Array<'admin' | 'teacher' | 'staff' | 'student' | 'parent'>;
  displayStyle: 'modal' | 'embedded' | 'split_card';
  defaultGroup: 'admin' | 'teacher' | 'staff' | 'student' | 'parent';
  welcomeHeading: string;
  welcomeSubtext: string;
  showMfaNotice: boolean;
  customHelpText?: string;
}

export interface InstanceContactInfo {
  addressText: string;
  city: string;
  state: string;
  country: string;
  primaryEmail: string;
  admissionsEmail?: string;
  primaryPhone: string;
  alternatePhone?: string;
  whatsappSupport?: string;
  socialLinks?: {
    twitter?: string;
    facebook?: string;
    linkedin?: string;
    youtube?: string;
  };
  copyrightText?: string;
}

export interface HomepageConfiguration {
  id: string;
  instanceId: string;
  tenantId: string;
  schoolSlug: string;
  domain?: string;
  templateId: HomepageTemplateId;
  presetType: InstitutionPresetType;
  branding: InstanceBrandingConfig;
  hero: InstanceHeroConfig;
  sections: HomepageSectionConfig[];
  authPresentation: InstanceAuthPresentationConfig;
  contact: InstanceContactInfo;
  status: 'draft' | 'published';
  versionNumber: number;
  draftRevision?: number;
  publishedAt?: string;
  updatedAt: string;
  updatedBy: string;
}

export interface HomepageVersionRecord {
  versionId: string;
  instanceId: string;
  versionNumber: number;
  configurationSnapshot: HomepageConfiguration;
  publishedBy: string;
  publishedAt: string;
  changelog: string;
  rolledBackFromVersion?: number;
}

export interface HomepageTemplateDefinition {
  id: HomepageTemplateId;
  name: string;
  category: 'Modern' | 'Academic' | 'Corporate' | 'Community' | 'Editorial';
  description: string;
  previewColorPrimary: string;
  previewColorSecondary: string;
  recommendedPresets: InstitutionPresetType[];
  typographySuggestion: TypographyFace;
  defaultBorderRadius: 'none' | 'sm' | 'md' | 'lg' | 'xl' | '2xl';
}

export interface HomepageAuditRecord {
  id: string;
  instanceId: string;
  action:
    | 'draft_updated'
    | 'published'
    | 'rolled_back'
    | 'template_switched'
    | 'preset_applied'
    | 'change_submitted_for_approval'
    | 'change_approved_and_published'
    | 'change_rejected'
    | 'f0_initialized'
    | 'media_uploaded';
  actorEmail: string;
  actorRole: string;
  timestamp: string;
  versionNumber: number;
  previousVersionNumber?: number;
  notes: string;
  correlationId?: string;
}

export type HomepageChangeRequestType = 'footer_edit' | 'landing_page_edit';

export type HomepageApprovalStatus = 'pending_proprietor_approval' | 'approved' | 'rejected';

export interface HomepagePendingApproval {
  approvalId: string;
  instanceId: string;
  tenantId: string;
  changeType: HomepageChangeRequestType;
  status: HomepageApprovalStatus;
  submittedByEmail: string;
  submittedByRole: string;
  submittedAt: string;
  summary: string;
  changelog?: string;
  proposedFooter?: FooterEditableFields;
  proposedConfiguration?: HomepageConfiguration;
  reviewedByEmail?: string;
  reviewedByRole?: string;
  reviewedAt?: string;
  reviewNotes?: string;
  publishedVersionNumber?: number;
}

export interface SchoolHomepageAccessPolicy {
  canEditPlatformFooters: boolean;
  canEditInstanceFooter: boolean;
  canEditInstanceLandingPage: boolean;
  requiresProprietorApproval: boolean;
  canApprovePendingChanges: boolean;
  isProprietorDoublingAsPrincipal: boolean;
  denialReason?: string;
}

export type LandingFooterAppKey = 'curriculum_server' | 'curriculum_flow';

export interface LandingFooterConfig {
  appKey: LandingFooterAppKey;
  copyrightText: string;
  institutionalAddress: string;
  email: string;
  phoneNumber: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface FooterEditableFields {
  copyrightText: string;
  institutionalAddress: string;
  email: string;
  phoneNumber: string;
}

export interface ProvisionedInstanceSummary {
  instanceId: string;
  tenantId: string;
  schoolSlug: string;
  institutionName: string;
  domain?: string;
  templateId: HomepageTemplateId;
  presetType: InstitutionPresetType;
  status: 'draft' | 'published';
  versionNumber: number;
  draftRevision?: number;
  updatedAt: string;
  copyrightText: string;
  institutionalAddress: string;
  email: string;
  phoneNumber: string;
  pendingApprovalCount?: number;
  isProprietorAlsoPrincipal?: boolean;
  f0HomepageReady?: boolean;
}

// =============================================================================
// UNIFIED WEBSITE SCOPE, CENTRAL WEBSITE CMS, MEDIA & F0 READINESS TYPES
// =============================================================================

export type WebsiteScope = 'school_instance' | 'curriculum_server' | 'curriculum_flow';

export type CentralWebsiteKey = 'curriculum_server' | 'curriculum_flow';

export type CentralWebsitePermissionKey =
  | 'website_management.view'
  | 'website_management.curriculum_server.edit'
  | 'website_management.curriculum_flow.edit'
  | 'website_management.draft.save'
  | 'website_management.preview'
  | 'website_management.publish'
  | 'website_management.rollback'
  | 'website_management.media.manage'
  | 'website_management.audit.read';

export type CentralWebsiteSectionType =
  | 'product_intro'
  | 'feature_categories'
  | 'screenshots'
  | 'product_demo'
  | 'video_banner'
  | 'value_propositions'
  | 'target_audiences'
  | 'pricing_highlights'
  | 'subscription_cta'
  | 'testimonials'
  | 'faq';

export interface CentralWebsiteSectionItem {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  description: string;
  imageUrl?: string;
  videoUrl?: string;
  linkUrl?: string;
}

export interface CentralWebsiteSection {
  id: string;
  type: CentralWebsiteSectionType;
  enabled: boolean;
  order: number;
  eyebrow?: string;
  title: string;
  subtitle?: string;
  ctaLabel?: string;
  secondaryCtaLabel?: string;
  mediaUrl?: string;
  items: CentralWebsiteSectionItem[];
}

export interface CentralWebsiteConfiguration {
  websiteId: string;
  scope: CentralWebsiteKey;
  siteKey: CentralWebsiteKey;
  displayName: string;
  canonicalDomain: string;
  aliasDomains: string[];
  canonicalComponent: 'CurriculumServerPublicHome' | 'CurriculumFlowPublicHome';
  brandName: string;
  tagline: string;
  logoUrl?: string;
  accentColor: string;
  secondaryAccentColor: string;
  header: {
    brandLabel: string;
    navLinks: Array<{ id: string; label: string; href: string }>;
    secondaryCtaLabel: string;
    primaryCtaLabel: string;
  };
  hero: {
    badgeText: string;
    headline: string;
    subheadline: string;
    primaryCtaLabel: string;
    secondaryCtaLabel: string;
    supportingNote?: string;
    heroImageUrl?: string;
    trustHighlights: Array<{ label: string; sublabel: string }>;
  };
  sections: CentralWebsiteSection[];
  legalLinks: Array<{ label: string; href: string }>;
  footer: LandingFooterConfig;
  version: number;
  draftRevision: number;
  publishedAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface CentralWebsiteVersionRecord {
  versionId: string;
  websiteId: string;
  siteKey: CentralWebsiteKey;
  versionNumber: number;
  snapshot: CentralWebsiteConfiguration;
  publishedBy: string;
  publishedByRole: string;
  publishNote: string;
  rolledBackFromVersion?: number;
  approvalId?: string;
  publishedAt: string;
}

export interface CentralWebsiteApprovalRecord {
  approvalId: string;
  websiteId: string;
  siteKey: CentralWebsiteKey;
  status: 'pending_approval' | 'approved' | 'rejected';
  submittedBy: string;
  submittedByRole: string;
  submittedAt: string;
  summary: string;
  proposedConfig: CentralWebsiteConfiguration;
  reviewedBy?: string;
  reviewedByRole?: string;
  reviewedAt?: string;
  reviewNote?: string;
  resultingVersion?: number;
}

export interface CentralWebsiteAuditRecord {
  auditId: string;
  websiteId: string;
  siteKey: CentralWebsiteKey;
  actorId: string;
  actorRole: string;
  operation: string;
  previousVersion?: number;
  newVersion?: number;
  approvalId?: string;
  outcome: 'allowed' | 'denied' | 'conflict' | 'queued';
  correlationId?: string;
  summary: string;
  occurredAt: string;
}

export type WebsiteMediaAssetKind =
  | 'logo'
  | 'hero_image'
  | 'screenshot'
  | 'video_poster'
  | 'gallery'
  | 'badge';

export interface WebsiteMediaAssetRecord {
  assetId: string;
  websiteId: string;
  scope: WebsiteScope;
  tenantId: string;
  assetKind: WebsiteMediaAssetKind;
  fileName: string;
  mimeType: string;
  byteSize: number;
  storageObjectKey: string;
  publicUrl: string;
  checksumSha256: string;
  uploadedBy: string;
  createdAt: string;
}

export interface CentralWebsitePermissions {
  canView: boolean;
  canEdit: boolean;
  canSaveDraft: boolean;
  canPreview: boolean;
  canPublish: boolean;
  canRollback: boolean;
  canManageMedia: boolean;
  canReadAudit: boolean;
  grantedPermissions: CentralWebsitePermissionKey[];
  denialReason?: string;
}

export interface CentralWebsiteSummary {
  websiteId: string;
  siteKey: CentralWebsiteKey;
  displayName: string;
  canonicalDomain: string;
  aliasDomains: string[];
  canonicalComponent: 'CurriculumServerPublicHome' | 'CurriculumFlowPublicHome';
  publicationStatus: 'draft' | 'published' | 'unpublished';
  publishedVersion: number;
  draftRevision: number;
  hasUnpublishedDraft: boolean;
  lastModifiedAt: string;
  lastModifiedBy: string;
  lastPublishedAt: string;
  lastPublishedBy: string;
  pendingApprovalCount: number;
  domainVerified: boolean;
  readinessStatus: 'ready' | 'degraded';
  permissions: CentralWebsitePermissions;
}

export interface CentralWebsiteAdminPayload {
  summary: CentralWebsiteSummary;
  published: CentralWebsiteConfiguration;
  draft: CentralWebsiteConfiguration;
  versions: CentralWebsiteVersionRecord[];
  approvals: CentralWebsiteApprovalRecord[];
  auditLogs: CentralWebsiteAuditRecord[];
  mediaAssets: WebsiteMediaAssetRecord[];
  permissions: CentralWebsitePermissions;
}

export interface SchoolHomepageProvisioningReadiness {
  initialized: boolean;
  createdNew: boolean;
  websiteId: string;
  instanceId: string;
  tenantId: string;
  schoolSlug: string;
  domain: string;
  publishedVersion: number;
  status: 'draft' | 'published';
  homepageReady: boolean;
  verifiedAt: string;
}



