/**
 * Priority routing, deliberately simple and predictable: no AI call, so it is instant, free and explainable.
 * Every conversation gets a priority (0 low · 1 normal · 2 high · 3 urgent), a mood and a one-line reason that the
 * Inbox shows. Words are matched in English and common Hinglish.
 */
export type Sentiment = 'angry' | 'upset' | 'neutral' | 'happy';
export interface Assessment {
  priority: 0 | 1 | 2 | 3;
  sentiment: Sentiment;
  reason: string;
}

const ANGER = /\b(angry|furious|worst|terrible|horrible|awful|useless|pathetic|disgusting|ridiculous|unacceptable|scam|fraud|cheat(?:ed|ing)?|fake|never again|waste of|rubbish|nonsense|fed up|disappointed|bakwas|dhokha|dhoka|faltu|ghatiya|bekar|loot|chor)\b/i;
const LEGAL = /\b(lawyer|legal action|consumer court|consumer forum|police|sue|court|complaint to|report you|fir)\b/i;
const MONEY = /\b(refund|money back|chargeback|charged twice|double charged|overcharged|payment failed|paid but|cancel(?:led|lation)? my|paise wapas|paisa wapas|refund chahiye)\b/i;
const DELIVERY = /\b(not received|didn'?t receive|never arrived|where is my order|wrong item|wrong product|damaged|broken|missing|late delivery|still waiting|nahi aaya|nahi mila|tut gaya|toota)\b/i;
const NOT_WORKING = /\b(not working|doesn'?t work|can'?t log ?in|cannot login|error|failed|stuck|nahi chal raha|kaam nahi)\b/i;
const URGENT = /\b(urgent|urgently|asap|emergency|immediately|right now|as soon as possible|jaldi|turant)\b/i;
const SALES = /\b(price|prices|how much|cost|buy|purchase|order|book(?:ing)?|appointment|interested|available|availability|quote|demo|kitna|rate)\b/i;
const THANKS = /^\s*(?:thanks|thank you|thankyou|thx|ty|shukriya|dhanyavad|great|perfect|awesome|ok(?:ay)?|got it|cool|nice|love it|👍|🙏|❤️)(?:\s+(?:so|very)\s+much|\s+a\s+lot|\s+again|\s+team)?[\s!.🙏👍❤️😊]*$/i;
const HAPPY = /\b(thank(?:s| you)|love(?:d)?|amazing|excellent|wonderful|happy with|great service|shukriya)\b/i;

export function assess(text: string, opts: { vip?: boolean } = {}): Assessment {
  const t = String(text ?? '').trim();
  if (!t) return { priority: opts.vip ? 2 : 1, sentiment: 'neutral', reason: opts.vip ? 'VIP customer' : '' };

  const letters = t.replace(/[^A-Za-z]/g, '');
  const shouting = letters.length >= 12 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.65;
  const bangs = (t.match(/!/g) ?? []).length >= 3;
  const angry = ANGER.test(t) || LEGAL.test(t);
  const upset = angry || shouting || bangs || NOT_WORKING.test(t) || DELIVERY.test(t);
  const money = MONEY.test(t);
  const delivery = DELIVERY.test(t);
  const urgent = URGENT.test(t);
  const legal = LEGAL.test(t);

  let priority = 1;
  const reasons: string[] = [];
  if (legal) {
    priority = 3;
    reasons.push('Mentions legal action');
  } else if (urgent && (angry || money || delivery || NOT_WORKING.test(t))) {
    priority = 3;
    reasons.push('Urgent problem');
  } else if (angry && money) {
    priority = 3;
    reasons.push('Angry about money');
  } else if (urgent) {
    priority = 2;
    reasons.push('Marked urgent');
  } else if (angry || shouting) {
    priority = 2;
    reasons.push('Customer is upset');
  } else if (money) {
    priority = 2;
    reasons.push('Refund or payment issue');
  } else if (delivery || NOT_WORKING.test(t)) {
    priority = 2;
    reasons.push(delivery ? 'Delivery or product problem' : 'Something is not working');
  } else if (SALES.test(t)) {
    priority = 2;
    reasons.push('Ready to buy');
  } else if (THANKS.test(t)) {
    priority = 0;
    reasons.push('Just a thank-you');
  }
  if (opts.vip) {
    priority = Math.min(3, priority + 1);
    reasons.unshift('VIP customer');
  }
  const sentiment: Sentiment = angry || shouting ? 'angry' : upset || money ? 'upset' : HAPPY.test(t) || THANKS.test(t) ? 'happy' : 'neutral';
  return { priority: priority as Assessment['priority'], sentiment, reason: reasons.join(' · ') };
}

export const PRIORITY_LABEL = ['Low', 'Normal', 'High', 'Urgent'] as const;

/** Minutes a customer may wait for a person before the Inbox marks the chat overdue. Urgent chats get half the time. */
export function slaLimitMinutes(base: number, priority: number): number {
  const b = Math.max(1, base);
  return priority >= 3 ? Math.max(1, Math.round(b / 2)) : b;
}

const OPT_OUT = /\b(stop|unsubscribe|opt ?out|do not (?:message|contact|disturb|text)|don'?t (?:message|contact|disturb|text)|dnd|leave me alone|remove me|mat bhejo|band karo)\b/i;
const NOT_INTERESTED = /\b(not interested|no thanks|no thank you|maybe later|nahi chahiye|abhi nahi)\b/i;

/** A short message asking not to be contacted again ("STOP", "please don't message me"). */
export function isOptOut(text: string): boolean {
  const t = String(text ?? '').trim();
  return t.length > 0 && t.length <= 60 && OPT_OUT.test(t);
}

/** Did the customer show they might buy? Used so follow-ups only go to people who were actually interested. */
export function buyingInterest(texts: string[]): boolean {
  const last = String(texts[texts.length - 1] ?? '');
  if (!last || THANKS.test(last) || isOptOut(last) || NOT_INTERESTED.test(last) || ANGER.test(last) || DELIVERY.test(last) || MONEY.test(last) || NOT_WORKING.test(last)) return false;
  return texts.slice(-3).some((t) => SALES.test(t));
}
