import React, { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  detectActiveApplication,
  getResolvedInstanceParam,
  getValidatedInstanceReturnOrigin,
  lockProductionApplicationIdentity,
  parseValidatedOriginApp,
  setActiveApplication,
  type SchoolInstanceOriginApp
} from '../../../src/services/domainRouter';
import { InstanceHomepageContainer } from '../../../src/components/InstanceHomepageContainer';
import { SchoolAdminAccessPage } from '../../../src/components/SchoolAdminAccessPage';
import CurriculumFlowApp from './App';
import '../../../src/index.css';

// Standalone Curriculum Flow production bootstrap.
// Never mounts or falls back to Curriculum Server.
lockProductionApplicationIdentity('curriculum_flow');

const CurriculumFlowStandaloneRoot: React.FC = () => {
  const query = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const activationToken = query?.get('school_activation') || undefined;
  const invitationToken = query?.get('member_invitation') || query?.get('invitation') || undefined;
  const schoolAdminMode = query?.get('school_admin');
  const isOidcCallback =
    query?.get('oidc_callback') === '1' || (Boolean(query?.get('code')) && Boolean(query?.get('state')));

  const [mode, setMode] = useState<'curriculum_flow' | 'instance_homepage'>(() =>
    detectActiveApplication() === 'instance_homepage' ? 'instance_homepage' : 'curriculum_flow'
  );
  const [activeInstanceId, setActiveInstanceId] = useState<string>(() => getResolvedInstanceParam());
  const [instanceOriginApp, setInstanceOriginApp] = useState<SchoolInstanceOriginApp | null>(() =>
    getValidatedInstanceReturnOrigin()
  );

  useEffect(() => {
    const syncMode = () => {
      const detected = detectActiveApplication();
      setMode(detected === 'instance_homepage' ? 'instance_homepage' : 'curriculum_flow');
      if (detected === 'instance_homepage') {
        setActiveInstanceId(getResolvedInstanceParam());
        setInstanceOriginApp(getValidatedInstanceReturnOrigin());
      }
    };

    const handleSwitch = (event: Event) => {
      const detail = (event as CustomEvent<{ app?: string; instanceId?: string; originApp?: string | null }>).detail;
      if (detail?.app === 'instance_homepage') {
        setMode('instance_homepage');
        setActiveInstanceId(detail.instanceId || getResolvedInstanceParam());
        setInstanceOriginApp(
          parseValidatedOriginApp(detail.originApp) ?? getValidatedInstanceReturnOrigin()
        );
      } else if (detail?.app === 'curriculum_flow') {
        setMode('curriculum_flow');
      }
    };

    window.addEventListener('cs_application_switch', handleSwitch);
    window.addEventListener('popstate', syncMode);
    return () => {
      window.removeEventListener('cs_application_switch', handleSwitch);
      window.removeEventListener('popstate', syncMode);
    };
  }, []);

  if (activationToken || invitationToken || schoolAdminMode === 'login' || isOidcCallback) {
    return (
      <SchoolAdminAccessPage
        activationToken={activationToken}
        invitationToken={invitationToken}
        initialTenantId={query?.get('tenant') || ''}
      />
    );
  }

  if (mode === 'instance_homepage') {
    return (
      <InstanceHomepageContainer
        initialInstanceId={activeInstanceId}
        originApp={instanceOriginApp}
        onNavigateToFlowWorkspace={() => {
          setMode('curriculum_flow');
          setActiveApplication('curriculum_flow');
        }}
      />
    );
  }

  return <CurriculumFlowApp />;
};

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <CurriculumFlowStandaloneRoot />
    </StrictMode>
  );
}
