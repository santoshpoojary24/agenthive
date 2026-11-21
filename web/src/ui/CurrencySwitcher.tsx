import { Check, Coins } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { CURRENCIES, useCurrency } from '../lib/currency';
import { useWs } from '../lib/session';
import { Menu, MenuDivider, MenuItem } from './overlay';

/** The button in the top bar that changes the currency every amount is shown in. */
export function CurrencySwitcher() {
  const cur = useCurrency();
  const { to } = useWs();
  const nav = useNavigate();
  return (
    <Menu
      width="w-64"
      trigger={({ toggle, props }) => (
        <button type="button" onClick={toggle} {...props} aria-label={`Currency: ${cur.name}. Change currency`} title="Change currency" className="flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-muted transition-colors hover:bg-panel2 hover:text-text">
          <Coins size={16} />
          <span data-testid="currency-chip">{cur.symbol} {cur.code}</span>
        </button>
      )}
    >
      {(close) => (
        <>
          <div className="px-3 pb-1 pt-1.5 text-xs text-muted">Show amounts in</div>
          {CURRENCIES.map((c) => (
            <MenuItem key={c.code} active={c.code === cur.code} onClick={() => { cur.setCurrency(c.code); close(); }}>
              <span className="w-7 shrink-0 text-muted">{c.symbol}</span>
              <span className="flex-1">{c.name}</span>
              {c.code === cur.code && <Check size={15} className="text-brand" />}
            </MenuItem>
          ))}
          <MenuDivider />
          <MenuItem onClick={() => { close(); nav(to('settings/budget')); }}>Set the exchange rate…</MenuItem>
        </>
      )}
    </Menu>
  );
}
