import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assess, slaLimitMinutes } from '../../server/services/priority.ts';

describe('priority routing', () => {
  it('treats legal threats and angry money problems as urgent', () => {
    assert.equal(assess('I will go to consumer court if you do not respond').priority, 3);
    assert.equal(assess('This is a scam, I want my money back').priority, 3);
    assert.equal(assess('paise wapas chahiye, bakwas service').priority, 3);
  });
  it('flags upset customers, refunds and delivery problems as high', () => {
    assert.equal(assess('My order never arrived').priority, 2);
    assert.equal(assess('I want a refund please').priority, 2);
    assert.equal(assess('THIS IS NOT ACCEPTABLE AT ALL').sentiment, 'angry');
    assert.equal(assess('this is terrible service').priority, 2);
  });
  it('treats an urgent problem as urgent but a plain "urgent" as high', () => {
    assert.equal(assess('urgent: payment failed').priority, 3);
    assert.equal(assess('Please reply asap').priority, 2);
  });
  it('treats buying questions as high-value leads so they are not lost', () => {
    const a = assess('How much is the lavender candle? I want to buy 3');
    assert.equal(a.priority, 2);
    assert.match(a.reason, /buy/i);
  });
  it('keeps ordinary messages normal and thank-yous low and happy', () => {
    assert.equal(assess('hello, are you open on Sunday?').priority, 1);
    const t = assess('Thank you so much!');
    assert.equal(t.priority, 0);
    assert.equal(t.sentiment, 'happy');
  });
  it('raises a VIP customer by one level and says so', () => {
    const a = assess('hello there', { vip: true });
    assert.equal(a.priority, 2);
    assert.match(a.reason, /VIP/);
    assert.equal(assess('I want a refund', { vip: true }).priority, 3);
  });
  it('never lets a caps-lock message of normal words slip past, and does not mistake a short "OK" for shouting', () => {
    assert.equal(assess('OK').sentiment, 'happy');
    assert.equal(assess('NO').priority, 1);
    assert.equal(assess('WHY IS NOBODY ANSWERING ME').priority, 2);
  });
  it('gives urgent chats half the waiting time', () => {
    assert.equal(slaLimitMinutes(30, 3), 15);
    assert.equal(slaLimitMinutes(30, 1), 30);
    assert.equal(slaLimitMinutes(1, 3), 1);
  });
});
