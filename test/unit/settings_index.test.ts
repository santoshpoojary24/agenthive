import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { entryPath, searchSettings, SETTINGS_ENTRIES, type SettingsEntry } from '../../web/src/pages/settings/settings-index.ts';

const dir = path.resolve(import.meta.dirname, '../../web/src/pages/settings');
const read = (f: string) => readFileSync(path.join(dir, f), 'utf8');

/** Which source files hold the cards of each page. */
const FILES: Record<SettingsEntry['tab'], string[]> = {
  workspace: ['WorkspaceTab.tsx', 'BrandCard.tsx'],
  features: ['FeaturesTab.tsx'],
  ai: ['AiTab.tsx'],
  budget: ['BudgetTab.tsx', 'CurrencyCard.tsx'],
  team: ['TeamTab.tsx'],
  platform: ['PlatformTab.tsx'],
  profile: ['PhoneAlertsCard.tsx', 'SecurityCards.tsx'],
};

describe('Settings search: the list of what can be found', () => {
  it('every entry points at a card that exists (so no result leads nowhere)', () => {
    for (const e of SETTINGS_ENTRIES) {
      if (!e.id) continue;
      const found = FILES[e.tab].some((f) => new RegExp(`\\bid="${e.id}"`).test(read(f)));
      assert.ok(found, `${e.tab}#${e.id} ("${e.title}") has no card with that id in ${FILES[e.tab].join(', ')}`);
    }
  });

  it('entries are unique and each one has a title, a hint and words to find it by', () => {
    const seen = new Set<string>();
    for (const e of SETTINGS_ENTRIES) {
      const key = entryPath(e);
      assert.ok(!seen.has(key), `${key} is listed twice`);
      seen.add(key);
      assert.ok(e.title.trim() && e.hint.trim() && e.words.trim(), key);
    }
  });

  it('builds the route for an entry, with the card as the hash', () => {
    assert.equal(entryPath({ tab: 'features', id: 'booking', title: 't', hint: 'h', words: 'w' }), 'settings/features#booking');
    assert.equal(entryPath({ tab: 'profile', title: 't', hint: 'h', words: 'w' }), 'profile');
    assert.equal(entryPath({ tab: 'profile', id: 'phone', title: 't', hint: 'h', words: 'w' }), 'profile#phone');
  });
});

describe('Settings search: finding things by the words a person would use', () => {
  const titles = (q: string, platformAdmin = false) => searchSettings(q, { platformAdmin }).map((e) => e.title);

  it('finds a setting by its name, its description or another word for it', () => {
    assert.equal(titles('booking')[0], 'Booking');
    assert.ok(titles('opening hours').includes('Booking'), 'an everyday phrase finds booking');
    assert.ok(titles('api key').includes('Use your own AI key'));
    assert.ok(titles('model').includes('Which AI model answers'));
    assert.ok(titles('password').includes('Your account'), 'the account page is found too');
    assert.ok(titles('teammate').includes('Invite someone'));
    assert.ok(titles('rupees').includes('Currency'));
  });

  it('ignores capitals and punctuation, and needs every word to match', () => {
    assert.equal(titles('  BOOKING!! ')[0], 'Booking');
    assert.deepEqual(titles('booking zebra'), []);
  });

  it('puts a title that starts with the text before one that only mentions it', () => {
    const t = titles('quiet');
    assert.equal(t[0], 'Quiet hours');
    assert.ok(t.indexOf('Quiet hours') < t.indexOf('Sales follow-ups'), 'follow-ups only mention quiet customers');
  });

  it('shows nothing for an empty or nonsense search, and never more than the limit', () => {
    assert.deepEqual(titles(''), []);
    assert.deepEqual(titles('   '), []);
    assert.deepEqual(titles('qqqqzzzz'), []);
    assert.ok(searchSettings('a', { limit: 3 }).length <= 3);
  });

  it('keeps the server owner’s settings from everyone else', () => {
    assert.ok(!titles('webhooks').includes('Instagram and WhatsApp webhooks'));
    assert.ok(titles('webhooks', true).includes('Instagram and WhatsApp webhooks'));
  });
});
