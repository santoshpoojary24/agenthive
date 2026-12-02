import { useEffect, useState } from 'react';
import { CURRENCIES, rateFor, useCurrency } from '../../lib/currency';
import { Button, Field, Input, Select } from '../../ui/kit';
import { Card } from './shared';

/** Pick the currency amounts are shown in, and the exchange rate used to convert from US dollars. Per browser: it is how you look at the numbers. */
export function CurrencyCard() {
  const cur = useCurrency();
  const [text, setText] = useState(String(cur.rate));
  useEffect(() => setText(String(cur.rate)), [cur.rate, cur.code]);
  const n = Number(text);
  const valid = Number.isFinite(n) && n > 0 && n < 1e7;
  const usd = cur.code === 'USD';
  return (
    <Card
      id="currency"
      title="Currency"
      hint="AI costs are counted in US dollars, because that is what Google charges. Everything you see is converted to the currency you choose here. This only changes how this browser or app shows amounts."
      footer={
        !usd && (
          <>
            {cur.custom && (
              <Button variant="ghost" className="mr-auto" onClick={() => cur.setRate(cur.code, null)}>
                Use the starting rate
              </Button>
            )}
            <Button variant="primary" disabled={!valid || n === cur.rate} onClick={() => cur.setRate(cur.code, n)}>
              Save rate
            </Button>
          </>
        )
      }
    >
      <Field label="Show amounts in">
        <Select value={cur.code} onChange={(e) => cur.setCurrency(e.target.value)} className="max-w-[18rem]" aria-label="Currency">
          {CURRENCIES.map((c) => (
            <option key={c.code} value={c.code}>
              {c.symbol} {c.name} ({c.code})
            </option>
          ))}
        </Select>
      </Field>
      {!usd && (
        <Field
          label={`Exchange rate: 1 US dollar = how many ${cur.code}?`}
          error={valid ? undefined : 'Enter a number above zero.'}
          hint={`The starting value (${CURRENCIES.find((c) => c.code === cur.code)!.perUsd}) is only approximate and AgentHive does not look up live rates. Type today's rate if you want it exact.`}
        >
          <Input className="max-w-[10rem]" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} aria-label="Exchange rate" />
        </Field>
      )}
    </Card>
  );
}
