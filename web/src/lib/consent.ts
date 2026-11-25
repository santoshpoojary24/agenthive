import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { setOptionalStorageAllowed } from './storage';

export interface ConsentPurposes {
  essential: boolean;
  preferences: boolean;
  analytics: boolean;
  ai_processing: boolean;
  communications: boolean;
}

export interface ConsentRecord {
  receiptId: string;
  visitorId: string;
  userId: string | null;
  noticeVersion: string;
  policyHash: string;
  action: 'grant' | 'update' | 'withdraw' | 'accept_all' | 'reject_non_essential' | string;
  purposes: ConsentPurposes;
  source: string;
  language: 'en' | 'hi' | string;
  ipHash: string | null;
  timestampUtc: string;
  timestampIst: string;
}

export interface ConsentStateResponse {
  hasConsented: boolean;
  needsUpdate: boolean;
  needsCookieBanner?: boolean;
  noticeVersion: string;
  policyHash: string;
  visitorId: string | null;
  purposes: ConsentPurposes;
  latestReceipt: ConsentRecord | null;
  history: ConsentRecord[];
}

export interface LegalInfoResponse {
  noticeVersion: string;
  policyHash: string;
  purposes: {
    key: keyof ConsentPurposes;
    required: boolean;
    legalBasis: string;
    retention: string;
    titleEn: string;
    titleHi: string;
    descriptionEn: string;
    descriptionHi: string;
    personalDataUsed: string[];
  }[];
  cookies: {
    name: string;
    storageType: 'Cookie' | 'LocalStorage';
    category: 'essential' | 'preferences';
    purpose: string;
    retention: string;
    securityFlags: string;
  }[];
  india: {
    governingLaw: string;
    jurisdiction: string;
    childAgeThreshold: number;
    dataRetentionDefault: string;
    crossBorderNote: string;
    securityPractices: string;
    boardEscalation: string;
  };
  global?: {
    frameworks: string[];
    gpcHonored: boolean;
    noSaleOrAdSharing: boolean;
    aiDisclosures: string;
    takedownContact: string;
  };
  entity: {
    entityName: string;
    entityAddress: string;
    grievanceOfficerName: string;
    grievanceOfficerEmail: string;
    grievanceResponseDays: number;
  };
}

export function isGpcEnabled(): boolean {
  return typeof navigator !== 'undefined' && (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
}

export function useLegalInfo() {
  return useQuery({
    queryKey: ['legal', 'info'],
    queryFn: () => api.get<LegalInfoResponse>('/legal/info'),
    staleTime: 5 * 60_000,
  });
}

export function useConsentState() {
  return useQuery({
    queryKey: ['consent', 'state'],
    queryFn: async () => {
      const data = await api.get<ConsentStateResponse>('/consent');
      applyConsentToBrowser(data.purposes);
      return data;
    },
    staleTime: 30_000,
  });
}

export function applyConsentToBrowser(purposes: ConsentPurposes) {
  setOptionalStorageAllowed(Boolean(purposes.preferences));
}

export function useRecordConsent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      action: 'grant' | 'update' | 'withdraw' | 'accept_all' | 'reject_non_essential';
      purposes?: Partial<ConsentPurposes>;
      source: 'banner' | 'consent_page' | 'cookies_page' | 'signup' | 'settings';
      language?: 'en' | 'hi';
    }) => api.post<ConsentStateResponse & { receipt: ConsentRecord }>('/consent', body),
    onSuccess: (data) => {
      applyConsentToBrowser(data.purposes);
      qc.setQueryData(['consent', 'state'], data);
    },
  });
}

export function useWithdrawConsent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { source?: 'consent_page' | 'cookies_page' | 'settings'; language?: 'en' | 'hi' } = {}) =>
      api.post<ConsentStateResponse & { receipt: ConsentRecord }>('/consent/withdraw', body),
    onSuccess: (data) => {
      applyConsentToBrowser(data.purposes);
      qc.setQueryData(['consent', 'state'], data);
    },
  });
}

export function downloadJsonFile(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
