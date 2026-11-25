import type { Role } from './prompts.ts';

export type WorkflowRole = Role;

export interface EngineerWorkflowStep {
  id: string;
  name: string;
  role: WorkflowRole;
  enabled: boolean;
  specialty: string;
  instructions: string;
  profileId: string | null;
  aiProvider: string | null;
  aiModel: string | null;
}

export interface EngineerWorkflow {
  name: string;
  steps: EngineerWorkflowStep[];
  isDefault: boolean;
  updatedAt?: string;
}

export interface EngineerWorkflowPreset {
  id: string;
  name: string;
  description: string;
  audience: string;
  steps: Omit<EngineerWorkflowStep, 'profileId' | 'aiProvider' | 'aiModel'>[];
}

export const WORKFLOW_ROLES: WorkflowRole[] = ['Manager', 'Analyst', 'Architect', 'Developer', 'Tester', 'Reviewer'];

export const WORKFLOW_ROLE_META: Record<
  WorkflowRole,
  { title: string; summary: string; defaultSpecialty: string; color: string }
> = {
  Manager: {
    title: 'Manager',
    summary: 'Replies directly to greetings & questions; hands real build requests to the team.',
    defaultSpecialty: 'Triage, direct conversation & build handoff',
    color: '#1A7F64',
  },
  Analyst: {
    title: 'Analyst',
    summary: 'Clarifies requirements, records assumptions, and asks key questions when ambiguous.',
    defaultSpecialty: 'Requirements analysis & clarifying questions',
    color: '#2F6FED',
  },
  Architect: {
    title: 'Architect',
    summary: 'Selects tech stack, designs file structure, and creates the ordered build plan.',
    defaultSpecialty: 'System architecture & file planning',
    color: '#7A4FD0',
  },
  Developer: {
    title: 'Developer',
    summary: 'Writes source, UI, styling, config, and documentation files cleanly step by step.',
    defaultSpecialty: 'Full application code implementation',
    color: '#0E8A6B',
  },
  Tester: {
    title: 'Tester',
    summary: 'Writes automated unit & integration tests covering normal, edge, and failure cases.',
    defaultSpecialty: 'Automated test authoring & verification cases',
    color: '#C26A00',
  },
  Reviewer: {
    title: 'Reviewer',
    summary: 'Audits every file for bugs, mismatched imports, missing validation, and security risks.',
    defaultSpecialty: 'Code review, bug audit & security checks',
    color: '#B83A5B',
  },
};

const step = (
  id: string,
  role: WorkflowRole,
  name: string = role,
  specialty: string = WORKFLOW_ROLE_META[role].defaultSpecialty,
  instructions = '',
  enabled = true,
): EngineerWorkflowStep => ({
  id,
  name,
  role,
  enabled,
  specialty,
  instructions,
  profileId: null,
  aiProvider: null,
  aiModel: null,
});

export const DEFAULT_WORKFLOW_STEPS: EngineerWorkflowStep[] = [
  step('wf_manager', 'Manager'),
  step('wf_analyst', 'Analyst'),
  step('wf_architect', 'Architect'),
  step('wf_developer', 'Developer'),
  step('wf_tester', 'Tester'),
  step('wf_reviewer', 'Reviewer'),
];

