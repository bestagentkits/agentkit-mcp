import { transform } from 'sucrase';

/**
 * Turn the caller's TypeScript (or plain JavaScript) into JavaScript the sandbox runs. Only type
 * syntax is removed: no module, JSX or syntax-lowering transform runs, so what is left is the
 * caller's own code. The transform runs on the host over untrusted text, so the source is capped
 * before it gets here (`MAX_SOURCE_BYTES`) and Sucrase works in one linear pass over it.
 */
export function stripTypes(source: string): { ok: true; code: string } | { ok: false; message: string } {
  try {
    const { code } = transform(source, { transforms: ['typescript'], disableESTransforms: true });
    return { ok: true, code };
  } catch (error) {
    // Sucrase's message names the position and the token; it never holds anything but the source.
    const message = error instanceof Error ? error.message : 'The code could not be parsed';
    return { ok: false, message: message.slice(0, 500) };
  }
}
