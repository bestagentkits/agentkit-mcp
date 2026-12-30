import { DESIGN_TOKENS_CSS } from '../apps/design-tokens.js';
import { SECTION_CSS } from './landing-styles-sections.js';

/**
 * The landing page's one stylesheet: the shared AgentKit design tokens, the page's own surface and
 * scene tokens (dark first, light when the reader's system asks for it, matching the AgentKit site),
 * then the page rules. It is inlined in a single `<style>` element that the page's
 * Content-Security-Policy pins by digest, so the page loads nothing else: no remote font, no
 * script, no image, and no `style` attributes (the policy would refuse them). Generated images such
 * as gradients and same-document SVG patterns are not loads, so they are allowed.
 */
const TOKENS_CSS = `
:root{color-scheme:dark;
--bg:#0a0a0a;--bg-2:#000;--surface:#111;--surface-2:#171717;--line:rgba(255,255,255,.08);--line-2:#1f1f1f;
--fg:#f5f5f5;--fg-2:#a3a3a3;--display:#fff;
--accent:#7cb9ea;--accent-2:#aad6ec;--accent-strong:#5a96c0;--accent-bg:rgba(124,185,234,.12);--accent-line:rgba(124,185,234,.3);
--glow:rgba(124,185,234,.35);--shadow:rgba(0,0,0,.8);--panel:rgba(10,10,10,.74);--btn-bg:#fff;--btn-fg:#0a0a0a;
--ok:#34d399;--ok-bg:rgba(16,185,129,.12);--warn:#fbbf24;--warn-bg:rgba(245,158,11,.1);--warn-line:rgba(251,191,36,.35);
--font:"Archivo",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:var(--ak-font-mono);
--hdr:64px;--pad:clamp(20px,4vw,48px);--max:1360px;--ease:cubic-bezier(.16,1,.3,1);
--m-ft:#14181d;--m-kt:#1c2733;--m-kl:#141b24;--m-kr:#0f151c;--m-dt:#2a4f6e;--m-dl:#1f3b53;--m-dr:#1a3148;
--m-ht:#5a96c0;--m-hl:#437ba4;--m-hr:#356a93;--m-pt:#aad6ec;--m-pl:#7cb9ea;--m-pr:#5a96c0;
--m-nt:#f0f7fd;--m-nl:#c5e4f4;--m-nr:#aad6ec;--m-edge:rgba(124,185,234,.3);--m-grid:#1b2631;--m-belt:#0b0f14;
--m-win:#e0f0fa;--m-lb:#f0f7fd;--m-lbstroke:#0a0a0a;--m-wire:#7cb9ea}
@media (prefers-color-scheme:light){:root{color-scheme:light;
--bg:#fff;--bg-2:#f7f9fb;--surface:#fff;--surface-2:#eef3f8;--line:rgba(10,10,10,.09);--line-2:#e5e8eb;
--fg:#0a0a0a;--fg-2:#52525b;--display:#0a0a0a;
--accent:#356a93;--accent-2:#2a4f6e;--accent-strong:#437ba4;--accent-bg:rgba(67,123,164,.1);--accent-line:rgba(53,106,147,.28);
--glow:rgba(67,123,164,.22);--shadow:rgba(26,49,72,.3);--panel:rgba(255,255,255,.86);--btn-bg:#0a0a0a;--btn-fg:#fff;
--ok:#047857;--ok-bg:#ecfdf5;--warn:#a14a06;--warn-bg:#fffbeb;--warn-line:rgba(161,74,6,.3);
--m-ft:#e3eaf1;--m-kt:#c9d6e2;--m-kl:#aabccc;--m-kr:#93a8bb;--m-dt:#7cb9ea;--m-dl:#5a96c0;--m-dr:#437ba4;
--m-ht:#aad6ec;--m-hl:#7cb9ea;--m-hr:#5a96c0;--m-pt:#e0f0fa;--m-pl:#c5e4f4;--m-pr:#aad6ec;
--m-nt:#fff;--m-nl:#e0f0fa;--m-nr:#c5e4f4;--m-edge:rgba(26,49,72,.22);--m-grid:#cfdae4;--m-belt:#93a8bb;
--m-win:#fff;--m-lb:#1a3148;--m-lbstroke:#fff;--m-wire:#356a93}}
`;