export const ENGINEER_WORKFLOW_PRESETS: EngineerWorkflowPreset[] = [
  {
    id: 'preset_full_team',
    name: 'Full Engineering Team',
    description: 'Complete lifecycle: Manager conversation triage, requirements analysis, architecture plan, coding, tests, and code review.',
    audience: 'Production builds & complex software',
    steps: DEFAULT_WORKFLOW_STEPS.map(({ profileId: _p, aiProvider: _ap, aiModel: _am, ...rest }) => rest),
  },
  {
    id: 'preset_lean_trio',
    name: 'Lean Startup Trio',
    description: 'Skips Manager & Analyst clarification for fast architectural planning, coding, and senior code review.',
    audience: 'Teams that write clear specs directly',
    steps: [
      { id: 'wf_architect', role: 'Architect', name: 'Architect', enabled: true, specialty: WORKFLOW_ROLE_META.Architect.defaultSpecialty, instructions: '' },
      { id: 'wf_developer', role: 'Developer', name: 'Developer', enabled: true, specialty: WORKFLOW_ROLE_META.Developer.defaultSpecialty, instructions: '' },
      { id: 'wf_reviewer', role: 'Reviewer', name: 'Reviewer', enabled: true, specialty: WORKFLOW_ROLE_META.Reviewer.defaultSpecialty, instructions: '' },
    ],
  },
  {
    id: 'preset_chat_and_build',
    name: 'Manager + Direct Developer',
    description: 'Friendly Manager chat at first, then hands straight to a single Developer to build quickly with minimal steps.',
    audience: 'Small websites, quick tools & rapid drafts',
    steps: [
      { id: 'wf_manager', role: 'Manager', name: 'Manager', enabled: true, specialty: WORKFLOW_ROLE_META.Manager.defaultSpecialty, instructions: '' },
      { id: 'wf_developer', role: 'Developer', name: 'Developer', enabled: true, specialty: 'Rapid complete websites & apps', instructions: '' },
    ],
  },
  {
    id: 'preset_solo_developer',
    name: 'Solo Developer Only',
    description: 'No Manager, Analyst, Architect, Tester, or Reviewer. Goes straight to Developer to write files in one pass.',
    audience: 'Ultra-fast single-engineer companies',
    steps: [
      { id: 'wf_developer', role: 'Developer', name: 'Developer', enabled: true, specialty: 'Direct end-to-end implementation', instructions: '' },
    ],
  },
  {
    id: 'preset_enterprise_squad',
    name: 'Multi-Specialist Enterprise Squad',
    description: 'Dedicated Frontend & Backend Developers plus separate Quality and Security Reviewers.',
    audience: 'Large web apps, SaaS & regulated teams',
    steps: [
      { id: 'wf_manager', role: 'Manager', name: 'Engineering Lead', enabled: true, specialty: 'Conversation & build routing', instructions: '' },
      { id: 'wf_analyst', role: 'Analyst', name: 'Product Analyst', enabled: true, specialty: 'Scope, edge cases & user flows', instructions: '' },
      { id: 'wf_architect', role: 'Architect', name: 'System Architect', enabled: true, specialty: 'Modular folders & clean interfaces', instructions: '' },
      {
        id: 'wf_dev_fe',
        role: 'Developer',
        name: 'Frontend Engineer',
        enabled: true,
        specialty: 'HTML, CSS, UI components, responsive layout, client UX',
        instructions: 'Focus carefully on semantic markup, accessible controls, responsive layout, and clean visual styling.',
      },
      {
        id: 'wf_dev_be',
        role: 'Developer',
        name: 'Logic & Backend Engineer',
        enabled: true,
        specialty: 'JavaScript/TypeScript logic, APIs, auth, validation, state & docs',
        instructions: 'Focus on input validation, error handling, state persistence, clean module exports, and docs.',
      },
      { id: 'wf_tester', role: 'Tester', name: 'QA Test Engineer', enabled: true, specialty: 'Automated unit & edge-case tests', instructions: '' },
      { id: 'wf_reviewer', role: 'Reviewer', name: 'Code Quality Reviewer', enabled: true, specialty: 'Bugs, imports & completeness check', instructions: '' },
      {
        id: 'wf_reviewer_sec',
        role: 'Reviewer',
        name: 'Security Reviewer',
        enabled: true,
        specialty: 'XSS, injection, secrets & unsafe patterns audit',
        instructions: 'Perform a strict security audit: check for XSS, injection, unvalidated inputs, unsafe eval, and leaked secrets.',
      },
    ],
  },
];

const clipText = (v: unknown, max: number) => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max);

