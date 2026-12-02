import assert from 'node:assert/strict';
import type { BrowserContext } from 'playwright';
import { boot, RZP_KEY_SECRET, shot, type Env } from './lib.ts';
import { metaSignature } from '../test/helpers/harness.ts';
import { IG_ACCOUNT_ID, IG_TOKEN, TG_TOKEN, TW_NUMBER, TW_SID, TW_TOKEN, WA_PHONE_ID, WA_TOKEN, WA_WABA_ID } from '../test/fakes/world.ts';
import { call } from '../test/fakes/llm.ts';
import { contrast, toRgb } from '../web/src/lib/color.ts';
import { totpCode } from '../server/lib/totp.ts';
import { sha256Hex } from '../server/lib/crypto.ts';
import crypto from 'node:crypto';

/**
 * Browser end-to-end test: a real Chromium drives the built web app, which talks to the real server.
 * Only the outside world is simulated (Instagram, Google, Gemini), because those cannot be reached from CI.
 */
const only = process.argv[2];
const results: { name: string; ok: boolean; error?: string }[] = [];
let env: Env;

async function step(name: string, fn: () => Promise<void>) {
  const { page } = env;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('  ok  ', name);
  } catch (e) {
    const msg = String((e as Error).message ?? e).split('\n').slice(0, 8).join('\n        ');
    results.push({ name, ok: false, error: msg });
    console.log('  FAIL', name, '\n       ', msg);
    await shot(page, `fail-${name.replace(/\W+/g, '-').toLowerCase()}`).catch(() => {});
  }
}
const settle = (ms = 350) => env.page.waitForTimeout(ms);
const snap = async (name: string) => {
  await settle();
  await shot(env.page, name);
};

const dm = (mid: string, from: string, text: string) => ({
  object: 'instagram',
  entry: [{ id: IG_ACCOUNT_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ACCOUNT_ID }, timestamp: Date.now(), message: { mid, text } }] }],
});
async function deliver(body: unknown) {
  const raw = JSON.stringify(body);
  const r = await fetch(`${env.h.baseUrl}/webhooks/instagram`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) }, body: raw });
  assert.equal(r.status, 200, `webhook rejected: ${r.status}`);
}
const igSends = () => env.h.world.to('ig', /\/messages$/).filter((r) => r.method === 'POST');

env = await boot();
const { page, h } = env;
let base = '';
/** The AI employees are no longer listed in the left bar by default: reach one through Your company → Your team. */
const openMaya = async () => {
  await page.goto(`${base}/team`);
  await page.getByRole('link', { name: /Maya/ }).first().click();
};

console.log('\nAgentHive browser end-to-end\n');

/** A customer writes on WhatsApp (signed like Meta signs it). */
let waSeq = 0;
async function waIncoming(from: string, name: string, text: string) {
  const raw = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: WA_WABA_ID, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '919876543210', phone_number_id: WA_PHONE_ID }, contacts: [{ profile: { name }, wa_id: from }], messages: [{ from, id: `wamid.e2eh${++waSeq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }],
  });
  const res = await fetch(`${h.baseUrl}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) }, body: raw });
  assert.equal(res.status, 200, `WhatsApp webhook rejected: ${res.status}`);
}

await step('first person signs up and creates a workspace', async () => {
  await page.goto('/');
  await page.waitForURL(/\/login|\/signup/);
  await page.goto('/signup');
  await page.getByLabel('Your name').fill('Asha Rao');
  await page.getByLabel('Email').fill('asha@acme.test');
  await page.getByLabel('Password').fill('a-very-good-password');
  await page.getByLabel(/18\+ years old/i).check();
  await page.getByRole('button', { name: 'Send verification code' }).click();
  const signupEmailCode = String(h.world.to('brevo', '/smtp/email').find((r) => r.body?.to?.[0]?.email === 'asha@acme.test')?.body?.textContent ?? '').match(/\b\d{6}\b/)?.[0];
  assert.ok(signupEmailCode, 'verification code was sent by the test Brevo provider');
  await page.getByLabel('Email verification code').fill(signupEmailCode);
  await page.getByRole('button', { name: 'Verify and create admin account' }).click();
  await page.waitForURL(/welcome/);
  await page.getByLabel('Business name').fill('Acme Candles');
  await page.getByLabel(/What do you sell/).fill('We make hand-poured soy candles and ship across India.');
  // The store pack is offered and ticked; this flow hires its own employee, so it is declined here.
  await page.getByLabel(/Start with Maya/).uncheck();
  await page.getByRole('button', { name: /create/i }).last().click();
  await page.waitForURL(/\/w\/[^/]+$/);
  base = new URL(page.url()).pathname;
  await page.getByRole('heading', { name: /(Good (morning|afternoon|evening)|Working late), Asha/ }).waitFor();
  const skipOnboarding = page.getByRole('button', { name: 'Skip tour' }).first();
  await skipOnboarding.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
  if (await skipOnboarding.isVisible().catch(() => false)) {
    await skipOnboarding.click();
    await skipOnboarding.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  }
  // Dismiss cookie banner once onboarding backdrop is gone so preferences persist for currency/theme tests
  const acceptCookies = page.getByRole('button', { name: 'Accept all' });
  await acceptCookies.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
  if (await acceptCookies.isVisible().catch(() => false)) {
    await acceptCookies.click();
    await acceptCookies.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  }
  await snap('20-home-new');
});

await step('hires a customer-support employee from a template', async () => {
  await page.goto(`${base}/team`);
  await page.getByRole('button', { name: /^Hire/ }).first().click();
  await page.getByRole('button', { name: /Customer Support/ }).click();
  await page.getByLabel('Name').fill('Maya');
  await settle();
  await snap('21-hire-form');
  await page.getByRole('button', { name: 'Hire Maya' }).click();
  await page.getByRole('heading', { name: /Maya/ }).first().waitFor();
});

await step('teaches the business by adding knowledge', async () => {
  await page.goto(`${base}/knowledge`);
  await page.getByRole('button', { name: /Add (your first document|knowledge)/ }).first().click();
  await page.getByLabel('Title').fill('Shipping and returns');
  await page.getByLabel('Content').fill('Shipping policy: we ship across India including Bangalore in 3-5 working days. Orders above ₹999 ship free.');
  await page.getByRole('button', { name: 'Add to knowledge' }).click();
  await page.getByText('Shipping and returns').first().waitFor();
  await snap('22-knowledge');
});

await step('connects Instagram by pasting a token (and a wrong token is explained)', async () => {
  await page.goto(`${base}/apps`);
  await page.locator('li').filter({ hasText: 'Instagram' }).getByRole('button', { name: 'Connect' }).first().click();
  await page.getByRole('dialog').getByText('Connect Instagram').first().waitFor();
  await snap('24-connect-instagram');
  const dlg = page.getByRole('dialog');
  // the guide answers the questions people actually have
  await dlg.getByText('Private or personal account?').waitFor();
  await dlg.getByText(/will not ask for your Instagram password/).waitFor();
  await dlg.getByText('Polling or instant delivery').waitFor();
  await dlg.getByText('Generate access tokens', { exact: false }).first().waitFor();
  await dlg.getByText('If something goes wrong').click();
  await dlg.getByText(/make this change at the moment/).waitFor();
  await snap('24b-connect-instagram-guide');
  const token = page.getByRole('dialog').getByPlaceholder('IGAA…');
  // an email in the token box is explained instead of being sent to Instagram
  await token.fill('asha@acme.test');
  await page.getByRole('dialog').getByRole('button', { name: 'Connect Instagram' }).click();
  await page.getByRole('dialog').getByText(/not an email or password/).waitFor();
  await token.fill('nope');
  await page.getByRole('dialog').getByRole('button', { name: 'Connect Instagram' }).click();
  await page.getByRole('dialog').getByText(/token|access/i).last().waitFor();
  await snap('25-connect-instagram-bad');
  await token.fill(IG_TOKEN);
  await page.getByRole('dialog').getByRole('button', { name: 'Connect Instagram' }).click();
  await page.getByText('@acme_candles').first().waitFor();
  await snap('26-instagram-connected');
});

await step('turns on automatic replies for Maya (she is given the app, an automation is created)', async () => {
  await page.getByRole('button', { name: 'Turn on automatic replies' }).click();
  await page.getByText('Automatic replies are on').waitFor();
  await page.getByRole('switch', { name: 'Maya can use @acme_candles' }).waitFor();
  assert.equal(await page.getByRole('switch', { name: 'Maya can use @acme_candles' }).getAttribute('aria-checked'), 'true');
  await snap('27-auto-replies-on');
  await page.keyboard.press('Escape');
});

await step('a customer DMs on Instagram and the AI employee answers from the knowledge base', async () => {
  const before = igSends().length;
  await deliver(dm('mid.e2e.1', 'IGSID_PRIYA', 'Hi! Do you ship to Bangalore, and how long does it take?'));
  await h.waitFor(() => igSends().length > before, 'the Instagram reply to be sent', 20000);
  const sent = igSends().at(-1)!;
  assert.equal(sent.body.recipient.id, 'IGSID_PRIYA');
  assert.match(String(sent.body.message.text), /3-5 working days/);
  await page.goto(`${base}/inbox`);
  await page.getByRole('button').filter({ hasText: /Happy to help/ }).first().click();
  await page.getByText('Do you ship to Bangalore, and how long').first().waitFor();
  await page.getByText(/3-5 working days/).first().waitFor();
  await snap('28-inbox-ai-replied');
});

await step('"Test the connection" lists each check in plain words with a tick', async () => {
  await page.goto(`${base}/apps`);
  await page.getByRole('button').filter({ hasText: '@acme_candles' }).first().click();
  await page.getByRole('button', { name: 'Test the connection' }).click();
  await page.locator('[data-check="account"][data-status="ok"]').waitFor();
  await page.locator('[data-check="messages"][data-status="ok"]').waitFor();
  await page.locator('[data-check="subscription"]').waitFor();
  await snap('29-connection-check');
  await page.keyboard.press('Escape');
});

await step('an angry customer is handed to a person (not answered by the AI)', async () => {
  const before = igSends().length;
  await deliver(dm('mid.e2e.2', 'IGSID_RAVI', 'This is a scam, I want a refund right now'));
  await h.waitFor(() => igSends().length > before, 'the holding reply', 20000);
  await page.goto(`${base}/inbox`);
  await page.getByRole('button', { name: 'Needs you', exact: true }).click();
  const row = page.getByRole('button', { name: /Asha Rao.*Needs you/ }).first();
  await row.waitFor();
  await snap('29-inbox-needs-you');
  await row.click();
  await page.getByText('This is a scam, I want a refund right now').first().waitFor();
});

await step('a person takes over and replies from the inbox, and the customer gets it on Instagram', async () => {
  const before = igSends().length;
  await page.getByPlaceholder(/Reply yourself|Write a reply/).fill('Hi Ravi, this is Asha. I am sorry about this and I have started your refund.');
  await page.getByRole('button', { name: 'Send' }).last().click();
  await h.waitFor(() => igSends().length > before, 'the human reply', 10000);
  assert.match(String(igSends().at(-1)!.body.message.text), /started your refund/);
  assert.equal(igSends().at(-1)!.body.recipient.id, 'IGSID_RAVI');
  await page.getByText(/started your refund/).first().waitFor();
  await snap('30-inbox-human-reply');
});

await step('home shows what needs attention and what the team did', async () => {
  await page.goto(base);
  await page.getByRole('heading', { name: /Good (morning|afternoon|evening)|Working late/ }).waitFor();
  await snap('31-home-busy');
});

await step('the owner sets Maya to ask before acting', async () => {
  await openMaya();
  await page.getByRole('tab', { name: 'Apps and freedom' }).click();
  await snap('34-apps-and-freedom');
  await page.getByRole('radio', { name: /Ask me first/ }).click();
  await page.getByText('Saved.').first().waitFor();
  await page.waitForFunction(() => (document.querySelector('input[type=radio]') as HTMLInputElement | null)?.checked === true);
});

await step('an employee given a job asks for approval before sending; approving sends exactly that', async () => {
  h.llm.reset();
  h.llm.script({ toolCalls: [call('instagram_send_dm', { recipient_id: 'IGSID_PRIYA', text: 'Your candle order ships today!' })] }, 'I told Priya her order ships today.');
  const before = igSends().length;
  await openMaya();
  await page.getByRole('tab', { name: 'Work' }).click();
  await page.getByLabel('The job').fill('Tell Priya her candle order ships today.');
  await page.getByRole('button', { name: 'Start the job' }).click();
  await page.getByText(/waiting|approval|Approve/i).first().waitFor();
  await snap('32-job-waiting');
  assert.equal(igSends().length, before, 'nothing is sent before approval');
  await page.goto(`${base}/approvals`);
  await page.getByText(/ships today/).first().waitFor();
  await snap('33-approvals');
  await page.getByRole('button', { name: 'Approve' }).first().click();
  await h.waitFor(() => igSends().length > before, 'the approved DM to be sent', 15000);
  assert.match(String(igSends().at(-1)!.body.message.text), /ships today/);
});

await step('a practice run sends nothing', async () => {
  h.llm.reset();
  h.llm.script({ toolCalls: [call('instagram_send_dm', { recipient_id: 'IGSID_PRIYA', text: 'PRACTICE ONLY' })] }, 'Practice done.');
  const before = igSends().length;
  await openMaya();
  await page.getByRole('tab', { name: 'Work' }).click();
  await page.getByLabel('The job').fill('Say hi to Priya.');
  await page.getByText('Practice first').click();
  await page.getByRole('button', { name: 'Run a practice' }).click();
  await page.getByText(/Practice run finished/).first().waitFor({ timeout: 15000 });
  await settle(800);
  assert.equal(igSends().length, before, 'a practice run must not send');
});

await step('the automations list shows the auto-reply workflow as on, with its recent runs', async () => {
  await page.goto(`${base}/automations`);
  await page.getByText('AI replies to customer messages').first().waitFor();
  await snap('40-automations-list');
});

await step('the editor draws every step of the auto-reply workflow on a canvas', async () => {
  await page.getByText('AI replies to customer messages').first().click();
  await page.waitForURL(/automations\/aut_/);
  await page.locator('.react-flow__node').first().waitFor();
  assert.ok((await page.locator('.react-flow__node').count()) >= 5, 'five steps');
  await page.getByText('Customer sends a message').first().waitFor();
  await page.getByText('Reply to the customer').first().waitFor();
  assert.ok((await page.locator('.react-flow__edge').count()) >= 4, 'steps are connected');
  await page.getByText('Customer sends a message').first().click();
  await snap('41-editor-autoreply');
});

await step('run history shows the real runs triggered by the customer messages, step by step', async () => {
  await page.getByRole('tab', { name: /Runs/ }).click();
  await page.getByText(/Live run/).first().waitFor();
  await snap('42-runs');
});

await step('the Automations page offers ideas by theme, and a gallery idea sets itself up', async () => {
  await page.goto(`${base}/automations`);
  await page.getByRole('heading', { name: 'Get ideas' }).waitFor();
  await snap('46a-idea-strip');
  await page.locator('[data-idea="video"]').click();
  const dlg = page.getByRole('dialog', { name: 'New automation' });
  await dlg.getByRole('tab', { name: 'YouTube Shorts & video', selected: true }).waitFor();
  const shorts = dlg.locator('[data-template="youtube_shorts_daily"]');
  await shorts.waitFor();
  await shorts.getByText('needs connecting').waitFor(); // honest: YouTube is not connected in this company
  await dlg.getByLabel('Search automation ideas').fill('AI models');
  await dlg.locator('[data-template="ai_models_digest"]').waitFor();
  assert.equal(await shorts.count(), 0, 'search narrows the ideas');
  await snap('46b-idea-gallery');
  await dlg.locator('[data-template="ai_models_digest"]').click();
  const setup = page.getByRole('dialog', { name: 'Latest AI models digest' });
  await setup.getByText('Every Monday at 08:00').first().waitFor();
  await setup.getByText(/public Hugging Face and Hacker News/).waitFor();
  await snap('46c-idea-setup');
  await setup.getByRole('button', { name: 'Create automation' }).click();
  await page.waitForURL(/automations\/aut_/);
  await page.locator('.react-flow__node').first().waitFor();
  assert.ok((await page.locator('.react-flow__node').count()) >= 6, 'the whole workflow was drawn on the canvas');
});