const BASE_CSS = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth;scroll-padding-top:calc(var(--hdr) + 12px)}
body{margin:0;font-family:var(--font);font-size:16px;line-height:1.6;color:var(--fg);background:var(--bg);overflow-x:hidden;-webkit-font-smoothing:antialiased}
svg{display:block;max-width:100%}
a{color:var(--accent);text-underline-offset:3px}
a:hover{color:var(--accent-2)}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px;border-radius:6px}
code{font:500 .9em/1.4 var(--mono);background:var(--accent-bg);border:1px solid var(--accent-line);padding:.1em .4em;border-radius:6px;overflow-wrap:anywhere}
.sprite{position:absolute;width:0;height:0;overflow:hidden}
.wrap{width:100%;max-width:var(--max);margin:0 auto;padding-left:var(--pad);padding-right:var(--pad)}
.skip{position:absolute;left:-999px;top:0}
.skip:focus{left:16px;top:16px;background:var(--surface);color:var(--fg);padding:14px 18px;border-radius:999px;z-index:40}

/* buttons */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 20px;border-radius:999px;font:600 15px/1 var(--font);text-decoration:none;cursor:pointer;border:0;position:relative;isolation:isolate;overflow:hidden;white-space:nowrap;transition:transform .22s var(--ease),box-shadow .22s var(--ease),background .22s,color .22s}
.btn svg{width:18px;height:18px;flex:0 0 auto}
.btn:active{transform:scale(.97)}
.btn-lg{min-height:52px;padding:0 26px;font-size:16px}
.btn-sm{min-height:44px;padding:0 18px;font-size:14px}
.btn-primary{background:var(--btn-bg);color:var(--btn-fg);box-shadow:0 0 0 1px var(--line),0 10px 30px -8px var(--glow)}
.btn-primary::after{content:"";position:absolute;inset:0;border-radius:inherit;background:linear-gradient(120deg,transparent 30%,var(--glow) 50%,transparent 70%);transform:translateX(-120%);transition:transform .6s var(--ease);z-index:-1}
.btn-primary:hover{color:var(--btn-fg);transform:translateY(-2px);box-shadow:0 0 0 1px var(--btn-bg),0 18px 44px -10px var(--glow)}
.btn-primary:hover::after{transform:translateX(120%)}
.btn-ghost{background:var(--accent-bg);color:var(--fg);box-shadow:inset 0 0 0 1px var(--accent-line)}
.btn-ghost:hover{color:var(--fg);background:var(--surface-2);box-shadow:inset 0 0 0 1px var(--accent-strong);transform:translateY(-2px)}
.cta-row{display:flex;flex-wrap:wrap;gap:12px;margin:0 0 16px}
.textlink{display:inline-flex;align-items:center;min-height:44px;font-weight:600;font-size:14px;color:var(--accent);text-decoration:none}
.textlink > span{background:linear-gradient(currentColor,currentColor) no-repeat 0 100%/0 1.5px;transition:background-size .3s var(--ease)}
.textlink:hover > span{background-size:100% 1.5px}

