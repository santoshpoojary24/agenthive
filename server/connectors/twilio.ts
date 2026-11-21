import { AppError } from '../lib/errors.ts';
import { api, UpstreamError } from '../lib/http.ts';
import { isE164 } from '../voice/phone.ts';
import type { ActionContext, CheckStep, ConnectorDef, ConnectorEnv } from './types.ts';

const basic = (sid: string, token: string) => `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;

interface TwilioNumber {
  sid: string;
  phone_number: string;
  voice_url?: string | null;
}

const base = (env: Pick<ConnectorEnv, 'endpoints'>, sid: string) => `${env.endpoints.twilioApi}/2010-04-01/Accounts/${sid}`;

async function findNumber(env: Pick<ConnectorEnv, 'fetch' | 'endpoints'>, sid: string, token: string, number: string): Promise<TwilioNumber | undefined> {
  const r = await api<{ incoming_phone_numbers?: TwilioNumber[] }>(env.fetch, `${base(env, sid)}/IncomingPhoneNumbers.json`, {
    query: { PhoneNumber: number },
    headers: { authorization: basic(sid, token) },
  });
  return r.incoming_phone_numbers?.[0];
}

export const voiceUrl = (publicUrl: string, connectionId: string) => `${publicUrl.replace(/\/+$/, '')}/voice/in/${connectionId}`;
export const statusUrl = (publicUrl: string, connectionId: string) => `${publicUrl.replace(/\/+$/, '')}/voice/status/${connectionId}`;

export const twilio: ConnectorDef = {
  key: 'twilio',
  name: 'Phone calls (Twilio)',
  category: 'Voice',
  description: 'Give an AI employee a real phone number: they answer calls, talk with customers and take messages. Can also call people back.',
  color: '#F22F46',
  icon: 'Phone',
  actions: [],
  triggers: [],

  token: {
    helpUrl: 'https://www.twilio.com/docs/usage/api',
    notes: [
      {
        tone: 'info',
        title: 'What you need',
        body: 'A Twilio account with a voice-capable phone number, and AgentHive reachable on a public https address (Twilio has to reach it). Twilio charges per minute and for the number; the AI voice is billed by Google on your Gemini key.',
      },
      {
        tone: 'signal',
        title: 'Calls on WhatsApp or Instagram',
        body: 'Use “WhatsApp / other voice line” for WhatsApp calls. Instagram does not offer a calling API to any app, so an AI cannot answer Instagram calls.',
      },
    ],
    instructions: [
      'Sign in to **console.twilio.com**. On the home page copy the **Account SID** (starts with AC) and the **Auth Token** (press the eye icon to show it).',
      'Under **Phone Numbers → Manage → Buy a number**, get a number with **Voice** capability (or use one you already have). Trial accounts can only call numbers you have verified.',
      'Paste the three values below. The number must be written with the country code, like **+14155550123**.',
      'AgentHive points the number’s voice webhook to itself automatically. Then open **Team**, pick an AI employee, open **Voice** and choose this line.',
    ],
    troubleshooting: [
      { problem: '“That number is not in this Twilio account”', fix: 'Copy the number exactly as Twilio shows it, with the + and country code. Numbers on a different Twilio account or subaccount are not found.' },
      { problem: 'Calling the number plays Twilio’s demo message or nothing happens', fix: 'Press Test the connection. It tells you if the number still points to the old webhook, if AgentHive’s address is not public https, or if no AI employee answers the line.' },
      { problem: 'I run AgentHive on my own computer', fix: 'Twilio cannot reach localhost. Start a tunnel (for example `cloudflared tunnel --url http://localhost:3000`), set APP_URL to the https address it prints, restart AgentHive and connect the line again.' },
    ],
    fields: [
      { key: 'accountSid', label: 'Account SID', placeholder: 'AC…' },
      { key: 'authToken', label: 'Auth Token', secret: true },
      { key: 'phoneNumber', label: 'Twilio phone number', placeholder: '+14155550123' },
    ],
    verify: async (env, input) => {
      const sid = (input.accountSid || '').trim();
      const token = (input.authToken || '').trim();
      const number = (input.phoneNumber || '').trim().replace(/[\s()-]/g, '');
      if (!/^AC[0-9a-fA-F]{32}$/.test(sid)) throw new AppError(400, 'bad_request', 'The Account SID starts with AC and is 34 characters long. Copy it from the Twilio console home page.');
      if (!token) throw new AppError(400, 'bad_request', 'Please paste the Auth Token.');
      if (!isE164(number)) throw new AppError(400, 'bad_request', 'Write the phone number with the country code, like +14155550123.');
      let friendly = 'Twilio';
      try {
        const acct = await api<{ friendly_name?: string; status?: string }>(env.fetch, `${base(env, sid)}.json`, { headers: { authorization: basic(sid, token) } });
        if (acct.status && acct.status !== 'active') throw new AppError(400, 'bad_request', `That Twilio account is ${acct.status}. Reactivate it in the Twilio console first.`);
        friendly = acct.friendly_name || friendly;
      } catch (e) {
        if (e instanceof UpstreamError && e.isAuth) throw new AppError(400, 'invalid_credentials', 'Twilio rejected the Account SID or Auth Token. Copy both again from the console home page.');
        throw e;
      }
      const num = await findNumber(env, sid, token, number);
      if (!num) throw new AppError(400, 'bad_request', `${number} is not a phone number in this Twilio account. Buy or add it in Twilio first, and copy it with the + and country code.`);
      return {
        credentials: { accessToken: token, extra: { accountSid: sid, phoneNumber: number, phoneSid: num.sid } },
        account: { id: sid, name: number, meta: { phoneNumber: number, callChannel: 'phone', friendlyName: friendly } },
      };
    },
  },

  onConnect: async (ctx: ActionContext) => {
    const { accountSid, phoneSid, phoneNumber } = ctx.credentials.extra ?? {};
    const pub = ctx.publicUrl;
    const https = pub && /^https:\/\//.test(pub) && !/localhost|127\.0\.0\.1|\.local\b/.test(pub);
    if (!https) {
      return { notice: `Connected. Twilio can only call a public https address, so the number’s voice webhook was not set. Open Team → an AI employee → Voice to copy the webhook address and paste it into Twilio (Phone Numbers → ${phoneNumber} → Voice → “A call comes in”).` };
    }
    await api(ctx.fetch, `${base(ctx, accountSid!)}/IncomingPhoneNumbers/${phoneSid}.json`, {
      method: 'POST',
      headers: { authorization: basic(accountSid!, ctx.credentials.accessToken) },
      form: { VoiceUrl: voiceUrl(pub!, ctx.connection.id), VoiceMethod: 'POST', StatusCallback: statusUrl(pub!, ctx.connection.id), StatusCallbackMethod: 'POST' },
    });
    return { meta: { voiceWebhookSet: true }, notice: `Calls to ${phoneNumber} now reach AgentHive. Next: open Team → an AI employee → Voice, turn on “Answer calls” and choose this line.` };
  },

  diagnose: async (ctx: ActionContext): Promise<CheckStep[]> => {
    const steps: CheckStep[] = [];
    const { accountSid, phoneNumber } = ctx.credentials.extra ?? {};
    const token = ctx.credentials.accessToken;
    try {
      const acct = await api<{ status?: string }>(ctx.fetch, `${base(ctx, accountSid!)}.json`, { headers: { authorization: basic(accountSid!, token) } });
      steps.push(
        acct.status && acct.status !== 'active'
          ? { key: 'account', title: 'Twilio account', status: 'fail', detail: `The Twilio account is ${acct.status}.`, fix: 'Reactivate the account in the Twilio console.' }
          : { key: 'account', title: 'Twilio account', status: 'ok', detail: 'Twilio accepts the saved Account SID and Auth Token.' },
      );
    } catch (e) {
      steps.push({ key: 'account', title: 'Twilio account', status: 'fail', detail: e instanceof Error ? e.message : 'Twilio could not be reached.', fix: 'Reconnect with the current Auth Token (Twilio rotates it if you change it in the console).' });
      return steps;
    }
    try {
      const num = await findNumber(ctx, accountSid!, token, phoneNumber!);
      if (!num) steps.push({ key: 'number', title: 'Phone number', status: 'fail', detail: `${phoneNumber} is no longer in this Twilio account.`, fix: 'Add the number in Twilio again, or connect a different number.' });
      else {
        const want = ctx.publicUrl ? voiceUrl(ctx.publicUrl, ctx.connection.id) : null;
        steps.push({ key: 'number', title: 'Phone number', status: 'ok', detail: `${phoneNumber} is in your Twilio account.` });
        steps.push(
          want && num.voice_url === want
            ? { key: 'webhook', title: 'Voice webhook', status: 'ok', detail: 'Twilio sends calls on this number to AgentHive.' }
            : {
                key: 'webhook',
                title: 'Voice webhook',
                status: 'fail',
                detail: num.voice_url ? `The number sends calls to ${num.voice_url}, not to AgentHive.` : 'The number has no voice webhook.',
                fix: want ? `In Twilio, open Phone Numbers → ${phoneNumber} → Voice configuration and set “A call comes in” to Webhook, POST, ${want} (or reconnect the line to set it automatically).` : 'Set APP_URL to your public https address and reconnect the line.',
              },
        );
      }
    } catch (e) {
      steps.push({ key: 'number', title: 'Phone number', status: 'warn', detail: e instanceof Error ? e.message : 'The number could not be checked.' });
    }
    return steps;
  },
};
