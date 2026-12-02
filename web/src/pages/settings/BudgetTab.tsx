import { useEffect, useState } from 'react';
import { useWs } from '../../lib/session';
import { useAction, useWQuery } from '../../lib/query';
import { money } from '../../lib/format';
import { amountField, toUsd, useCurrency, usdFromField } from '../../lib/currency';
import { CurrencyCard } from './CurrencyCard';
import type { Usage } from '../../lib/types';
import { Button, ErrorState, Field, Input, Loading, Meter, Notice } from '../../ui/kit';
import { Card, ReadOnlyNotice } from './shared';

export function BudgetTab() {
  const { ws, api, can, refresh } = useWs();
  const admin = can('admin');
  const usage = useWQuery<Usage>('/usage', { poll: 20_000 });
  const cur = useCurrency();
  const fieldOf = () => (ws.monthlyBudgetUsd ? amountField(ws.monthlyBudgetUsd) : '');
  const [budget, setBudget] = useState(fieldOf);
  useEffect(() => {
    void setBudget(fieldOf());
  }, [ws.monthlyBudgetUsd, cur.key]);
  const n = budget.trim() === '' ? 0 : Number(budget);
  const valid = Number.isFinite(n) && n >= 0 && toUsd(n) <= 100000;
  const save = useAction(() => api.patch('/', { monthlyBudgetUsd: n === 0 ? 0 : usdFromField(budget) }), { success: n ? 'Budget saved.' : 'Spending limit removed.', invalidate: ['/usage'], onSuccess: () => refresh() });

  if (usage.isLoading) return <Loading />;
  if (usage.isError) return <ErrorState error={usage.error} retry={() => usage.refetch()} />;
  const u = usage.data!;
  const pct = u.budgetUsd > 0 ? u.spentUsd / u.budgetUsd : 0;
  const maxDay = Math.max(0.0001, ...u.byDay.map((d) => d.costUsd));
  const maxAgent = Math.max(0.0001, ...u.byAgent.map((a) => a.costUsd));
  return (
    <div className="space-y-5">
      {!admin && <ReadOnlyNotice />}
      {u.budgetUsd > 0 && pct >= 1 && (
        <Notice tone="danger" title="Monthly limit reached">
          Your AI team has stopped using AI until next month or until you raise the limit. Customer messages are still saved in your inbox.
        </Notice>
      )}
      {u.budgetUsd > 0 && pct >= 0.8 && pct < 1 && (
        <Notice tone="signal" title="You have used over 80% of this month’s limit">
          Raise the limit below if you want replies to continue all month.
        </Notice>
      )}
      {Boolean(u.unpricedCalls) && (
        <Notice tone="signal" title="Some provider costs are not included in this estimate">
          {u.unpricedCalls} AI call{u.unpricedCalls === 1 ? '' : 's'} did not include provider cost data. Those calls are tracked by tokens but are not counted toward this dollar limit; check Settings → AI and the provider dashboards for actual charges.
        </Notice>
      )}
      <Card id="month" title="This month" hint={`AI usage for ${u.month}. Gemini costs use a model-price estimate; other provider charges are included only when the provider reports them.`}>
        <div>
          <div className="flex items-baseline justify-between gap-3">
            <span className="num text-3xl font-semibold">{money(u.spentUsd)}</span>
            <span className="text-sm text-muted">{u.budgetUsd > 0 ? `of ${money(u.budgetUsd)} limit` : 'No limit set'}</span>
          </div>
          {u.budgetUsd > 0 && (
            <div className="mt-2">
              <Meter value={u.spentUsd} max={u.budgetUsd} tone={pct >= 1 ? 'danger' : pct >= 0.8 ? 'signal' : 'brand'} />
            </div>
          )}
        </div>
        {u.byDay.length > 0 && (
          <figure>
            <figcaption className="mb-1.5 text-[13px] font-medium">Per day</figcaption>
            <div className="flex h-20 items-end gap-1" role="img" aria-label={`Daily AI spend this month, highest ${money(maxDay)}`}>
              {u.byDay.map((d) => (
                <div key={d.day} className="group relative flex-1" title={`${d.day}: ${money(d.costUsd)}`}>
                  <div className="w-full rounded-t bg-brand/80" style={{ height: `${Math.max(4, (d.costUsd / maxDay) * 80)}px` }} />
                </div>
              ))}
            </div>
          </figure>
        )}
      </Card>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && admin) save.mutate();
        }}
      >
        <Card
          id="limit"
          title="Monthly spending limit"
          hint="A hard stop. When the month’s AI spend reaches this amount, employees stop thinking and automations that need AI pause. Leave empty for no limit."
          footer={
            admin && (
              <Button type="submit" variant="primary" loading={save.isPending} disabled={!valid || budget.trim() === fieldOf()}>
                Save limit
              </Button>
            )
          }
        >
          <Field label={`Limit in ${cur.name.toLowerCase().replace(/^indian /, 'Indian ').replace(/^us /, 'US ').replace(/^uae /, 'UAE ')}s`} error={valid ? undefined : 'Enter a smaller amount (at most 100,000 US dollars).'}>
            <div className="relative max-w-[14rem]">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">{cur.symbol}</span>
              <Input className="pl-8" inputMode="decimal" disabled={!admin} value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="No limit" />
            </div>
          </Field>
        </Card>
      </form>
      <CurrencyCard />
      <Card id="who" title="Who used it" hint="Spend by AI employee this month.">
        {u.byAgent.length === 0 ? (
          <p className="text-sm text-muted">Nothing yet. Costs appear as soon as an employee does something.</p>
        ) : (
          <ul className="space-y-3">
            {u.byAgent.map((a) => (
              <li key={a.agentId ?? 'system'}>
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="truncate font-medium">{a.name ?? 'Other work'}</span>
                  <span className="num shrink-0 text-muted">{money(a.costUsd)}</span>
                </div>
                <Meter value={a.costUsd} max={maxAgent} />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
