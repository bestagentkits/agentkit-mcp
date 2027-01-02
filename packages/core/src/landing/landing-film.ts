/** Versioned assets on the existing CDN. Neither video nor poster is bundled in the gateway. */
const origin = 'https://cdn.agentkit.best';
const base = `${origin}/videos/site-assets-v1/agentkit-mcp/agentkit-mcp-showreel-v1`;

export const LANDING_FILM = {
  origin,
  src: `${base}-en.mp4`,
  av1: `${base}-en-av1.mp4`,
  poster: `${base}-en-poster.jpg`,
  label: 'AgentKit MCP showreel, 2 minutes 11 seconds, with English narration and captions',
  kicker: 'The film',
  title: 'One server. Six superpowers.',
  lead: 'Skills, MCP servers, agents, APIs, databases and SSH: six everyday headaches, one connection. Cloud agents are in preview.',
  download: 'Download the AgentKit MCP film (MP4)',
} as const;

const vietnameseFilm = {
  src: `${base}-vi.mp4`,
  av1: `${base}-vi-av1.mp4`,
  poster: `${base}-vi-poster.jpg`,
  label: 'Video giới thiệu AgentKit MCP dài 2 phút 11 giây, có lời đọc và phụ đề tiếng Việt',
  kicker: 'Video giới thiệu',
  title: 'Một máy chủ. Sáu siêu năng lực.',
  lead: 'Kỹ năng, máy chủ MCP, agent, API, cơ sở dữ liệu và SSH: sáu nỗi đau đầu thường ngày, một kết nối. Agent chạy trên đám mây đang trong giai đoạn thử nghiệm.',
  download: 'Tải video giới thiệu AgentKit MCP (MP4)',
} as const;

/**
 * Captions are part of the picture. Only the selected language is requested, on demand. Browsers
 * that decode AV1 take the smaller file; the others fall through to H.264.
 */
export function filmSection(lang: 'en' | 'vi' = 'en'): string {
  const film = lang === 'vi' ? vietnameseFilm : LANDING_FILM;
  return `<section id="film" class="band film" aria-labelledby="film-title">
<div class="wrap center">
<p class="kicker">${film.kicker} · 2:11</p>
<h2 class="h2" id="film-title">${film.title}</h2>
<p class="lead">${film.lead}</p>
</div>
<div class="wrap">
<figure class="film-frame">
<video class="film-video" controls preload="none" playsinline width="1920" height="1080" poster="${film.poster}" aria-label="${film.label}">
<source src="${film.av1}" type="video/mp4; codecs=&quot;av01.0.08M.08, mp4a.40.2&quot;">
<source src="${film.src}" type="video/mp4">
<a href="${film.src}">${film.download}</a>
</video>
</figure>
</div>
</section>`;
}
