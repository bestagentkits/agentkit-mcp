import { useRef, useState } from 'preact/hooks';

/** The most the gateway takes in one message. */
const STEER_CHARS = 4_000;

/** Sends new directions to one agent; answers whether the gateway took them. */
export type Steer = (text: string, requestId: string) => Promise<boolean>;

/** New directions for an agent at work, folded away until wanted. What was typed stays until it is sent. */
export function SteerForm({ name, busy, onSend }: { name: string | null; busy: boolean; onSend: Steer }) {
  const [text, setText] = useState('');
  // The same words sent again after a lost answer are the same request, so the agent hears them once.
  const request = useRef<{ text: string; id: string } | null>(null);
  const words = text.trim();
  const about = name ? ` to ${name}` : '';
  return (
    <details class="swarm-more swarm-steer">
      <summary aria-label={name ? `Send new directions to ${name}` : undefined}>Send new directions</summary>
      <form
        onSubmit={async (event: Event) => {
          event.preventDefault();
          if (!words) return;
          if (request.current?.text !== words) request.current = { text: words, id: crypto.randomUUID() };
          if (await onSend(words, request.current.id)) {
            request.current = null;
            setText('');
          }
        }}
      >
        <label class="field">
          <span class="field-label">What should the agent do differently{name ? ` in ${name}` : ''}?</span>
          <textarea
            rows={3}
            maxLength={STEER_CHARS}
            value={text}
            onInput={(event: { currentTarget: HTMLTextAreaElement }) => setText(event.currentTarget.value)}
          />
        </label>
        <p class="meta">It reads this at its next step. The limit, the repository and what it may do stay the same.</p>
        <button type="submit" class="primary" disabled={busy || !words}>
          Send{about ? <span class="visually-hidden">{about}</span> : null}
        </button>
      </form>
    </details>
  );
}
