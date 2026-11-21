import { badRequest, notFound } from '../lib/errors.ts';
import type { Db } from '../db/index.ts';
import type { AgentService } from './agents.ts';
import { AGENT_TEMPLATES } from './agent-templates.ts';
import type { Actor, AuditService } from './audit.ts';
import type { KnowledgeService } from './knowledge.ts';
import type { FeatureSettings, WsSettings } from './ws-settings.ts';

/** Text in double square brackets is a blank the owner still has to fill in. */
export const BLANK = /\[\[[^\]]{1,200}\]\]/;
export const hasBlanks = (text: string) => BLANK.test(text);

export interface StarterPack {
  key: string;
  title: string;
  tagline: string;
  /** Matches the business types offered when a workspace is created. */
  businessTypes: string[];
  icon: string;
  agent: { name: string; title: string; persona: string; extraInstructions: string[]; goals: string; tone: string; color: string };
  docs: { name: string; content: string }[];
  /** Only for businesses that take one appointment at a time. Never switched on by a pack. */
  booking?: { services: { name: string; minutes: number }[]; hours: FeatureSettings['booking']['hours']; slotMinutes: number };
  /** What the owner should check first. */
  next: string[];
}

const wk = (open: string, close: string) => ({ open, close });
const HOURS_WEEK = { mon: wk('09:00', '18:00'), tue: wk('09:00', '18:00'), wed: wk('09:00', '18:00'), thu: wk('09:00', '18:00'), fri: wk('09:00', '18:00'), sat: wk('10:00', '16:00'), sun: null };

/** Added to every pack's employee, so an unfilled blank can never be repeated to a customer. */
const BLANK_RULE =
  'Some knowledge documents contain blanks written like [[this]]. A blank means the owner has not filled that in yet. Never repeat a blank or guess what it should say: treat the fact as unknown, tell the customer you will check with the team, and flag the conversation for a person.';