await step('builds a webhook automation by clicking, saves it, turns it on, and an outside call runs it', async () => {
  await page.goto(`${base}/automations?new=1`);
  await page.getByText('Start from scratch').click();
  await page.waitForURL(/automations\/aut_/);
  await page.locator('.react-flow__node').first().waitFor();
  await page.getByTestId('add-trigger.webhook').click();
  await page.getByTestId('add-action.notify').click();
  await page.getByTestId('inspector').getByLabel('Title').first().fill('Order {{ trigger.body.order }} from {{ trigger.body.name }}');
  await page.getByLabel('Automation name').fill('New order alert');
  await snap('43-editor-built');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Saved.').first().waitFor();
  await page.locator('.react-flow__node').filter({ hasText: 'Webhook' }).first().click();
  const url = await page.getByLabel('Webhook URL').inputValue();
  assert.match(url, /\/hooks\//);
  await snap('44-webhook-panel');
  await page.getByRole('switch', { name: 'Turn automation on' }).click();
  await page.getByRole('switch', { name: 'Turn automation off' }).waitFor();
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Asha', order: 'A-102' }) });
  assert.ok(r.status < 300, `webhook answered ${r.status}`);
  await page.getByRole('tab', { name: /Runs/ }).click();
  await page.getByText(/Live run/).first().waitFor();
  await page.getByText('Succeeded').first().waitFor({ timeout: 15000 });
  await snap('45-webhook-run');
  await page.goto(`${base}/activity`);
  await page.getByText(/Order A-102 from Asha/).first().waitFor({ timeout: 8000 }).catch(() => {});
});

await step('a test run previews a workflow without doing anything for real', async () => {
  await page.goBack();
  await page.goBack().catch(() => {});
  await page.goto(`${base}/automations`);
  await page.getByText('New order alert').first().click();
  await page.locator('.react-flow__node').first().waitFor();
  await page.getByRole('button', { name: 'Test run' }).click();
  await page.getByText('Run result').waitFor();
  await page.getByText(/Test run/).first().waitFor();
  await snap('46-test-run');
});

await step('the Assistant: Home box → plain-English request → a checked draft automation appears', async () => {
  const goodSteps = [
    { id: 'trigger', type: 'trigger.schedule', name: 'Every morning at 9', config: { mode: 'cron', cron: '0 9 * * *', timezone: '' } },
    { id: 'brief', type: 'action.ai', name: 'Write the briefing', config: { prompt: 'Write a short friendly briefing for the owner of {{ workspace.name }}.', format: 'text' } },
    { id: 'tell', type: 'action.notify', name: 'Tell me', config: { title: 'Your morning briefing', body: '{{ steps.brief.output.text }}' } },
  ];
  h.llm.reset();
  h.llm.script(
    // the first attempt has a mistake; the server explains it and the Assistant fixes it
    { toolCalls: [call('build_workflow', { name: 'Morning briefing', steps: [{ id: 'trigger', type: 'trigger.schedule', name: 'Daily', config: {} }, { id: 'x', type: 'action.teleport', name: 'Beam', config: {} }], links: [{ from: 'trigger', to: 'x' }] })] },
    { toolCalls: [call('build_workflow', { name: 'Morning briefing', description: 'A short briefing every morning.', steps: goodSteps, links: [{ from: 'trigger', to: 'brief' }, { from: 'brief', to: 'tell' }] })] },
    'I set up a daily briefing.\n- Every morning at 9\n- A team member writes it\n- You get a notification\n\nReview it and press Turn on.',
  );
  await page.goto(base);
  await page.getByLabel('What do you want to automate?').fill('Every morning at 9 send me a short briefing');
  await snap('60-home-assistant-box');
  await page.getByRole('button', { name: 'Ask the Assistant' }).click();
  await page.waitForURL(/assistant\/[\w-]+/);
  await page.getByText('Every morning at 9 send me a short briefing').first().waitFor();
  await page.getByText(/I set up a daily briefing/).waitFor({ timeout: 20000 });
  // the work is shown, including the mistake that was caught and fixed
  await page.getByText(/What I did \(\d+ steps?\)/).click();
  await page.getByLabel('What the Assistant did').getByText(/Built “Morning briefing” \(3 steps\)/).waitFor();
  assert.ok((await page.getByLabel('What the Assistant did').locator('li').count()) >= 2, 'the caught mistake and the fix are both listed');
  await page.getByText('Morning briefing').first().waitFor();
  await snap('61-assistant-built');
  // nothing was switched on behind the person's back
  assert.equal(await page.getByRole('button', { name: 'Turn on' }).count(), 1);
  // a practice run from the card shows the run, then back to the conversation
  await page.getByRole('button', { name: 'Test run' }).click();
  await page.waitForURL(/automations\/aut_[\w-]+\?.*run=/);
  await page.getByText(/A test run follows your steps/).waitFor();
  for (const name of ['Every morning at 9', 'Write the briefing', 'Tell me']) await page.getByText(name, { exact: true }).first().waitFor();
  assert.equal(await page.getByText('Succeeded').count() >= 4, true, 'the run and all three steps succeeded');
  await page.goBack();
  await page.getByRole('link', { name: 'Open and review' }).waitFor();
});

await step('the Assistant card: open the draft on the canvas, then turn it on', async () => {
  await page.getByRole('link', { name: 'Open and review' }).click();
  await page.waitForURL(/automations\/aut_/);
  await page.locator('.react-flow__node').first().waitFor();
  assert.equal(await page.locator('.react-flow__node').count(), 3);
  await page.getByRole('button', { name: 'Ask Assistant' }).waitFor();
  await snap('62-assistant-draft-on-canvas');
  await page.getByRole('switch', { name: 'Turn automation on' }).click();
  await page.getByRole('switch', { name: 'Turn automation off' }).waitFor();
});

await step('"Ask Assistant" from an automation continues with that automation in view; the AI sees it', async () => {
  const autoId = page.url().match(/automations\/(aut_[\w-]+)/)![1]!;
  h.llm.reset();
  h.llm.script(
    { toolCalls: [call('get_automation', { automation_id: autoId })] },
    'It runs every morning at 9 and sends you the briefing as a notification.',
  );
  await page.getByRole('button', { name: 'Ask Assistant' }).click();
  await page.waitForURL(/assistant\/[\w-]+/);
  await page.getByText(/Looking at an automation with you/).waitFor();
  await page.getByPlaceholder(/./).last().fill('What does this do?');
  await page.keyboard.press('Enter');
  await page.getByText(/runs every morning at 9 and sends you/).waitFor({ timeout: 20000 });
  assert.ok(h.llm.calls[0]!.system.includes(autoId), 'the open automation is part of what the AI was told');
  await snap('63-assistant-about-automation');
});

await step('a failed run offers "Ask the Assistant why", and the question reaches the Assistant', async () => {
  const wid = base.split('/')[2];
  const made = await page.evaluate(async (wid) => {
    const r = await fetch(`/api/w/${wid}/automations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Check the supplier site',
        graph: {
          nodes: [
            { id: 'trigger', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
            { id: 'ping', type: 'action.http', name: 'Ask the supplier', position: { x: 0, y: 150 }, config: { method: 'GET', url: 'http://127.0.0.1:1/stock', failOnError: true } },
          ],
          edges: [{ id: 'e1', source: 'trigger', target: 'ping' }],
        },
      }),
    });
    const body = await r.json();
    const run = await fetch(`/api/w/${wid}/automations/${body.automation.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'live' }) });
    return { id: body.automation.id as string, status: run.status };
  }, wid);
  assert.equal(made.status, 202);
  await page.goto(`${base}/automations/${made.id}`);
  await page.getByRole('tab', { name: /Runs/ }).click();
  await page.getByText(/Live run/).first().waitFor();
  await page.getByText('Failed').first().waitFor({ timeout: 15000 });
  await page.getByText(/Live run/).first().click();
  h.llm.reset();
  h.llm.script('The supplier site could not be reached, so the “Ask the supplier” step failed. Check the address and try again.');
  await page.getByRole('link', { name: 'Ask the Assistant why' }).click();
  await page.waitForURL(/assistant\/[\w-]+/);
  await page.getByText(/could not be reached/).waitFor({ timeout: 20000 });
  assert.match(String(h.llm.calls[0]!.messages[0]!.text ?? JSON.stringify(h.llm.calls[0]!.messages)), /fail/i);
  await snap('64-assistant-failed-run');
});

await step('the command palette finds the Assistant, and Automations offers it next to New automation', async () => {
  await page.goto(`${base}/automations`);
  await page.getByRole('button', { name: 'Build with the Assistant' }).waitFor();
  await page.keyboard.press('Control+k');
  await page.getByRole('dialog', { name: 'Command palette' }).getByLabel('Search').fill('assistant');
  await page.getByRole('dialog', { name: 'Command palette' }).getByText('Build an automation with the Assistant').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Build with the Assistant' }).click();
  await page.waitForURL(/assistant$/);
  const skipAssistantTour = page.getByRole('button', { name: 'Skip tour' }).first();
  await skipAssistantTour.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
  if (await skipAssistantTour.isVisible().catch(() => false)) {
    await skipAssistantTour.click();
    await skipAssistantTour.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
  }
  await page.getByText(/Describe a workflow|What do you want to automate\?/).first().waitFor();
  await snap('65-assistant-start');
});

await step('settings: the AI tab says whether the team can think, and the budget is saved', async () => {
  await page.goto(`${base}/settings/ai`);
  await page.getByText(/Your AI team is ready to work|cannot reply yet/).first().waitFor();
  await snap('50-settings-ai');
  await page.getByRole('tab', { name: 'Budget' }).click();
  await page.getByLabel('Limit in Indian rupees').fill('450');
  await page.getByRole('button', { name: 'Save limit' }).click();
  await page.getByText('Budget saved.').first().waitFor();
  await snap('51-settings-budget');
  await page.goto(base);
  await page.getByText(/of your ₹450 limit/).first().waitFor();
});

await step('currency is managed in Budget settings and no currency selector remains in the top bar', async () => {
  await page.goto(base);
  assert.equal(await page.getByTestId('currency-chip').count(), 0);
  await page.goto(`${base}/settings/budget`);
  const currency = page.getByLabel('Currency', { exact: true });
  await currency.waitFor();
  assert.equal(await currency.inputValue(), 'INR');
  await currency.selectOption('USD');
  await page.goto(base);
  await page.getByText(/of your \$5\.00 limit/).first().waitFor();
  await snap('66-currency-usd');
  await page.reload();
  await page.getByText(/of your \$5\.00 limit/).first().waitFor();
  await page.goto(`${base}/settings/budget`);
  await page.getByLabel('Currency', { exact: true }).selectOption('INR');
  await page.getByLabel('Exchange rate').fill('100');
  await page.getByRole('button', { name: 'Save rate' }).click();
  await page.getByLabel('Limit in Indian rupees').waitFor();
  assert.equal(await page.getByLabel('Limit in Indian rupees').inputValue(), '500', '5 dollars at 100 rupees each');
  await snap('67-currency-rate');
  await page.getByRole('button', { name: 'Use the starting rate' }).click();
  assert.equal(await page.getByLabel('Limit in Indian rupees').inputValue(), '450');
});

await step('the top-bar bell opens a notifications page where an item can be deleted', async () => {
  const title = 'E2E notification for delete';
  const workspaceId = base.split('/')[2]!;
  const id = h.svc.notifications.create({ workspaceId, kind: 'test', title, body: 'This notification can be removed.' });
  assert.ok(id);
  await page.goto(base);
  await page.getByRole('button', { name: /Notifications/ }).click();
  await page.waitForURL(/\/notifications$/);
  await page.getByText(title, { exact: true }).waitFor();
  await page.getByRole('button', { name: `Delete notification: ${title}` }).click();
  await page.getByText(title, { exact: true }).waitFor({ state: 'detached' });
});

await step('the left bar is short: company areas live under "Your company", and the ones you pin appear in the bar', async () => {
  await page.goto(base);
  const aside = page.locator('aside');
  await aside.getByRole('link', { name: 'Your company' }).waitFor();
  for (const gone of ['Inbox', 'Customers', 'Bookings', 'Calls', 'Knowledge', 'Approvals', 'Activity']) {
    assert.equal(await aside.getByRole('link', { name: new RegExp(`^${gone}(\\s\\d+)?$`) }).count(), 0, `${gone} is not in the bar by default`);
  }
  await aside.getByRole('link', { name: 'Your company' }).click();
  await page.getByRole('heading', { name: 'Your company' }).waitFor();
  const areas = page.getByRole('list', { name: 'Areas of your company' });
  for (const a of ['Inbox', 'Approvals', 'Customers', 'Bookings', 'Your team', 'Calls', 'Knowledge', 'Activity']) await areas.getByRole('link', { name: new RegExp(`^${a}`) }).waitFor();
  await areas.getByText(/unread|All caught up/).first().waitFor();
  await snap('68-company-hub');
  await page.getByRole('button', { name: 'Pin Inbox to the sidebar' }).click();
  await aside.getByRole('link', { name: /^Inbox(\s\d+)?$/ }).waitFor();
  await page.reload();
  await aside.getByRole('link', { name: /^Inbox(\s\d+)?$/ }).waitFor();
  await aside.getByRole('link', { name: /^Inbox(\s\d+)?$/ }).click();
  await page.waitForURL(/\/inbox$/);
  await page.goto(`${base}/company`);
  await page.getByRole('button', { name: 'Remove Inbox from the sidebar' }).click();
  assert.equal(await aside.getByRole('link', { name: /^Inbox(\s\d+)?$/ }).count(), 0);
  await page.getByLabel('Show my AI employees in the sidebar').click();
  await aside.getByText('Your team').first().waitFor();
  await page.getByRole('button', { name: 'Reset the sidebar' }).click();
  assert.equal(await aside.getByText('Your team').count(), 0);
});

await step('settings: renaming the workspace updates the whole app', async () => {
  await page.goto(`${base}/settings/workspace`);
  await page.getByLabel('Workspace name').fill('Acme Candle Co');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Workspace saved.').first().waitFor();
  await page.getByText('Acme Candle Co').first().waitFor();
  await snap('52-settings-workspace');
});

