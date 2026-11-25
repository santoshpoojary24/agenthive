export const workspaceOnboardingKey = (workspaceId: string) => `agenthive:onboarding:v1:${workspaceId}`;

export const guidedTourKey = (feature: string, userId: string | undefined, workspaceId: string) =>
  `agenthive:guided-tour:${feature}:v1:${userId ?? workspaceId}`;