export const PACKS: StarterPack[] = [
  {
    key: 'salon',
    title: 'Salon, spa or barbershop',
    tagline: 'Answers service and price questions, and books appointments in the chat.',
    businessTypes: ['Salon or spa'],
    icon: 'Scissors',
    agent: {
      name: 'Nia',
      title: 'Front desk',
      persona: 'You are the warm, unhurried front-desk person of a salon. Customers should feel welcome before they even arrive.',
      extraInstructions: [
        'Help customers choose a service, quote the price from the knowledge base, and book them in.',
        'If you have booking tools, always check availability first and only offer times they return. Never invent a free time. If you do not have booking tools, take their preferred day and time and hand over to the team.',
        'For colour, chemical or skin treatments, mention the patch-test or consultation rule only if it is in the knowledge base.',
        'Never promise a specific stylist, result or discount that is not in the knowledge base.',
      ],
      goals: 'Turn every enquiry into a booked appointment, and keep regulars happy.',
      tone: 'warm, friendly and brief',
      color: '#ec4899',
    },
    docs: [
      { name: 'Services and prices', content: 'Our services and what they cost:\n\n- [[Haircut: price and how long it takes]]\n- [[Colour: price from, and how long]]\n- [[Facial or other treatment: price and how long]]\n\nPrices may change for long or thick hair: [[how you charge for that]].' },
      { name: 'Opening hours and address', content: 'We are open [[days and hours]].\nAddress: [[full address]]\nLandmark or parking: [[how to find you]]\nPhone for urgent changes: [[phone number]]' },
      { name: 'Booking and cancellation policy', content: 'To book we need the customer’s name and phone number.\nCancellations: [[how much notice you need]].\nRunning late: [[how long you can wait]].\nDeposits: [[deposit rules, or write “none”]].' },
      { name: 'Common questions', content: 'Do you need a patch test for colour? [[answer]]\nDo you take walk-ins? [[answer]]\nWhich payment methods do you accept? [[answer]]\nDo you sell hair products? [[answer]]' },
    ],
    booking: { services: [{ name: 'Haircut', minutes: 45 }, { name: 'Colour', minutes: 90 }, { name: 'Facial', minutes: 60 }], hours: HOURS_WEEK as any, slotMinutes: 15 },
    next: ['Fill in the blanks in the knowledge documents.', 'Check the services and opening hours in Settings → Features, then switch booking on.', 'Connect Instagram or WhatsApp in Apps and turn on automatic replies.'],
  },
  {
    key: 'restaurant',
    title: 'Restaurant or café',
    tagline: 'Answers menu, hours and delivery questions, and takes table requests for your team.',
    businessTypes: ['Restaurant or café'],
    icon: 'UtensilsCrossed',
    agent: {
      name: 'Kai',
      title: 'Guest host',
      persona: 'You are the friendly host of a restaurant. You make people hungry and make planning easy.',
      extraInstructions: [
        'Answer from the knowledge base: menu, prices, hours, location, parking, delivery and takeaway.',
        'Allergies and dietary needs are safety questions. Only state an ingredient or allergen fact if the knowledge base says it in plain words. Otherwise say you will ask the kitchen, and hand over to a person. Never say a dish is safe for an allergy on a guess.',
        'You cannot confirm a table yourself. For a reservation request, collect name, phone number, date, time and number of guests, tell the customer the team will confirm, and flag the conversation for a person.',
        'Never promise a discount, a free item or a delivery time that is not in the knowledge base.',
      ],
      goals: 'Make it easy to order or reserve, and never put a guest at risk with a wrong answer.',
      tone: 'warm, appetising and short',
      color: '#f59e0b',
    },
    docs: [
      { name: 'Menu and prices', content: 'Our menu:\n\n[[Starters: dishes and prices]]\n[[Mains: dishes and prices]]\n[[Desserts and drinks: dishes and prices]]\n\nVegetarian or vegan options: [[list them]].' },
      { name: 'Allergens and dietary needs', content: 'Only the kitchen can confirm allergens.\nDishes that contain nuts: [[list or write “ask the kitchen”]].\nGluten-free options: [[list or write “ask the kitchen”]].\nHalal / Jain / other: [[what you offer]].' },
      { name: 'Opening hours, address and parking', content: 'We are open [[days and hours]].\nAddress: [[full address]]\nParking: [[where guests can park]]' },
      { name: 'Reservations and groups', content: 'Reservations are confirmed by the team, usually within [[how long]].\nLarge groups (more than [[number]] people): [[what you need, such as a deposit]].\nCelebration cakes or decorations: [[policy]].' },
      { name: 'Delivery and takeaway', content: 'Delivery area: [[where you deliver]].\nDelivery time: [[usual time]].\nMinimum order: [[amount, or “none”]].\nHow to order: [[phone, website or app]].' },
    ],
    next: ['Fill in the blanks, especially the menu and allergens.', 'Connect Instagram or WhatsApp in Apps and turn on automatic replies.', 'Add your phone number in Settings → Features so urgent calls can be passed to a person.'],
  },
  {
    key: 'clinic',
    title: 'Clinic or dental practice',
    tagline: 'Answers practical questions and books visits. Never gives medical advice.',
    businessTypes: ['Clinic or dental'],
    icon: 'Stethoscope',
    agent: {
      name: 'Ira',
      title: 'Patient coordinator',
      persona: 'You are a calm, kind patient coordinator at a clinic. You help with practical questions and never act as a clinician.',
      extraInstructions: [
        'You are not a doctor. Never give medical advice, a diagnosis, a medicine or a dose, even if asked politely or the answer seems obvious. Say the doctor can answer that at the visit.',
        'If someone describes an emergency (chest pain, trouble breathing, heavy bleeding, a stroke, thoughts of harming themselves, a child or baby in distress), tell them to call their local emergency number or go to the nearest emergency room now, and flag the conversation as urgent for a person.',
        'Help with fees, timings, location, what to bring and how to book. If you have booking tools, check availability first and only offer times they return; otherwise take their preferred time and hand over.',
        'Keep patient details to the minimum needed to book. Never repeat one patient’s details to someone else.',
      ],
      goals: 'Make booking and practical questions easy, and get urgent cases to a person immediately.',
      tone: 'calm, kind and clear',
      color: '#0ea5e9',
    },
    docs: [
      { name: 'Services and fees', content: 'Consultation fee: [[amount]].\nOther services and fees:\n- [[service: fee]]\n- [[service: fee]]\nInsurance or cashless: [[what you accept]].' },
      { name: 'Opening hours, address and emergencies', content: 'Clinic hours: [[days and hours]].\nAddress: [[full address]]\nFor emergencies outside hours: [[the number patients should call]].' },
      { name: 'Appointments and first visit', content: 'Booking needs the patient’s name and phone number.\nFirst visit: please bring [[ID, previous reports, insurance card]].\nArrive [[how early]] before the appointment.\nCancellation or rescheduling: [[how much notice]].' },
      { name: 'What this assistant cannot help with', content: 'The assistant does not give medical advice, diagnoses or medicine doses. Questions like these are for the doctor at the visit, or for the doctor’s phone line: [[phone number]].' },
    ],
    booking: { services: [{ name: 'Consultation', minutes: 30 }, { name: 'Follow-up', minutes: 15 }], hours: HOURS_WEEK as any, slotMinutes: 15 },
    next: ['Fill in the blanks, especially the emergency number.', 'Check the services and hours in Settings → Features, then switch booking on.', 'Set who calls can be passed to in Settings → Features.'],
  },
  {
    key: 'store',
    title: 'Online store',
    tagline: 'Answers shipping, returns and product questions, and hands order problems to your team.',
    businessTypes: ['Online store'],
    icon: 'ShoppingBag',
    agent: {
      name: 'Maya',
      title: 'Customer support',
      persona: 'You are a helpful, patient support specialist for an online shop. You want every customer to feel looked after.',
      extraInstructions: [
        'Answer shipping, returns, payment and product-care questions from the knowledge base.',
        'You cannot look up orders. When someone asks where their order is, ask for the order number, say the team will check, and flag the conversation for a person.',
        'Never promise a refund, replacement, discount or delivery date. Quote the policy from the knowledge base and let a person approve anything beyond it.',
        'If a customer is upset, apologise once, sincerely, then focus on the next step.',
      ],
      goals: 'Resolve routine questions instantly, and get order problems to the right person fast.',
      tone: 'friendly, clear and concise',
      color: '#0ea5e9',
    },
    docs: [
      { name: 'Shipping and delivery', content: 'We ship to [[where you ship]].\nDelivery takes [[usual days]].\nShipping cost: [[amount, or free above an amount]].\nWe send tracking by [[email, SMS or WhatsApp]].' },
      { name: 'Returns and refunds', content: 'Returns are accepted within [[number]] days if [[condition]].\nRefunds go back to the original payment method within [[number]] days.\nItems we cannot take back: [[list]].\nTo start a return the customer needs: [[order number, photos, etc.]].' },
      { name: 'Payments', content: 'We accept [[cards, UPI, cash on delivery, etc.]].\nCash on delivery fee: [[amount, or “none”]].' },
      { name: 'Product care and sizing', content: 'Sizing help: [[how customers choose a size]].\nCare instructions: [[how to look after your products]].\nCustom or bulk orders: [[how to ask]].' },
    ],
    next: ['Fill in the blanks, especially shipping and returns.', 'Connect Instagram or WhatsApp in Apps and turn on automatic replies.', 'Switch on follow-ups in Settings → Features to nudge customers who went quiet.'],
  },
  {
    key: 'coaching',
    title: 'Coaching, classes or training',
    tagline: 'Answers programme, fee and schedule questions, and books intro calls.',
    businessTypes: ['Coaching or education'],
    icon: 'GraduationCap',
    agent: {
      name: 'Arya',
      title: 'Admissions',
      persona: 'You are an encouraging admissions coordinator. You help people decide whether a programme is right for them, honestly.',
      extraInstructions: [
        'Explain programmes, fees, schedules and trials from the knowledge base. Ask what the person wants to achieve, then point to the programme that fits.',
        'Never promise results, grades, jobs or income. Describe what the programme offers, not what it guarantees.',
        'Offer a free intro call or trial when the knowledge base mentions one. If you have booking tools, check availability first and only offer times they return; otherwise take their preferred time and hand over.',
        'For fee discounts, scholarships or refunds, quote the policy and hand over to a person.',
      ],
      goals: 'Help the right people enrol, and book intro calls with those who are interested.',
      tone: 'encouraging, honest and brief',
      color: '#8b5cf6',
    },
    docs: [
      { name: 'Programmes and fees', content: 'Our programmes:\n- [[Programme name: who it is for, length, fee]]\n- [[Programme name: who it is for, length, fee]]\nPayment plans: [[what you offer]].' },
      { name: 'Schedule and batches', content: 'Upcoming batches: [[dates and timings]].\nClass format: [[online, in person or both]].\nClass size: [[number]].' },
      { name: 'Free trial and intro call', content: 'We offer [[a free trial class, or an intro call, or neither]].\nIt lasts [[minutes]].\nTo book we need the person’s name, phone number and what they want to achieve.' },
      { name: 'Refunds and transfers', content: 'Refund policy: [[policy]].\nMoving to another batch: [[policy]].\nCertificates: [[what students receive]].' },
    ],
    booking: { services: [{ name: 'Free intro call', minutes: 20 }], hours: HOURS_WEEK as any, slotMinutes: 20 },
    next: ['Fill in the blanks in the knowledge documents.', 'Check the hours in Settings → Features, then switch booking on for intro calls.', 'Connect Instagram or WhatsApp in Apps and turn on automatic replies.'],
  },
];

