import { newId } from '../../lib/crypto.ts';
import { badRequest } from '../../lib/errors.ts';
import type { Graph, GraphEdge, GraphNode } from './nodes.ts';
import { buildGallery, GALLERY, GALLERY_KEYS } from './templates-gallery.ts';

export interface TemplateParams {
  connectionId?: string;
  agentId?: string;
  requireApproval?: boolean;
  /** Extra connection (for templates that act on a second app) */
  targetConnectionId?: string;
  /** Apps chosen for the gallery templates, by app key: { youtube: "<connection id>", x: "…" } */
  connections?: Record<string, string>;
  /** Answers to the questions a template asks (channel topic, repository, …) */
  inputs?: Record<string, string>;
}

export type NeedKey = 'channel' | 'gmail' | 'instagram' | 'agent' | 'youtube' | 'x' | 'discord' | 'bluesky' | 'github' | 'slack';

export interface TemplateInput {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'select';
  required?: boolean;
  placeholder?: string;
  help?: string;
  default?: string;
  options?: { value: string; label: string }[];
}

export interface TemplateInfo {
  key: string;
  title: string;
  description: string;
  icon: string;
  /** What the person must choose to use it */
  needs: NeedKey[];
  /** Apps it can also use when they are connected (for example places to announce a new video) */
  optional?: NeedKey[];
  /** At least one of these apps must be chosen (for example "post somewhere") */
  requireOneOf?: NeedKey[];
  /** Questions the person answers when creating it */
  inputs?: TemplateInput[];
  /** Which gallery themes it appears under */
  themes: string[];
  badge?: 'new' | 'trending';
  /** Offer an approval toggle in the UI */
  approvalOption?: boolean;
  /** The toggle starts on (anything that publishes in public) */
  approvalDefault?: boolean;
  /** When it runs, in words */
  schedule?: string;
  /** What it does, step by step, in words */
  steps?: string[];
  /** An honest caveat: costs, limits, what is untested */
  note?: string;
}

export const TEMPLATES: TemplateInfo[] = [
  {
    key: 'channel_auto_reply',
    title: 'AI replies to customer messages',
    description: 'When a customer messages you on Instagram, WhatsApp or Telegram, an AI employee reads the conversation, checks your knowledge base and replies. Anything tricky is handed to your team.',
    icon: 'MessagesSquare',
    themes: ['customers', 'trending'],
    badge: 'trending',
    needs: ['channel', 'agent'],
    approvalOption: true,
  },
  {
    key: 'instagram_comment_reply',
    title: 'Reply to Instagram comments',
    description: 'A friendly public reply to every new comment on your posts, written by an AI employee.',
    icon: 'MessageCircle',
    themes: ['customers'],
    needs: ['instagram', 'agent'],
    approvalOption: true,
  },
  {
    key: 'gmail_triage',
    title: 'Triage new emails',
    description: 'For every new email, an AI employee summarises it, says what to do next and notifies your team.',
    icon: 'Mail',
    themes: ['customers'],
    needs: ['gmail', 'agent'],
  },
  {
    key: 'daily_briefing',
    title: 'Daily briefing',
    description: 'Every morning an AI employee prepares a short status briefing from the apps they can access and posts it to your notifications.',
    icon: 'Sunrise',
    themes: ['trending'],
    schedule: 'Every day at 09:00',
    needs: ['agent'],
  },
  {
    key: 'webhook_to_agent',
    title: 'Webhook → AI employee',
    description: 'Give any website or tool a URL to call. An AI employee handles whatever it sends (new order, form submission, support ticket).',
    icon: 'Webhook',
    themes: ['ai_engineers'],
    needs: ['agent'],
  },
  ...GALLERY,
];

export class Builder {
  nodes: GraphNode[] = [];
  edges: GraphEdge[] = [];
  private y = 0;

