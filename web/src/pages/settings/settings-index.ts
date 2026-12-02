/**
 * What can be found in Settings, in plain words. The search box on the Settings page reads this list, so a person can type
 * "opening hours" or "api key" instead of knowing which tab holds it. Each entry points at a card on a page
 * (`id` is the card's `id`); test/unit/settings_index.test.ts checks that every card named here really exists.
 */
export type SettingsTab = 'workspace' | 'features' | 'ai' | 'budget' | 'team' | 'platform';

export interface SettingsEntry {
  /** Where it lives: a Settings tab, or the person's own Profile page. */
  tab: SettingsTab | 'profile';
  /** The card's id on that page. */
  id?: string;
  title: string;
  /** One line that says what the setting does. */
  hint: string;
  /** Other words a person might type for it. */
  words: string;
  /** Only the owner of the server sees these. */
  platformOnly?: boolean;
}

export const SETTINGS_ENTRIES: SettingsEntry[] = [
  { tab: 'workspace', id: 'about', title: 'About your business', hint: 'Name, what you do, website and time zone', words: 'business name type description website time zone timezone company profile' },
  { tab: 'workspace', id: 'brand', title: 'Name and colour', hint: 'The business name and accent colour in the menu', words: 'brand logo colour color theme accent client agency' },
  { tab: 'workspace', id: 'delete', title: 'Delete this workspace', hint: 'Remove the workspace and everything in it', words: 'remove close erase cancel' },

  { tab: 'features', id: 'priority', title: 'When a person is needed', hint: 'Reminders for waiting chats, and when the AI takes a chat back', words: 'remind reminder urgent unanswered waiting handover hand over vip sla minutes hours' },
  { tab: 'features', id: 'booking', title: 'Booking', hint: 'Let your AI team book appointments in your opening hours', words: 'appointment appointments calendar services opening hours slots schedule' },
  { tab: 'features', id: 'followups', title: 'Sales follow-ups', hint: 'A friendly nudge for customers who go quiet', words: 'follow up nudge quiet leads remind customers' },
  { tab: 'features', id: 'copilot', title: 'Copilot', hint: 'A drafted reply waiting when you open a chat', words: 'draft suggest reply suggestion write for me' },
  { tab: 'features', id: 'quiet', title: 'Quiet hours', hint: 'Times when no follow-ups, reminders or calls go out', words: 'night sleep do not disturb silence hours' },
  { tab: 'features', id: 'handoff', title: 'Hand a caller to a person', hint: 'Who is rung when a caller asks for a person', words: 'phone call transfer forward number human' },
  { tab: 'features', id: 'recap', title: 'Call summaries', hint: 'A short summary after every phone call', words: 'phone call summary email whatsapp recap message left' },

  { tab: 'ai', id: 'model', title: 'Which AI model answers', hint: 'Choose from every model your providers offer, or leave it on Auto', words: 'model provider gemini gpt llama claude openai nvidia openrouter groq choose select auto fallback' },
  { tab: 'ai', id: 'thinking', title: 'How much should your AI think?', hint: 'Smartest, balanced, or fastest and cheapest', words: 'smart balanced fast cheap economy tier quality speed cost' },
  { tab: 'ai', id: 'keys', title: 'Use your own AI key', hint: 'Add an API key from Google, NVIDIA, OpenRouter and others', words: 'api key external custom provider endpoint token secret' },
  { tab: 'ai', id: 'usage', title: 'AI providers, quota and usage', hint: 'What each provider has used and has left', words: 'quota limit remaining tokens usage live status' },
  { tab: 'ai', id: 'playground', title: 'Test a model', hint: 'Try a key or a model with a test message', words: 'playground test probe scan prompt developer' },

  { tab: 'budget', id: 'limit', title: 'Monthly spending limit', hint: 'A hard stop for AI spending each month', words: 'budget cap spend money cost stop pause limit' },
  { tab: 'budget', id: 'month', title: 'This month', hint: 'How much AI has been used so far', words: 'spent usage cost bill tokens' },
  { tab: 'budget', id: 'who', title: 'Who used it', hint: 'Spending by AI employee', words: 'employee cost per agent breakdown' },
  { tab: 'budget', id: 'currency', title: 'Currency', hint: 'The currency amounts are shown in', words: 'rupees inr dollars usd euro money display' },

  { tab: 'team', id: 'people', title: 'People', hint: 'Everyone who can sign in, and what they can do', words: 'team members users roles admin editor viewer owner remove access permission' },
  { tab: 'team', id: 'invite', title: 'Invite someone', hint: 'Make a private link for a teammate to join', words: 'add user teammate member email link join' },

  { tab: 'platform', id: 'safety-check', title: 'Safety check', hint: 'What to fix before real customers use this server', words: 'security secrets https cookies production check', platformOnly: true },
  { tab: 'platform', id: 'health', title: 'Server health', hint: 'What this server needs to reach customers and sign people in', words: 'status email address url database', platformOnly: true },
  { tab: 'platform', id: 'webhooks', title: 'Instagram and WhatsApp webhooks', hint: 'The addresses to paste into your Meta app', words: 'meta facebook callback verify token', platformOnly: true },

  { tab: 'profile', id: 'phone', title: 'Approve from your phone', hint: 'Get approval requests on Telegram', words: 'telegram alert approve notification link' },
  { tab: 'profile', title: 'Your account', hint: 'Your name, password, theme and two-step sign-in', words: 'password security two-step 2fa devices sign out theme dark light profile email name' },
];

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

/** The route (without the workspace prefix) that opens an entry. */
export const entryPath = (e: SettingsEntry) => `${e.tab === 'profile' ? 'profile' : `settings/${e.tab}`}${e.id ? `#${e.id}` : ''}`;

/**
 * Entries that match what was typed: every word must appear in the title, the hint or the other words,
 * best matches first (a title that starts with the text, then a title that contains it, then the rest).
 */
export function searchSettings(query: string, opts: { platformAdmin?: boolean; limit?: number } = {}): SettingsEntry[] {
  const q = norm(query);
  if (!q) return [];
  const terms = q.split(' ');
  const scored: { e: SettingsEntry; score: number; order: number }[] = [];
  SETTINGS_ENTRIES.forEach((e, order) => {
    if (e.platformOnly && !opts.platformAdmin) return;
    const title = norm(e.title);
    const all = `${title} ${norm(e.hint)} ${norm(e.words)}`;
    if (!terms.every((t) => all.includes(t))) return;
    const score = title.startsWith(q) ? 0 : title.includes(q) ? 1 : terms.every((t) => title.includes(t)) ? 2 : 3;
    scored.push({ e, score, order });
  });
  scored.sort((a, b) => a.score - b.score || a.order - b.order);
  return scored.slice(0, opts.limit ?? 8).map((s) => s.e);
}