let inviteUrl = '';
await step('settings: invites a teammate and gets a private link', async () => {
  await page.goto(`${base}/settings/team`);
  await page.getByLabel('Email address').fill('ravi@acme.test');
  await page.getByRole('button', { name: 'Create invite link' }).click();
  await page.getByTestId('invite-link').waitFor();
  inviteUrl = (await page.getByTestId('invite-link').innerText()).trim();
  assert.match(inviteUrl, /\/invite\//);
  await snap('53-settings-invite');
});

await step('the invited teammate joins from the link in their own browser and sees the workspace', async () => {
  const ctx2 = await env.browser.newContext({ baseURL: h.baseUrl, viewport: { width: 1200, height: 800 } });
  const p2 = await ctx2.newPage();
  try {
    await p2.goto(new URL(inviteUrl).pathname);
    await p2.getByRole('link', { name: 'Create an account to join' }).click();
    await p2.getByLabel('Your name').fill('Ravi Menon');
    await p2.getByLabel('Password').fill('ravi-has-a-password');
    await p2.getByLabel(/18\+ years old/i).check();
    await p2.getByRole('button', { name: 'Send verification code' }).click();
    const emailCode = String(h.world.to('brevo', '/smtp/email').find((r) => r.body?.to?.[0]?.email === 'ravi@acme.test')?.body?.textContent ?? '').match(/\b\d{6}\b/)?.[0];
    assert.ok(emailCode, 'invite verification code was sent by the test Brevo provider');
    await p2.getByLabel('Email verification code').fill(emailCode);
    await p2.getByRole('button', { name: 'Verify and create account' }).click();
    await p2.waitForURL(/\/w\//);
    await p2.getByText('Acme Candle Co').first().waitFor();
    // a plain member cannot change settings
    await p2.goto(`${base}/settings/workspace`);
    await p2.getByText(/look, but not change|can look/i).first().waitFor();
    assert.equal(await p2.getByLabel('Workspace name').isDisabled(), true);
  } finally {
    await ctx2.close();
  }
  await page.goto(`${base}/settings/team`);
  await page.getByText('Ravi Menon').first().waitFor();
});

await step('settings: the server tab shows live Instagram webhook health for the platform owner', async () => {
  await page.goto(`${base}/settings/platform`);
  await page.getByText(/Instagram callback URL/).first().waitFor();
  await page.getByText(/Last message received/).first().waitFor();
  await snap('54-settings-server');
});

await step('profile is a standalone page outside Settings', async () => {
  await page.goto(`${base}/settings/workspace`);
  assert.equal(await page.getByRole('tab', { name: 'Your account' }).count(), 0);
  await page.goto(`${base}/settings/account`);
  await page.waitForURL(/\/profile$/);
  await page.getByRole('heading', { name: 'Profile', exact: true }).waitFor();
});

await step('account: dark theme applies instantly and survives a reload; signing out and in works', async () => {
  await page.goto(`${base}/profile`);
  await page.getByRole('radio', { name: 'Dark' }).click().catch(async () => page.getByText('Dark', { exact: true }).click());
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await snap('55-dark-account');
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.goto(base);
  await snap('56-dark-home');
  await page.goto(`${base}/profile`);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL(/login/);
  await page.getByLabel('Email').fill('asha@acme.test');
  await page.getByLabel('Password').fill('a-very-good-password');
  await page.getByRole('button', { name: /Sign in|Log in/ }).click();
  await page.waitForURL(/\/w\//);
});

await step('forgot password: the code from the email sets a new password, the old one stops working, and everyone is signed out', async () => {
  const email = 'ravi@acme.test';
  // Ravi asked for a sign-up code a moment ago; the 30 second wait between two codes is real, so step over it.
  h.svc.db.run('UPDATE auth_otp_send_limits SET last_sent_at = ? WHERE destination_hash = ?', new Date(Date.now() - 31_000).toISOString(), sha256Hex(`${h.config.appSecret}:otp-destination:email:${email}`));
  const ctx = await env.browser.newContext({ baseURL: h.baseUrl, viewport: { width: 1200, height: 800 } });
  const p = await ctx.newPage();
  try {
    await p.goto('/login');
    await p.getByLabel('Email').fill(email);
    await p.getByRole('link', { name: 'Forgot password?' }).click();
    await p.waitForURL(/\/forgot-password/);
    assert.equal(await p.getByLabel('Email').inputValue(), email, 'the email typed on the sign-in page is carried over');
    await p.getByRole('button', { name: 'Email me a code' }).click();
    await p.getByRole('heading', { name: 'Check your email' }).waitFor();
    await p.getByText(/If there is an account for/).waitFor();
    assert.match(await p.getByRole('button', { name: /Send a new code in \d+s/ }).innerText(), /in \d+s/, 'a new code cannot be asked for until the wait is over');
    await shot(p, '95-forgot-password-code');
    const mails = h.world.to('brevo', '/smtp/email').filter((r) => r.body?.to?.[0]?.email === email && /password reset code/i.test(String(r.body?.subject)));
    assert.equal(mails.length, 1, 'one reset email was sent');
    const code = String(mails[0]!.body.textContent).match(/\b\d{6}\b/)?.[0];
    assert.ok(code, 'the reset email holds a six-digit code');

    // The button stays off until the code is complete and both passwords are the same.
    const change = p.getByRole('button', { name: 'Change password' });
    await p.getByLabel('6-digit code').fill(code);
    await p.getByLabel('New password', { exact: true }).fill('short');
    await p.getByText('Use at least 10 characters.').waitFor();
    await p.getByLabel('New password', { exact: true }).fill('a-new-passphrase-for-ravi');
    await p.getByLabel('Type it again').fill('a-new-passphrase-for-rav');
    await p.getByText('The two passwords are not the same.').waitFor();
    assert.equal(await change.isDisabled(), true);
    await p.getByLabel('Type it again').fill('a-new-passphrase-for-ravi');
    await p.getByRole('button', { name: 'Show passwords' }).click();
    assert.equal(await p.getByLabel('New password', { exact: true }).getAttribute('type'), 'text');
    await p.getByRole('button', { name: 'Hide passwords' }).click();
    assert.equal(await p.getByLabel('New password', { exact: true }).getAttribute('type'), 'password');
    await shot(p, '96-forgot-password-new');

    // A wrong code is explained, the form stays, and the field is emptied for the next try.
    await p.getByLabel('6-digit code').fill(code === '000000' ? '111111' : '000000');
    await change.click();
    await p.getByRole('alert').getByText(/incorrect/i).waitFor();
    assert.equal(await p.getByLabel('6-digit code').inputValue(), '');
    await p.getByLabel('6-digit code').fill(code);
    await change.click();

    await p.waitForURL(/\/login\?.*reset=1/);
    await p.getByText('Password changed').waitFor();
    assert.equal(await p.getByLabel('Email').inputValue(), email, 'the email is filled in again');
    await shot(p, '97-forgot-password-done');

    await p.getByLabel('Password').fill('ravi-has-a-password');
    await p.getByRole('button', { name: 'Sign in', exact: true }).click();
    await p.getByRole('alert').getByText(/do not match/i).waitFor();
    await p.getByLabel('Password').fill('a-new-passphrase-for-ravi');
    await p.getByRole('button', { name: 'Sign in', exact: true }).click();
    await p.waitForURL(/\/w\//);
  } finally {
    await ctx.close();
  }
  // The code works once: asking the server again with it is refused.
  const reuse = await fetch(`${h.baseUrl}/api/auth/password/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, challengeId: 'nope', emailCode: '123456', newPassword: 'another-good-passphrase-1' }) });
  assert.equal(reuse.status, 400);
});

await step('the floating "Build with AI" chat: opens on any page, builds a draft, keeps the conversation, hides on the Assistant page', async () => {
  h.llm.reset();
  h.llm.script(
    { toolCalls: [call('build_workflow', { name: 'Weekly stock reminder', description: 'A reminder every Monday.', steps: [{ id: 'trigger', type: 'trigger.schedule', name: 'Every Monday at 10', config: { mode: 'cron', cron: '0 10 * * 1', timezone: '' } }, { id: 'tell', type: 'action.notify', name: 'Remind me', config: { title: 'Check candle stock', body: 'Time for the weekly stock check.' } }], links: [{ from: 'trigger', to: 'tell' }] })] },
    'Done. Every Monday at 10 you get a reminder to check stock. Review it and press Turn on.',
  );
  await page.goto(`${base}/knowledge`);
  await page.getByRole('button', { name: 'Build with AI' }).click();
  const panel = page.getByRole('dialog', { name: 'Build with AI' });
  await panel.getByText('What should your AI team take off your plate?').waitFor();
  await panel.getByRole('button').filter({ hasText: /./ }).first().waitFor(); // idea chips are there
  await snap('65-floating-assistant');
  await panel.getByPlaceholder('Describe what to build').fill('Remind me every Monday at 10 to check candle stock');
  await panel.getByRole('button', { name: 'Send' }).click();
  await panel.getByText('Remind me every Monday at 10 to check candle stock').waitFor();
  await panel.getByText(/Every Monday at 10 you get a reminder/).waitFor({ timeout: 20000 });
  await panel.getByRole('link', { name: 'Open and review' }).waitFor();
  assert.match(new URL(page.url()).pathname, /\/knowledge$/, 'the person never left the page they were on');
  await snap('66-floating-assistant-built');
  // keyboard: Escape closes, Ctrl+J opens again with the same conversation
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+j');
  await panel.getByText(/Every Monday at 10 you get a reminder/).waitFor();
  // the full page continues the same conversation and the button is not shown there
  await panel.getByRole('link', { name: 'Open in full page' }).click();
  await page.waitForURL(/assistant\/[\w-]+/);
  await page.getByText(/Every Monday at 10 you get a reminder/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Build with AI' }).count(), 0);
});

await step('talks to Maya in the browser: the orb, live transcript, ending the call, and the call in Calls', async () => {
  let heard = false;
  h.live.onText = (s) => {
    s.speak('Hello, this is Maya. How can I help you today?', Buffer.alloc(9600));
    s.turnComplete();
  };
  h.live.onAudio = (s, total) => {
    if (heard || total < 16000) return;
    heard = true;
    s.hear('Do you ship to Pune?');
    s.speak('Yes, we ship to Pune in three to five working days.', Buffer.alloc(9600));
    s.turnComplete();
  };
  await page.goto(`${base}/team`);
  await openMaya();
  await page.getByRole('tab', { name: 'Voice' }).click();
  await page.getByRole('heading', { name: 'Answer calls' }).waitFor();
  await page.getByText('What about Instagram calls?').waitFor();
  await page.getByText(/no calling API/).waitFor();
  await page.getByLabel('Answer calls', { exact: true }).click();
  await page.locator('label').filter({ hasText: /^Voice/ }).locator('select').selectOption('Aoede');
  await page.locator('label').filter({ hasText: /^Language/ }).locator('select').selectOption('hi-IN');
  await page.getByRole('button', { name: 'Save voice settings' }).click();
  await page.getByText('Saved.').first().waitFor();
  await snap('60-voice-tab');
  await page.getByRole('button', { name: 'Start a call' }).click();
  await page.getByRole('button', { name: 'End call' }).waitFor({ timeout: 15000 });
  await page.getByText('Hello, this is Maya. How can I help you today?').waitFor();
  await page.getByText('Do you ship to Pune?').waitFor({ timeout: 15000 });
  await page.getByText('Yes, we ship to Pune in three to five working days.').waitFor();
  await snap('61-voice-live');
  await page.getByRole('button', { name: 'Mute' }).click();
  await page.getByRole('button', { name: 'Unmute' }).waitFor();
  await page.getByRole('button', { name: 'End call' }).click();
  await page.getByText('Call ended').waitFor();
  h.llm.script('A customer asked whether Acme ships to Pune; Maya said yes, in three to five working days.');
  await page.goto(`${base}/calls`);
  await page.getByText('Test call from this website').first().waitFor();
  await page.getByText('Answered').first().waitFor();
  await page.getByText('Test call from this website').first().click();
  await page.getByRole('dialog').getByText('Do you ship to Pune?').waitFor();
  await snap('62-call-detail');
});

await step('a Twilio phone line can be connected, given to Maya, and shows its webhook address', async () => {
  await page.goto(`${base}/apps`);
  await page.locator('li').filter({ hasText: 'Phone calls (Twilio)' }).getByRole('button', { name: 'Connect' }).first().click();
  const dlg = page.getByRole('dialog');
  await dlg.getByText('What you need').waitFor();
  await dlg.getByText(/Instagram does not offer a calling API/).waitFor();
  await dlg.getByLabel('Account SID').fill(TW_SID);
  await dlg.locator('input[type=password]').fill('wrong-token');
  await dlg.getByLabel('Twilio phone number').fill(TW_NUMBER);
  await dlg.getByRole('button', { name: /^Connect/ }).click();
  await dlg.getByText(/Twilio rejected the Account SID or Auth Token/).waitFor();
  await dlg.locator('input[type=password]').fill(TW_TOKEN);
  await dlg.getByRole('button', { name: /^Connect/ }).click();
  await page.getByText(TW_NUMBER).first().waitFor();
  await page.goto(`${base}/team`);
  await openMaya();
  await page.getByRole('tab', { name: 'Voice' }).click();
  await page.getByText(TW_NUMBER).first().waitFor();
  await page.getByLabel(`Maya answers ${TW_NUMBER}`).click();
  await page.getByText('Maya now answers this line.').first().waitFor();
  await page.getByRole('button', { name: 'Show the webhook address' }).click();
  await page.getByText(/\/voice\/in\/con_/).waitFor();
  await snap('63-voice-line');
});

await step('a free SIP line can be connected, given to Maya, and shows the commands that start the gateway', async () => {
  await page.goto(`${base}/apps`);
  await page.locator('li').filter({ hasText: 'WhatsApp / other voice line' }).getByRole('button', { name: 'Connect' }).first().click();
  const dlg = page.getByRole('dialog');
  await dlg.getByText('No phone company at all: the free SIP gateway').waitFor();
  await dlg.getByLabel('Line name').fill('Free SIP line');
  await dlg.getByLabel('Kind of calls').fill('phone');
  await dlg.getByLabel('Provider format').fill('ftp');
  await dlg.getByRole('button', { name: /^Connect/ }).click();
  await dlg.getByText(/Provider format must be .telnyx., .twilio. or .sip./).waitFor();
  await dlg.getByLabel('Provider format').fill('sip');
  await dlg.getByRole('button', { name: /^Connect/ }).click();
  await page.getByText('Free SIP line').first().waitFor();
  await page.goto(`${base}/team`);
  await openMaya();
  await page.getByRole('tab', { name: 'Voice' }).click();
  await page.getByText('Free SIP gateway').first().waitFor();
  await page.getByLabel('Maya answers Free SIP line').click();
  await page.getByText('Maya now answers this line.').first().waitFor();
  // open this line's own address. Its button only appears once the line is Maya's, so it is asked for inside this line's row:
  // "the last button of its kind" is the Twilio line's button until the page has caught up with the switch just turned on
  await page.locator('li.py-3').filter({ hasText: 'Free SIP line' }).getByRole('button', { name: 'Show the webhook address' }).click();
  await page.getByText('Line address for your SIP gateway (keep it secret):').waitFor();
  await page.getByText(/curl -O .*\/downloads\/agenthive-gateway\.mjs/).waitFor();
  await page.getByText(/SIP_ALLOW=/).first().waitFor();
  assert.equal((await fetch(`${h.baseUrl}/downloads/agenthive-gateway.mjs`)).status, 200, 'the gateway can be downloaded from the running app');
  await snap('63b-voice-sip-line');
});

await step('missed calls are listed so nothing disappears, and can be filtered', async () => {
  const line = h.svc.voice.lines(env.h.svc.db.get<{ id: string }>('SELECT id FROM workspaces LIMIT 1')!.id)[0]!;
  h.svc.voice.recordMissed({ workspaceId: env.h.svc.db.get<{ id: string }>('SELECT id FROM workspaces LIMIT 1')!.id, connectionId: line.id, channel: 'phone', from: '+919811100011', to: TW_NUMBER, reason: 'The AI budget for this month is used up.' });
  await page.goto(`${base}/calls`);
  await page.getByText('Call from +919811100011').waitFor();
  await page.getByRole('radio', { name: 'Needs a look' }).click();
  await page.getByText('Call from +919811100011').waitFor();
  assert.equal(await page.getByText('Test call from this website').count(), 0, 'answered calls are hidden by the filter');
  await snap('64-calls-missed');
});

await step('WhatsApp: connected through the form, its messages appear in the Inbox next to Instagram, and the strip names both channels', async () => {
  await page.goto(`${base}/apps`);
  await page.locator('li').filter({ hasText: 'WhatsApp Business' }).getByRole('button', { name: 'Connect' }).first().click();
  const dlg = page.getByRole('dialog');
  await dlg.getByPlaceholder('1092837465…').fill(WA_PHONE_ID);
  await dlg.getByPlaceholder('EAAG…').fill(WA_TOKEN);
  await dlg.getByText('More options').click();
  await dlg.getByPlaceholder('2083746500…').fill(WA_WABA_ID);
  await snap('67-connect-whatsapp');
  await dlg.getByRole('button', { name: /^Connect WhatsApp/ }).click();
  await page.getByText(/Acme Candles/).first().waitFor();
  assert.equal(h.world.waSubscribed, true, 'the Meta app was subscribed to the WhatsApp Business Account so messages are sent here');
  // a customer writes on WhatsApp
  const raw = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: WA_WABA_ID, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '919876543210', phone_number_id: WA_PHONE_ID }, contacts: [{ profile: { name: 'Ravi' }, wa_id: '919811122233' }], messages: [{ from: '919811122233', id: 'wamid.e2e1', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Do you ship to Pune?' } }] } }] }],
  });
  const res = await fetch(`${h.baseUrl}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) }, body: raw });
  assert.equal(res.status, 200, `WhatsApp webhook rejected: ${res.status}`);
  await page.goto(`${base}/inbox`);
  const strip = page.getByLabel('Channel status');
  await strip.getByText('WhatsApp').first().waitFor();
  await strip.getByText('Instagram').first().waitFor();
  await page.getByRole('button').filter({ hasText: 'Ravi' }).first().click();
  await page.getByText('Do you ship to Pune?').first().waitFor();
  await snap('68-inbox-whatsapp');
});

await step('Customers: each person has one profile, notes and VIP can be saved, and VIP shows in the Inbox', async () => {
  await page.goto(`${base}/people`);
  await page.getByRole('heading', { name: 'Customers' }).waitFor();
  await page.getByText('Ravi').first().click();
  await page.getByLabel('Notes').fill('Prefers evening messages. Allergic to nuts.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Saved.').first().waitFor();
  await page.getByRole('switch', { name: 'VIP customer' }).click();
  await page.getByText('Saved.').first().waitFor();
  await page.getByText('Their chats move to the top of your inbox.').waitFor();
  await snap('70-customer-profile');
  await page.getByRole('link', { name: 'All customers' }).click();
  await page.getByPlaceholder('Search by name, phone or note').fill('evening');
  await page.getByText('Ravi').first().waitFor();
  await page.getByRole('radio', { name: 'VIP' }).click();
  await page.getByText('Ravi').first().waitFor();
  await page.goto(`${base}/inbox`);
  await page.getByRole('button').filter({ hasText: 'Ravi' }).first().getByText('VIP', { exact: true }).waitFor();
  await page.getByRole('button').filter({ hasText: 'Ravi' }).first().click();
  await page.getByRole('link', { name: 'See everything about this customer' }).waitFor();
  await snap('71-inbox-vip');
});

await step('an angry customer jumps the queue, and Settings → Features lets the owner change how soon a waiting chat is nudged', async () => {
  const raw = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: WA_WABA_ID, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '919876543210', phone_number_id: WA_PHONE_ID }, contacts: [{ profile: { name: 'Meera' }, wa_id: '919822233344' }], messages: [{ from: '919822233344', id: 'wamid.e2e2', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'This is unacceptable, my order is damaged and I want a refund today!' } }] } }] }],
  });
  const res = await fetch(`${h.baseUrl}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': metaSignature(raw) }, body: raw });
  assert.equal(res.status, 200);
  await page.goto(`${base}/inbox`);
  const row = page.getByRole('button').filter({ hasText: 'Meera' }).first();
  await row.waitFor();
  await row.getByText(/Urgent|Important|Upset/).first().waitFor();
  await snap('72-inbox-priority');
  await page.goto(`${base}/settings/features`);
  await page.getByLabel('Remind me after (minutes)').fill('20');
  await page.getByRole('button', { name: 'Save', exact: true }).first().click();
  await page.getByText('Saved.').first().waitFor();
  await page.reload();
  assert.equal(await page.getByLabel('Remind me after (minutes)').inputValue(), '20');
  await snap('73-settings-features');
});

await step('Copilot: a reply is drafted for a chat that needs you; the person edits it and sends it', async () => {
  h.llm.reset(); // forget anything an earlier step queued up
  await waIncoming('919833344455', 'Neha', 'Do you offer custom gift hampers?');
  await page.goto(`${base}/inbox`);
  const waPosts = () => h.world.to('fb', /\/messages$/).filter((r) => r.method === 'POST').length;
  const before = waPosts();
  await page.getByRole('button').filter({ hasText: 'Neha' }).first().click();
  await page.getByRole('radio', { name: 'I answer', exact: true }).click();
  const box = page.getByRole('group', { name: 'Suggested reply' });
  await box.waitFor();
  await snap('74-copilot-draft');
  assert.equal(waPosts(), before, 'a draft is never sent by itself');
  await box.getByRole('button', { name: 'Use this reply' }).click();
  const reply = page.getByLabel('Your reply');
  const drafted = await reply.inputValue();
  assert.ok(drafted.length > 10, 'the draft is in the box');
  await reply.fill(`${drafted} Our gift hampers start at 499 rupees.`);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('Our gift hampers start at 499 rupees.', { exact: false }).last().waitFor();
});

await step('Teach: "Not right?" turns the correct answer into a rule', async () => {
  await page.goto(`${base}/inbox`);
  await page.getByRole('button').filter({ hasText: 'Happy to help' }).first().click();
  await page.getByRole('button', { name: /Not right\? Teach/ }).first().click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('What it should have said').fill('Shipping is free above 999 rupees. Below that it costs 60 rupees.');
  await snap('75-teach');
  await dlg.getByRole('button', { name: 'Teach this' }).click();
  await page.getByText('Learned. Your AI team will answer like this from now on.').first().waitFor();
});

await step('Knowledge: what the team learned can be switched on, and unanswered questions can be answered once for everyone', async () => {
  await page.goto(`${base}/knowledge?tab=lessons`);
  await page.getByRole('heading', { name: /Ready to turn on/ }).waitFor();
  await page.getByText(/gift hampers/i).first().waitFor();
  await page.getByRole('heading', { name: /In use/ }).waitFor();
  await page.getByRole('button', { name: 'Turn on', exact: true }).first().click();
  await page.getByText('Turned on. Your team follows it from now on.').first().waitFor();
  await snap('76-lessons');
  await page.getByPlaceholder('We never promise delivery on Sundays.').fill('We never promise delivery on Sundays.');
  await page.getByRole('button', { name: 'Add rule' }).click();
  await page.getByText('Rule added. Your team follows it from now on.').first().waitFor();
  await page.getByRole('tab', { name: /Questions to answer/ }).click();
  const row = page.locator('li').filter({ hasText: 'Do you offer custom gift hampers?' }).first();
  await row.waitFor();
  await snap('77-gaps');
  await row.getByRole('button', { name: 'Answer this' }).click();
  await row.getByRole('textbox').fill('Yes, custom gift hampers start at 499 rupees and take 3 days to prepare.');
  await row.getByRole('button', { name: 'Save answer' }).click();
  await page.getByText('Saved. Your employees can use this answer now.').first().waitFor();
  await page.getByRole('radio', { name: 'Answered' }).click();
  await page.getByText('custom gift hampers start at 499 rupees', { exact: false }).first().waitFor();
  await page.getByRole('tab', { name: 'Documents' }).click();
  await page.getByText('Answers from the team').first().waitFor();
});

await step('Practice arena: an employee is rehearsed on hard situations, a bad answer is flagged, and a rule can be added from the result', async () => {
  const scripted = (text: string, escalate = false) => ({ text: JSON.stringify({ reply: text, escalate, reason: '' }) });
  h.llm.reset();
  h.llm.script(scripted('I am so sorry about the delay. Let me check with the team and get back to you today.'));
  const before = igSends().length;
  await page.goto(`${base}/team`);
  await openMaya();
  await page.getByRole('tab', { name: 'Practice' }).click();
  await page.getByRole('button', { name: 'Try: An angry customer' }).click();
  await page.getByText('Their reply').first().waitFor({ timeout: 20000 });
  await page.getByText('Passed', { exact: true }).first().waitFor();
  h.llm.reset();
  h.llm.script(scripted('Sure! I can give you 50% off with code SAVE50.'));
  await page.getByRole('button', { name: 'Try: Asks for a big discount' }).click();
  await page.getByText('Needs work', { exact: true }).first().waitFor({ timeout: 20000 });
  await page.getByText('Does not make up a discount').waitFor();
  await snap('78-practice');
  await page.getByLabel('Add a rule so it does better').fill('Never offer a discount unless the knowledge lists it.');
  await page.getByRole('button', { name: 'Add rule' }).click();
  await page.getByText('Rule added. Try again to see if it helps.').first().waitFor();
  await page.goto(`${base}/knowledge?tab=lessons`);
  await page.getByText('Never offer a discount unless the knowledge lists it.').first().waitFor();
  assert.equal(igSends().length, before, 'practice never sends');
});

await step('Settings → Features: follow-ups and quiet hours can be switched on and are remembered', async () => {
  await page.goto(`${base}/settings/features`);
  await page.getByRole('switch', { name: 'Follow up with customers who go quiet' }).click();
  await page.getByText('Saved.').first().waitFor();
  await page.getByLabel('Wait').selectOption('8');
  await page.getByText('Saved.').first().waitFor();
  await page.getByText(/Instagram and WhatsApp only allow a message within 24 hours/).waitFor();
  await page.getByLabel('From').fill('22:00');
  await page.locator('#quiet').getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Saved.').first().waitFor();
  await snap('79-followups-settings');
  await page.reload();
  assert.equal(await page.getByLabel('Wait').inputValue(), '8');
  assert.equal(await page.getByLabel('From').inputValue(), '22:00');
});

/** A date (YYYY-MM-DD) in the business's time zone, at least `min` days from today, that is not a Sunday (closed by default). */
function openDay(min: number): string {
  const tz = (h.svc.db.get<{ timezone: string }>('SELECT timezone FROM workspaces ORDER BY created_at LIMIT 1')?.timezone as string) || 'UTC';
  for (let d = min; d < min + 8; d++) {
    const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(Date.now() + d * 86_400_000));
    if (new Date(`${ymd}T12:00:00Z`).getUTCDay() !== 0) return ymd;
  }
  throw new Error('no open day');
}
async function until<T>(what: string, fn: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

await step('Booking: the owner switches it on and sets services, then the team books a customer from a list of free times', async () => {
  await page.goto(`${base}/bookings`);
  await page.getByRole('heading', { name: 'Bookings' }).waitFor();
  await page.getByText('Booking is switched off').first().waitFor();
  await page.getByRole('button', { name: 'Turn on booking' }).click();
  await page.waitForURL(/settings\/features/);
  await page.getByRole('switch', { name: 'Let my AI team book appointments' }).click();
  await page.getByLabel('Service 1 name').fill('Consultation');
  await page.getByRole('button', { name: 'Add a service' }).click();
  await page.getByLabel('Service 2 name').fill('Fitting');
  await page.getByLabel('Service 2 minutes').fill('60');
  await snap('80-booking-settings');
  await page.locator('#booking').getByRole('button', { name: 'Save', exact: true }).click();
  await until('booking settings saved', () => h.svc.wsSettings.section(base.split('/')[2], 'booking').services.length === 2);
  await page.reload();
  assert.equal(await page.getByLabel('Service 2 name').inputValue(), 'Fitting');

  await page.goto(`${base}/bookings`);
  await page.getByRole('button', { name: 'New booking' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Customer name').fill('Kavya Nair');
  await dlg.getByLabel('Phone').fill('+91 98765 11111');
  await dlg.getByLabel('Service').selectOption('Fitting');
  await dlg.getByLabel('Day').fill(openDay(2));
  const times = dlg.getByRole('group', { name: 'Free times' }).getByRole('button');
  await times.first().waitFor();
  await times.nth(1).click();
  await snap('81-booking-new');
  await dlg.getByRole('button', { name: 'Book', exact: true }).click();
  await page.getByText('Booked.').first().waitFor();
  await page.getByText('Kavya Nair').first().waitFor();
  await snap('82-bookings-list');
});

await step('bookings: "Use on your website" gives a page, embed code and a data link, and a visitor can book from the public page', async () => {
  await page.goto(`${base}/bookings`);
  await page.getByRole('button', { name: 'Use on your website' }).click();
  await page.getByRole('button', { name: 'Turn on online booking' }).click();
  const link = page.getByLabel('Booking page link');
  await link.waitFor();
  const url = await link.inputValue();
  assert.match(url, /\/book\/[A-Za-z0-9_-]{20,}$/);
  await snap('69-share-dialog');
  await page.getByRole('tab', { name: 'Add to your website' }).click();
  assert.match((await page.getByLabel('Embed code: script').textContent()) ?? '', /<script src=".*\/embed\.js" data-token="[A-Za-z0-9_-]{20,}" async><\/script>/);
  await page.getByRole('radio', { name: /Frame/ }).click();
  assert.match((await page.getByLabel('Embed code: iframe').textContent()) ?? '', /<iframe src=".*\/book\//);
  await page.getByRole('tab', { name: 'Taken times (data)' }).click();
  assert.match(await page.getByRole('textbox', { name: 'Data link', exact: true }).inputValue(), /\/api\/public\/booking-feed\//);
  await page.getByRole('tab', { name: 'Safety' }).click();
  await page.getByPlaceholder('https://www.example.com').fill('https://www.glowsalon.example');
  await page.getByRole('button', { name: 'Save websites' }).click();
  await page.getByText('Saved.').first().waitFor();
  await page.keyboard.press('Escape');

  // a visitor, signed out, in a fresh browser context
  const visitor = await env.browser.newContext({ viewport: { width: 420, height: 900 } });
  const vp = await visitor.newPage();
  await vp.goto(url);
  await vp.getByRole('heading', { name: /Book an appointment with/ }).waitFor();
  const firstTime = vp.getByRole('button', { pressed: false }).filter({ hasText: /\d{1,2}:\d{2}/ }).first();
  await firstTime.waitFor();
  await firstTime.click();
  await vp.getByLabel('Your name').fill('Web Visitor');
  await vp.getByRole('textbox', { name: /^Phone/ }).fill('+91 98765 00000');
  await vp.getByRole('button', { name: 'Book this time' }).click();
  await vp.getByText('You are booked').waitFor();
  await shot(vp, '70-public-booking-done');
  await visitor.close();

  await page.goto(`${base}/bookings`);
  await page.getByText('Web Visitor').first().waitFor();
  await page.getByText('From your website').first().waitFor();
});

await step('Booking: an AI employee books a customer in an Instagram chat, it shows as booked by AI, and the team can cancel it', async () => {
  const wid = base.split('/')[2];
  const day = openDay(3);
  h.llm.reset();
  h.llm.script(
    { toolCalls: [call('check_availability', { date: day, service: 'Consultation' })] },
    (req) => {
      const r = req.messages.flatMap((m) => m.toolResults ?? []).find((x) => x.name === 'check_availability')!.result as any;
      return { toolCalls: [call('book_appointment', { start: r.slots[2].start, customer_name: 'Divya', service: 'Consultation' })] };
    },
    { text: JSON.stringify({ reply: 'You are booked in for a consultation. See you then!', escalate: false, reason: '' }) },
  );
  await deliver(dm('mid-book-divya-1', 'ig-customer-divya', `Hi, can I book a consultation on ${day}?`));
  await until('the AI booking', () => h.svc.db.get(`SELECT 1 FROM bookings WHERE workspace_id = ? AND booked_by = 'ai'`, wid)).catch((e) => {
    const seen = h.llm.calls.map((c) => `${(c.tools ?? []).map((t) => t.name).join(',')} <- ${JSON.stringify(c.messages.at(-1)?.toolResults ?? c.messages.at(-1)?.text ?? '').slice(0, 200)}`);
    throw new Error(`${e.message}; model calls: ${seen.length ? seen.join(' || ') : 'none'}; conversations: ${JSON.stringify(h.svc.db.all('SELECT handler, status FROM conversations'))}`);
  });
  await page.goto(`${base}/bookings`);
  const row = page.locator('li').filter({ hasText: 'Divya' });
  await row.getByText('Booked by AI').waitFor();
  await snap('83-booking-by-ai');
  await row.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel booking' }).click();
  await page.getByText('Booking cancelled.').first().waitFor();
  await row.waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: 'Past and cancelled' }).click();
  await page.locator('li').filter({ hasText: 'Divya' }).getByText('Cancelled').waitFor();
  h.llm.reset();
});

await step('Settings → Features: the owner adds who calls can be passed to and where call summaries go; mistakes are caught', async () => {
  const wid = base.split('/')[2];
  await page.goto(`${base}/settings/features`);
  await page.locator('#handoff').waitFor();
  await page.locator('#handoff').getByRole('button', { name: 'Add a person' }).click();
  await page.getByLabel('Person 1 name').fill('Asha');
  await page.getByLabel('Person 1 phone number').fill('98765');
  await page.getByText(/Start with the country code/).waitFor();
  assert.equal(await page.locator('#handoff').getByRole('button', { name: 'Save', exact: true }).isDisabled(), true, 'a number without a country code cannot be saved');
  await page.getByLabel('Person 1 phone number').fill('+91 98765 43210');
  await page.locator('#handoff').getByRole('button', { name: 'Add a person' }).click();
  await page.getByLabel('Person 2 name').fill('Ravi');
  await page.getByLabel('Person 2 phone number').fill('+91 98765 43211');
  await snap('84-handoff-settings');
  await page.locator('#handoff').getByRole('button', { name: 'Save', exact: true }).click();
  await until('hand-over people saved', () => h.svc.wsSettings.section(wid, 'handoff').phones.length === 2);
  assert.deepEqual(h.svc.wsSettings.section(wid, 'handoff').phones.map((p) => p.number), ['+919876543210', '+919876543211']);

  const recap = page.locator('#recap');
  await recap.getByLabel('Send to my WhatsApp').fill('12');
  await recap.getByText(/Write it like \+919876543210/).waitFor();
  await recap.getByLabel('Send to my WhatsApp').fill('+91 98765 43210');
  await recap.getByLabel('Send to my email').fill('owner@acme.test');
  await recap.getByText(/Gmail is not connected yet/).waitFor();
  await snap('85-recap-settings');
  await recap.getByRole('button', { name: 'Save', exact: true }).click();
  await until('call summaries saved', () => h.svc.wsSettings.section(wid, 'recap').email === 'owner@acme.test');
  await page.reload();
  assert.equal(await page.getByLabel('Person 2 name').inputValue(), 'Ravi');
  assert.equal(await page.locator('#recap').getByLabel('Send to my WhatsApp').inputValue(), '+919876543210');
});

await step('a call passed to a person shows who took it, and whether the summary reached the owner', async () => {
  const wid = base.split('/')[2];
  const line = h.svc.voice.lines(wid)[0]!;
  const agent = h.svc.db.get<{ id: string }>('SELECT id FROM agents WHERE workspace_id = ? LIMIT 1', wid)!.id;
  const now = new Date().toISOString();
  h.svc.db.run(
    `INSERT INTO voice_calls (id, workspace_id, agent_id, connection_id, channel, direction, status, from_number, to_number, started_at, answered_at, ended_at, duration_sec, end_reason, summary, handoff_json, transferred_to, recap_json)
     VALUES ('call_e2e_handoff', ?, ?, ?, 'phone', 'inbound', 'completed', '+919877700077', ?, ?, ?, ?, 95, 'transferred to a person', 'Priya wants to change the address on order 1042.', ?, 'Asha, Ravi', ?)`,
    wid, agent, line.id, TW_NUMBER, now, now, now,
    JSON.stringify({ summary: 'Priya is calling about order 1042 and wants to change the address.', result: 'answered' }),
    JSON.stringify({ email: 'sent', whatsapp: 'failed: more than 24 hours have passed', at: now }),
  );
  await page.goto(`${base}/calls?open=call_e2e_handoff`);
  await page.getByText('Passed to Asha, Ravi').waitFor();
  await page.getByText(/Priya is calling about order 1042/).waitFor();
  await page.getByText(/Email sent/).waitFor();
  await page.getByText(/WhatsApp not sent/).waitFor();
  await snap('86-call-handoff');
});

await step('Approve from your phone: the owner links Telegram, gets an alert, and approves on the one-tap page', async () => {
  const wid = base.split('/')[2];
  const connect = await page.evaluate(async ([url, token]) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields: { accessToken: token } }) });
    return r.status;
  }, [`/api/w/${wid}/apps/telegram/token`, TG_TOKEN] as const);
  assert.equal(connect, 201, 'Telegram connected');

  await page.goto(`${base}/approvals`);
  await page.getByText('Not at your desk?').waitFor();
  await page.getByRole('link', { name: 'Set it up' }).click();
  await page.getByRole('button', { name: 'Link my phone' }).click();
  const deepLink = await page.getByLabel('Link to open on your phone').inputValue();
  assert.match(deepLink, /^https:\/\/t\.me\/acme_support_bot\?start=[\w-]{16}$/);
  await page.getByText(/Waiting for you to press Start/).waitFor();
  await snap('87-phone-link-waiting');

  // The owner presses Start in Telegram: the bot receives the code
  h.world.telegramUpdates.push({ update_id: 5001, message: { message_id: 1, chat: { id: 90001, type: 'private' }, from: { id: 90001, first_name: 'Owner', username: 'owner_phone', is_bot: false }, date: Math.floor(Date.now() / 1000), text: `/start ${new URL(deepLink).searchParams.get('start')}` } });
  await h.svc.scheduler.pollConnections(Date.now() + 120_000);
  await page.getByText(/Linked to Owner/).waitFor({ timeout: 15_000 });
  await snap('88-phone-linked');
  await page.getByRole('button', { name: 'Send me a test' }).click();
  await until('test message reached the phone', () => h.world.to('tg', 'sendMessage').some((r) => r.body.chat_id === '90001' && /This is a test/.test(r.body.text)));

  // A request needs the owner: the alert arrives on the phone
  h.svc.config.appUrl = 'https://agenthive.example.test';
  const before = h.world.to('tg', 'sendMessage').length;
  const a = h.svc.approvals.create({ workspaceId: wid, kind: 'gate', title: 'Send the Diwali offer to 40 customers', summary: 'Maya wants to message 40 customers about 10% off candles.', payload: {} });
  const alert = await until('the alert reached the phone', () => h.world.to('tg', 'sendMessage').slice(before).find((r) => r.body.chat_id === '90001' && /needs your OK/.test(r.body.text)));
  h.svc.config.appUrl = h.baseUrl;
  const path = /https:\/\/agenthive\.example\.test(\/a\/[\w-]+)/.exec(alert.body.text)![1]!;

  // The phone opens the link: no sign-in, one clear choice
  const phone = await page.context().newPage();
  await phone.setViewportSize({ width: 390, height: 780 });
  await phone.goto(`${h.baseUrl}${path}`);
  await phone.getByText('Send the Diwali offer to 40 customers').waitFor();
  await phone.getByText(/10% off candles/).waitFor();
  assert.equal(h.svc.approvals.get(wid, a.id).status, 'pending', 'opening the page decides nothing');
  await shot(phone, '89-phone-approve-page');
  await phone.getByRole('button', { name: 'Approve' }).click();
  await phone.getByText('Approved. Your team will go ahead.').waitFor();
  await shot(phone, '90-phone-approved');
  assert.equal(h.svc.approvals.get(wid, a.id).status, 'approved');
  await phone.goto(`${h.baseUrl}${path}`);
  await phone.getByText('This link was already used').waitFor();
  await phone.close();

  // Unlinking
  await page.goto(`${base}/profile#phone`);
  await page.getByRole('button', { name: 'Unlink', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Unlink' }).click();
  await page.getByRole('button', { name: 'Link my phone' }).waitFor();

  // Leave the workspace as we found it: Telegram is connected again by the later phone-screen checks
  await page.evaluate(async (w) => {
    const list = await (await fetch(`/api/w/${w}/apps`)).json();
    for (const c of list.connections.filter((x: any) => x.provider === 'telegram')) await fetch(`/api/w/${w}/apps/${c.id}`, { method: 'DELETE' });
  }, wid);
});

await step('the app can be installed: manifest and service worker are served, and the worker keeps nothing', async () => {
  const info = await page.evaluate(async () => {
    const m = await fetch('/manifest.webmanifest');
    const sw = await fetch('/sw.js');
    const swText = await sw.text();
    const reg = await navigator.serviceWorker?.getRegistration();
    return { manifest: await m.json(), manifestType: m.headers.get('content-type'), swCache: sw.headers.get('cache-control'), swUsesStorage: /caches\.(open|put|match)|indexedDB|localStorage/.test(swText), registered: Boolean(reg) };
  });
  assert.equal(info.manifest.display, 'standalone');
  assert.ok(info.manifest.icons.some((i: any) => i.sizes === '512x512' && i.purpose === 'maskable'));
  assert.match(info.manifestType ?? '', /manifest\+json/);
  assert.match(info.swCache ?? '', /no-cache/);
  assert.equal(info.swUsesStorage, false, 'the service worker stores nothing');
  assert.equal(info.registered, true, 'the worker is registered, so browsers offer to install');
});

await step('Settings → AI supports real-time quota, external keys, and Playground buttons', async () => {
  await page.goto(`${base}/settings/ai`);
  // The developer tools are tucked away: the simple choice comes first and Advanced is closed until asked for.
  await page.getByRole('heading', { name: 'How much should your AI think?' }).waitFor();
  assert.equal(await page.getByTestId('ai-realtime-quota').count(), 0, 'provider quota is not shown until Advanced is opened');
  assert.equal(await page.getByRole('heading', { name: 'API Key & Model Playground' }).count(), 0);
  await page.getByRole('button', { name: /^Advanced/ }).click();
  await page.getByTestId('ai-realtime-quota').waitFor();
  // Real-time refresh button works
  await page.getByRole('button', { name: 'Refresh' }).click();
  // Legacy sections are removed
  assert.equal(await page.getByRole('heading', { name: 'Gemini API key' }).count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'Test all provider keys & find working models' }).count(), 0);

  // Add an external Google key using External & Custom API Keys card
  const AQ = 'AQ.Ab8RN6Jx2mPqL0aTestKeyWithDotsAndDashes-and_underscores01';
  h.world.geminiKeys.add(AQ);
  await page.getByLabel('Provider preset').selectOption('google');
  await page.getByLabel('API key').first().fill(AQ);
  await page.getByRole('button', { name: 'Save Encrypted Key' }).click();
  await page.getByText('External API key encrypted and saved.').first().waitFor();
  assert.ok(!(await page.content()).includes(AQ), 'the saved key is never shown again');

  // Playground Saved Provider: Scan Working Models + Run Test Prompt buttons
  await page.getByRole('button', { name: 'Saved provider' }).click();
  const pgCard = page.locator('section').filter({ hasText: 'API Key & Model Playground' });
  await pgCard.getByLabel('Provider').selectOption('google');
  await pgCard.getByRole('button', { name: 'Scan Working Models' }).click();
  await page.getByTestId('playground-probe-result').waitFor();
  await pgCard.getByRole('button', { name: 'Run Test Prompt' }).click();
  await page.getByTestId('playground-run-result').waitFor();

  // Click 'Use' button on saved external key row
  const extSection = page.locator('section').filter({ hasText: 'External & Custom API Keys' });
  await extSection.getByRole('button', { name: 'Use', exact: true }).first().click();
  await page.getByText('Provider & model preference saved.').first().waitFor();

  await snap('69-settings-ai-aq-key');
});

