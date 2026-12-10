import { DESIGN_TOKENS_CSS } from '../apps/design-tokens.js';

/**
 * The landing page's one stylesheet: the shared AgentKit design tokens (the same `--ak-*` values the
 * console uses) followed by the page rules. It is inlined in a single `<style>` element that the
 * page's Content-Security-Policy pins by digest, so the page loads nothing else: no remote font,
 * no script, no other stylesheet. Light and dark follow `prefers-color-scheme` through the tokens.
 */
const PAGE_CSS = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*{transition:none!important}}
body{margin:0;font-family:var(--ak-font-sans);font-size:var(--ak-text-md);line-height:var(--ak-leading);color:var(--ak-color-text);background:var(--ak-color-bg);background-image:var(--ak-backdrop);background-repeat:no-repeat}
a{color:var(--ak-color-accent)}
a:hover{color:var(--ak-color-accent-hover)}
:focus-visible{outline:var(--ak-focus-width) solid var(--ak-color-focus);outline-offset:2px;border-radius:var(--ak-radius-sm)}
code,pre{font-family:var(--ak-font-mono);font-size:0.875em}
.skip{position:absolute;left:-999px;top:0}
.skip:focus{left:var(--ak-space-4);top:var(--ak-space-4);background:var(--ak-color-surface);padding:var(--ak-space-2) var(--ak-space-4);z-index:10}
.wrap{max-width:72rem;margin:0 auto;padding:0 var(--ak-space-5)}
header.top{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--ak-color-bg) 85%,transparent);backdrop-filter:blur(8px);border-bottom:1px solid var(--ak-color-border)}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:var(--ak-space-4);height:var(--ak-topbar-height)}
.brand{display:flex;align-items:center;gap:var(--ak-space-2);font-weight:var(--ak-weight-bold);letter-spacing:var(--ak-tracking-tight);color:var(--ak-color-text);text-decoration:none}
.brand-mark{width:1.75rem;height:1.75rem;border-radius:var(--ak-radius-md);background:var(--ak-gradient-brand)}
.brand em{font-style:normal;color:var(--ak-color-accent)}
nav.links{display:flex;align-items:center;gap:var(--ak-space-5);font-size:var(--ak-text-sm)}
nav.links a{color:var(--ak-color-text-muted);text-decoration:none}
nav.links a:hover{color:var(--ak-color-text)}
@media (max-width:767px){nav.links .opt{display:none}}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:var(--ak-space-2);min-height:var(--ak-control-height-lg);padding:0 var(--ak-space-5);border-radius:var(--ak-radius-md);font-weight:var(--ak-weight-semibold);font-size:var(--ak-text-sm);text-decoration:none;border:1px solid transparent;transition:background var(--ak-duration-fast) var(--ak-ease-out)}
.btn-primary{background:var(--ak-gradient-cta);color:var(--ak-color-on-cta);box-shadow:var(--ak-shadow-cta)}
.btn-primary:hover{background:var(--ak-gradient-cta-hover);color:var(--ak-color-on-cta)}
.btn-ghost{background:var(--ak-color-surface);color:var(--ak-color-text);border-color:var(--ak-color-border-strong)}
.btn-ghost:hover{background:var(--ak-color-surface-muted);color:var(--ak-color-text)}
nav.links .btn{min-height:var(--ak-control-height);padding:0 var(--ak-space-4);color:var(--ak-color-on-cta)}
.hero{padding:var(--ak-space-12) 0 var(--ak-space-10)}
.overline{display:inline-block;font-size:var(--ak-text-xs);font-weight:var(--ak-weight-semibold);letter-spacing:var(--ak-tracking-overline);text-transform:uppercase;color:var(--ak-color-accent-soft-text);background:var(--ak-color-accent-soft);padding:var(--ak-space-1) var(--ak-space-3);border-radius:var(--ak-radius-full)}
h1{font-size:clamp(2rem,5vw,3.25rem);line-height:1.1;letter-spacing:var(--ak-tracking-tight);margin:var(--ak-space-4) 0;max-width:22ch}
.lede{font-size:var(--ak-text-lg);color:var(--ak-color-text-muted);max-width:60ch;margin:0 0 var(--ak-space-6)}
.actions{display:flex;flex-wrap:wrap;gap:var(--ak-space-3)}
.endpoint{margin-top:var(--ak-space-6);display:flex;flex-wrap:wrap;align-items:center;gap:var(--ak-space-2);font-size:var(--ak-text-sm);color:var(--ak-color-text-muted)}
.endpoint code{background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-sm);padding:var(--ak-space-1) var(--ak-space-2);color:var(--ak-color-text);word-break:break-all}
section{padding:var(--ak-space-10) 0;border-top:1px solid var(--ak-color-border)}
h2{font-size:var(--ak-text-xl);letter-spacing:var(--ak-tracking-tight);margin:0 0 var(--ak-space-2)}
.section-lede{color:var(--ak-color-text-muted);margin:0 0 var(--ak-space-6);max-width:65ch}
.grid{display:grid;gap:var(--ak-space-4);grid-template-columns:1fr}
@media (min-width:768px){.grid{grid-template-columns:repeat(2,1fr)}}
@media (min-width:1100px){.grid.three{grid-template-columns:repeat(3,1fr)}}
.card{background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);padding:var(--ak-space-5);box-shadow:var(--ak-shadow-sm)}
.card h3{font-size:var(--ak-text-md);margin:0 0 var(--ak-space-3);display:flex;align-items:center;gap:var(--ak-space-2)}
.card ul{margin:0;padding:0;list-style:none;display:grid;gap:var(--ak-space-3)}
.card li{font-size:var(--ak-text-sm);color:var(--ak-color-text-muted)}
.card li strong{display:block;color:var(--ak-color-text);font-weight:var(--ak-weight-semibold)}
.tag{display:inline-block;font-size:var(--ak-text-xs);font-weight:var(--ak-weight-semibold);letter-spacing:0.02em;padding:0 var(--ak-space-2);border-radius:var(--ak-radius-full);vertical-align:middle;margin-left:var(--ak-space-1)}
.tag-incoming{color:var(--ak-color-warn);background:var(--ak-color-warn-bg);border:1px solid currentColor}
.tag-live{color:var(--ak-color-ok);background:var(--ak-color-ok-bg)}
.issue{font-size:var(--ak-text-xs);color:var(--ak-color-text-muted);margin-left:var(--ak-space-1)}
ol.steps{margin:0;padding:0;list-style:none;counter-reset:step;display:grid;gap:var(--ak-space-4)}
ol.steps>li{counter-increment:step;position:relative;padding-left:var(--ak-space-10)}
ol.steps>li::before{content:counter(step);position:absolute;left:0;top:0;width:1.75rem;height:1.75rem;border-radius:var(--ak-radius-full);background:var(--ak-color-accent-soft);color:var(--ak-color-accent-soft-text);font-weight:var(--ak-weight-bold);font-size:var(--ak-text-sm);display:flex;align-items:center;justify-content:center}
ol.steps h3{margin:0 0 var(--ak-space-2);font-size:var(--ak-text-md)}
ol.steps p{margin:0 0 var(--ak-space-2);color:var(--ak-color-text-muted);font-size:var(--ak-text-sm)}
pre{background:var(--ak-color-surface-muted);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-md);padding:var(--ak-space-3) var(--ak-space-4);overflow-x:auto;margin:0 0 var(--ak-space-2);color:var(--ak-color-text)}
footer{border-top:1px solid var(--ak-color-border);padding:var(--ak-space-8) 0;font-size:var(--ak-text-sm);color:var(--ak-color-text-muted)}
footer .wrap{display:flex;flex-wrap:wrap;gap:var(--ak-space-4);justify-content:space-between}
footer nav{display:flex;flex-wrap:wrap;gap:var(--ak-space-4)}
`;

/** Tokens first, so every page rule can read them. */
export const LANDING_CSS = `${DESIGN_TOKENS_CSS}\n${PAGE_CSS.trim()}`;