/* header */
.top{position:fixed;inset:0 0 auto;z-index:30;height:var(--hdr);background:color-mix(in srgb,var(--bg) 72%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-bottom:1px solid var(--line)}
.top-row{display:flex;align-items:center;justify-content:space-between;gap:16px;height:100%}
.brand{display:inline-flex;flex:none;align-items:center;gap:10px;min-height:44px;color:var(--fg);text-decoration:none}
.brand:hover{color:var(--fg)}
.brand-mark{width:38px;height:31px}
.brand-word{font-size:18px;font-weight:800;letter-spacing:-.03em}
.brand-chip{font:600 10.5px/1 var(--mono);letter-spacing:.08em;padding:4px 6px;border-radius:6px;border:1px solid var(--accent-line);color:var(--accent)}
.links,.desktop-links,.languages{display:flex;align-items:center}
.links{gap:12px;white-space:nowrap}
.desktop-links a{display:inline-flex;align-items:center;min-height:44px;padding:0 10px;font-size:14px;font-weight:500;color:var(--fg-2);text-decoration:none}
.desktop-links a:hover{color:var(--fg)}
.languages{flex:none;background:var(--surface);box-shadow:inset 0 0 0 1px var(--line-2);border-radius:999px}
.languages a{display:grid;place-items:center;width:44px;min-height:44px;font:600 13px/1 var(--mono);text-decoration:none;letter-spacing:.04em;color:var(--fg-2);border-radius:999px}
.languages a:hover{color:var(--fg);background:var(--surface-2)}
.languages [aria-current]{color:var(--accent-2);background:var(--accent-bg);box-shadow:inset 0 0 0 1px var(--accent-line)}
.menu{position:relative;display:none}
.menu-toggle{display:inline-flex;align-items:center;padding:0 16px;border-radius:999px;font-size:14px;font-weight:600;text-decoration:none;background:var(--accent-bg);box-shadow:inset 0 0 0 1px var(--accent-line);color:var(--fg);min-height:44px}
.menu-toggle svg{display:none;fill:none;stroke:currentColor;stroke-linecap:round;stroke-width:1.7}
/* Linking to a section changes :target and closes the panel without client code. */
#menu:not(:target),#menu:target + #menu-button,#menu:not(:target) ~ .menu-panel{display:none}
.menu-panel{position:absolute;max-height:calc(100dvh - var(--hdr) - 12px);overflow:auto;right:0;top:calc(100% + 10px);display:grid;min-width:220px;padding:8px;border-radius:16px;background:var(--surface);border:1px solid var(--line);box-shadow:0 30px 80px -30px var(--shadow)}
.menu-panel a{display:flex;align-items:center;min-height:44px;padding:0 12px;border-radius:10px;color:var(--fg);text-decoration:none;font-size:15px}
.menu-panel a:hover{background:var(--accent-bg)}

/* hero: giant type over the isometric gateway */
.hero{position:relative;isolation:isolate;min-height:min(100svh,1000px);display:flex;flex-direction:column;padding-top:calc(var(--hdr) + 40px);padding-bottom:110px;overflow:clip}
.hero::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;background:linear-gradient(90deg,color-mix(in srgb,var(--bg) 96%,transparent) 0%,color-mix(in srgb,var(--bg) 80%,transparent) 28%,color-mix(in srgb,var(--bg) 18%,transparent) 44%,transparent 56%)}
.hero::after{content:"";position:absolute;left:0;right:0;bottom:0;height:180px;z-index:-1;pointer-events:none;background:linear-gradient(0deg,var(--bg) 20%,transparent)}
.hero-art{position:absolute;z-index:-2;top:calc(var(--hdr) + 24px);right:0;bottom:56px;width:min(52%,900px);display:flex;align-items:flex-end;-webkit-mask-image:radial-gradient(ellipse 60% 62% at 55% 52%,#000 62%,transparent 100%);mask-image:radial-gradient(ellipse 60% 62% at 55% 52%,#000 62%,transparent 100%)}
.hero-art .iso{width:100%;height:auto;max-height:100%}
.hero-copy{position:relative}
.eyebrow{display:inline-flex;align-items:center;gap:10px;font:500 12px/1.3 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--accent-2);margin:0 0 22px}
.eyebrow .dot{width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px var(--accent-bg),0 0 18px var(--glow);animation:pulse 2.4s ease-in-out infinite}
@keyframes pulse{0%,100%{box-shadow:0 0 0 4px var(--accent-bg),0 0 18px var(--glow)}50%{box-shadow:0 0 0 7px var(--accent-bg),0 0 28px var(--glow)}}
.h1{margin:0 0 24px;font-weight:800;letter-spacing:-.03em;line-height:.94}
.h1-a{display:block;font-size:clamp(20px,2.5vw,36px);font-weight:500;letter-spacing:-.01em;line-height:1.2;color:var(--accent-2);margin-bottom:.3em}
.h1-b{display:block;font-size:clamp(44px,7.6vw,124px);line-height:.95;font-weight:800;letter-spacing:-.05em;color:var(--display);text-shadow:0 0 60px var(--glow);text-wrap:balance}
html:lang(vi) .h1-b{line-height:1.07}
html:lang(vi) .eyebrow{letter-spacing:.1em;line-height:1.5}
.hero-sub{font-size:clamp(16px,1.35vw,19px);line-height:1.6;color:var(--fg-2);max-width:min(560px,42vw);margin:0 0 20px}
.feature-links{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 clamp(16px,2vw,32px);max-width:min(560px,44vw);margin:0 0 30px}
.feature-links a{display:flex;align-items:center;gap:10px;min-height:54px;border-bottom:1px solid var(--accent-line);font-size:clamp(14px,1.15vw,17px);font-weight:600;line-height:1.3;color:var(--fg);text-decoration:none}
.feature-links svg{flex:none;width:20px;height:20px;color:var(--accent)}
.feature-links svg:last-child{margin-left:auto;margin-right:4px;width:16px;height:16px;transform:rotate(45deg)}
.feature-links a:is(:hover,:focus-visible){color:var(--accent-2);border-color:var(--accent)}
.feature-links a:is(:hover,:focus-visible) span{text-decoration:underline}
.endpoint-strip{position:absolute;left:0;right:0;bottom:26px;display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;font:500 12.5px/1.4 var(--mono);color:var(--fg-2)}
.endpoint-strip code{background:none;border:0;padding:0;color:var(--fg);font-size:13px}
.endpoint-strip a{display:inline-flex;align-items:center;min-height:44px;color:var(--fg);text-decoration:underline;text-decoration-color:var(--accent-line)}
.strip-label{letter-spacing:.14em;text-transform:uppercase;color:var(--accent);font-size:11.5px}
.strip-label::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--accent);margin-right:8px;vertical-align:middle;box-shadow:0 0 8px var(--glow)}