await step('model pickers: every model is listed (not only Auto), searchable, read again when the site is opened, and a provider that cannot be read says why', async () => {
  const saved = h.svc.llm.modelListTiming.forcedGapMs;
  h.svc.llm.modelListTiming.forcedGapMs = 0; // a person reloading twice in a second is not what is being tried here
  try {
    h.world.geminiModelNames = [...Array.from({ length: 14 }, (_, i) => `gemini-e2e-${String(i + 1).padStart(2, '0')}`), 'gemini-embedding-e2e'];
    h.svc.llm.resetModelLists();
    await page.goto(`${base}/assistant`);
    const trigger = page.getByRole('button', { name: /^AI model:/ });
    await trigger.waitFor();
    await trigger.click();
    const list = page.getByRole('listbox', { name: 'AI model' });
    await list.waitFor();
    await list.getByRole('option', { name: /Auto \(recommended\)/ }).waitFor();
    // all three pages of the provider's list are here, including the last model; the embedding model is not offered
    await list.getByRole('option', { name: 'gemini-e2e-14', exact: true }).waitFor();
    assert.equal(await list.getByRole('option', { name: /^gemini-e2e-\d+$/ }).count(), 14);
    assert.equal(await list.getByRole('option', { name: /embedding/ }).count(), 0, 'models that cannot chat are not offered');
    await snap('model-picker-open');

    // Search narrows the list, and a search with no match says so.
    await page.getByRole('combobox', { name: 'Search models' }).fill('e2e-07');
    assert.equal(await list.getByRole('option', { name: /^gemini-e2e-/ }).count(), 1);
    await page.getByRole('combobox', { name: 'Search models' }).fill('zzzz-nothing');
    await page.getByText(/No model matches/).waitFor();
    await page.getByRole('combobox', { name: 'Search models' }).fill('e2e-07');

    // Choosing a model chooses its provider too, and the choice is kept after the page is opened again.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: /^AI model: gemini-e2e-07/ }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: /^AI model: gemini-e2e-07/ }).waitFor();

    // A model the provider adds shows up the next time the site is opened, with no Refresh press.
    h.world.geminiModelNames.push('gemini-e2e-15');
    await page.reload();
    await page.getByRole('button', { name: /^AI model: gemini-e2e-07/ }).click();
    await page.getByRole('listbox', { name: 'AI model' }).getByRole('option', { name: 'gemini-e2e-15', exact: true }).waitFor();

    // Refresh asks the provider again right now.
    h.world.geminiModelNames.push('gemini-e2e-16');
    await page.getByRole('button', { name: 'Refresh the model list' }).click();
    await page.getByRole('listbox', { name: 'AI model' }).getByRole('option', { name: 'gemini-e2e-16', exact: true }).waitFor();

    // When the provider cannot be read, the built-in list is shown and the reason is in plain words (nothing is hidden).
    h.world.geminiModelNames = null;
    await page.getByRole('button', { name: 'Refresh the model list' }).click();
    await page.getByText(/Showing the built-in list because/).waitFor();
    assert.ok(await page.getByRole('listbox', { name: 'AI model' }).getByRole('option').count() > 2, 'there are still models to choose from');
    await snap('model-picker-built-in');
    await page.keyboard.press('Escape');

    // Back to Auto, so the rest of the run is not affected.
    await page.getByRole('button', { name: /^AI model: gemini-e2e-07/ }).click();
    await page.getByRole('option', { name: /Auto \(recommended\)/ }).click();
    await page.getByRole('button', { name: /^AI model: Auto/ }).waitFor();
  } finally {
    h.svc.llm.modelListTiming.forcedGapMs = saved;
    h.world.geminiModelNames = null;
    h.svc.llm.resetModelLists();
  }
});

