import { bluesky } from './bluesky.ts';
import { discord } from './discord.ts';
import { calendar, drive, sheets } from './google-workspace.ts';
import { github } from './github.ts';
import { gmail } from './gmail.ts';
import { instagram } from './instagram.ts';
import { notion } from './notion.ts';
import { razorpay } from './razorpay.ts';
import { shopify } from './shopify.ts';
import { slack } from './slack.ts';
import { telegram } from './telegram.ts';
import { twilio } from './twilio.ts';
import { voiceline } from './voiceline.ts';
import { x } from './x.ts';
import { youtube } from './youtube.ts';
import type { ConnectorDef } from './types.ts';
import { whatsapp } from './whatsapp.ts';
import { googleOAuth } from './google.ts';

export const CONNECTORS: ConnectorDef[] = [instagram, whatsapp, telegram, twilio, voiceline, gmail, sheets, drive, calendar, slack, github, notion, shopify, razorpay, youtube, x, discord, bluesky];

const byKey = new Map(CONNECTORS.map((c) => [c.key, c]));
export const getConnector = (key: string): ConnectorDef | undefined => byKey.get(key);

/** Google sign-in uses the same OAuth app with identity scopes only. */
export const GOOGLE_LOGIN = googleOAuth([]);

export const OAUTH_FAMILIES: Record<string, { label: string; consoleUrl: string; steps: string[] }> = {
  google: {
    label: 'Google',
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    steps: [
      'Create a project in Google Cloud Console and enable the Gmail, Sheets, Drive and Calendar APIs.',
      'APIs & Services → OAuth consent screen: set it up (External, add yourself as a test user).',
      'Credentials → Create credentials → OAuth client ID → Web application.',
      'Add the redirect URI shown below, then paste the Client ID and Client secret here.',
    ],
  },
  meta: {
    label: 'Meta (Instagram)',
    consoleUrl: 'https://developers.facebook.com/apps/',
    steps: [
      'Create a Meta app (type Business) and add the “Instagram” product → “API setup with Instagram login”.',
      'Under Business login settings add the redirect URI shown below.',
      'Under Webhooks, set the callback URL and verify token shown below and subscribe to messages and comments.',
      'Paste the Instagram app ID and Instagram app secret here.',
    ],
  },
  slack: {
    label: 'Slack',
    consoleUrl: 'https://api.slack.com/apps',
    steps: ['Create a Slack app → OAuth & Permissions.', 'Add the redirect URL shown below and the bot scopes chat:write, channels:read, channels:history, users:read.', 'Paste the Client ID and Client Secret here.'],
  },
  github: {
    label: 'GitHub',
    consoleUrl: 'https://github.com/settings/developers',
    steps: ['GitHub → Settings → Developer settings → OAuth Apps → New OAuth App.', 'Set the Authorization callback URL to the redirect URI shown below.', 'Paste the Client ID and a generated Client secret here.'],
  },
  x: {
    label: 'X (Twitter)',
    consoleUrl: 'https://developer.x.com/en/portal/dashboard',
    steps: [
      'Create a project and an app in the X developer portal (you will need to add credits: X charges a small fee for each post).',
      'In the app’s “User authentication settings” choose OAuth 2.0, type “Web App” (confidential client) and permission “Read and write”.',
      'Add the redirect URI shown below as the Callback URI, then copy the Client ID and Client Secret here.',
    ],
  },
  notion: {
    label: 'Notion',
    consoleUrl: 'https://www.notion.so/profile/integrations',
    steps: ['Create a public Notion integration.', 'Add the redirect URI shown below.', 'Paste the OAuth client ID and client secret here.'],
  },
};