/* the isometric scene's materials: top, left and right faces per material */
.iso .floor{fill:var(--m-ft);opacity:.9}
.iso .floorgrid{fill:url(#iso-grid)}
.iso .gridline{fill:none;stroke:var(--m-grid);stroke-width:.7}
.iso .beltpat{fill:url(#iso-belt)}
.iso .beltpatb{fill:url(#iso-belt-b)}
.iso .beltline{stroke:var(--m-belt);stroke-width:1.2}
.iso .kt{fill:var(--m-kt)}.iso .kl{fill:var(--m-kl)}.iso .kr{fill:var(--m-kr)}
.iso .dt{fill:var(--m-dt)}.iso .dl{fill:var(--m-dl)}.iso .dr{fill:var(--m-dr)}
.iso .ht{fill:var(--m-ht)}.iso .hl{fill:var(--m-hl)}.iso .hr{fill:var(--m-hr)}
.iso .pt{fill:var(--m-pt)}.iso .pl{fill:var(--m-pl)}.iso .pr{fill:var(--m-pr)}
.iso .nt{fill:var(--m-nt)}.iso .nl{fill:var(--m-nl)}.iso .nr{fill:var(--m-nr)}
.iso :is(.kt,.kl,.kr,.dt,.dl,.dr,.ht,.hl,.hr,.pt,.pl,.pr){stroke:var(--m-edge);stroke-width:.5;stroke-linejoin:round}
.iso .win{fill:var(--m-win);opacity:.8}
.iso .pool{fill:url(#iso-pool)}
.iso .pool-a{stop-color:var(--accent);stop-opacity:.4}
.iso .pool-b{stop-color:var(--accent);stop-opacity:0}
.iso .ring{fill:none;stroke:var(--m-pt);stroke-width:3}
.iso .ring-in{stroke:var(--m-wire);stroke-width:1.2;stroke-dasharray:4 3}
.iso .cage{fill:none;stroke:var(--m-wire);stroke-width:1;stroke-dasharray:4 3;opacity:.9}
.iso .beacon{fill:var(--m-nt);filter:drop-shadow(0 0 6px var(--accent));animation:beacon 2.4s ease-in-out infinite}
.iso .lb{font:600 8.5px/1 var(--mono);letter-spacing:.06em;fill:var(--m-lb);text-anchor:middle;paint-order:stroke;stroke:var(--m-lbstroke);stroke-width:3;stroke-linejoin:round}
.iso .lb.hot{fill:var(--accent);font-size:10px}
.iso .pa{animation:belt-a 4.5s linear infinite}
.iso .pb{animation:belt-b 4.5s linear infinite}
.iso .pa-2,.iso .pb-2{animation-delay:-1.5s}
.iso .pa-3,.iso .pb-3{animation-delay:-3s}
@keyframes belt-a{0%{transform:translate(0,0);opacity:0}12%,85%{opacity:1}100%{transform:translate(76px,44px);opacity:0}}
@keyframes belt-b{0%{transform:translate(0,0);opacity:0}12%,85%{opacity:1}100%{transform:translate(88px,-51px);opacity:0}}
@keyframes beacon{0%,100%{opacity:1}50%{opacity:.45}}

/* footer */
.foot{border-top:1px solid var(--line-2);padding:36px 0 44px;background:var(--bg-2)}
.foot-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 28px}
.foot-row .fine{margin:0;flex:1 1 240px}
.foot nav{display:flex;flex-wrap:wrap;gap:0 18px}
.foot nav a{display:inline-flex;align-items:center;min-height:44px;font-size:14px;color:var(--fg-2);text-decoration:none}
.foot nav a:hover{color:var(--fg)}

@media (max-width:1159px){
  .desktop-links{display:none}
  .menu{display:block}
}
@media (max-width:899px){
  .hero-sub{max-width:600px}
  .feature-links{max-width:560px}
  .hero{min-height:0;padding-top:calc(var(--hdr) + 36px);padding-bottom:28px}
  .hero::before{background:none}
  .hero-art{position:relative;z-index:0;order:2;inset:auto;width:auto;margin:8px calc(var(--pad) * -1) 0;-webkit-mask-image:radial-gradient(ellipse 70% 70% at 50% 50%,#000 60%,transparent 100%);mask-image:radial-gradient(ellipse 70% 70% at 50% 50%,#000 60%,transparent 100%)}
  .endpoint-strip{position:relative;order:3;bottom:auto;margin-top:8px;padding:14px 16px;border-radius:14px;background:var(--panel);border:1px solid var(--line);width:auto;margin-left:var(--pad);margin-right:var(--pad)}
}
@media (max-width:560px){
  .feature-links{margin-bottom:16px}
  .feature-links a{gap:6px;min-height:44px;font-size:13px}
  .feature-links svg:last-child{display:none}
  .links{gap:8px}
  .links .btn:not(.nav-console),.menu-toggle span{display:none}
  /* A phone keeps the way into the console: the language switch shrinks to the other language. */
  .top .brand-chip,.languages [aria-current]{display:none}
  .nav-console{padding:0 14px}
  .menu-toggle{justify-content:center;width:44px;padding:0}
  .menu-toggle svg{display:block}
  .h1-a{font-size:clamp(17px,5.2vw,22px);text-wrap:balance}
  .cta-row .btn{flex:1 1 100%}
}
@media (max-width:374px){
  .top .brand{gap:6px}
  .top-row{gap:6px}
  html:lang(vi) .eyebrow{font-size:11px;letter-spacing:.07em}
}
@media (max-width:339px){
  .top .brand-word{display:none}
}
@media (max-width:360px){
  .cta-row .btn{padding-inline:12px;white-space:normal;line-height:1.3;text-align:center}
  .feature-links{column-gap:8px}
  .feature-links a{gap:4px;letter-spacing:-.01em}
  .feature-links svg{width:16px;height:16px}
}
@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  *,*::before,*::after{animation:none!important;transition:none!important}
}
`;

/** Tokens first, so every page rule can read them. */
export const LANDING_CSS = `${DESIGN_TOKENS_CSS}\n${TOKENS_CSS.trim()}\n${BASE_CSS.trim()}\n${SECTION_CSS.trim()}`;
