import clsx from 'clsx';
import { AtSign, BookOpen, Bot, CalendarDays, Camera, Cloud, MessagesSquare, Youtube, CreditCard, FileText, GitBranch, HardDrive, Hash, IndianRupee, Mail, MessageCircle, Phone, PhoneIncoming, Plug, Send, ShoppingBag, Table2, type LucideIcon } from 'lucide-react';
import { initials, onColor } from '../lib/format';
import { Pill } from './kit';

/** An AI employee's staff badge: a coloured monogram with a live status dot. */
export function StaffBadge({ name, color, size = 36, status, ring }: { name: string; color?: string | null; size?: number; status?: string; ring?: boolean }) {
  const bg = color || '#0b6e6e';
  const fg = onColor(bg);
  const dot = status === 'working' ? 'bg-ok live-dot' : status === 'waiting' || status === 'queued' ? 'bg-signal' : status === 'paused' ? 'bg-faint' : status === 'idle' ? 'bg-line2' : null;
  return (
    <span className="relative inline-block shrink-0" style={{ width: size, height: size }} aria-hidden>
      <span className={clsx('grid size-full place-items-center font-display font-semibold', ring && 'ring-2 ring-panel')} style={{ background: bg, color: fg, borderRadius: size * 0.3, fontSize: size * 0.4 }}>
        {initials(name)}
      </span>
      {dot && <span className={clsx('absolute -bottom-0.5 -right-0.5 size-[11px] rounded-full border-2 border-panel', dot)} />}
    </span>
  );
}

export function PersonBadge({ name, size = 32 }: { name: string; size?: number }) {
  return (
    <span className="grid shrink-0 place-items-center rounded-full bg-line font-display font-semibold text-muted" style={{ width: size, height: size, fontSize: size * 0.4 }} aria-hidden>
      {initials(name)}
    </span>
  );
}

const ICONS: Record<string, LucideIcon> = {
  instagram: Camera,
  whatsapp: MessageCircle,
  telegram: Send,
  gmail: Mail,
  sheets: Table2,
  drive: HardDrive,
  calendar: CalendarDays,
  slack: Hash,
  github: GitBranch,
  notion: BookOpen,
  shopify: ShoppingBag,
  razorpay: IndianRupee,
  twilio: Phone,
  voiceline: PhoneIncoming,
  stripe: CreditCard,
  docs: FileText,
  youtube: Youtube,
  x: AtSign,
  discord: MessagesSquare,
  bluesky: Cloud,
};
/** The tile that stands for an app. Colour comes from the connector definition. */
export function AppIcon({ provider, color, size = 36 }: { provider: string; color?: string; size?: number }) {
  const Icon = ICONS[provider] ?? Plug;
  const bg = color || '#64748b';
  return (
    <span className="grid shrink-0 place-items-center" style={{ width: size, height: size, background: bg, color: onColor(bg), borderRadius: size * 0.28 }} aria-hidden>
      <Icon size={size * 0.52} strokeWidth={2} />
    </span>
  );
}
export const ChannelIcon = ({ channel, size = 20 }: { channel: string; size?: number }) => {
  const Icon = ICONS[channel] ?? MessageCircle;
  return <Icon size={size} aria-hidden />;
};

export function EmployeeIcon({ size = 18 }: { size?: number }) {
  return <Bot size={size} aria-hidden />;
}

const TASK: Record<string, [string, 'neutral' | 'ok' | 'danger' | 'signal' | 'info' | 'brand']> = {
  queued: ['Waiting to start', 'neutral'],
  running: ['Working', 'info'],
  waiting_approval: ['Needs your OK', 'signal'],
  waiting_task: ['Waiting on a colleague', 'signal'],
  done: ['Done', 'ok'],
  failed: ['Failed', 'danger'],
  cancelled: ['Cancelled', 'neutral'],
  succeeded: ['Succeeded', 'ok'],
  waiting: ['Paused', 'signal'],
  skipped: ['Skipped', 'neutral'],
  pending: ['Waiting for you', 'signal'],
  approved: ['Approved', 'ok'],
  rejected: ['Declined', 'danger'],
  expired: ['Expired', 'neutral'],
  active: ['On', 'ok'],
  paused: ['Paused', 'neutral'],
  draft: ['Draft', 'neutral'],
  connected: ['Connected', 'ok'],
  needs_attention: ['Needs attention', 'signal'],
  error: ['Not working', 'danger'],
};
export function StatusPill({ status, className }: { status: string; className?: string }) {
  const [label, tone] = TASK[status] ?? [status, 'neutral' as const];
  return (
    <Pill tone={tone} className={className} dot>
      {label}
    </Pill>
  );
}
