/**
 * The product film shown under the hero. The video and its poster are served from the AgentKit
 * CDN, never from this repository or the gateway, so the page's Content-Security-Policy allows
 * media and images from exactly that one origin and nothing else. The file names are versioned:
 * a new cut gets a new name instead of replacing the old file behind a cached URL.
 */
export const LANDING_FILM = {
  origin: 'https://cdn.agentkit.best',
  src: 'https://cdn.agentkit.best/videos/site-assets-v1/agentkit-mcp-intro-v1-en.mp4',
  poster: 'https://cdn.agentkit.best/videos/site-assets-v1/agentkit-mcp-intro-v1-poster.jpg',
  label:
    'AgentKit MCP product film, with narration and English captions: one sign-in, connected servers, policy and approvals, quarantine, skills, audit, the web console, and how to run it.',
} as const;

/**
 * A click-to-play film section. `preload="none"` keeps the video off the critical path until a
 * visitor presses play; the poster reserves the 16:9 box so nothing shifts while it loads. The
 * narration is captioned in the picture, and the text beside it carries the same points.
 */
export function filmSection(): string {
  return `<section id="film" class="band film" aria-labelledby="film-title">
<div class="wrap center">
<p class="kicker">The film</p>
<h2 class="h2" id="film-title">See the gateway in eighty seconds.</h2>
<p class="lead">One sign-in, your servers behind policy and approvals, changed tools held in quarantine, skills, audit and the console, in one short film with narration and captions.</p>
</div>
<div class="wrap">
<figure class="film-frame">
<video class="film-video" controls preload="none" playsinline width="1920" height="1080" poster="${LANDING_FILM.poster}" aria-label="${LANDING_FILM.label}">
<source src="${LANDING_FILM.src}" type="video/mp4">
<a href="${LANDING_FILM.src}">Download the AgentKit MCP film (MP4)</a>
</video>
</figure>
</div>
</section>`;
}
