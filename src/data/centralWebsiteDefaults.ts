import type {
  CentralWebsiteConfiguration,
  CentralWebsiteKey
} from '../types/homepageEngine';
import { createDefaultLandingFooter } from './homepageTemplatesData';

export const CENTRAL_WEBSITE_CANONICAL_REGISTRY: Record<
  CentralWebsiteKey,
  {
    siteKey: CentralWebsiteKey;
    websiteId: string;
    displayName: string;
    canonicalDomain: string;
    aliasDomains: string[];
    canonicalComponent: 'CurriculumServerPublicHome' | 'CurriculumFlowPublicHome';
    audienceLabel: string;
  }
> = {
  curriculum_server: {
    siteKey: 'curriculum_server',
    websiteId: 'central:curriculum_server',
    displayName: 'Curriculum Server Website',
    canonicalDomain: 'curriculumserver.com.ng',
    aliasDomains: ['www.curriculumserver.com.ng', 'control.curriculumserver.com.ng'],
    canonicalComponent: 'CurriculumServerPublicHome',
    audienceLabel: 'EastForte SaaS Control Plane, School Groups & Education Boards'
  },
  curriculum_flow: {
    siteKey: 'curriculum_flow',
    websiteId: 'central:curriculum_flow',
    displayName: 'Curriculum Flow Website',
    canonicalDomain: 'curriculumflow.com',
    aliasDomains: ['www.curriculumflow.com', 'curriculumflow.com.ng', 'www.curriculumflow.com.ng', 'app.curriculumflow.com.ng'],
    canonicalComponent: 'CurriculumFlowPublicHome',
    audienceLabel: 'Schools, Proprietors, Teachers, Students & Parents'
  }
};