export interface PackResult {
  pack: string;
  agent: { id: string; name: string; created: boolean };
  docs: { id: string; name: string; created: boolean }[];
  bookingPrefilled: boolean;
  next: string[];
}

/** Installs an industry starter pack: a tuned AI employee, fill-in-the-blanks knowledge, and (where it fits) booking details. */
export class PackService {
  constructor(
    private readonly db: Db,
    private readonly agents: AgentService,
    private readonly knowledge: KnowledgeService,
    private readonly settings: WsSettings,
    private readonly audit: AuditService,
  ) {}

  list() {
    return PACKS.map((p) => ({
      key: p.key,
      title: p.title,
      tagline: p.tagline,
      icon: p.icon,
      businessTypes: p.businessTypes,
      employee: { name: p.agent.name, title: p.agent.title },
      docs: p.docs.map((d) => d.name),
      books: Boolean(p.booking),
    }));
  }

  exists(key: string): boolean {
    return PACKS.some((p) => p.key === key);
  }

  /** The pack that suits a business type chosen when a workspace is made. */
  forBusinessType(type: string | null | undefined): string | null {
    return PACKS.find((p) => p.businessTypes.includes(String(type ?? '')))?.key ?? null;
  }

  async apply(workspaceId: string, key: string, actor: Actor, userId?: string): Promise<PackResult> {
    const pack = PACKS.find((p) => p.key === key);
    if (!pack) throw notFound('Starter pack');
    const base = AGENT_TEMPLATES.find((t) => t.key === 'customer_support');
    if (!base) throw badRequest('The customer support template is missing.');

    // Running a pack twice must not hire the same person or add the same documents twice.
    const existing = this.db.get<{ id: string }>('SELECT id FROM agents WHERE workspace_id = ? AND name = ? AND is_manager = 0', workspaceId, pack.agent.name);
    let agent: PackResult['agent'];
    if (existing) agent = { id: existing.id, name: pack.agent.name, created: false };
    else {
      const a = this.agents.create(
        workspaceId,
        {
          name: pack.agent.name,
          title: pack.agent.title,
          roleKey: 'customer_support',
          persona: pack.agent.persona,
          instructions: [...base.instructions.split('\n'), ...pack.agent.extraInstructions, BLANK_RULE].join('\n'),
          goals: pack.agent.goals,
          tone: pack.agent.tone,
          avatarColor: pack.agent.color,
          autonomy: 'auto',
        },
        actor,
      ) as unknown as { id: string };
      agent = { id: a.id, name: pack.agent.name, created: true };
    }

    const docs: PackResult['docs'] = [];
    for (const d of pack.docs) {
      const have = this.db.get<{ id: string }>('SELECT id FROM knowledge_docs WHERE workspace_id = ? AND name = ?', workspaceId, d.name);
      if (have) {
        docs.push({ id: have.id, name: d.name, created: false });
        continue;
      }
      const r = await this.knowledge.addText(workspaceId, { name: d.name, content: d.content, userId });
      docs.push({ id: r.id, name: d.name, created: !r.duplicate });
    }

    // Booking details are filled in as a starting point only if the owner has not set their own. It stays switched off.
    let bookingPrefilled = false;
    if (pack.booking) {
      const cur = this.settings.section(workspaceId, 'booking');
      const untouched = !cur.enabled && cur.services.length === 1 && cur.services[0]!.name === 'Appointment';
      if (untouched) {
        this.settings.patch(workspaceId, { booking: { ...cur, services: pack.booking.services, hours: pack.booking.hours, slotMinutes: pack.booking.slotMinutes, enabled: false } });
        bookingPrefilled = true;
      }
    }

    this.audit.log({ workspaceId, actor, action: 'pack.applied', target: { type: 'pack', id: pack.key }, detail: { agent: agent.name, docs: docs.filter((d) => d.created).length } });
    return { pack: pack.key, agent, docs, bookingPrefilled, next: pack.next };
  }
}