  add(type: string, name: string, config: Record<string, any>, opts: { x?: number; y?: number; id?: string } = {}): string {
    const id = opts.id ?? newId('n', 6);
    this.nodes.push({ id, type, name, config, position: { x: opts.x ?? 80, y: opts.y ?? this.y } });
    this.y += 150;
    return id;
  }
  link(source: string, target: string, sourceHandle?: string) {
    this.edges.push({ id: newId('e', 6), source, target, ...(sourceHandle ? { sourceHandle } : {}) });
  }
  graph(): Graph {
    return { nodes: this.nodes, edges: this.edges };
  }
}

function need(v: string | undefined, label: string): string {
  if (!v) throw badRequest(`Choose ${label} to use this template.`);
  return v;
}

export function buildTemplate(key: string, p: TemplateParams): { name: string; description: string; graph: Graph } {
  const info = TEMPLATES.find((t) => t.key === key);
  if (!info) throw badRequest('Unknown template.');
  const b = new Builder();
  if (GALLERY_KEYS.has(key)) {
    const meta = buildGallery(key, p, b);
    return { ...meta, graph: b.graph() };
  }

  switch (key) {
    case 'channel_auto_reply': {
      const trig = b.add('trigger.app_event', 'Customer sends a message', { connectionId: need(p.connectionId, 'the app to answer on'), event: 'message', contains: '' }, { id: 'trigger' });
      const agent = b.add(
        'action.agent',
        'Reply to the customer',
        {
          agentId: need(p.agentId, 'the AI employee'),
          mode: 'reply',
          instructions:
            'You are replying on behalf of the business to {{ trigger.sender.name | default("a customer") }} on {{ trigger.channel }}. Keep the reply short, warm and in the same language as the customer. Never invent prices, policies or availability: use only the knowledge base. The latest message is:\n{{ trigger.text }}',
          input: 'Conversation so far:\n{{ trigger.history }}',
        },
        { id: 'agent' },
      );
      b.link(trig, agent);
      const reply = b.add('action.reply', 'Send the reply', { conversationId: '{{ trigger.conversationId }}', text: '{{ steps.agent.output.json.reply }}', agentId: p.agentId }, { id: 'reply', y: 300 });
      const needsHuman = b.add('logic.if', 'Needs a human?', { conditions: [{ left: '{{ steps.agent.output.json.escalate }}', op: 'is_true', right: '' }], combinator: 'and' }, { id: 'escalate', y: 450 });
      const handoff = b.add('action.handoff', 'Hand over to my team', { conversationId: '{{ trigger.conversationId }}', note: '{{ steps.agent.output.json.reason }}' }, { id: 'handoff', x: 380, y: 600 });
      if (p.requireApproval) {
        const gate = b.add(
          'action.approval',
          'Approve the reply first',
          { title: 'Approve reply to {{ trigger.sender.name | default("customer") }}', message: 'Customer: {{ trigger.text }}\n\nProposed reply: {{ steps.agent.output.json.reply }}' },
          { id: 'gate', y: 150 },
        );
        b.link(agent, gate);
        b.link(gate, reply, 'approved');
        b.link(gate, handoff, 'rejected');
      } else {
        b.link(agent, reply);
      }
      b.link(reply, needsHuman);
      b.link(needsHuman, handoff, 'true');
      return {
        name: 'AI replies to customer messages',
        description: 'Answers incoming customer messages with an AI employee and hands tricky ones to your team.',
        graph: b.graph(),
      };
    }

    case 'instagram_comment_reply': {
      const connectionId = need(p.connectionId, 'your Instagram account');
      const trig = b.add('trigger.app_event', 'Someone comments on a post', { connectionId, event: 'comment', contains: '' }, { id: 'trigger' });
      const agent = b.add(
        'action.agent',
        'Reply to the commenter',
        {
          agentId: need(p.agentId, 'the AI employee'),
          mode: 'reply',
          instructions:
            'Someone commented on our Instagram post. Write a short, friendly public reply (max 2 sentences, at most one emoji). If the comment is a question about price or availability, invite them to send us a DM instead of sharing details in public. If it is spam, abusive or you are unsure, set escalate to true and leave the reply empty.\nComment from {{ trigger.sender.handle }}:\n{{ trigger.text }}',
        },
        { id: 'agent' },
      );
      b.link(trig, agent);
      const check = b.add('logic.if', 'Worth replying?', { conditions: [{ left: '{{ steps.agent.output.json.escalate }}', op: 'is_false', right: '' }, { left: '{{ steps.agent.output.json.reply }}', op: 'is_not_empty', right: '' }], combinator: 'and' }, { id: 'check' });
      b.link(agent, check);
      const post = b.add(
        'action.app',
        'Reply to the comment',
        { connectionId, action: 'reply_to_comment', params: { comment_id: '{{ trigger.commentId }}', text: '{{ steps.agent.output.json.reply }}' }, requireApproval: Boolean(p.requireApproval) },
        { id: 'post', y: 450 },
      );
      b.link(check, post, 'true');
      return { name: 'Reply to Instagram comments', description: 'Writes a public reply to each new comment on your posts.', graph: b.graph() };
    }

    case 'gmail_triage': {
      const trig = b.add('trigger.app_event', 'New email arrives', { connectionId: need(p.connectionId, 'your Gmail account'), event: 'new_email', contains: '' }, { id: 'trigger' });
      const agent = b.add(
        'action.agent',
        'AI employee reads the email',
        {
          agentId: need(p.agentId, 'the AI employee'),
          mode: 'task',
          instructions: 'Read this email (use your Gmail access for the full text if you need it). Reply with: 1) a one-line summary, 2) how urgent it is (low/normal/high), 3) the next step you recommend. Do not send anything.',
          input: 'From: {{ trigger.from }}\nSubject: {{ trigger.subject }}\nPreview: {{ trigger.snippet }}\nMessage id: {{ trigger.messageId }}',
        },
        { id: 'agent' },
      );
      b.link(trig, agent);
      const notify = b.add('action.notify', 'Tell my team', { title: 'Email: {{ trigger.subject }}', body: '{{ steps.agent.output.text }}', link: '/activity' }, { id: 'notify' });
      b.link(agent, notify);
      return { name: 'Triage new emails', description: 'Summarises each new email and tells you what to do next.', graph: b.graph() };
    }

    case 'daily_briefing': {
      const trig = b.add('trigger.schedule', 'Every morning', { mode: 'cron', cron: '0 9 * * *', everyMinutes: 60, timezone: '' }, { id: 'trigger' });
      const agent = b.add(
        'action.agent',
        'AI employee prepares the briefing',
        {
          agentId: need(p.agentId, 'the AI employee'),
          mode: 'task',
          instructions: 'Prepare a short morning briefing for the team (max 8 bullet points): what happened since yesterday in the apps you can access, what needs attention today, and anything that looks wrong. Only report what you actually found.',
        },
        { id: 'agent' },
      );
      b.link(trig, agent);
      const notify = b.add('action.notify', 'Post the briefing', { title: 'Your morning briefing', body: '{{ steps.agent.output.text }}', link: '/activity' }, { id: 'notify' });
      b.link(agent, notify);
      return { name: 'Daily briefing', description: 'A morning status briefing from your AI employee.', graph: b.graph() };
    }

    case 'webhook_to_agent': {
      const trig = b.add('trigger.webhook', 'Webhook received', { responseMode: 'immediate' }, { id: 'trigger' });
      const agent = b.add(
        'action.agent',
        'AI employee handles it',
        {
          agentId: need(p.agentId, 'the AI employee'),
          mode: 'task',
          instructions: 'A new event arrived from an external system. Work out what it is, do whatever your role and connected apps allow, and summarise what you did.',
          input: '{{ trigger.body | json }}',
        },
        { id: 'agent' },
      );
      b.link(trig, agent);
      const notify = b.add('action.notify', 'Tell my team', { title: 'Webhook handled', body: '{{ steps.agent.output.text }}', link: '/activity' }, { id: 'notify' });
      b.link(agent, notify);
      return { name: 'Webhook → AI employee', description: 'Hands incoming webhook data to an AI employee.', graph: b.graph() };
    }
  }
  throw badRequest('Unknown template.');
}
