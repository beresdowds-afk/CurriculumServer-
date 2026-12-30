import type {
  CentralWebsiteConfiguration,
  CentralWebsiteKey
} from '../types/homepageEngine';
import { createDefaultLandingFooter } from './homepageTemplatesData';

export const DEFAULT_CENTRAL_HERO_IMAGES = {
  curriculum_server: '/assets/landing/curriculum-server-hero.jpg',
  curriculum_flow: '/assets/landing/curriculum-flow-hero.jpg'
} as const;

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
    audienceLabel: 'EastForte SaaS Control Plane, School Groups, Educators & Education Boards'
  },
  curriculum_flow: {
    siteKey: 'curriculum_flow',
    websiteId: 'central:curriculum_flow',
    displayName: 'Curriculum Flow Website',
    canonicalDomain: 'curriculumflow.com.ng',
    aliasDomains: [
      'www.curriculumflow.com.ng',
      'curriculumflow.com',
      'www.curriculumflow.com',
      'app.curriculumflow.com.ng'
    ],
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
      tagline: 'SaaS Control Plane for Modern Education Institutions & Educators',
      logoUrl: '',
      accentColor: '#8b3dff',
      secondaryAccentColor: '#a855f7',
      header: {
        brandLabel: 'Curriculum Server',
        navLinks: [
          { id: 'products', label: 'Products', href: '#products' },
          { id: 'teachers-suite', label: 'Teachers Suite', href: '#teachers-suite' },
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
          'Deploy and manage lesson plans, Teachers Suite educator workspaces, student attendance, exams, results, and school fees across any educational institution without spreadsheets or data privacy worries.',
        primaryCtaLabel: 'Get Started →',
        secondaryCtaLabel: 'Explore Platform Modules',
        supportingNote: 'Free institutional trial · No setup fees',
        heroImageUrl: DEFAULT_CENTRAL_HERO_IMAGES.curriculum_server,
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
          eyebrow: 'Platform Ecosystem',
          title: 'Everything your institution needs, in one place',
          subtitle:
            'Connect whole-school operations, the portable Teachers Suite, secure credentials, digital exams, and district analytics on one unified platform.',
          items: [
            {
              id: 'cs-suite-flow',
              title: 'Curriculum Flow',
              badge: 'Most Popular',
              subtitle: 'Complete School Management',
              description:
                'Complete school management — curriculum alignment, lesson approvals, attendance, report cards, school fees, and parent updates.'
            },
            {
              id: 'cs-suite-teachers',
              title: 'Teachers Suite',
              badge: 'For Educators',
              subtitle: 'Personal Lesson & Handout Studio',
              description:
                'Independent educator workspace with curriculum-grounded lesson notes, voice-assisted drafting, homework studio, and verified class handout publishing.'
            },
            {
              id: 'cs-suite-scme',
              title: 'SCME',
              badge: 'Security Core',
              subtitle: 'Credentials & Master Key Security',
              description:
                'Secure credentials, isolated master key management, and verifiable role governance protecting every school instance and educator account.'
            },
            {
              id: 'cs-suite-server',
              title: 'Curriculum Server',
              badge: 'Control Plane',
              subtitle: 'Trusted Education Cloud & Hosting',
              description:
                'The trusted platform for education management and SaaS services—launch shared or dedicated school workspaces with automated backups and custom domains.'
            },
            {
              id: 'cs-suite-cbt',
              title: 'CBT Exam Engine',
              badge: 'Exam Ready',
              subtitle: 'High-Integrity Digital Testing',
              description:
                'Run timed computer-based tests, manage secure question banks, and grade broadsheets automatically for WAEC and NECO readiness.'
            },
            {
              id: 'cs-suite-analytics',
              title: 'Policy & Analytics',
              badge: 'District Ready',
              subtitle: 'Multi-School Oversight',
              description:
                'Live oversight across single campuses or entire education boards—track enrollment, curriculum coverage, attendance, and exam outcomes.'
            }
          ]
        },
        {
          id: 'cs-teachers-suite',
          type: 'value_propositions',
          enabled: true,
          order: 2,
          eyebrow: 'Teachers Suite',
          title: 'Empower every educator with a portable, curriculum-grounded studio',
          subtitle:
            'Built directly into the Curriculum Server ecosystem so teachers keep their personal teaching library private while publishing verified handouts straight to assigned Curriculum Flow classes.',
          ctaLabel: 'Enable Teachers Suite',
          items: [
            {
              id: 'ts-studio',
              title: 'NERDC 2026 Lesson Note & Lecture Studio',
              badge: 'Curriculum-Grounded',
              description:
                'Draft structured weekly lesson notes, teaching guides, and classroom exercises grounded in approved NERDC 2026 schemes of work.'
            },
            {
              id: 'ts-homework',
              title: 'Assignment, Homework & Handout Publishing',
              badge: 'Class Sync',
              description:
                'Create homework sets, mark submissions, and publish approved revision handouts directly to assigned classes in Curriculum Flow.'
            },
            {
              id: 'ts-portable',
              title: 'Private, Portable Educator Account',
              badge: 'Teacher-Owned',
              description:
                'Personal drafts, voice notes, and resource libraries belong strictly to the educator and remain private—moving safely with them across schools.'
            }
          ]
        },
        {
          id: 'cs-security-value',
          type: 'value_propositions',
          enabled: true,
          order: 3,
          eyebrow: 'Security & Infrastructure',
          title: 'Strict school isolation engineered for institutional trust',
          subtitle:
            'Every school receives enforced data boundaries, automated encrypted backups, and clear role-based access.',
          items: [
            {
              id: 'val-isolation',
              title: 'Zero Cross-School Leakage',
              description:
                'Strict per-school database isolation and encrypted storage protect every student, staff, and fee record.'
            },
            {
              id: 'val-cloud',
              title: 'Shared Cloud or Dedicated Hosting',
              description:
                'Scale seamlessly from starter campuses to dedicated private infrastructure for multi-school districts.'
            },
            {
              id: 'val-ownership',
              title: 'Subscription or Lease-to-Own',
              description:
                'Flexible commercial plans aligned to institutional budgets, term calendars, and long-term ownership goals.'
            }
          ]
        },
        {
          id: 'cs-pricing-callout',
          type: 'pricing_highlights',
          enabled: true,
          order: 4,
          eyebrow: 'Commercial Plans',
          title: 'Flexible plans that grow with your school or district',
          subtitle:
            'Published institutional subscriptions, Lease-to-Own ownership plans, and educator Teachers Suite term options.',
          items: []
        },
        {
          id: 'cs-faq',
          type: 'faq',
          enabled: true,
          order: 5,
          eyebrow: 'Frequently Asked Questions',
          title: 'Answers for proprietors, educators, IT teams, and education boards',
          subtitle: 'Key operational, Teachers Suite, security, and commercial details.',
          items: [
            {
              id: 'cs-faq-1',
              title: 'How is this different from regular school software?',
              description:
                'Most school apps lock every school into one rigid setup. Curriculum Server lets you start simple and upgrade to dedicated private servers and extra modules—like Teachers Suite and CBT exams—whenever you grow.'
            },
            {
              id: 'cs-faq-teachers',
              title: 'What is the Teachers Suite and how does it connect to Curriculum Flow?',
              description:
                'Teachers Suite is a dedicated personal preparation studio for educators. Teachers draft NERDC-aligned lesson notes, lecture guides, and assignments privately in their portable account, then publish approved student handouts directly to their assigned Curriculum Flow classes.'
            },
            {
              id: 'cs-faq-2',
              title: 'Can we move to our own private server later?',
              description:
                'Yes. Larger schools and school groups can upgrade seamlessly from shared cloud hosting to dedicated private infrastructure with zero data loss.'
            },
            {
              id: 'cs-faq-3',
              title: 'How safe is our student and fee data?',
              description:
                "Your school's data is strictly separated, encrypted, and backed up automatically. All staff actions are logged so proprietors always have full visibility."
            },
            {
              id: 'cs-faq-4',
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
          order: 6,
          eyebrow: 'Get Started',
          title: 'Ready to modernize your institution?',
          subtitle:
            "Launch a secure, NERDC-aligned digital campus—complete with Curriculum Flow and Teachers Suite—built for your school's future.",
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

  // curriculum_flow (curriculumflow.com.ng)
  return {
    websiteId: 'central:curriculum_flow',
    scope: 'curriculum_flow',
    siteKey: 'curriculum_flow',
    displayName: 'Curriculum Flow Website',
    canonicalDomain: 'curriculumflow.com.ng',
    aliasDomains: [
      'www.curriculumflow.com.ng',
      'curriculumflow.com',
      'www.curriculumflow.com',
      'app.curriculumflow.com.ng'
    ],
    canonicalComponent: 'CurriculumFlowPublicHome',
    brandName: 'Curriculum Flow',
    tagline: 'One Simple Workspace for Your Entire School',
    logoUrl: '',
    accentColor: '#1fe374',
    secondaryAccentColor: '#10b981',
    header: {
      brandLabel: 'Curriculum Flow',
      navLinks: [
        { id: 'features', label: 'Features', href: '#features' },
        { id: 'teachers-suite', label: 'Teachers Suite', href: '#teachers-suite' },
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
        'Lesson notes, Teachers Suite preparation, attendance, exams, report cards, school fees and parent updates — all in one secure place, with offline operation.',
      primaryCtaLabel: 'Onboard Your School →',
      secondaryCtaLabel: 'Try Interactive Demo',
      supportingNote: 'Direct school portal sign-in for staff, students, and parents.',
      heroImageUrl: DEFAULT_CENTRAL_HERO_IMAGES.curriculum_flow,
      trustHighlights: [
        { label: '6 Suites', sublabel: 'Teachers Suite to fees' },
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
        eyebrow: 'Everything Included',
        title: 'Every daily school task, connected',
        subtitle:
          'Start with the essentials—including our dedicated Teachers Suite for every educator—and turn on optional add-ons whenever your school is ready.',
        items: [
          {
            id: 'cf-cat-teachers-suite',
            title: 'Teachers Suite',
            badge: 'Educator Studio',
            subtitle: 'Personal Lesson & Handout Studio',
            description:
              'A private, portable workspace for teachers—draft NERDC 2026 lesson notes, create lecture guides and homework, and publish verified study handouts directly to assigned classes.'
          },
          {
            id: 'cf-cat-academics',
            title: 'Academics & Exams',
            badge: 'Ready to use',
            subtitle: 'Curriculum, Grading & CBT',
            description:
              'NERDC 2026 scheme tracking, HOD lesson approvals, attendance marking, computer-based tests, broadsheets, and automated report cards.'
          },
          {
            id: 'cf-cat-admin',
            title: 'Admissions & Staff',
            badge: 'Ready to use',
            subtitle: 'Enrollment & HR Records',
            description:
              'New student applications, class arm placement, verified parent-child links, staff profiles, and leadership approval trails.'
          },
          {
            id: 'cf-cat-finance',
            title: 'Fees & Bursary',
            badge: 'Verified settlement',
            subtitle: 'Term Billing & Online Pay',
            description:
              'Term fee schedules, instant digital receipts, immutable ledgers, and optional online fee collection with Paystack, OPay, and Flutterwave.'
          },
          {
            id: 'cf-cat-operations',
            title: 'Campus Operations',
            badge: 'Ready to use',
            subtitle: 'Timetables, Library & Transport',
            description:
              'Class timetables, library inventory, hostel bed allocation, school bus routing, and campus clinic logs.'
          },
          {
            id: 'cf-cat-parents',
            title: 'Parent & Student Portal',
            badge: 'Ready to use',
            subtitle: 'Home-School Connection',
            description:
              'Verified teacher handouts, homework tracking, live attendance notices, termly report cards, fee invoices, and announcements.'
          }
        ]
      },
      {
        id: 'cf-product-demo',
        type: 'product_demo',
        enabled: true,
        order: 2,
        eyebrow: 'Interactive Tour',
        title: 'See how it works day to day',
        subtitle:
          'Click any department—including Teachers Suite—to preview how teachers, bursars, students, and parents stay connected. No live school data is shown.',
        items: []
      },
      {
        id: 'cf-target-audiences',
        type: 'target_audiences',
        enabled: true,
        order: 3,
        eyebrow: 'Safety & Roles',
        title: 'Everyone sees only what they should',
        subtitle:
          'Each person signs in with their own account. Private teacher notes stay private to the educator, while school records remain strictly locked to your campus.',
        items: [
          {
            id: 'cf-aud-proprietor',
            title: 'Proprietor & Principal',
            badge: 'Full School Oversight',
            description:
              'Approves school fees, oversees academics, monitors attendance, and reviews institutional audit trails.'
          },
          {
            id: 'cf-aud-teachers',
            title: 'Teachers & HODs',
            badge: 'Teachers Suite + Classroom',
            description:
              'Prepares private lesson notes and lecture guides in Teachers Suite, publishes verified handouts to assigned classes, and records grades.'
          },
          {
            id: 'cf-aud-bursar',
            title: 'Bursar & Admin Staff',
            badge: 'Billing & Operations',
            description:
              'Issues fee bills, records payments, reconciles balances, and manages admissions without altering grades.'
          },
          {
            id: 'cf-aud-families',
            title: 'Parents & Students',
            badge: 'Family & Study Access',
            description:
              'Views only their own child’s published handouts, homework, attendance, report cards, fee receipts, and announcements.'
          }
        ]
      },
      {
        id: 'cf-faq',
        type: 'faq',
        enabled: true,
        order: 4,
        eyebrow: 'Frequently Asked Questions',
        title: 'Common questions from school leaders & teachers',
        subtitle: 'Teachers Suite, payments, offline readiness, and onboarding.',
        items: [
          {
            id: 'cf-faq-teachers',
            title: 'How does the Teachers Suite work alongside our school workspace?',
            description:
              'Every teacher gets a private preparation studio inside Teachers Suite to draft NERDC 2026 lesson notes, voice-assisted lecture guides, and assignments. When ready, they publish approved student handouts directly to their assigned Curriculum Flow classes—while their personal drafts remain strictly private.'
          },
          {
            id: 'cf-faq-1',
            title: 'Are online payments, SMS alerts, and biometrics included?',
            description:
              'Yes—they are built right in. Online payments (Paystack, OPay, Flutterwave) turn on once your school bank account is verified. SMS/WhatsApp alerts and biometric/ID scanners can be activated anytime your school is ready.'
          },
          {
            id: 'cf-faq-offline',
            title: 'What happens if the school internet goes out?',
            description:
              'Teachers can continue taking attendance, drafting lesson notes, and entering class scores offline. Everything saves safely on their device and syncs automatically once internet returns.'
          },
          {
            id: 'cf-faq-privacy',
            title: 'Can another school see our student or fee records?',
            description:
              'Never. Every school runs in its own strictly separated workspace so student records, grades, and fee payments stay completely private to your school.'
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
        subtitle:
          'Start onboarding through Curriculum Server or sign in to your school portal and Teachers Suite.',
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
