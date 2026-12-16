import { useState, useEffect, useCallback } from 'react';

export interface PwaMutation {
  id: string;
  type: string;
  payload: unknown;
  timestamp: number;
  tenantId?: string;
  appType: 'curriculum_server' | 'curriculum_flow' | 'provisioned_instance';
}

export interface PwaSyncState {
  isOnline: boolean;
  isSyncing: boolean;
  lastSyncedAt: number | null;
  pendingMutationsCount: number;
  syncError: string | null;
  serverVersion: string;
}

class PwaSyncManager {
  private listeners: ((state: PwaSyncState) => void)[] = [];
  private broadcastChannel: BroadcastChannel | null = null;
  private syncInterval: ReturnType<typeof setInterval> | null = null;
  private state: PwaSyncState = {
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    isSyncing: false,
    lastSyncedAt: Date.now(),
    pendingMutationsCount: 0,
    syncError: null,
    serverVersion: '2.4.0-prod'
  };

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.handleOnlineStatus(true));
      window.addEventListener('offline', () => this.handleOnlineStatus(false));

      try {
        this.broadcastChannel = new BroadcastChannel('curriculum_pwa_sync_channel');
        this.broadcastChannel.onmessage = (event) => {
          if (event.data && event.data.type === 'SYNC_STATE_UPDATE') {
            this.state = { ...this.state, ...event.data.state };
            this.notifyListeners();
          }
        };
      } catch (e) {
        console.warn('BroadcastChannel not supported in this environment:', e);
      }

      this.loadQueueFromStorage();
      this.startPeriodicSync();
    }
  }

  public getState(): PwaSyncState {
    return { ...this.state };
  }

  public subscribe(listener: (state: PwaSyncState) => void): () => void {
    this.listeners.push(listener);
    listener(this.getState());
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener);
    };
  }

  private notifyListeners() {
    const currentState = this.getState();
    this.listeners.forEach(l => l(currentState));
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage({ type: 'SYNC_STATE_UPDATE', state: currentState });
      } catch (_e) {
        // Ignore cross-frame postMessage restriction
      }
    }
  }

  private handleOnlineStatus(isOnline: boolean) {
    this.state.isOnline = isOnline;
    if (isOnline) {
      this.state.syncError = null;
      this.triggerSync();
    } else {
      this.state.syncError = 'Device is offline. Changes queued locally.';
    }
    this.notifyListeners();
  }

  private loadQueueFromStorage() {
    try {
      const queue = JSON.parse(localStorage.getItem('curriculum_pwa_mutation_queue') || '[]');
      this.state.pendingMutationsCount = queue.length;
    } catch (_e) {
      this.state.pendingMutationsCount = 0;
    }
  }

  private saveQueueToStorage(queue: PwaMutation[]) {
    try {
      localStorage.setItem('curriculum_pwa_mutation_queue', JSON.stringify(queue));
      this.state.pendingMutationsCount = queue.length;
    } catch (e) {
      console.error('Failed to persist PWA sync queue:', e);
    }
  }

  public queueMutation(type: string, payload: unknown, appType: 'curriculum_server' | 'curriculum_flow' | 'provisioned_instance', tenantId?: string) {
    const mutation: PwaMutation = {
      id: `mut_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      type,
      payload,
      timestamp: Date.now(),
      tenantId,
      appType
    };

    try {
      const queue: PwaMutation[] = JSON.parse(localStorage.getItem('curriculum_pwa_mutation_queue') || '[]');
      queue.push(mutation);
      this.saveQueueToStorage(queue);
      this.notifyListeners();

      if (this.state.isOnline) {
        this.triggerSync();
      }
    } catch (e) {
      console.error('Failed to queue mutation:', e);
    }
  }

  private async parseJsonResponse<T>(response: Response): Promise<T | null> {
    const contentType = response.headers.get('content-type') || '';
    const rawBody = await response.text();
    const trimmed = rawBody.trim();
    if (!trimmed) {
      return null;
    }
    const looksLikeJson =
      contentType.toLowerCase().includes('application/json') ||
      contentType.toLowerCase().includes('+json') ||
      trimmed.startsWith('{') ||
      trimmed.startsWith('[');

    if (!looksLikeJson || trimmed.startsWith('<')) {
      return null;
    }

    try {
      return JSON.parse(trimmed) as T;
    } catch {
      return null;
    }
  }

  private getSyncAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
    if (typeof window !== 'undefined') {
      try {
        const token =
          window.sessionStorage?.getItem('cf_school_flow_jwt') ||
          window.sessionStorage?.getItem('cf_control_plane_jwt');
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
      } catch {
        // sessionStorage unavailable in restricted browser contexts; proceed without stored token
      }
    }
    return headers;
  }

  public async triggerSync(): Promise<void> {
    if (this.state.isSyncing || !this.state.isOnline) return;

    const authHeaders = this.getSyncAuthHeaders();
    // Persistent sync is strictly authenticated; skip automatic background sync when no session is active
    if (!authHeaders.Authorization) {
      return;
    }

    this.state.isSyncing = true;
    this.notifyListeners();

    try {
      const queue: PwaMutation[] = JSON.parse(localStorage.getItem('curriculum_pwa_mutation_queue') || '[]');

      if (queue.length > 0) {
        const response = await fetch('/api/v1/sync/push', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            mutations: queue.map(item => ({
              idempotencyKey: item.id,
              entityType: item.type || 'pwa_record',
              entityId: item.id,
              operation: (item.type || '').toLowerCase().includes('delete') ? 'delete_tombstone' : 'upsert',
              baseVersion: 0,
              payload: item.payload,
              clientTimestamp: new Date(item.timestamp).toISOString()
            }))
          })
        });

        if (!response.ok) {
          throw new Error(`Sync push failed with status ${response.status}`);
        }

        const result = await this.parseJsonResponse<{
          success?: boolean;
          persistenceMode?: string;
          highestServerSequence?: number;
        }>(response);
        if (!result || result.success !== true || result.persistenceMode !== 'postgresql') {
          throw new Error('Sync push endpoint did not confirm durable PostgreSQL persistence');
        }
        localStorage.setItem('curriculum_pwa_mutation_queue', JSON.stringify([]));
        this.state.pendingMutationsCount = 0;
        if (typeof result.highestServerSequence === 'number') {
          localStorage.setItem('curriculum_pwa_sync_cursor', String(result.highestServerSequence));
        }
      }

      const lastCursor = Number(localStorage.getItem('curriculum_pwa_sync_cursor') || '0') || 0;
      const pollRes = await fetch(`/api/v1/sync/poll?since=${lastCursor}`, {
        headers: {
          Authorization: authHeaders.Authorization,
          Accept: 'application/json'
        }
      });
      if (pollRes.ok) {
        const pollData = await this.parseJsonResponse<{
          success?: boolean;
          nextCursor?: number;
        }>(pollRes);
        if (pollData?.success && typeof pollData.nextCursor === 'number') {
          localStorage.setItem('curriculum_pwa_sync_cursor', String(pollData.nextCursor));
        }
      }

      const statusRes = await fetch(`/api/v1/sync/status?since=${lastCursor}`, {
        headers: {
          Authorization: authHeaders.Authorization,
          Accept: 'application/json'
        }
      });
      if (statusRes.ok) {
        const statusData = await this.parseJsonResponse<{ serverVersion?: string }>(statusRes);
        if (statusData?.serverVersion) {
          this.state.serverVersion = statusData.serverVersion;
        }
      }

      this.state.lastSyncedAt = Date.now();
      this.state.syncError = null;
    } catch (error: unknown) {
      this.state.syncError = 'Sync operational warning: Operating with cached offline state.';
      if (typeof (error instanceof Error ? error.message : String(error)) === 'string' && !(error instanceof Error ? error.message : String(error)).includes('non-JSON')) {
        console.warn('PWA sync roundtrip warning:', (error instanceof Error ? error.message : String(error)));
      }
    } finally {
      this.state.isSyncing = false;
      this.notifyListeners();
    }
  }

  private startPeriodicSync() {
    if (this.syncInterval) clearInterval(this.syncInterval);
    this.syncInterval = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        this.triggerSync();
      }
    }, 15000);
  }
}

export const pwaSyncManager = new PwaSyncManager();

export function usePwaSync() {
  const [syncState, setSyncState] = useState<PwaSyncState>(pwaSyncManager.getState());

  useEffect(() => {
    return pwaSyncManager.subscribe(setSyncState);
  }, []);

  const forceSync = useCallback(() => {
    pwaSyncManager.triggerSync();
  }, []);

  const queueAction = useCallback((type: string, payload: unknown, appType: 'curriculum_server' | 'curriculum_flow' | 'provisioned_instance', tenantId?: string) => {
    pwaSyncManager.queueMutation(type, payload, appType, tenantId);
  }, []);

  return {
    ...syncState,
    forceSync,
    queueAction
  };
}
