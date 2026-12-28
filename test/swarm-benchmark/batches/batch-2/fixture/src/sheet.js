import { setting } from './settings.js';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (character) => ENTITIES[character]);

/** The page a driver takes along. `stops` are the ones of the plan, `book` knows the parcels. */
export function driverSheet({ day, van, stops, book }) {
  const lines = stops.map(({ parcel: id, arrive }) => {
    const { name, address, phone } = book.parcel(id);
    return `${arrive}  ${id}  ${name}, ${address}, ${phone}`;
  });
  return `<!doctype html>
<title>${escapeHtml(setting('name'))}</title>
<h1>${escapeHtml(van)}, ${day}</h1>
<pre>
${escapeHtml(lines.join('\n'))}
</pre>
`;
}
