/** Versioned assets on the existing CDN. Neither video nor poster is bundled in the gateway. */
const origin = 'https://cdn.agentkit.best';
const base = `${origin}/videos/site-assets-v1/staging/agentkit-mcp-intro-v2`;

export const LANDING_FILM = {
  origin,
  src: `${base}-en.mp4`,
  poster: `${base}-en-poster.jpg`,
  label: 'AgentKit MCP in 80 seconds, with English narration and captions',
  kicker: 'The film',
  title: 'Three bugs. One connection.',
  lead: 'Watch a team use skills, MCP servers and APIs to investigate three bugs. Then see cloud agents prepare draft pull requests in the Swarm staging preview.',
  download: 'Download the AgentKit MCP film (MP4)',
} as const;

const vietnameseFilm = {
  src: `${base}-vi.mp4`,
  poster: `${base}-vi-poster.jpg`,
  label: 'Giới thiệu AgentKit MCP trong 80 giây, có phụ đề tiếng Việt',
  kicker: 'Video giới thiệu',
  title: 'Ba lỗi. Một kết nối.',
  lead: 'Xem cách nhóm phát triển dùng kỹ năng, máy chủ MCP và API để tìm nguyên nhân ba lỗi. Trong bản thử nghiệm Swarm trên staging, các agent trên đám mây còn tạo PR nháp để bạn duyệt.',
  download: 'Tải video giới thiệu AgentKit MCP (MP4)',
} as const;

/** Captions are part of the picture. Only the selected language is requested, on demand. */
export function filmSection(lang: 'en' | 'vi' = 'en'): string {
  const film = lang === 'vi' ? vietnameseFilm : LANDING_FILM;
  return `<section id="film" class="band film" aria-labelledby="film-title">
<div class="wrap center">
<p class="kicker">${film.kicker} · 1:20</p>
<h2 class="h2" id="film-title">${film.title}</h2>
<p class="lead">${film.lead}</p>
</div>
<div class="wrap">
<figure class="film-frame">
<video class="film-video" controls preload="none" playsinline width="1920" height="1080" poster="${film.poster}" aria-label="${film.label}">
<source src="${film.src}" type="video/mp4">
<a href="${film.src}">${film.download}</a>
</video>
</figure>
</div>
</section>`;
}