/** Normalizes any saved workflow payload into safe, validated AI Engineer workflow steps. */
export function normalizeEngineerWorkflow(raw: unknown): EngineerWorkflow {
  if (!raw || typeof raw !== 'object') {
    return {
      name: 'Standard AI Engineering Workflow',
      steps: DEFAULT_WORKFLOW_STEPS.map((s) => ({ ...s })),
      isDefault: true,
    };
  }
  const obj = raw as Record<string, unknown>;
  const name = clipText(obj.name, 80) || 'Custom AI Engineering Workflow';
  const rawSteps = Array.isArray(obj.steps) ? obj.steps : [];
  const seenIds = new Set<string>();
  const steps: EngineerWorkflowStep[] = [];

  for (let i = 0; i < rawSteps.length && steps.length < 15; i++) {
    const item = rawSteps[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const roleRaw = String(rec.role ?? '').trim();
    if (!WORKFLOW_ROLES.includes(roleRaw as WorkflowRole)) continue;
    const role = roleRaw as WorkflowRole;
    let id = clipText(rec.id, 48).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id || seenIds.has(id)) id = `wf_${role.toLowerCase()}_${i + 1}`;
    while (seenIds.has(id)) id = `${id}_x`;
    seenIds.add(id);
    const aiProvider = clipText(rec.aiProvider, 64) || null;
    const aiModel = aiProvider ? clipText(rec.aiModel, 160) || null : null;
    steps.push({
      id,
      role,
      name: clipText(rec.name, 60) || WORKFLOW_ROLE_META[role].title,
      enabled: rec.enabled !== false,
      specialty: clipText(rec.specialty, 140) || WORKFLOW_ROLE_META[role].defaultSpecialty,
      instructions: clipText(rec.instructions, 2000),
      profileId: clipText(rec.profileId, 64) || null,
      aiProvider,
      aiModel,
    });
  }

  if (!steps.length || !steps.some((s) => s.enabled)) {
    return {
      name: 'Standard AI Engineering Workflow',
      steps: DEFAULT_WORKFLOW_STEPS.map((s) => ({ ...s })),
      isDefault: true,
    };
  }

  return {
    name,
    steps,
    isDefault: false,
    ...(typeof obj.updatedAt === 'string' ? { updatedAt: obj.updatedAt } : {}),
  };
}

/** Assigns each planned file to a specific active Developer or Tester step in the workflow. */
export function assignPlannedFilesToSteps<T extends { path: string; kind: 'source' | 'test' | 'config' | 'doc' }>(
  files: T[],
  codeSteps: EngineerWorkflowStep[],
): { file: T; stepId: string }[] {
  const devs = codeSteps.filter((s) => s.role === 'Developer');
  const testers = codeSteps.filter((s) => s.role === 'Tester');

  const scoreDev = (dev: EngineerWorkflowStep, f: T): number => {
    const hint = `${dev.name} ${dev.specialty} ${dev.instructions}`.toLowerCase();
    const p = f.path.toLowerCase();
    let score = 0;
    if (/(front|ui|html|css|style|design|web|react|component|page)/.test(hint) && /(\.html?|\.css|\.scss|\.jsx|\.tsx|style|view|ui|component)/.test(p)) score += 4;
    if (/(back|api|server|route|db|sql|auth|logic|script|service|node)/.test(hint) && /(\/api|server|route|db|auth|service|script|\.py|\.sql|\.ts|app\.js)/.test(p)) score += 4;
    if (/(doc|readme|guide|config)/.test(hint) && (f.kind === 'doc' || f.kind === 'config')) score += 4;
    return score;
  };

  let testIdx = 0;
  let devFallback = 0;
  const assignments = files.map((file) => {
    if (file.kind === 'test' && testers.length) {
      const target = testers[testIdx++ % testers.length]!;
      return { file, stepId: target.id };
    }
    const pool = devs.length ? devs : testers;
    if (!pool.length) return { file, stepId: 'wf_developer' };
    if (pool.length === 1) return { file, stepId: pool[0]!.id };

    let best = pool[0]!;
    let bestScore = -1;
    for (const candidate of pool) {
      const sc = scoreDev(candidate, file);
      if (sc > bestScore) {
        bestScore = sc;
        best = candidate;
      }
    }
    if (bestScore <= 0) {
      best = pool[devFallback++ % pool.length]!;
    }
    return { file, stepId: best.id };
  });

  // Ensure every enabled Developer step receives at least one file when there are enough non-test files.
  if (devs.length > 1) {
    const nonTest = assignments.filter((a) => a.file.kind !== 'test');
    if (nonTest.length >= devs.length) {
      const counts = new Map<string, number>();
      for (const d of devs) counts.set(d.id, 0);
      for (const a of nonTest) counts.set(a.stepId, (counts.get(a.stepId) ?? 0) + 1);
      for (const d of devs) {
        if ((counts.get(d.id) ?? 0) === 0) {
          const donor = nonTest.find((a) => (counts.get(a.stepId) ?? 0) > 1);
          if (donor) {
            counts.set(donor.stepId, (counts.get(donor.stepId) ?? 1) - 1);
            donor.stepId = d.id;
            counts.set(d.id, 1);
          }
        }
      }
    }
  }

  return assignments;
}
