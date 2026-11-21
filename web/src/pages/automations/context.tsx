import { createContext, useContext } from 'react';
import type { Automation, Issue } from '../../lib/types';
import type { EditorEnv } from './shared';

export interface VarItem {
  group: string;
  label: string;
  expr: string;
}
export interface FlowContextValue {
  env: EditorEnv;
  issuesByNode: Map<string, Issue[]>;
  runStatus: Record<string, string> | null;
  readOnly: boolean;
}
export const FlowContext = createContext<FlowContextValue | null>(null);
export const useFlowContext = () => {
  const v = useContext(FlowContext);
  if (!v) throw new Error('FlowContext missing');
  return v;
};

export interface InspectorActions {
  removeCase: (nodeId: string, index: number) => void;
  automation: Automation | undefined;
  nodeSaved: boolean;
}
