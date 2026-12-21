import { unifiedApiClient } from './unifiedApiClient';

export function getSuperAdminAuthHeader(): Record<string, string> {
  const token = unifiedApiClient.getControlPlaneToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