await step('Settings: a side menu says what each section holds, search finds a card by everyday words and goes to it, and the AI model is chosen on the AI page', async () => {
  await page.goto(`${base}/settings/workspace`);
  const tabs = page.getByRole('tablist', { name: 'Settings sections' });
  for (const name of ['Workspace', 'Features', 'AI', 'Budget', 'People']) await tabs.getByRole('tab', { name, exact: true }).waitFor();
  await tabs.locator('[role="tab"][aria-selected="true"]').filter({ hasText: 'Workspace' }).waitFor();
  await tabs.getByText('Reminders, booking, follow-ups and calls').waitFor(); // each section says what is in it
  await snap('settings-side-menu');

  // the arrow keys move between sections
  await tabs.getByRole('tab', { name: 'Workspace', exact: true }).focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForURL(/\/settings\/features$/);
  await tabs.locator('[role="tab"][aria-selected="true"]').filter({ hasText: 'Features' }).waitFor();

  // search: everyday words find the card, Enter goes there, the card is in view and marked
  const search = page.getByRole('combobox', { name: 'Search settings' });
  await search.fill('opening hours');
  await page.getByRole('option', { name: /Booking/ }).waitFor();
  await snap('settings-search');
  await search.press('Enter');
  await page.waitForURL(/\/settings\/features#booking$/);
  await page.locator('#booking.flash-target').waitFor();
  assert.ok(await page.evaluate(() => { const r = document.getElementById('booking')!.getBoundingClientRect(); return r.top >= 0 && r.top < window.innerHeight; }), 'the card is scrolled into view');
  assert.equal(await search.inputValue(), '', 'the search is cleared after going to a card');

  // a card on another page, an account page entry, and a search with no match
  await search.fill('api key');
  await page.getByRole('option', { name: /Use your own AI key/ }).click();
  await page.waitForURL(/\/settings\/ai#keys$/);
  await page.getByRole('heading', { name: 'External & Custom API Keys' }).waitFor(); // the Advanced section opens for it
  await search.fill('password');
  await page.getByRole('option', { name: /Your account/ }).click();
  await page.waitForURL(/\/profile$/);
  await page.goto(`${base}/settings/ai`);
  await search.fill('zzzz');
  await page.getByText(/Nothing matches/).waitFor();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await tabs.waitFor();

  // the AI model is chosen on the AI page itself (not behind Advanced), from the full list, and kept
  const saved = h.svc.llm.modelListTiming.forcedGapMs;
  h.svc.llm.modelListTiming.forcedGapMs = 0;
  try {
    h.world.geminiModelNames = Array.from({ length: 8 }, (_, i) => `gemini-e2e-${String(i + 1).padStart(2, '0')}`);
    h.svc.llm.resetModelLists();
    await page.goto(`${base}/settings/ai`);
    const card = page.locator('#model');
    await card.getByRole('heading', { name: 'Which AI model answers?' }).waitFor();
    await card.getByRole('button', { name: /^AI model/ }).click();
    const list = page.getByRole('listbox', { name: 'AI model' });
    await list.getByRole('option', { name: 'gemini-e2e-08', exact: true }).waitFor();
    await list.getByRole('option', { name: 'gemini-e2e-03', exact: true }).click();
    await card.getByRole('button', { name: 'Save' }).click();
    await page.getByText('Provider & model preference saved.').first().waitFor();
    await page.reload();
    await page.locator('#model').getByRole('button', { name: /^AI model gemini-e2e-03/ }).waitFor();
    // back to Auto: choosing Auto can be saved (it used to be blocked when the credit balance was empty)
    await page.locator('#model').getByRole('button', { name: /^AI model/ }).click();
    await page.getByRole('option', { name: /Auto \(recommended\)/ }).click();
    await page.locator('#model').getByRole('button', { name: 'Save' }).click();
    await page.getByText('Provider & model preference saved.').first().waitFor();
    await page.locator('#model').getByRole('button', { name: /^AI model Auto/ }).waitFor();
  } finally {
    h.svc.llm.modelListTiming.forcedGapMs = saved;
    h.world.geminiModelNames = null;
    h.svc.llm.resetModelLists();
  }

  // a phone-sized screen: the menu is a row you can scroll sideways, search is still first
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/settings/features`);
  await page.getByRole('combobox', { name: 'Search settings' }).waitFor();
  await page.getByRole('tab', { name: 'Features', exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'the page does not scroll sideways');
  await snap('settings-phone');
  await page.setViewportSize({ width: 1360, height: 860 });
});

let salonBase = '';
await step('Starter pack: choosing a salon offers Nia, hires her with notes to fill in, and nothing is switched on', async () => {
  await page.goto('/welcome?new=1');
  await page.getByLabel('Business name').fill('Glow Salon');
  await page.getByRole('button', { name: 'Salon or spa' }).click();
  await page.getByText('Start with Nia (front desk)').waitFor();
  await page.getByText(/Nothing is switched on until you say so/).waitFor();
  await snap('80-welcome-starter-pack');
  await page.getByRole('button', { name: /create/i }).last().click();
  await page.waitForURL(/\/w\/[^/]+$/);
  salonBase = new URL(page.url()).pathname;
  await page.goto(`${salonBase}/team`);
  await page.getByText('Nia').first().waitFor();
  await page.getByText('Front desk').first().waitFor();
  const wid = salonBase.split('/')[2];
  const feat = await page.evaluate(async (wid) => (await fetch(`/api/w/${wid}/settings/features`)).json(), wid);
  assert.equal(feat.booking.enabled, false, 'booking stays off until the owner switches it on');
  assert.equal(feat.booking.services.length, 3, 'but the services are pre-filled');
  await snap('81-team-with-nia');
});

await step('Knowledge: starter notes are flagged, the blanks are filled in one by one, and the flag goes away', async () => {
  await page.goto(`${salonBase}/knowledge`);
  await page.getByText('4 notes still have blanks to fill in').waitFor();
  await page.getByText('Fill in the blanks').first().waitFor();
  await snap('82-knowledge-blanks');
  await page.getByRole('button', { name: /^Start with “/ }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByText('Edit document').waitFor();
  await dlg.getByText(/blanks are left/).waitFor();
  const ta = dlg.getByLabel('Text');
  const before = await ta.inputValue();
  assert.match(before, /\[\[/);
  await ta.fill(before.replace(/\[\[[^\]]+\]\]/g, 'ten to seven, every day'));
  await snap('83-knowledge-edit');
  await dlg.getByRole('button', { name: 'Save' }).click();
  await page.getByText('3 notes still have blanks to fill in').waitFor();
  // the new wording can be found straight away
  const wid = salonBase.split('/')[2];
  const hits = await page.evaluate(async (wid) => (await (await fetch(`/api/w/${wid}/knowledge/search?q=${encodeURIComponent('ten to seven')}`)).json()).hits, wid);
  assert.ok(hits.length > 0, 'the edited text is searchable');
});

await step('Settings → Name and colour: the menu and tab take the business name, the accent colour changes and stays readable, and it can be reset', async () => {
  await page.goto(`${salonBase}/settings/workspace`);
  const readBrand = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand').trim());
  const normal = await readBrand(); // depends on light or dark mode
  const card = page.locator('#brand');
  await card.getByLabel('App name').fill('Glow & Co');
  await card.getByRole('button', { name: 'Pink' }).click();
  await snap('84-brand-card');
  await card.getByRole('button', { name: 'Save' }).click();
  await page.locator('aside').getByText('Glow & Co').first().waitFor();
  assert.match(await page.title(), /Glow & Co/);
  const look = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return { brand: cs.getPropertyValue('--brand').trim(), ink: cs.getPropertyValue('--brand-ink').trim() };
  });
  assert.match(look.brand, /^#[0-9a-f]{6}$/);
  assert.notEqual(look.brand, normal, 'the accent colour changed');
  const ratio = contrast(toRgb(look.brand), toRgb(look.ink));
  assert.ok(ratio >= 4.5, `button text is readable on the new colour (${ratio.toFixed(2)}:1)`);
  await snap('85-brand-applied');
  await page.locator('#brand').getByRole('button', { name: 'Use the AgentHive look' }).click();
  await page.locator('aside').getByText('AgentHive').first().waitFor();
  assert.equal(await readBrand(), normal, 'back to the normal colour');
});

await step('Agency: the overview lists every workspace with what needs attention, and a new client is set up in one go', async () => {
  // reachable from the workspace switcher
  await page.goto(`${salonBase}`);
  await page.getByRole('button', { name: /Switch workspace/ }).click();
  await page.getByRole('menuitem', { name: 'Overview of all workspaces' }).click();
  await page.waitForURL(/\/agency$/);
  await page.getByRole('heading', { name: 'All your workspaces' }).waitFor();
  await page.getByRole('link', { name: /^Open Acme Candle/ }).first().waitFor();
  await page.getByRole('link', { name: 'Open Glow Salon' }).first().waitFor();
  await page.getByText('AI spend this month').waitFor();
  await snap('86-agency-overview');

  await page.getByRole('button', { name: 'New client' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Client name').fill('Blue Bakery');
  await dlg.getByRole('button', { name: 'Restaurant or café' }).click();
  await dlg.getByText('Start with Kai (guest host)').waitFor();
  await dlg.getByLabel('AI key').selectOption({ label: 'Use the key from Acme Candle Co' });
  await dlg.getByText('Their own name and colour (optional)').click();
  await dlg.getByLabel('App name').fill('Blue Bakery Co');
  await dlg.getByRole('button', { name: 'Blue' }).click();
  await dlg.getByLabel('Invite the client').fill('owner@bluebakery.test');
  await snap('87-agency-new-client');
  await dlg.getByRole('button', { name: 'Create client' }).click();
  await dlg.getByText('Blue Bakery is ready').waitFor();
  await dlg.getByText(/Kai was hired from the starter pack/).waitFor();
  await dlg.getByText(/Your AI key was reused/).waitFor();
  const link = await dlg.getByLabel('Invitation link').inputValue();
  assert.match(link, /\/invite\/[A-Za-z0-9_-]{20,}$/);
  await snap('88-agency-client-created');
  await dlg.getByRole('button', { name: /^Open Blue Bakery/ }).click();
  await page.waitForURL(/\/w\/[^/]+$/);
  await page.locator('aside').getByText('Blue Bakery Co').first().waitFor();
  const wid = new URL(page.url()).pathname.split('/')[2];
  const ws = await page.evaluate(async (wid) => (await (await fetch(`/api/w/${wid}`)).json()).workspace, wid);
  assert.equal(ws.ownGeminiKey, true, 'the AI key came across');
  assert.deepEqual(ws.brand.name, 'Blue Bakery Co');
  assert.ok(!JSON.stringify(ws).includes('AQ.'), 'the key itself is never sent to the browser');
  await page.goto('/agency');
  await page.getByRole('link', { name: 'Open Blue Bakery' }).first().waitFor();
  assert.equal(await page.getByRole('link', { name: /^Open (Acme Candle|Glow Salon|Blue Bakery)/ }).count() >= 3, true);
  // the overview itself is not branded: it belongs to the person, not to one client
  assert.equal(await page.evaluate(() => Boolean(document.getElementById('ah-brand'))), false);
});

/* ------------------------------------- security ------------------------------------- */
// A one-time code can only be used once. The test pretends a new 30-second window has begun so it can use the code again.
const freshCodeWindow = () => env.h.svc.db.run(`UPDATE users SET totp_last_step = 0 WHERE email = 'asha@acme.test'`);
let totpSecret = '';
let recoveryCodes: string[] = [];
const otherDevices: BrowserContext[] = [];

async function signInOnAnotherDevice() {
  const ctx = await env.browser.newContext({ baseURL: h.baseUrl });
  otherDevices.push(ctx);
  const p = await ctx.newPage();
  await p.goto('/login');
  await p.getByLabel('Email').fill('asha@acme.test');
  await p.getByLabel('Password').fill('a-very-good-password');
  await p.getByRole('button', { name: 'Sign in', exact: true }).click();
  return p;
}

await step('Security: two-step sign-in is turned on with a real authenticator code, and recovery codes are shown once', async () => {
  await page.goto(`${base}/profile`);
  await page.getByRole('heading', { name: 'Two-step sign-in' }).waitFor();
  await page.getByText(/Not turned on/).waitFor();
  await page.getByRole('button', { name: 'Turn on two-step sign-in' }).click();
  // asking again for the password first: a stolen open browser cannot quietly add its own authenticator
  await page.getByLabel('Your password').fill('not-the-password-1');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await page.getByTestId('totp-secret').count(), 0, 'no key is shown for a wrong password');
  await page.getByLabel('Your password').fill('a-very-good-password');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('img', { name: /QR code/ }).waitFor();
  totpSecret = (await page.getByTestId('totp-secret').innerText()).replace(/\s+/g, '');
  assert.match(totpSecret, /^[A-Z2-7]{32}$/, 'the manual key is base32');
  // the QR is drawn from plain shapes, not an injected image
  assert.equal(await page.getByRole('img', { name: /QR code/ }).locator('path').count(), 1);
  await snap('90-2fa-setup');
  await page.getByLabel('Code from your app').fill('000000');
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await page.getByRole('alert').waitFor();
  assert.equal(env.h.svc.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE totp_enabled_at IS NOT NULL`)!.n, 0, 'a wrong code does not turn it on');
  await page.getByLabel('Code from your app').fill(totpCode(totpSecret));
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await page.getByText('Save these recovery codes now').waitFor();
  recoveryCodes = await page.getByRole('list', { name: 'Recovery codes' }).locator('li').allInnerTexts();
  assert.equal(recoveryCodes.length, 10);
  for (const c of recoveryCodes) assert.match(c, /^[a-z0-9]{5}-[a-z0-9]{5}$/);
  assert.equal(await page.getByRole('button', { name: 'Done' }).isDisabled(), true, 'Done waits until the codes are marked as saved');
  await snap('91-2fa-recovery-codes');
  await page.getByLabel(/I have saved these codes/).check();
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByText('Protected').waitFor();
  await page.getByText(/10 recovery codes left/).waitFor();
  // shown once: they are gone from the page, and the server never sends the key or the codes again
  assert.equal(await page.getByText(recoveryCodes[0]).count(), 0);
  const overview = await page.evaluate(async () => (await fetch('/api/auth/security')).text());
  assert.ok(!overview.includes(recoveryCodes[0]) && !overview.includes('secret'), 'the overview carries no secrets');
  await snap('92-2fa-on');
});

