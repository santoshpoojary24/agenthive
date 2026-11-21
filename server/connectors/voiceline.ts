import { AppError } from '../lib/errors.ts';
import { randomToken } from '../lib/crypto.ts';
import type { ConnectorDef } from './types.ts';

/**
 * A call line that does not need an API from us: the provider sends calls to a webhook address (TwiML / TeXML style) and then
 * streams the call's audio to a WebSocket. Used for WhatsApp calls (through a provider such as Telnyx) and for any other provider
 * that works this way.
 */
export const voiceline: ConnectorDef = {
  key: 'voiceline',
  name: 'WhatsApp / other voice line',
  category: 'Voice',
  description: 'Answer WhatsApp calls (through Telnyx), calls from any provider that streams call audio, or calls that arrive at your own free SIP gateway. AgentHive gives you a webhook address to paste into the provider or the gateway.',
  color: '#25D366',
  icon: 'PhoneIncoming',
  actions: [],
  triggers: [],

  token: {
    helpUrl: 'https://developers.telnyx.com/docs/messaging/whatsapp/business-calling',
    notes: [
      {
        tone: 'info',
        title: 'How WhatsApp calls reach an AI',
        body: 'WhatsApp calls run over Meta’s own network, not the phone network, and Meta does not hand them to normal apps. A voice provider that supports WhatsApp Business Calling (Telnyx does) receives the call and forwards it to AgentHive through a webhook plus an audio stream. You need a WhatsApp Business number with calling turned on at that provider.',
      },
      {
        tone: 'signal',
        title: 'Not verified against a live WhatsApp call',
        body: 'This line speaks the same audio protocol as Twilio and Telnyx streaming and is tested against a simulation of it. Treat your first real WhatsApp call as a test and use Test the connection after you paste the address.',
      },
      {
        tone: 'info',
        title: 'No phone company at all: the free SIP gateway',
        body: 'Choose the format “sip” to use AgentHive’s own open-source SIP gateway (voice-gateway/, see docs/VOICE_SELF_HOSTED.md). Any SIP phone app, FreeSWITCH or Asterisk can then call your AI employee, and no provider bills you. A real phone number, or minutes to ordinary phones, still comes from a carrier and is never free.',
      },
      {
        tone: 'signal',
        title: 'Instagram calls',
        body: 'Instagram does not have a calling API for businesses or apps. No AI can answer an Instagram voice call today. Your AI team can still answer Instagram messages.',
      },
    ],
    instructions: [
      'Pick a name for this line, such as “WhatsApp calls”. Choose **whatsapp** or **phone** for the kind of calls it carries and **telnyx**, **twilio** or **sip** for the format (Telnyx for WhatsApp calls through Telnyx; **sip** for AgentHive’s own free SIP gateway).',
      'Press Connect. Then open **Team → an AI employee → Voice** and choose this line; the webhook address to paste into your provider is shown there with a Copy button.',
      'In Telnyx: create a **TeXML application**, paste the address into “Voice URL” (POST), and attach your WhatsApp calling number to that application. Follow Telnyx’s “WhatsApp Business Calling” guide for enabling calling on the number.',
      'Using **sip** instead? Skip Telnyx. The Voice tab shows the commands that start the free gateway on your own server; then call it from any SIP phone app. The full guide is docs/VOICE_SELF_HOSTED.md.',
      'Call the number from WhatsApp on your phone. The call appears in **Calls** with a transcript.',
    ],
    troubleshooting: [
      { problem: 'The call rings but nobody answers', fix: 'Check that “Answer calls” is on for the AI employee and that this line is chosen in their Voice tab. Press Test the connection.' },
      { problem: 'The webhook address does not work from my provider', fix: 'It must be a public https address. If you run AgentHive on your own computer, start a tunnel and set APP_URL (see the Twilio line’s troubleshooting).' },
      { problem: 'The SIP gateway says “rejected” or “line not answered”', fix: 'Check the gateway’s LINE_URL is exactly the address shown in the AI employee’s Voice tab, that “Answer calls” is on, and that the line’s format is sip.' },
      { problem: 'I need to change the secret in the address', fix: 'Disconnect the line and connect it again; a new address is created.' },
    ],
    fields: [
      { key: 'lineName', label: 'Line name', placeholder: 'WhatsApp calls' },
      { key: 'callChannel', label: 'Kind of calls', placeholder: 'whatsapp', help: 'whatsapp or phone' },
      { key: 'style', label: 'Provider format', placeholder: 'telnyx', help: 'telnyx, twilio or sip' },
    ],
    verify: async (_env, input) => {
      const name = (input.lineName || '').trim();
      const channel = (input.callChannel || 'whatsapp').trim().toLowerCase();
      const style = (input.style || 'telnyx').trim().toLowerCase();
      if (!name) throw new AppError(400, 'bad_request', 'Give the line a name, such as “WhatsApp calls”.');
      if (channel !== 'whatsapp' && channel !== 'phone') throw new AppError(400, 'bad_request', 'Kind of calls must be “whatsapp” or “phone”.');
      if (style !== 'telnyx' && style !== 'twilio' && style !== 'sip') throw new AppError(400, 'bad_request', 'Provider format must be “telnyx”, “twilio” or “sip”.');
      return {
        credentials: { accessToken: randomToken(24), extra: { style } },
        account: { id: `line_${randomToken(6)}`, name, meta: { callChannel: channel, style } },
      };
    },
  },

  diagnose: async () => [{ key: 'line', title: 'Voice line', status: 'ok', detail: 'The line exists. AgentHive cannot see your provider’s settings, so use the checks below and place a test call.' }],
};
