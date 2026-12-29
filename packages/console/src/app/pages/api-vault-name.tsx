import { useState } from 'preact/hooks';

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** A name the gateway takes, made from what was typed: "Store API" is saved as `store-api`. */
export function slugName(typed: string): string {
  if (NAME.test(typed)) return typed;
  const plain = typed.normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();
  const joined = plain.replace(/[^a-z0-9_]+/g, '-').replace(/^[-_]+/, '');
  // A name starts with a letter.
  const led = /^[0-9]/.test(joined) ? `api-${joined}` : joined;
  return led.slice(0, 32).replace(/-+$/, '');
}

/** A name field that takes any words, and shows and sends the name they are saved under. */
export function NameInput({
  label,
  defaultValue = '',
  ...attributes
}: {
  label: string;
  name: string;
  defaultValue?: string;
  required?: boolean;
  readOnly?: boolean;
  placeholder?: string;
}) {
  const [typed, setTyped] = useState(defaultValue);
  // Stays true once the field takes the saved form on blur: a line that vanished then would move the
  // buttons under a press already on its way.
  const [renamed, setRenamed] = useState(false);
  const saved = slugName(typed);
  return (
    <label class="field">
      {label}
      <input
        {...attributes}
        value={typed}
        maxLength={64}
        autoCapitalize="none"
        spellcheck={false}
        // A name already stored is shown as it is.
        pattern={attributes.readOnly ? undefined : '[a-z][a-z0-9_\\-]*'}
        title="Start with a letter. Spaces and capitals are turned into a valid name."
        onInput={(event) => {
          const { value } = event.currentTarget;
          setTyped(value);
          setRenamed(slugName(value) !== value);
        }}
        onChange={(event) => setTyped(slugName(event.currentTarget.value))}
      />
      {saved && renamed && !attributes.readOnly ? (
        <span class="meta">
          Saved as <code>{saved}</code>
        </span>
      ) : null}
    </label>
  );
}