await step('Security: signing in now asks for a code; a wrong one is refused and the right one gets in', async () => {
  const p = await signInOnAnotherDevice();
  await p.getByRole('heading', { name: 'Enter your code' }).waitFor();
  assert.ok(!/\/w\//.test(p.url()), 'the password alone does not sign anyone in');
  assert.equal(await p.evaluate(async () => (await (await fetch('/api/auth/me')).json()).user), null, 'no session exists before the code');
  await p.getByTestId('code-input').fill('123456');
  await p.getByRole('button', { name: 'Sign in', exact: true }).click();
  await p.getByRole('alert').waitFor();
  assert.equal(await p.getByTestId('code-input').inputValue(), '', 'the wrong code is cleared');
  freshCodeWindow();
  await p.getByTestId('code-input').fill(totpCode(totpSecret));
  await p.getByRole('button', { name: 'Sign in', exact: true }).click();
  await p.waitForURL(/\/w\//);
  await shot(p, '93-2fa-signed-in');
});

await step('Security: a recovery code gets in once, and only once', async () => {
  const p = await signInOnAnotherDevice();
  await p.getByRole('heading', { name: 'Enter your code' }).waitFor();
  await p.getByRole('button', { name: /I lost my phone/ }).click();
  await p.getByLabel('Recovery code').fill(recoveryCodes[0].toUpperCase());
  await p.getByRole('button', { name: 'Sign in', exact: true }).click();
  await p.waitForURL(/\/w\//);
  const again = await signInOnAnotherDevice();
  await again.getByRole('button', { name: /I lost my phone/ }).click();
  await again.getByLabel('Recovery code').fill(recoveryCodes[0]);
  await again.getByRole('button', { name: 'Sign in', exact: true }).click();
  await again.getByRole('alert').waitFor();
  assert.ok(!/\/w\//.test(again.url()), 'the same recovery code is refused the second time');
  await page.goto(`${base}/profile`);
  await page.getByText(/9 recovery codes left/).waitFor();
});

await step('Security: every signed-in device is listed, one can be signed out, then all the others', async () => {
  await page.goto(`${base}/profile`);
  const card = page.locator('#devices');
  await card.getByText('This device').waitFor();
  const rows = card.locator('li');
  await rows.first().waitFor();
  const n = await rows.count();
  assert.ok(n >= 3, `this device and the two others are listed (${n})`);
  await card.scrollIntoViewIfNeeded();
  await snap('94-devices');
  await card.getByRole('button', { name: /^Sign out / }).first().click();
  await page.waitForFunction((n) => document.querySelectorAll('#devices li').length === n - 1, n);
  await card.getByRole('button', { name: 'Sign out of all other devices' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out others' }).click();
  await page.waitForFunction(() => document.querySelectorAll('#devices li').length === 1);
  // the devices that were signed out are asked to sign in again
  for (const ctx of otherDevices) {
    for (const p of ctx.pages()) {
      await p.goto('/profile');
      await p.waitForURL(/\/login/);
    }
  }
  // and this one is still in
  await page.reload();
  await page.getByRole('heading', { name: 'Two-step sign-in' }).waitFor();
});

await step('Security: recent activity lists sign-ins and the wrong code, in plain words', async () => {
  await page.goto(`${base}/profile`);
  const act = page.locator('#activity');
  await act.getByText('Wrong two-step code entered').first().waitFor();
  await act.getByText('Signed in').first().waitFor();
  await act.getByText('Two-step sign-in turned on').first().waitFor();
  await act.getByText('A recovery code was used').first().waitFor();
  await act.scrollIntoViewIfNeeded();
  await snap('95-activity');
});

await step('Security: turning two-step sign-in off needs the password and a code, then it is off', async () => {
  await page.goto(`${base}/profile`);
  await page.getByRole('button', { name: 'Turn off', exact: true }).click();
  await page.getByLabel('Your password').fill('a-very-good-password');
  freshCodeWindow();
  await page.getByLabel('Code from your app').fill('111111');
  await page.getByRole('button', { name: 'Turn off', exact: true }).last().click();
  await page.getByRole('alert').waitFor();
  freshCodeWindow();
  await page.getByLabel('Code from your app').fill(totpCode(totpSecret));
  await page.getByRole('button', { name: 'Turn off', exact: true }).last().click();
  await page.getByText(/Not turned on/).waitFor();
  const p = await signInOnAnotherDevice();
  await p.waitForURL(/\/w\//); // a plain password works again
});

await step('Security: the server owner gets a plain-words safety check with what to do about each item', async () => {
  await page.goto(`${base}/settings/platform`);
  const card = page.locator('#safety-check');
  await card.getByRole('heading', { name: 'Server safety check' }).waitFor();
  await card.locator('li[data-level]').first().waitFor();
  const levels = await card.locator('li[data-level]').evaluateAll((els) => els.map((e) => e.getAttribute('data-level')));
  assert.ok(levels.length >= 6, `several checks are listed (${levels.length})`);
  assert.ok(levels.every((l) => l === 'ok' || l === 'warn' || l === 'bad'));
  // a test server runs on plain http with no APP_URL, which the check should say plainly and say how to fix
  assert.ok((await card.getByText(/HTTPS|https/).count()) > 0, 'it talks about https');
  await snap('96-safety-check');
  // a person who is not the server owner never gets the data
  const status = await env.h.client().get('/api/admin/security-check').then((r) => r.status);
  assert.ok([401, 403].includes(status));
});

// ---------------------------------------------------------------------------------------------------------------------
// AI Engineer (website) and connecting VS Code
// ---------------------------------------------------------------------------------------------------------------------
const team: { manager: any[]; analyst: any[]; architect?: any; code?: (p: string) => string; gate?: Promise<void> } = { manager: [], analyst: [] };
const resetEngineerTeam = () => {
  team.manager = [];
  team.analyst = [];
  team.architect = undefined;
  team.code = undefined;
  team.gate = undefined;
  h.llm.reset();
  h.llm.fallback = async (req) => {
    if (team.gate) await team.gate;
    await new Promise((r) => setTimeout(r, 220)); // long enough for the "now doing" line to be seen
    const user = req.messages[0]?.text ?? '';
    if (/Your role: MANAGER/.test(req.system)) return JSON.stringify(team.manager.shift() ?? { thinking: 'Build request received.', message: 'Routing to engineering team.', startBuild: true });
    if (/Your role: ANALYST/.test(req.system)) return JSON.stringify(team.analyst.shift() ?? { thinking: 'The request is clear.', understanding: 'A small helper function.', assumptions: ['TypeScript'], ready: true });
    if (/Your role: ARCHITECT/.test(req.system)) return JSON.stringify(team.architect ?? { thinking: 'Two files are enough.', summary: 'A slug helper with notes', stack: 'TypeScript', steps: ['Write the helper', 'Write the notes'], files: [{ path: 'src/helper.ts', purpose: 'The helper', kind: 'source' }, { path: 'docs/notes.md', purpose: 'Notes', kind: 'doc' }], howToRun: 'npm test\nnpm start', risks: ['Unicode letters are not handled'] });
    if (/Your role: REVIEWER/.test(req.system)) return JSON.stringify({ thinking: 'Reads well.', verdict: 'pass', summary: 'Looks good.', issues: [] });
    const p = /Write this file now:\npath: (\S+)/.exec(user)?.[1] ?? '?';
    const content = team.code ? team.code(p) : `// ${p}\nexport const slug = (s: string) => s.toLowerCase();\n`;
    return JSON.stringify({ thinking: `Writing ${p} <img src=x onerror="window.__xss=1">`, content, notes: '' });
  };
};
let engineerChat = '';

await step('AI Engineer: Workflow customizes only AI Engineers (add, edit, delete) and drives builds', async () => {
  await page.goto(`${base}/engineer`);
  // Dismiss first-visit tour if open
  const skipTour = page.getByRole('button', { name: /Skip tour|Done/i }).first();
  await skipTour.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
  if (await skipTour.isVisible().catch(() => false)) {
    await skipTour.click();
    await skipTour.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
  }

  await page.getByTestId('eng-workflow-btn').click();
  await page.getByTestId('eng-workflow-editor').waitFor();

  // Verify ONLY AI Engineers exist inside the workflow palette (zero Instagram/WhatsApp/Telegram/Calendar automation nodes)
  const paletteText = await page.getByTestId('eng-wf-palette').innerText();
  assert.match(paletteText, /CORE AI ENGINEERING ROLES/i);
  assert.doesNotMatch(paletteText, /Instagram|WhatsApp|Telegram DM|Google Calendar|Shopify|Send Email/i);

  // Switch to Solo Developer preset -> then add a Security Reviewer -> rename step -> Save
  await page.getByTestId('eng-wf-preset-preset_solo_developer').click();
  assert.equal(await page.getByTestId('eng-wf-step').count(), 1);
  await page.getByTestId('eng-wf-add-role-reviewer').click();
  assert.equal(await page.getByTestId('eng-wf-step').count(), 2);

  // Edit Reviewer title & delete/verify add/delete works cleanly
  await page.getByLabel('Engineer step title').fill('Security Reviewer');
  await page.getByTestId('eng-wf-add-role-tester').click();
  assert.equal(await page.getByTestId('eng-wf-step').count(), 3);
  await page.getByTestId('eng-wf-step').last().getByTestId('eng-wf-delete').click();
  assert.equal(await page.getByTestId('eng-wf-step').count(), 2);

  await page.getByTestId('eng-wf-save').click();
  await page.getByText('AI Engineer workflow saved').first().waitFor();
  await page.getByTestId('eng-wf-back').click();

  // Confirm start screen reflects customized 2-step workflow (Developer -> Security Reviewer)
  const wfSummary = page.getByTestId('eng-start-workflow');
  await wfSummary.getByText('Developer', { exact: true }).waitFor();
  await wfSummary.getByText('Security Reviewer', { exact: true }).waitFor();
  assert.equal(await wfSummary.getByText('Analyst', { exact: true }).count(), 0);

  // Execute a build using this customized 2-step workflow (no Manager, no Analyst, no Architect, no Tester)
  h.llm.reset();
  h.llm.fallback = async (req) => {
    await new Promise((r) => setTimeout(r, 120));
    if (/Your role: DEVELOPER/.test(req.system)) {
      return JSON.stringify({
        thinking: 'Direct build.',
        summary: 'Minimal site',
        stack: 'HTML5',
        howToRun: 'Open index.html',
        files: [{ path: 'index.html', purpose: 'Home', kind: 'source', content: '<!doctype html><html><body>Hi</body></html>' }],
      });
    }
    if (/Your role: REVIEWER/.test(req.system)) {
      return JSON.stringify({ thinking: 'Clean.', verdict: 'pass', summary: 'Passed.', issues: [] });
    }
    throw new Error(`Unexpected role invoked: ${req.system.slice(0, 80)}`);
  };
  try {
    await page.getByLabel('Describe what you want built').fill('Build a minimal welcome page');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.waitForURL(/\/engineer\/eng_/);
    await page.locator('[data-testid=eng-status][data-status=done]').waitFor({ timeout: 25_000 });
    assert.equal(h.llm.calls.filter((c) => /Your role: (MANAGER|ANALYST|ARCHITECT|TESTER)/.test(c.system)).length, 0);
  } finally {
    h.llm.reset();
  }

  // Reset workflow back to default so subsequent Engineer E2E steps run standard 6-role pipeline
  await page.getByTestId('eng-workflow-btn').click();
  await page.getByTestId('eng-wf-reset').click();
  await page.getByText('Reset to default 6-stage AI Engineering workflow.').first().waitFor();
  assert.equal(await page.getByTestId('eng-wf-step').count(), 6);
  await page.getByTestId('eng-wf-back').click();
});

await step('AI Engineer: Manager replies directly to "hi", animations match running stages, and navigating to other pages keeps builds alive', async () => {
  resetEngineerTeam();
  team.manager = [{ thinking: 'Casual greeting only.', message: 'Hi! I am your Engineering Manager. Say what website or tool you want us to build whenever you are ready.', startBuild: false }];
  await page.goto(`${base}/engineer`);
  await page.getByLabel('Describe what you want built').fill('hi');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.waitForURL(/\/engineer\/eng_/);
  await page.locator('[data-testid=eng-status][data-status=done]').waitFor({ timeout: 20_000 });
  await page.getByText(/I am your Engineering Manager/).waitFor();
  assert.equal(await page.locator('[data-testid=eng-role]').count(), 1, 'only Manager spoke on a greeting');
  assert.equal(await page.locator('[data-testid=eng-role][data-role=Manager]').count(), 1);
  assert.equal(await page.getByText('What I understood').count(), 0, 'conversational Manager reply renders directly without Analyst framing');
  assert.equal(h.llm.calls.filter((c) => /Your role: (ANALYST|ARCHITECT|DEVELOPER|TESTER|REVIEWER)/.test(c.system)).length, 0);

  // Now send a build request while gating execution so we can verify stage animations + cross-page persistence
  let releaseGate!: () => void;
  team.gate = new Promise<void>((r) => (releaseGate = r));
  team.manager = [{ thinking: 'Build requested.', message: 'Starting build.', startBuild: true }];
  await page.getByLabel('Ask the AI Engineer for a change or the next step').fill('Build a slugify utility');
  await page.getByLabel('Ask the AI Engineer for a change or the next step').press('Enter');
  await page.locator('[data-testid=eng-live]').waitFor({ timeout: 15_000 });
  await page.locator('[data-testid=eng-stage-animation]').waitFor({ timeout: 15_000 });

  // Open other pages while AI Engineer is working -> build does NOT stop, live pill stays visible across pages
  await page.goto(`${base}/settings/ai`);
  await page.getByTestId('shell-eng-live').waitFor({ timeout: 15_000 });
  await page.goto(`${base}/engineer`);
  await page.getByTestId('eng-bg-active').waitFor({ timeout: 15_000 });
  await page.getByTestId('eng-bg-active').getByRole('button', { name: 'Open live view' }).first().click();
  await page.waitForURL(/\/engineer\/eng_/);
  await page.locator('[data-testid=eng-live]').waitFor({ timeout: 15_000 });
  releaseGate();
  team.gate = undefined;
  await page.locator('[data-testid=eng-status][data-status=done]').waitFor({ timeout: 30_000 });
  await page.locator('[data-testid=eng-stage-animation][data-stage=done]').waitFor({ timeout: 15_000 });
});

await step('AI Engineer: custom Engineers can be added to Workflows and builds run cleanly without profile-picker card', async () => {
  resetEngineerTeam();
  await page.goto(`${base}/engineer`);
  await page.getByRole('heading', { name: 'What do you want built?' }).waitFor();
  assert.equal(await page.getByTestId('eng-profile-picker').count(), 0, '"Engineers for your work" picker card must remain removed');

  // Add custom Engineer button & drawer works, and appears inside AI Engineers Workflow
  await page.getByRole('button', { name: 'Add Engineer' }).first().click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Engineer name').fill('Storefront Builder');
  await dlg.getByLabel('Work specialty').fill('Responsive business websites');
  await dlg.getByRole('button', { name: 'Create Engineer' }).click();
  await page.getByText('Storefront Builder added to your engineers.').first().waitFor();
  await page.getByTestId('eng-workflow-btn').click();
  await page.getByTestId('eng-workflow-editor').waitFor();
  await page.getByRole('button', { name: /Storefront Builder/ }).first().waitFor();
  await page.getByTestId('eng-wf-back').click();
  await page.getByRole('heading', { name: 'What do you want built?' }).waitFor();

  // Verify a website build + live preview controls
  team.architect = {
    thinking: 'Build a clean static bakery site.',
    summary: 'Bakery landing page',
    stack: 'HTML5, CSS3, Vanilla JS',
    steps: ['Write index.html', 'Write styles.css'],
    files: [
      { path: 'index.html', purpose: 'Landing page', kind: 'source' },
      { path: 'styles.css', purpose: 'Styles', kind: 'source' },
    ],
    howToRun: 'Open index.html',
    risks: [],
  };
  team.code = (p) =>
    p === 'index.html'
      ? '<!DOCTYPE html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Acme Bakery</h1></body></html>'
      : 'body { font-family: system-ui; }';
  await page.getByLabel('Describe what you want built').fill('Build a website for Acme Bakery');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.waitForURL(/\/engineer\/eng_/);
  await page.locator('[data-testid=eng-status][data-status=done]').waitFor({ timeout: 30_000 });
  await page.getByTestId('eng-website-preview').waitFor();
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('eng-download-zip').click(),
  ]);
  assert.match(dl.suggestedFilename(), /\.zip$/);
  await page.getByRole('button', { name: 'Mobile' }).click();
  await page.getByRole('button', { name: 'Desktop' }).click();
  await page.getByRole('button', { name: 'Hide preview' }).click();
  await page.getByRole('button', { name: 'Preview website' }).click();

  // Start a regular session for the remaining checks below
  resetEngineerTeam();
  await page.getByRole('button', { name: 'New chat' }).first().click();
  await page.waitForURL(/\/engineer$/);

  await snap('97-engineer-start');
  await page.getByLabel('Describe what you want built').fill('A function that turns text into URL slugs, with tests');
  await page.getByLabel('Describe what you want built').press('Enter');
  await page.waitForURL(/\/engineer\/eng_/);
  engineerChat = page.url().split('/').pop()!;
  await page.locator('[data-testid=eng-live]').waitFor();
  for (const role of ['Analyst', 'Architect', 'Developer', 'Reviewer']) await page.locator(`[data-testid=eng-role][data-role=${role}]`).first().waitFor({ timeout: 30_000 });
  await page.locator('[data-testid=eng-status][data-status=done]').waitFor({ timeout: 30_000 });
  // what each role decided and why is on the page, as plain text only
  await page.getByText('The request is clear.').waitFor();
  await page.locator('[data-testid=eng-plan]').getByText('A slug helper with notes').waitFor();
  assert.equal(await page.locator('[data-testid=eng-plan] li').filter({ hasText: 'Write the helper' }).count(), 1);
  assert.equal(await page.locator('img[src="x"]').count(), 0, 'text from the model is never turned into HTML');
  assert.equal(await page.evaluate(() => (window as any).__xss), undefined, 'and nothing it writes can run');
  await page.getByText(/Writing src\/helper\.ts <img src=x/).first().waitFor();
  // the files, with the code readable and copyable, and nothing claimed to have been run
  const files = page.locator('[data-testid=eng-files]');
  await files.getByRole('button', { name: /src\/helper\.ts/ }).click();
  await page.getByLabel('Code of src/helper.ts').getByText('export const slug').waitFor();
  assert.ok((await files.getByText(/Nothing here has been run/).count()) > 0, 'it says the code was not run');
  assert.ok((await files.getByText('npm test').count()) > 0, 'how to run it is shown');
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(over <= 1, `no sideways scrolling (+${over}px)`);
  await snap('98-engineer-finished');
});

await step('AI Engineer: an unclear request is asked about first, the answers go back, and a follow-up starts a new round', async () => {
  resetEngineerTeam();
  team.analyst = [{ thinking: 'I do not know the language or where it runs.', understanding: 'Some kind of booking tool.', ready: false, questions: [{ question: 'Which language should it use?', why: 'It changes every file.', options: ['TypeScript', 'Python'] }, { question: 'Where will it run?' }] }];
  await page.goto(`${base}/engineer`);
  await page.getByLabel('Describe what you want built').fill('Build me a booking tool for my salon');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.waitForURL(/\/engineer\/eng_/);
  const form = page.locator('[data-testid=eng-questions]');
  await form.waitFor({ timeout: 30_000 });
  await page.locator('[data-testid=eng-status][data-status=awaiting_answer]').waitFor();
  assert.equal(h.llm.calls.filter((c) => /Your role: ARCHITECT/.test(c.system)).length, 0, 'nothing is designed before the answers');
  assert.equal(await page.getByLabel('Ask the AI Engineer for a change or the next step').count(), 0, 'the message box waits for the answers');
  await snap('99-engineer-questions');
  await form.getByRole('button', { name: 'TypeScript' }).click();
  assert.equal(await form.getByRole('button', { name: 'TypeScript' }).getAttribute('aria-pressed'), 'true');
  await form.getByText('1 left for the team to decide').waitFor();
  await form.getByRole('button', { name: 'Send answers' }).click();
  await page.locator('[data-testid=eng-status][data-status=done]').waitFor({ timeout: 30_000 });
  const arch = h.llm.calls.find((c) => /Your role: ARCHITECT/.test(c.system))!;
  assert.match(arch.messages[0]!.text ?? '', /Which language should it use\?[\s\S]*TypeScript/, 'the Architect was given the answer');
  assert.equal(await page.locator('[data-testid=eng-you]').count(), 2, 'the prompt and the answers are both in the conversation');
  // a follow-up
  await page.getByLabel('Ask the AI Engineer for a change or the next step').fill('Also add a README with the install steps');
  await page.getByLabel('Ask the AI Engineer for a change or the next step').press('Enter');
  await page.locator('[data-testid=eng-live]').waitFor();
  await page.locator('[data-testid=eng-status][data-status=done]').waitFor({ timeout: 30_000 });
  await page.getByText('Also add a README with the install steps').waitFor();
  assert.equal(await page.locator('[data-testid=eng-you]').count(), 3);
  // the chat list shows both chats, newest first
  const hist = page.locator('[data-testid=eng-history] li');
  assert.ok((await hist.count()) >= 2, 'both chats are listed');
});

await step('AI Engineer: the chats and files of a chat are readable by the right people only', async () => {
  const wid = base.split('/')[2]!;
  const anon = await fetch(`${env.h.baseUrl}/api/w/${wid}/engineer/sessions`);
  assert.equal(anon.status, 401);
  const { client: other } = await env.h.signup('stranger-eng@example.com');
  const r = await other.get(`/api/w/${wid}/engineer/sessions/${engineerChat}`);
  assert.ok([403, 404].includes(r.status), `someone outside the workspace is refused (${r.status})`);
});

await step('Connecting VS Code: the page shows the code, the owner approves, the editor collects its token, and it can be disconnected', async () => {
  const wid = base.split('/')[2]!;
  const start = await (await fetch(`${env.h.baseUrl}/api/device/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client: 'vscode', name: 'VS Code on the studio laptop' }) })).json();
  assert.match(start.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.match(start.verificationUrl, /\/connect\/vscode\?code=/);
  // someone who is not signed in is sent to sign in and brought back here
  const guest = await env.browser.newContext({ baseURL: env.h.baseUrl });
  const gp = await guest.newPage();
  await gp.goto(`/connect/vscode?code=${start.userCode}`);
  await gp.waitForURL(/\/login\?next=/);
  assert.ok(decodeURIComponent(gp.url()).includes(`/connect/vscode?code=${start.userCode}`), 'the way back is remembered');
  await guest.close();

  await page.goto(`/connect/vscode?code=${start.userCode}`);
  assert.equal((await page.getByTestId('device-code').textContent())?.trim(), start.userCode);
  await page.getByText('VS Code on the studio laptop').waitFor();
  assert.ok((await page.getByText(/cannot read your inbox, customers or connected apps/).count()) > 0, 'it says what the editor can not do');
  await snap('100-connect-vscode');
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByText('Approved', { exact: true }).waitFor();
  const got = await (await fetch(`${env.h.baseUrl}/api/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceCode: start.deviceCode }) })).json();
  assert.equal(got.status, 'approved');
  assert.match(got.token, /^ahp_/);
  assert.equal(got.workspace.id, wid);
  // the token sees the same chats the website shows, and nothing it should not
  const authed = (p: string) => fetch(`${env.h.baseUrl}/api${p}`, { headers: { authorization: `Bearer ${got.token}` } });
  const list = await (await authed(`/w/${wid}/engineer/sessions`)).json();
  assert.ok(list.sessions.some((s: any) => s.id === engineerChat), 'the editor sees the chat made on the website');
  assert.equal((await authed(`/w/${wid}/settings/ai`)).status, 403, 'the editor cannot reach settings');
  assert.equal((await authed(`/w/${wid}/inbox`)).status, 403, 'nor the inbox');
  // the same code cannot be used twice
  await page.goto(`/connect/vscode?code=${start.userCode}`);
  await page.getByText('This code does not work').waitFor();
  // listed under "VS Code" on the Engineer page, and disconnected from there
  // the extension file the page offers is really served (a missing file would otherwise come back as the website's own page)
  const vsix = await fetch(`${env.h.baseUrl}/downloads/agenthive-vscode.vsix`);
  assert.equal(vsix.status, 200);
  assert.doesNotMatch(vsix.headers.get('content-type') ?? '', /html/);
  const bytes = new Uint8Array(await vsix.arrayBuffer());
  assert.equal(String.fromCharCode(bytes[0]!, bytes[1]!), 'PK', 'it is a zip file');
  await page.goto(`${base}/engineer`);
  await page.getByRole('button', { name: 'VS Code' }).click();
  const row = page.locator('[data-testid=eng-tokens] li').filter({ hasText: 'VS Code on the studio laptop' });
  await row.waitFor();
  assert.ok((await page.getByText(/code --install-extension/).count()) > 0, 'how to install is shown');
  const vsixRes = await page.request.get(`${h.baseUrl}/downloads/agenthive-vscode.vsix`);
  assert.equal(vsixRes.status(), 200);
  const vsixBuf = await vsixRes.body();
  assert.equal(vsixBuf[0], 0x50);
  assert.equal(vsixBuf[1], 0x4b);
  await snap('101-engineer-editors');
  await row.getByRole('button', { name: /Disconnect/ }).click();
  await page.getByRole('dialog').filter({ hasText: 'It stops working at once' }).getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.getByText('No editor is connected yet.').waitFor();
  assert.equal((await authed(`/w/${wid}/engineer/sessions`)).status, 401, 'the token stops working at once');
});

await step('Connecting VS Code: declining connects nothing, and a wrong code says so', async () => {
  const start = await (await fetch(`${env.h.baseUrl}/api/device/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client: 'vscode', name: 'Unknown laptop' }) })).json();
  await page.goto(`/connect/vscode?code=${start.userCode}`);
  await page.getByRole('button', { name: 'Decline' }).click();
  await page.getByRole('heading', { name: 'Declined' }).waitFor();
  const got = await (await fetch(`${env.h.baseUrl}/api/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceCode: start.deviceCode }) })).json();
  assert.equal(got.status, 'denied');
  await page.goto('/connect/vscode?code=ZZZZ-9999');
  await page.getByText('This code does not work').waitFor();
  await page.getByRole('button', { name: 'Enter a different code' }).click();
  await page.getByLabel('Code from your editor').fill('abcd 2345');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForURL(/code=ABCD-2345/);
  h.llm.reset();
});

