import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { Check } from 'lucide-react';
import { useSession, useWs } from '../../lib/session';
import { BRAND_COLOR, brandTokens } from '../../lib/brand';
import { useFeatures } from '../../lib/features';
import { Button, Field, Input } from '../../ui/kit';
import { Card } from './shared';

const SWATCHES: { color: string; name: string }[] = [
  { color: '#0b6e6e', name: 'Teal' },
  { color: '#2f5fd0', name: 'Blue' },
  { color: '#6d4ad8', name: 'Purple' },
  { color: '#c2410c', name: 'Orange' },
  { color: '#be185d', name: 'Pink' },
  { color: '#15803d', name: 'Green' },
  { color: '#b45309', name: 'Amber' },
  { color: '#334155', name: 'Slate' },
];

/** Eight ready colours, any colour of your own, and a way to clear it. */
export function ColorPicker({ value, onChange, disabled }: { value: string; onChange: (c: string) => void; disabled?: boolean }) {
  return (
    <fieldset disabled={disabled} className="m-0 min-w-0 border-0 p-0">
      <legend className="mb-1.5 text-[13px] font-medium">Colour</legend>
      <div className="flex flex-wrap items-center gap-2">
        {SWATCHES.map((s) => (
          <button
            key={s.color}
            type="button"
            title={s.name}
            aria-label={s.name}
            aria-pressed={value === s.color}
            onClick={() => onChange(s.color)}
            className={clsx('grid size-9 place-items-center rounded-full border-2 transition-transform hover:scale-105', value === s.color ? 'border-text' : 'border-transparent')}
            style={{ background: s.color }}
          >
            {value === s.color && <Check size={16} className="text-white" aria-hidden />}
          </button>
        ))}
        <label className="ml-1 flex items-center gap-2 text-[13px] text-muted">
          Or pick any
          <input type="color" aria-label="Pick any colour" value={BRAND_COLOR.test(value) ? value : '#0b6e6e'} onChange={(e) => onChange(e.target.value)} className="h-9 w-12 cursor-pointer rounded border border-line2 bg-panel p-0.5" />
        </label>
        {value && (
          <button type="button" className="text-[13px] text-muted underline" onClick={() => onChange('')}>
            Clear
          </button>
        )}
      </div>
    </fieldset>
  );
}

/** A business's own name and colour for the app, mostly for agencies running AgentHive for a client. */
export function BrandCard() {
  const { ws, can, refresh } = useWs();
  const session = useSession();
  const { save } = useFeatures();
  const admin = can('admin');
  const saved = ws.brand ?? { name: '', color: '' };
  const [name, setName] = useState(saved.name);
  const [color, setColor] = useState(saved.color);
  useEffect(() => {
    setName(saved.name);
    setColor(saved.color);
  }, [saved.name, saved.color]);
  const valid = color === '' || BRAND_COLOR.test(color);
  const changed = name.trim() !== saved.name || color !== saved.color;
  const shown = (BRAND_COLOR.test(color) ? brandTokens(color)?.light.brand : null) ?? undefined;
  const done = () => {
    refresh();
    void session.refresh();
  };
  return (
    <Card
      id="brand"
      title="Name and colour"
      hint="Show this business's own name and colour in the menu and the browser tab. Handy when you run AgentHive for a client. Text colours are adjusted automatically so everything stays easy to read."
      footer={
        admin && (
          <>
            {(saved.name || saved.color) && (
              <Button loading={save.isPending} onClick={() => save.mutate({ brand: { name: '', color: '' } }, { onSuccess: done })}>
                Use the AgentHive look
              </Button>
            )}
            <Button variant="primary" loading={save.isPending} disabled={!changed || !valid} onClick={() => save.mutate({ brand: { name: name.trim(), color } }, { onSuccess: done })}>
              Save
            </Button>
          </>
        )
      }
    >
      <Field label="App name" hint="Shown instead of “AgentHive” in the menu. Leave empty to keep AgentHive." optional>
        <Input className="max-w-sm" value={name} disabled={!admin} maxLength={40} placeholder="AgentHive" onChange={(e) => setName(e.target.value)} />
      </Field>
      <ColorPicker value={color} onChange={setColor} disabled={!admin} />
      <div className="flex items-center gap-3 rounded-lg border border-line bg-panel2 p-3">
        <span className="grid size-9 place-items-center rounded-lg text-sm font-semibold text-white" style={{ background: shown ?? 'var(--brand)' }} aria-hidden>
          {(name.trim() || 'A').slice(0, 1).toUpperCase()}
        </span>
        <div className="text-[13.5px]">
          <div className="font-medium">{name.trim() || 'AgentHive'}</div>
          <div className="text-muted">How it will look in the menu</div>
        </div>
      </div>
    </Card>
  );
}
