/** The start of a secret that is enough to recognise it. Tools like to print a secret cut short. */
const START = 12;

/**
 * Takes secrets out of a text, also when only their first part is there.
 * @param {string[]} secrets @returns {(text: string) => string}
 */
export function redactor(secrets) {
  for (const secret of secrets) if (secret.length < 2 * START) throw new Error('A secret is too short to be found');
  return (text) =>
    secrets.reduce((rest, secret) => {
      const [first = '', ...parts] = rest.split(secret.slice(0, START));
      // What follows the start, as far as it is still the secret.
      const end = (/** @type {string} */ part) => {
        let length = 0;
        while (length < part.length && part[length] === secret[START + length]) length += 1;
        return part.slice(length);
      };
      return first + parts.map((part) => `[redacted]${end(part)}`).join('');
    }, text);
}
