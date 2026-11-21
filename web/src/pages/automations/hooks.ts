import { useMutation } from '@tanstack/react-query';
import { ApiError, errorText } from '../../lib/api';
import { useInvalidate, useWQuery } from '../../lib/query';
import { useWs } from '../../lib/session';
import type { Agent, AppDef, Automation, CatalogNode, Connection, Issue, TemplateDef, TemplateTheme } from '../../lib/types';
import { useToast } from '../../ui/toast';
import { useMemo } from 'react';
import type { EditorEnv } from './shared';

export const useCatalog = () => useWQuery<{ nodes: CatalogNode[]; templates: TemplateDef[]; themes: TemplateTheme[] }>('/automation-catalog', { staleTime: 5 * 60_000 });
export const useApps = () => useWQuery<{ catalog: AppDef[]; connections: Connection[] }>('/apps');
export const useAgentList = () => useWQuery<{ agents: Agent[] }>('/agents');

export function useEditorEnv(): { env: EditorEnv; loading: boolean } {
  const catalog = useCatalog();
  const apps = useApps();
  const agents = useAgentList();
  const env = useMemo<EditorEnv>(
    () => ({ defs: new Map((catalog.data?.nodes ?? []).map((n) => [n.type, n])), apps: apps.data?.catalog ?? [], connections: apps.data?.connections ?? [], agents: agents.data?.agents ?? [] }),
    [catalog.data, apps.data, agents.data],
  );
  return { env, loading: catalog.isLoading || apps.isLoading || agents.isLoading };
}

/** The "this workflow has problems" answer from the server (HTTP 422). */
export const issuesFrom = (e: unknown): Issue[] | null => (e instanceof ApiError && e.status === 422 && Array.isArray(e.details?.issues) ? (e.details.issues as Issue[]) : null);

export function useSetStatus(onIssues: (id: string, issues: Issue[]) => void) {
  const { api } = useWs();
  const toast = useToast();
  const invalidate = useInvalidate();
  return useMutation<{ automation: Automation }, Error, { id: string; status: 'active' | 'paused' }>({
    mutationFn: ({ id, status }) => api.post(`/automations/${id}/status`, { status }),
    onSuccess: (r, v) => {
      void invalidate('/automations');
      toast.show(v.status === 'active' ? `“${r.automation.name}” is on. It will start by itself.` : `“${r.automation.name}” is paused.`, 'ok');
    },
    onError: (e, v) => {
      const issues = issuesFrom(e);
      if (issues) onIssues(v.id, issues);
      else toast.show(errorText(e), 'error');
    },
  });
}