export function createDefaultCentralWebsiteConfig(
  siteKey: CentralWebsiteKey
): CentralWebsiteConfiguration {
  const now = new Date().toISOString();

  if (siteKey === 'curriculum_server') {
    return {
      websiteId: 'central:curriculum_server',
      scope: 'curriculum_server',
      siteKey: 'curriculum_server',
      displayName: 'Curriculum Server Website',
      canonicalDomain: 'curriculumserver.com.ng',
      aliasDomains: ['www.curriculumserver.com.ng', 'control.curriculumserver.com.ng'],
      canonicalComponent: 'CurriculumServerPublicHome',
      brandName: 'Curriculum Server',
      tagline: 'SaaS Control Plane for Modern Education Institutions',
      logoUrl: '',
      accentColor: '#9333ea',
      secondaryAccentColor: '#a855f7',
      header: {
        brandLabel: 'Curriculum Server',
        navLinks: [
          { id: 'products', label: 'Products', href: '#products' },
          { id: 'security', label: 'Security & Infrastructure', href: '#security' },
          { id: 'pricing', label: 'Pricing', href: '#pricing' },
          { id: 'faq', label: 'Docs', href: '#faq' }
        ],
        secondaryCtaLabel: 'Admin Login',
        primaryCtaLabel: 'Get Started'
      },
      hero: {
        badgeText: 'NERDC 2026 ALIGNED • BUILT FOR SCHOOLS & EDUCATION BOARDS',
        headline: 'Run your entire school—or an entire district—on one secure platform.',
        subheadline:
          'Deploy and manage lesson plans, student attendance, exams, results, and school fees across any educational institution without spreadsheets or data privacy worries.',
        primaryCtaLabel: 'Get Started →',
        secondaryCtaLabel: 'Explore Platform Modules',
        supportingNote: 'Free institutional trial · No setup fees',
        heroImageUrl: '',
        trustHighlights: [
          { label: '99.98%', sublabel: 'Always-on reliability' },
          { label: '100% Private', sublabel: 'Isolated, locked data per school' },
          { label: 'Flexible Ownership', sublabel: 'Subscribe or Lease-to-Own' }
        ]
      },
      sections: [
        {
          id: 'cs-product-intro',
          type: 'product_intro',
          enabled: true,
          order: 1,
          eyebrow: 'Applications',
          title: 'Everything your institution needs, in one place',
          subtitle: 'Start with one application today and add more as your school grows.',
          items: [
            {
              id: 'cs-suite-flow',
              title: 'Curriculum Flow',
              badge: 'Most Popular',
              subtitle: 'Complete School Management',
              description:
                'Lesson plan approvals, NERDC curriculum tracking, daily attendance, report cards, and school fee billing.'
            },
            {
              id: 'cs-suite-cbt',
              title: 'Assessment & CBT Suite',
              badge: 'Exam Ready',
              subtitle: 'High-Integrity Digital Testing',
              description:
                'Secure computer-based testing, broadsheet grading, and remediation workflows built for West African standards.'
            },
            {
              id: 'cs-suite-iam',
              title: 'Control Plane & IAM Governance',
              badge: 'Enterprise',
              subtitle: 'Multi-School Provisioning',
              description:
                'Dedicated tenant isolation, role governance, commercial billing, and compliance auditing from one command console.'
            }
          ]
        },
        {
          id: 'cs-security-value',
          type: 'value_propositions',
          enabled: true,
          order: 2,
          eyebrow: 'Security & Infrastructure',
          title: 'Strict tenant isolation engineered for institutional trust',
          subtitle:
            'Every school receives enforced database boundaries, encrypted backups, and cryptographic role access.',
          items: [
            {
              id: 'val-rls',
              title: 'Zero Cross-School Leakage',
              description: 'PostgreSQL Row-Level Security and tenant-scoped encryption protect every record.'
            },
            {
              id: 'val-cloud',
              title: 'Shared Cloud or Dedicated Hosting',
              description: 'Scale seamlessly from starter campuses to dedicated multi-school districts.'
            },
            {
              id: 'val-ownership',
              title: 'Subscription or Lease-to-Own',
              description: 'Flexible commercial plans aligned to institutional budgets and term calendars.'
            }
          ]
        },
        {
          id: 'cs-pricing-callout',
          type: 'pricing_highlights',
          enabled: true,
          order: 3,
          eyebrow: 'Commercial Plans',
          title: 'Transparent institutional pricing with live catalog control',
          subtitle: 'Published plans are synchronized directly from the Curriculum Server price book.',
          items: []
        },
        {
          id: 'cs-faq',
          type: 'faq',
          enabled: true,
          order: 4,
          eyebrow: 'Frequently Asked Questions',
          title: 'Answers for proprietors, IT teams, and education boards',
          subtitle: 'Key operational, security, and commercial details.',
          items: [
            {
              id: 'cs-faq-1',
              title: 'Can we upgrade from shared cloud to dedicated infrastructure?',
              description:
                'Yes. Larger schools and school groups can upgrade seamlessly from shared cloud hosting to dedicated private infrastructure with zero data loss.'
            },
            {
              id: 'cs-faq-2',
              title: 'How safe is our student and fee data?',
              description:
                "Your school's data is strictly separated, encrypted, and backed up automatically. All staff actions are logged so proprietors always have full visibility."
            },
            {
              id: 'cs-faq-3',
              title: 'What is the Lease-to-Own model?',
              description:
                'Instead of paying subscription fees forever, your institution can spread payments over a fixed term to build equity and own your dedicated system outright.'
            }
          ]
        },
        {
          id: 'cs-closing-cta',
          type: 'subscription_cta',
          enabled: true,
          order: 5,
          eyebrow: 'Get Started',
          title: 'Ready to modernize your institution?',
          subtitle: "Launch a secure, NERDC-aligned digital campus built for your school's future.",
          ctaLabel: 'Get Started Now →',
          items: []
        }
      ],
      legalLinks: [
        { label: 'Privacy Policy', href: '#security' },
        { label: 'Security Architecture', href: '#security' },
        { label: 'Commercial Terms', href: '#pricing' }
      ],
      footer: createDefaultLandingFooter('curriculum_server'),
      version: 1,
      draftRevision: 1,
      publishedAt: now,
      updatedAt: now,
      updatedBy: 'EastForte System Seed'
    };
  }

  // curriculum_flow
  return {
    websiteId: 'central:curriculum_flow',
    scope: 'curriculum_flow',
    siteKey: 'curriculum_flow',
    displayName: 'Curriculum Flow Website',
    canonicalDomain: 'curriculumflow.com',
    aliasDomains: [
      'www.curriculumflow.com',
      'curriculumflow.com.ng',
      'www.curriculumflow.com.ng',
      'app.curriculumflow.com.ng'
    ],
    canonicalComponent: 'CurriculumFlowPublicHome',
    brandName: 'Curriculum Flow',
    tagline: 'One Simple Workspace for Your Entire School',
    logoUrl: '',
    accentColor: '#10b981',
    secondaryAccentColor: '#34d399',
    header: {
      brandLabel: 'Curriculum Flow',
      navLinks: [
        { id: 'features', label: 'Features', href: '#features' },
        { id: 'demo', label: 'Interactive Demo', href: '#demo' },
        { id: 'security', label: 'Safety & Roles', href: '#security' },
        { id: 'faq', label: 'FAQ', href: '#faq' }
      ],
      secondaryCtaLabel: 'Curriculum Server ↗',
      primaryCtaLabel: 'Onboard School'
    },
    hero: {
      badgeText: 'NERDC 2026 READY • POWERED BY CURRICULUM SERVER',
      headline: 'One simple workspace for your entire school.',
      subheadline:
        'Run lesson notes, attendance, exams, report cards, school fees, and parent updates in one secure place—built to keep working even when campus internet drops.',
      primaryCtaLabel: 'Onboard Your School →',
      secondaryCtaLabel: 'Try Interactive Demo',
      supportingNote: 'Direct school portal sign-in for staff, students, and parents.',
      heroImageUrl: '',
      trustHighlights: [
        { label: '5 Suites', sublabel: 'Academics to fees' },
        { label: 'Offline Ready', sublabel: 'Syncs when online' },
        { label: '100% Private', sublabel: 'Locked per school' }
      ]
    },
    sections: [
      {
        id: 'cf-feature-categories',
        type: 'feature_categories',
        enabled: true,
        order: 1,
        eyebrow: 'Five Connected Suites',
        title: 'Everything teachers, bursars, parents, and students use daily',
        subtitle: 'Activate only the suites your campus needs and expand anytime.',
        items: [
          {
            id: 'cf-cat-academics',
            title: 'Academics & Exams',
            badge: 'Ready to use',
            description: 'NERDC 2026 lesson notes, HOD approvals, CBT exams, and automated broadsheets.'
          },
          {
            id: 'cf-cat-admin',
            title: 'Admissions & Staff',
            badge: 'Ready to use',
            description: 'Student enrollment, class arms, verified guardians, and leadership approvals.'
          },
          {
            id: 'cf-cat-finance',
            title: 'Fees & Bursary',
            badge: 'Verified settlement',
            description: 'Term fee schedules, proprietor payout verification, and immutable ledgers.'
          }
        ]
      },
      {
        id: 'cf-product-demo',
        type: 'product_demo',
        enabled: true,
        order: 2,
        eyebrow: 'Interactive Walkthrough',
        title: 'See how Curriculum Flow works across every campus department',
        subtitle: 'Explore Academics, Admissions, Fees, Operations, and Parent Alerts.',
        items: []
      },
      {
        id: 'cf-target-audiences',
        type: 'target_audiences',
        enabled: true,
        order: 3,
        eyebrow: 'Safety & Roles',
        title: 'Built with strict role boundaries for every school stakeholder',
        subtitle: 'Proprietors, Principals, Teachers, Bursars, Parents, and Students only see what belongs to them.',
        items: [
          {
            id: 'cf-aud-proprietor',
            title: 'Proprietors & Principals',
            description: 'Full institutional oversight, approval workflows, and audit trails.'
          },
          {
            id: 'cf-aud-teachers',
            title: 'Teachers & HODs',
            description: 'Fast lesson planning, attendance marking, and broadsheet grading.'
          },
          {
            id: 'cf-aud-families',
            title: 'Parents & Students',
            description: 'Private access to attendance, report cards, fees, and school announcements.'
          }
        ]
      },
      {
        id: 'cf-faq',
        type: 'faq',
        enabled: true,
        order: 4,
        eyebrow: 'Frequently Asked Questions',
        title: 'Common questions from school leaders',
        subtitle: 'Payments, offline readiness, and onboarding.',
        items: [
          {
            id: 'cf-faq-1',
            title: 'Are online payments, SMS alerts, and biometrics included?',
            description:
              'Yes—they are built right in. Online payments (Paystack, OPay, Flutterwave) turn on once your school bank account is verified. SMS/WhatsApp alerts and biometric/ID scanners can be activated anytime your school is ready.'
          },
          {
            id: 'cf-faq-2',
            title: 'How do we get started?',
            description:
              'Click Onboard Your School to submit your school details on Curriculum Server. Once approved, your school administrator receives a secure link to launch your private workspace.'
          }
        ]
      },
      {
        id: 'cf-closing-cta',
        type: 'subscription_cta',
        enabled: true,
        order: 5,
        eyebrow: 'Launch Today',
        title: 'Ready to bring your whole school together?',
        subtitle: 'Start onboarding through Curriculum Server or sign in to your school portal.',
        ctaLabel: 'Onboard Your School →',
        secondaryCtaLabel: 'School Sign In',
        items: []
      }
    ],
    legalLinks: [
      { label: 'Privacy & Role Safety', href: '#security' },
      { label: 'Onboarding Terms', href: '#faq' },
      { label: 'Curriculum Server Platform', href: 'https://curriculumserver.com.ng/' }
    ],
    footer: createDefaultLandingFooter('curriculum_flow'),
    version: 1,
    draftRevision: 1,
    publishedAt: now,
    updatedAt: now,
    updatedBy: 'EastForte System Seed'
  };
}