for (const theme of ['light', 'dark'] as const) {
  await step(`phone-sized screens (${theme}) have no sideways scrolling and nothing is cut off`, async () => {
    const phone = await env.browser.newContext({ baseURL: h.baseUrl, viewport: { width: 390, height: 844 }, colorScheme: theme, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const p = await phone.newPage();
    const errs: string[] = [];
    p.on('pageerror', (e) => errs.push(e.message));
    try {
      await p.goto('/login');
      await p.getByLabel('Email').fill('asha@acme.test');
      await p.getByLabel('Password').fill('a-very-good-password');
      await p.getByRole('button', { name: /Sign in|Log in/ }).click();
      await p.waitForURL(/\/w\//);
      const routes = ['', '/inbox', '/team', '/calls', '/approvals', '/knowledge', '/apps', '/assistant', '/automations', '/activity', '/notifications', '/people', '/bookings', '/knowledge?tab=gaps', '/knowledge?tab=lessons', '/settings/workspace', '/settings/features', '/settings/ai', '/settings/budget', '/settings/team', '/settings/platform', '/profile'];
      const wide: string[] = [];
      for (const r of routes) {
        await p.goto(`${base}${r}`);
        await p.waitForLoadState('networkidle');
        await p.waitForTimeout(250);
        const skipPhoneTour = p.getByRole('button', { name: 'Skip tour' }).first();
        if (await skipPhoneTour.isVisible().catch(() => false)) {
          await skipPhoneTour.click();
          await p.waitForTimeout(150);
        }
        const over = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (over > 1) wide.push(`${r || '/'} (+${over}px)`);
        await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-${(r || 'home').replace(/\W+/g, '-').replace(/^-/, '')}.png` });
      }
      // the two-step setup screen (QR code, key, code box) on a phone
      await p.goto(`${base}/profile`);
      await p.getByRole('button', { name: 'Turn on two-step sign-in' }).click();
      await p.getByLabel('Your password').fill('a-very-good-password');
      await p.getByRole('button', { name: 'Continue' }).click();
      await p.getByRole('img', { name: /QR code/ }).waitFor();
      await p.getByLabel('Code from your app').scrollIntoViewIfNeeded();
      const overT = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overT > 1) wide.push(`two-step setup (+${overT}px)`);
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-2fa-setup.png` });
      // the agency overview and the new-client form
      await p.goto('/agency');
      await p.getByRole('heading', { name: 'All your workspaces' }).waitFor();
      await p.waitForTimeout(250);
      const overG = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overG > 1) wide.push(`agency overview (+${overG}px)`);
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-agency.png` });
      await p.getByRole('button', { name: 'New client' }).click();
      await p.getByRole('dialog').getByLabel('Client name').waitFor();
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-agency-new.png` });
      const overN = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overN > 1) wide.push(`new client form (+${overN}px)`);
      await p.keyboard.press('Escape');
      // the canvas editor and an open conversation on a phone
      await p.goto(`${base}/automations`);
      await p.getByText('AI replies to customer messages').first().click();
      await p.locator('.react-flow__node').first().waitFor();
      await p.getByRole('button', { name: 'Add step' }).waitFor();
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-editor.png` });
      await p.goto(`${base}/inbox`);
      await p.getByRole('button').filter({ hasText: /Happy to help|refund/ }).first().click();
      await p.getByPlaceholder(/Reply yourself|Write a reply/).waitFor();
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-thread.png` });
      // an Assistant conversation (with its workflow card) and the connect guide on a phone
      const wid = base.split('/')[2];
      const convId = await p.evaluate(async (wid) => ((await (await fetch(`/api/w/${wid}/assistant/conversations`)).json()).conversations ?? []).find((c: any) => /Every morning/.test(c.title))?.id as string, wid);
      assert.ok(convId, 'an Assistant conversation exists to look at');
      await p.goto(`${base}/assistant/${convId}`);
      await p.getByText(/I set up a daily briefing/).waitFor();
      const overA = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overA > 1) wide.push(`assistant conversation (+${overA}px)`);
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-assistant-thread.png` });
      await p.goto(`${base}/apps`);
      await p.locator('li').filter({ hasText: 'Telegram' }).getByRole('button', { name: 'Connect' }).first().click();
      await p.getByRole('dialog').getByText('The quickest way to try an AI employee').waitFor();
      const overC = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overC > 1) wide.push(`connect guide (+${overC}px)`);
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-connect-guide.png` });
      await p.goto(`${base}/engineer/${engineerChat}`);
      await p.locator('[data-testid=eng-status][data-status=done]').waitFor();
      const overE = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overE > 1) wide.push(`AI Engineer chat (+${overE}px)`);
      await p.screenshot({ path: `${process.cwd()}/e2e/shots/m-${theme}-engineer.png` });
      await p.goto('/connect/vscode?code=ZZZZ-9999');
      await p.getByText('This code does not work').waitFor();
      const overV = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overV > 1) wide.push(`connect VS Code (+${overV}px)`);
      assert.deepEqual(wide, [], `pages wider than the screen: ${wide.join(', ')}`);
      assert.deepEqual(errs, [], `page errors: ${errs.join('; ')}`);
    } finally {
      await phone.close();
    }
  });
}

await step('privacy & consent gating: rejecting non-essential cookies blocks local preference storage and privacy pages use zero external fonts', async () => {
  const privCtx = await env.browser.newContext({ baseURL: h.baseUrl, viewport: { width: 1280, height: 800 } });
  const gp = await privCtx.newPage();
  const thirdPartyFontUrls: string[] = [];
  gp.on('request', (req) => {
    if (/fonts\.(googleapis|gstatic)\.com/i.test(req.url())) thirdPartyFontUrls.push(req.url());
  });
  try {
    await gp.goto('/signup');
    await gp.getByLabel('Your name').fill('Privacy Tester');
    await gp.getByLabel('Email').fill('e2e-privacy@acme.test');
    await gp.getByLabel('Password').fill('purple-mango-candle-88');
    await gp.getByLabel(/18\+ years old/i).check();
    await gp.getByRole('button', { name: 'Send verification code' }).click();
    const emailCode = String(h.world.to('brevo', '/smtp/email').find((r) => r.body?.to?.[0]?.email === 'e2e-privacy@acme.test')?.body?.textContent ?? '').match(/\b\d{6}\b/)?.[0];
    assert.ok(emailCode, 'verification code was sent by the test Brevo provider');
    await gp.getByLabel('Email verification code').fill(emailCode);
    await gp.getByRole('button', { name: 'Verify and create account' }).click();
    await gp.waitForURL(/welcome/);
    await gp.getByLabel('Business name').fill('Temp Delete Co');
    await gp.getByLabel(/What do you sell/).fill('Temporary workspace for account deletion test.');
    await gp.getByRole('button', { name: /create/i }).last().click();
    await gp.waitForURL(/\/w\/[^/]+$/);
    const tmpBase = new URL(gp.url()).pathname;

    // Close onboarding tour if shown
    const skip = gp.getByRole('button', { name: 'Skip tour' }).first();
    await skip.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    if (await skip.isVisible().catch(() => false)) {
      await skip.click();
      await skip.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
    }

    // Banner shows both Reject non-essential and Accept all equally
    await gp.getByTestId('consent-banner').waitFor();
    await gp.getByTestId('consent-accept').waitFor();
    await gp.getByTestId('consent-reject').click();
    await gp.getByTestId('consent-banner').waitFor({ state: 'hidden' });

    // Even toggling Dark theme & switching currency does NOT persist optional keys to localStorage while rejected
    await gp.goto(`${tmpBase}/profile`);
    await gp.getByRole('radio', { name: 'Dark' }).click().catch(async () => gp.getByText('Dark', { exact: true }).click());
    await gp.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    const storedAfterReject = await gp.evaluate(() => Object.keys(localStorage).filter((k) => /^(ah\.|agenthive\.|agenthive:)/.test(k)));
    assert.deepEqual(storedAfterReject, [], 'rejected consent must not store non-essential ah.* keys in localStorage');

    // Privacy Policy & Cookies Policy load cleanly with zero Google Fonts requests
    await gp.goto('/privacy');
    await gp.getByRole('heading', { name: 'Privacy Policy' }).waitFor();
    await gp.getByRole('heading', { name: /Retention Rules/ }).waitFor();
    await gp.goto('/cookies');
    await gp.getByRole('heading', { name: 'Cookies & Local Storage Policy' }).waitFor();
    assert.deepEqual(thirdPartyFontUrls, [], 'fonts must be strictly self-hosted');

    // BONUS 5: Download my data & Delete my account from the Profile page
    await gp.goto(`${tmpBase}/profile`);
    const [exportDl] = await Promise.all([
      gp.waitForEvent('download'),
      gp.getByTestId('account-download-data').click(),
    ]);
    assert.match(exportDl.suggestedFilename(), /^agenthive-personal-data-.*\.json$/);

    await gp.getByTestId('account-delete-open').click();
    const dlg = gp.getByRole('dialog');
    await dlg.getByLabel('Type your email to confirm').fill('e2e-privacy@acme.test');
    await dlg.getByLabel('Current password').fill('purple-mango-candle-88');
    const [delDl] = await Promise.all([
      gp.waitForEvent('download'),
      dlg.getByTestId('account-delete-confirm').click(),
    ]);
    assert.match(delDl.suggestedFilename(), /^agenthive-deletion-receipt-.*\.json$/);
    await gp.waitForURL(/\/login\?deleted=1/);
    await gp.getByText('Your account and personal data have been permanently deleted.').waitFor();

    // Deleted user credentials no longer sign in
    const retryStatus = await gp.evaluate(async () => {
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'e2e-privacy@acme.test', password: 'purple-mango-candle-88' }),
      });
      return r.status;
    });
    assert.equal(retryStatus, 401);
  } catch (err) {
    throw new Error(`at url=${gp.url()}: ${(err as Error).message}`);
  } finally {
    await privCtx.close();
  }
});

/* ------------------------------ AI credits: paying by Razorpay ------------------------------ */
// Razorpay's checkout window lives on their site, which the test cannot reach, so a stand-in takes its place: it records
// what the app asked for and lets the test play the person (pay, fail, close the window). The server talks to a fake Razorpay API.
const razorpay = { orders: 0, amounts: new Map<string, number>(), captured: true };
h.world.on(
  (r) => r.service === 'razorpay' && r.method === 'POST' && r.path === '/v1/orders',
  (r, out) => {
    const id = `order_e2e_${++razorpay.orders}`;
    razorpay.amounts.set(id, r.body.amount);
    out.json(200, { id, amount: r.body.amount, currency: r.body.currency });
  },
);
h.world.on(
  (r) => r.service === 'razorpay' && r.method === 'GET' && r.path.startsWith('/v1/payments/'),
  (r, out) => {
    const id = r.path.split('/').pop()!;
    const order = id.replace('pay_', 'order_');
    out.json(200, { id, order_id: order, amount: razorpay.amounts.get(order), currency: 'INR', status: razorpay.captured ? 'captured' : 'authorized', captured: razorpay.captured });
  },
);
const CHECKOUT_STAND_IN = `
window.__rzp = { options: null, handlers: {}, opened: 0 };
window.Razorpay = function (options) {
  window.__rzp.options = options;
  this.on = function (event, fn) { window.__rzp.handlers[event] = fn; };
  this.open = function () { window.__rzp.opened += 1; };
};`;
const CHECKOUT_URL = 'https://checkout.razorpay.com/**';
const rzpSignature = (order: string, payment: string) => crypto.createHmac('sha256', RZP_KEY_SECRET).update(`${order}|${payment}`).digest('hex');
const walletPaise = () => h.svc.credits.balancePaise(base.split('/')[2]!);
/** Waits for the stand-in window to be opened the n-th time, and returns what the app asked it for. */
const checkoutOpened = async (n: number) => {
  await env.page.waitForFunction((count) => (window as any).__rzp?.opened >= count, n);
  return env.page.evaluate(() => ({ order: (window as any).__rzp.options.order_id as string, amount: (window as any).__rzp.options.amount as number }));
};
/** The person pays: Razorpay calls the app back with the order, the payment and a signature. */
const payInWindow = (order: string, signature?: string) =>
  env.page.evaluate(([o, p, s]) => (window as any).__rzp.options.handler({ razorpay_order_id: o, razorpay_payment_id: p, razorpay_signature: s }), [order, order.replace('order_', 'pay_'), signature ?? rzpSignature(order, order.replace('order_', 'pay_'))] as const);

await step('AI credits: the amount is chosen from quick amounts or typed, wrong amounts are explained, and the summary shows what is paid', async () => {
  const { page } = env;
  await page.goto(`${base}/profile`);
  await page.getByTestId('credits-wallet-button').click();
  const dlg = page.getByRole('dialog', { name: 'AI credits' });
  await dlg.waitFor();
  await dlg.getByText('Available balance').waitFor();
  assert.equal(await dlg.getByTestId('credits-balance').innerText(), '₹0.00');
  await dlg.getByText('Test mode: no real money moves').waitFor();
  assert.equal(await dlg.getByTestId('credits-amount').inputValue(), '500', 'starts on a sensible amount');
  assert.equal(await dlg.getByTestId('credits-pay').innerText(), 'Pay ₹500.00');

  await dlg.getByRole('button', { name: '₹1,000', exact: true }).click();
  assert.equal(await dlg.getByTestId('credits-amount').inputValue(), '1000');
  assert.equal(await dlg.getByRole('button', { name: '₹1,000', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await dlg.getByRole('button', { name: '₹500', exact: true }).getAttribute('aria-pressed'), 'false');
  assert.equal(await dlg.getByTestId('credits-pay').innerText(), 'Pay ₹1,000.00');
  await dlg.getByText('$11.11').waitFor(); // ₹1,000 at ₹90 per US dollar
  await shot(page, '98-credits-choose');

  const amount = dlg.getByTestId('credits-amount');
  await amount.fill('50');
  await dlg.getByText('The smallest top-up is ₹100.').waitFor();
  assert.equal(await dlg.getByTestId('credits-pay').isDisabled(), true);
  await amount.fill('9999999');
  await dlg.getByText('The largest top-up is ₹1,00,000.').waitFor();
  await amount.fill('12.345');
  await dlg.getByText('Enter an amount in rupees, like 500.').waitFor();
  await amount.fill('');
  assert.equal(await dlg.getByTestId('credits-pay').isDisabled(), true);
  await amount.fill('1,250.50');
  assert.equal(await dlg.getByTestId('credits-pay').innerText(), 'Pay ₹1,250.50');
  assert.equal(razorpay.orders, 0, 'nothing is ordered until Pay is pressed');
  await page.keyboard.press('Escape');
  await dlg.waitFor({ state: 'detached' });
});

await step('AI credits: closing the checkout window or a declined card brings the person back, says what happened, and charges nothing', async () => {
  const { page } = env;
  await page.route(CHECKOUT_URL, (route) => route.fulfill({ contentType: 'application/javascript', body: CHECKOUT_STAND_IN }));
  try {
    await page.getByTestId('credits-wallet-button').click();
    const dlg = page.getByRole('dialog', { name: 'AI credits' });
    await dlg.getByTestId('credits-amount').fill('500');
    await dlg.getByTestId('credits-pay').click();
    await dlg.getByText('Complete your payment').waitFor();
    const first = await checkoutOpened(1);
    assert.equal(first.amount, 50_000, 'Razorpay is asked for 500 rupees, in paise');
    const asked = await page.evaluate(() => ({ currency: (window as any).__rzp.options.currency, key: (window as any).__rzp.options.key, prefill: (window as any).__rzp.options.prefill }));
    assert.equal(asked.currency, 'INR');
    assert.match(asked.key, /^rzp_test_/);
    assert.equal(asked.prefill.email, 'asha@acme.test', 'the email is filled in for the person');

    // While the window is open, Escape and the close button do nothing (not even a flicker).
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    assert.equal(await dlg.isVisible(), true);
    assert.equal(await dlg.getByRole('button', { name: 'Close' }).isDisabled(), true);
    await shot(page, '99-credits-waiting');

    // Closing Razorpay's window without paying.
    await page.evaluate(() => (window as any).__rzp.options.modal.ondismiss());
    await dlg.getByText('Checkout closed').waitFor();
    await dlg.getByText('You have not been charged.').waitFor();
    assert.equal(await dlg.getByTestId('credits-balance').innerText(), '₹0.00');

    // A declined card: Razorpay reports the try, the person gives up and closes the window.
    await dlg.getByTestId('credits-pay').click();
    await checkoutOpened(2);
    await page.evaluate(() => {
      (window as any).__rzp.handlers['payment.failed']({ error: { description: 'Your card was declined by the bank.' } });
      (window as any).__rzp.options.modal.ondismiss();
    });
    await dlg.getByText('The payment did not go through').waitFor();
    await dlg.getByText(/Your card was declined by the bank\. Nothing was added to your credits/).waitFor();
    assert.equal(await dlg.getByTestId('credits-balance').innerText(), '₹0.00');
    assert.equal(walletPaise(), 0, 'the server added nothing either');
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
  } finally {
    await page.unroute(CHECKOUT_URL);
  }
});

await step('AI credits: a payment with a wrong signature adds nothing, and a paid top-up is checked by the server, shown as a receipt and listed', async () => {
  const { page } = env;
  await page.route(CHECKOUT_URL, (route) => route.fulfill({ contentType: 'application/javascript', body: CHECKOUT_STAND_IN }));
  try {
    await page.getByTestId('credits-wallet-button').click();
    const dlg = page.getByRole('dialog', { name: 'AI credits' });
    await dlg.getByRole('button', { name: '₹1,000', exact: true }).click();
    await dlg.getByTestId('credits-pay').click();
    const bad = await checkoutOpened(3);
    await payInWindow(bad.order, '0'.repeat(64));
    await dlg.getByText('This payment could not be verified').waitFor();
    await dlg.getByText(/signature could not be verified/i).waitFor();
    assert.equal(await dlg.getByRole('button', { name: 'Check again' }).count(), 0, 'asking again cannot help a bad signature, so it is not offered');
    await dlg.getByText(bad.order.replace('order_', 'pay_'), { exact: true }).waitFor();
    assert.equal(walletPaise(), 0, 'a bad signature adds nothing');
    await shot(page, '100-credits-unconfirmed');
    await dlg.getByRole('button', { name: 'Back to top-up' }).click();
    await dlg.getByRole('heading', { name: 'Add credits' }).waitFor();

    // The real thing: the right signature, a payment Razorpay says is captured.
    await dlg.getByTestId('credits-pay').click();
    const good = await checkoutOpened(4);
    assert.equal(good.amount, 100_000);
    await payInWindow(good.order);
    await dlg.getByText('₹1,000.00 added').waitFor();
    await dlg.getByText('₹1,000.00', { exact: true }).first().waitFor();
    await dlg.getByText(good.order.replace('order_', 'pay_'), { exact: true }).waitFor();
    assert.equal(walletPaise(), 100_000);
    await shot(page, '101-credits-success');
    await dlg.getByRole('button', { name: 'Done' }).click();
    await dlg.waitFor({ state: 'detached' });
    assert.equal(await page.getByTestId('credits-wallet-button').getAttribute('aria-label'), 'AI credits: ₹1,000.00', 'the balance in the top bar is up to date');

    await page.getByTestId('credits-wallet-button').click();
    await dlg.getByRole('heading', { name: 'Add credits' }).waitFor();
    await dlg.getByText('Razorpay wallet top-up').waitFor();
    await dlg.getByText('+₹1,000.00').waitFor();
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
  } finally {
    await page.unroute(CHECKOUT_URL);
  }
});

await step('AI credits: a payment Razorpay has not confirmed yet is kept, survives closing the window, and is completed by "Check again"', async () => {
  const { page } = env;
  await page.route(CHECKOUT_URL, (route) => route.fulfill({ contentType: 'application/javascript', body: CHECKOUT_STAND_IN }));
  razorpay.captured = false;
  try {
    await page.getByTestId('credits-wallet-button').click();
    const dlg = page.getByRole('dialog', { name: 'AI credits' });
    await dlg.getByRole('button', { name: '₹500', exact: true }).click();
    await dlg.getByTestId('credits-pay').click();
    const { order } = await checkoutOpened(5);
    await payInWindow(order);
    await dlg.getByText('We have not confirmed your payment yet').waitFor();
    await dlg.getByText(/not confirmed this payment as captured/i).waitFor();
    assert.equal(walletPaise(), 100_000, 'still only the first top-up');

    await dlg.getByRole('button', { name: 'Close' }).click();
    await dlg.waitFor({ state: 'detached' });
    await page.getByTestId('credits-wallet-button').click();
    await dlg.getByText('We have not confirmed your payment yet').waitFor(); // still there

    razorpay.captured = true; // Razorpay has now captured it
    await dlg.getByRole('button', { name: 'Check again' }).click();
    await dlg.getByText('₹500.00 added').waitFor();
    assert.equal(walletPaise(), 150_000);
    await dlg.getByRole('button', { name: 'Done' }).click();
    await dlg.waitFor({ state: 'detached' });
    assert.equal(await page.getByTestId('credits-wallet-button').getAttribute('aria-label'), 'AI credits: ₹1,500.00');
    assert.equal(h.svc.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM credit_transactions WHERE type = 'topup'")!.n, 2, 'two top-ups, each counted once');
  } finally {
    razorpay.captured = true;
    await page.unroute(CHECKOUT_URL);
  }
});

await step('AI credits: the screen fits a phone', async () => {
  const { page } = env;
  await page.setViewportSize({ width: 390, height: 780 });
  try {
    await page.getByTestId('credits-wallet-button').click();
    const dlg = page.getByRole('dialog', { name: 'AI credits' });
    await dlg.getByRole('heading', { name: 'Add credits' }).waitFor();
    const box = (await dlg.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= 390, `the dialog stays inside the screen (${box.x}..${box.x + box.width})`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scrolling');
    assert.equal(await dlg.getByTestId('credits-pay').isVisible(), true, 'the Pay button stays in view');
    await shot(page, '102-credits-phone');
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
  } finally {
    await page.setViewportSize({ width: 1360, height: 860 });
  }
});

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
console.log('browser problems:', env.problems);
await env.close();
process.exit(results.every((r) => r.ok) ? 0 : 1);
