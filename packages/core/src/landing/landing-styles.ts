import { DESIGN_TOKENS_CSS } from '../apps/design-tokens.js';

/**
 * The landing page's one stylesheet: the shared AgentKit design tokens (the same `--ak-*` values the
 * console uses) followed by the page rules. It is inlined in a single `<style>` element that the
 * page's Content-Security-Policy pins by digest, so the page loads nothing else: no remote font,
 * no script, no other stylesheet, and no `style` attributes (the policy would refuse them). Inline
 * SVG illustrations take their colors from classes here, so light and dark both follow the tokens.
 */
const PAGE_CSS = `
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth;scroll-padding-top:calc(var(--ak-topbar-height) + var(--ak-space-4))}
body{margin:0;font-family:var(--ak-font-sans);font-size:var(--ak-text-md);line-height:var(--ak-leading);color:var(--ak-color-text);background:var(--ak-color-bg);overflow-x:hidden}
img,svg{display:block;max-width:100%}
a{color:var(--ak-color-accent);text-underline-offset:3px}
a:hover{color:var(--ak-color-accent-hover)}
:focus-visible{outline:var(--ak-focus-width) solid var(--ak-color-focus);outline-offset:3px;border-radius:var(--ak-radius-sm)}
code,pre,.mono{font-family:var(--ak-font-mono)}
.skip{position:absolute;left:-999px;top:0}
.skip:focus{left:var(--ak-space-4);top:var(--ak-space-4);background:var(--ak-color-surface);padding:var(--ak-space-2) var(--ak-space-4);z-index:20}
.wrap{max-width:76rem;margin:0 auto;padding:0 var(--ak-space-5)}
@media (min-width:768px){.wrap{padding:0 var(--ak-space-8)}}

/* Header */
header.top{position:sticky;top:0;z-index:10;background:color-mix(in srgb,var(--ak-color-bg) 82%,transparent);backdrop-filter:saturate(1.4) blur(10px);-webkit-backdrop-filter:saturate(1.4) blur(10px);border-bottom:1px solid var(--ak-color-border)}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:var(--ak-space-4);height:var(--ak-topbar-height)}
.brand{display:flex;align-items:center;gap:var(--ak-space-2);font-weight:var(--ak-weight-bold);letter-spacing:var(--ak-tracking-tight);color:var(--ak-color-text);text-decoration:none;white-space:nowrap}
.brand{min-height:var(--ak-control-height-lg)}
.brand:hover{color:var(--ak-color-text)}
.brand-mark{display:inline-grid;place-items:center;flex:none;width:1.75rem;height:1.75rem;border-radius:var(--ak-radius-md);background:var(--ak-gradient-cta);color:var(--ak-color-on-cta);font-size:var(--ak-text-xs);font-weight:var(--ak-weight-bold);letter-spacing:.02em;box-shadow:var(--ak-shadow-sm)}
.brand em{font-style:normal;color:var(--ak-color-accent)}
.brand small{font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);font-weight:var(--ak-weight-medium);color:var(--ak-color-text-muted);border:1px solid var(--ak-color-border-strong);border-radius:var(--ak-radius-sm);padding:0 var(--ak-space-1)}
nav.links{display:flex;align-items:center;gap:var(--ak-space-5);font-size:var(--ak-text-sm)}
nav.links a:not(.btn){color:var(--ak-color-text-muted);text-decoration:none}
nav.links a:not(.btn):hover{color:var(--ak-color-text)}
details.menu{display:none;position:relative}
details.menu summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;min-height:var(--ak-control-height-lg);padding:0 var(--ak-space-3);border:1px solid var(--ak-color-border-strong);border-radius:var(--ak-radius-md);color:var(--ak-color-text);font-weight:var(--ak-weight-semibold)}
details.menu summary::-webkit-details-marker{display:none}
.menu-panel{position:absolute;right:0;top:calc(100% + var(--ak-space-2));display:grid;min-width:12rem;padding:var(--ak-space-2);background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);box-shadow:var(--ak-shadow-md)}
.menu-panel a{display:block;padding:var(--ak-space-3) var(--ak-space-3);border-radius:var(--ak-radius-sm)}
.menu-panel a:hover{background:var(--ak-color-surface-muted)}
@media (max-width:899px){nav.links .opt{display:none}details.menu{display:block}}

/* Buttons */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:var(--ak-space-2);min-height:var(--ak-control-height-lg);padding:0 var(--ak-space-5);border-radius:var(--ak-radius-md);font-weight:var(--ak-weight-semibold);font-size:var(--ak-text-sm);text-decoration:none;border:1px solid transparent;white-space:nowrap;transition:background var(--ak-duration-fast) var(--ak-ease-out),transform var(--ak-duration-fast) var(--ak-ease-out),border-color var(--ak-duration-fast) var(--ak-ease-out)}
.btn:active{transform:translateY(1px)}
.btn svg{width:1rem;height:1rem;flex:none}
.btn-primary{background:var(--ak-gradient-cta);color:var(--ak-color-on-cta);box-shadow:var(--ak-shadow-cta)}
.btn-primary:hover{background:var(--ak-gradient-cta-hover);color:var(--ak-color-on-cta)}
.btn-ghost{background:var(--ak-color-surface);color:var(--ak-color-text);border-color:var(--ak-color-border-strong)}
.btn-ghost:hover{color:var(--ak-color-text);border-color:var(--ak-color-accent)}
.btn-sm{min-height:var(--ak-control-height-lg);padding:0 var(--ak-space-4)}
.actions{display:flex;flex-wrap:wrap;gap:var(--ak-space-3)}

/* Shared type */
.overline{display:inline-flex;align-items:center;gap:var(--ak-space-2);font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);font-weight:var(--ak-weight-medium);letter-spacing:var(--ak-tracking-overline);text-transform:uppercase;color:var(--ak-color-accent-soft-text);background:var(--ak-color-accent-soft);padding:var(--ak-space-1) var(--ak-space-3);border-radius:var(--ak-radius-full)}
.pulse{width:.5rem;height:.5rem;border-radius:var(--ak-radius-full);background:var(--ak-color-ok);box-shadow:0 0 0 3px var(--ak-color-ok-bg)}
h1,h2,h3{letter-spacing:var(--ak-tracking-tight);line-height:var(--ak-leading-tight);text-wrap:balance}
h1{font-size:clamp(2.25rem,5.2vw,4rem);line-height:1.04;margin:var(--ak-space-5) 0}
:root{--lp-headline:var(--ak-gradient-cta-hover)}
@media (prefers-color-scheme:dark){:root{--lp-headline:var(--ak-gradient-brand)}}
h1 .grad{background:var(--lp-headline);-webkit-background-clip:text;background-clip:text;color:transparent}
h2{font-size:clamp(1.75rem,3.2vw,2.5rem);margin:var(--ak-space-3) 0 var(--ak-space-3)}
h3{font-size:var(--ak-text-lg);margin:0 0 var(--ak-space-2)}
.lede{font-size:clamp(1.0625rem,1.4vw,1.25rem);color:var(--ak-color-text-muted);max-width:56ch;margin:0 0 var(--ak-space-8);text-wrap:pretty}
.muted{color:var(--ak-color-text-muted)}
.eyebrow{font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);letter-spacing:var(--ak-tracking-overline);text-transform:uppercase;color:var(--ak-color-accent)}

/* Sections */
section{padding:clamp(4rem,9vw,8rem) 0;position:relative}
section+section{border-top:1px solid var(--ak-color-border)}
.section-head{max-width:44rem;margin-bottom:clamp(2rem,5vw,3.5rem)}
.section-head p{color:var(--ak-color-text-muted);margin:0;font-size:var(--ak-text-lg);text-wrap:pretty}

/* Hero */
.hero{padding:clamp(3rem,7vw,6rem) 0 clamp(4rem,8vw,7rem);background-image:var(--ak-backdrop);background-repeat:no-repeat;overflow:hidden}
.hero::before{content:"";position:absolute;inset:0;background-image:linear-gradient(var(--ak-color-border) 1px,transparent 1px),linear-gradient(90deg,var(--ak-color-border) 1px,transparent 1px);background-size:48px 48px;opacity:.45;-webkit-mask-image:radial-gradient(ellipse 70% 60% at 70% 30%,#000 10%,transparent 75%);mask-image:radial-gradient(ellipse 70% 60% at 70% 30%,#000 10%,transparent 75%);pointer-events:none}
.hero-grid{position:relative;display:grid;gap:clamp(2.5rem,5vw,4rem);align-items:center}
@media (min-width:1024px){.hero-grid{grid-template-columns:minmax(0,1.05fr) minmax(0,1fr)}}
.endpoint{margin-top:var(--ak-space-6);display:inline-flex;flex-wrap:wrap;align-items:center;gap:var(--ak-space-2) var(--ak-space-3);font-size:var(--ak-text-sm);color:var(--ak-color-text-muted);background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-md);padding:var(--ak-space-2) var(--ak-space-3);box-shadow:var(--ak-shadow-sm);max-width:100%}
.endpoint code{color:var(--ak-color-text);word-break:break-all}
.endpoint .sep{width:1px;align-self:stretch;background:var(--ak-color-border)}
@media (max-width:559px){.endpoint .sep{display:none}}

/* Window mockups (chat, terminal, console) */
.window{background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);box-shadow:var(--ak-shadow-md);overflow:hidden;min-width:0}
.window-bar{display:flex;align-items:center;gap:var(--ak-space-2);padding:var(--ak-space-3) var(--ak-space-4);border-bottom:1px solid var(--ak-color-border);background:var(--ak-color-surface-muted);font-size:var(--ak-text-xs);color:var(--ak-color-text-muted)}
.dots{display:flex;gap:6px;margin-right:var(--ak-space-2)}
.dots i{width:10px;height:10px;border-radius:var(--ak-radius-full);background:var(--ak-color-border-strong)}
.window-bar .title{font-family:var(--ak-font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.window-body{padding:var(--ak-space-5);display:grid;gap:var(--ak-space-4);font-size:var(--ak-text-sm)}
.hero-visual{position:relative}
.hero-visual .window{transform:perspective(1600px) rotateY(-4deg) rotateX(2deg)}
@media (max-width:1023px){.hero-visual .window{transform:none}}
.float-card{position:absolute;right:-.5rem;bottom:-1.75rem;width:min(16rem,62%);background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);box-shadow:var(--ak-shadow-md);padding:var(--ak-space-3) var(--ak-space-4);font-size:var(--ak-text-xs)}
.float-card b{display:block;font-size:var(--ak-text-sm);margin-bottom:var(--ak-space-1)}
@media (min-width:560px){.hero-visual .window-body{padding-bottom:calc(var(--ak-space-5) + 3.5rem)}}
@media (max-width:559px){.float-card{position:static;width:auto;margin-top:var(--ak-space-4)}}
.msg{display:grid;grid-template-columns:auto 1fr;gap:var(--ak-space-3);align-items:start}
.avatar{width:1.75rem;height:1.75rem;border-radius:var(--ak-radius-full);display:grid;place-items:center;font-size:var(--ak-text-xs);font-weight:var(--ak-weight-bold);background:var(--ak-color-surface-muted);color:var(--ak-color-text-muted);border:1px solid var(--ak-color-border)}
.avatar.ai{background:var(--ak-gradient-cta);color:var(--ak-color-on-cta);border-color:transparent}
.bubble{background:var(--ak-color-surface-muted);border-radius:var(--ak-radius-md);padding:var(--ak-space-2) var(--ak-space-3);color:var(--ak-color-text)}
.tool{border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-md);overflow:hidden}
.tool-head{display:flex;align-items:center;justify-content:space-between;gap:var(--ak-space-2);padding:var(--ak-space-2) var(--ak-space-3);font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);background:var(--ak-color-surface-muted);border-bottom:1px solid var(--ak-color-border)}
.tool-head span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tool-body{padding:var(--ak-space-2) var(--ak-space-3);font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);color:var(--ak-color-text-muted);overflow-wrap:anywhere}
.tool-body .k{color:var(--ak-color-accent)}
.gate{display:grid;gap:var(--ak-space-2);border:1px solid color-mix(in srgb,var(--ak-color-warn) 45%,transparent);background:var(--ak-color-warn-bg);border-radius:var(--ak-radius-md);padding:var(--ak-space-3)}
.gate-title{display:flex;align-items:center;gap:var(--ak-space-2);font-weight:var(--ak-weight-semibold);color:var(--ak-color-warn)}
.gate-title svg{width:1rem;height:1rem}
.gate p{margin:0;color:var(--ak-color-text-muted);font-size:var(--ak-text-xs)}

/* Pills */
.pill{display:inline-flex;align-items:center;gap:var(--ak-space-1);font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);font-weight:var(--ak-weight-medium);padding:0 var(--ak-space-2);border-radius:var(--ak-radius-full);white-space:nowrap;line-height:1.6}
.pill-ok{color:var(--ak-color-ok);background:var(--ak-color-ok-bg)}
.pill-warn{color:var(--ak-color-warn);background:var(--ak-color-warn-bg)}
.pill-info{color:var(--ak-color-info);background:var(--ak-color-info-bg)}
.pill-muted{color:var(--ak-color-unknown);background:var(--ak-color-unknown-bg)}
.pill-incoming{color:var(--ak-color-warn);background:var(--ak-color-warn-bg);border:1px solid color-mix(in srgb,var(--ak-color-warn) 40%,transparent)}

/* Flow diagram */
.flow{background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);box-shadow:var(--ak-shadow-md);padding:clamp(1rem,3vw,2rem);overflow:hidden}
.flow svg{width:100%;height:auto}
.flow-mobile{display:none}
@media (max-width:1023px){.flow-wide{display:none}.flow-mobile{display:block;max-width:34rem;margin:0 auto}}
.d-node{fill:var(--ak-color-surface);stroke:var(--ak-color-border-strong);stroke-width:1.25}
.d-core{fill:var(--ak-color-accent-soft);stroke:var(--ak-color-accent);stroke-width:1.5}
.d-check{fill:var(--ak-color-surface);stroke:var(--ak-color-accent);stroke-width:1}
.d-label{fill:var(--ak-color-text);font-family:var(--ak-font-sans);font-size:15px;font-weight:600}
.d-sub{fill:var(--ak-color-text-muted);font-family:var(--ak-font-mono);font-size:11.5px}
.d-core-label{fill:var(--ak-color-accent-soft-text);font-family:var(--ak-font-sans);font-size:19px;font-weight:700}
.d-check-label{fill:var(--ak-color-accent-soft-text);font-family:var(--ak-font-mono);font-size:11.5px;font-weight:500}
.d-col{fill:var(--ak-color-text-muted);font-family:var(--ak-font-mono);font-size:11px;letter-spacing:.08em}
.d-wire{fill:none;stroke:var(--ak-color-accent);stroke-width:1.5;stroke-dasharray:5 6;opacity:.85;animation:wire 1.6s linear 6}
.d-wire.slow{animation-duration:2.4s}
.d-dot{fill:var(--ak-color-accent)}
.d-icon{fill:none;stroke:var(--ak-color-accent);stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
@keyframes wire{to{stroke-dashoffset:-22}}
.legend{display:flex;flex-wrap:wrap;gap:var(--ak-space-2) var(--ak-space-5);margin-top:var(--ak-space-5);font-size:var(--ak-text-sm);color:var(--ak-color-text-muted)}
.legend b{color:var(--ak-color-text);font-weight:var(--ak-weight-semibold)}

/* Use cases */
.cases{display:grid;gap:var(--ak-space-5);grid-template-columns:1fr}
@media (min-width:768px){.cases{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1100px){.cases{grid-template-columns:repeat(3,minmax(0,1fr))}}
.case{display:flex;flex-direction:column;gap:var(--ak-space-4);background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);padding:var(--ak-space-6);box-shadow:var(--ak-shadow-sm)}
.case-icon{width:2.75rem;height:2.75rem;border-radius:var(--ak-radius-md);display:grid;place-items:center;background:var(--ak-color-accent-soft);color:var(--ak-color-accent)}
.case-icon svg{width:1.375rem;height:1.375rem}
.case h3{margin:0}
.case p{margin:0;color:var(--ak-color-text-muted);font-size:var(--ak-text-sm);flex:1}
.case .snippet{font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);background:var(--ak-color-surface-muted);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-sm);padding:var(--ak-space-2) var(--ak-space-3);color:var(--ak-color-text-muted);overflow-wrap:anywhere}
.case .snippet b{color:var(--ak-color-accent);font-weight:var(--ak-weight-medium)}
.case .who{font-size:var(--ak-text-xs);font-family:var(--ak-font-mono);color:var(--ak-color-text-muted);text-transform:uppercase;letter-spacing:var(--ak-tracking-overline)}

/* Console showcase */
.showcase{display:grid;gap:clamp(2rem,5vw,4rem);align-items:center}
@media (min-width:1024px){.showcase{grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr)}}
.checklist{list-style:none;margin:var(--ak-space-6) 0 var(--ak-space-8);padding:0;display:grid;gap:var(--ak-space-3)}
.checklist li{display:grid;grid-template-columns:auto 1fr;gap:var(--ak-space-3);align-items:start;color:var(--ak-color-text-muted)}
.checklist li b{color:var(--ak-color-text);font-weight:var(--ak-weight-semibold)}
.check{width:1.25rem;height:1.25rem;border-radius:var(--ak-radius-full);display:grid;place-items:center;background:var(--ak-color-ok-bg);color:var(--ak-color-ok);margin-top:2px}
.check svg{width:.75rem;height:.75rem}
.console{display:grid;grid-template-columns:1fr}
@media (min-width:640px){.console{grid-template-columns:9.5rem minmax(0,1fr)}}
.console-nav{display:none;border-right:1px solid var(--ak-color-border);padding:var(--ak-space-3);gap:2px;font-size:var(--ak-text-xs);color:var(--ak-color-text-muted);align-content:start}
@media (min-width:640px){.console-nav{display:grid}}
.console-nav span{padding:var(--ak-space-2) var(--ak-space-3);border-radius:var(--ak-radius-sm)}
.console-nav .on{background:var(--ak-color-accent-soft);color:var(--ak-color-accent-soft-text);font-weight:var(--ak-weight-semibold)}
.console-main{padding:var(--ak-space-4);display:grid;gap:var(--ak-space-3);min-width:0}
.console-main h4{margin:0;font-size:var(--ak-text-sm)}
.rows{border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-md);overflow:hidden}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--ak-space-3);align-items:center;padding:var(--ak-space-2) var(--ak-space-3);font-size:var(--ak-text-xs);border-top:1px solid var(--ak-color-border)}
.row:first-child{border-top:0}
.row .name{font-family:var(--ak-font-mono);color:var(--ak-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .name small{display:block;font-family:var(--ak-font-sans);color:var(--ak-color-text-muted)}
.mini-btns{display:flex;gap:var(--ak-space-1)}
.mini-btns span{font-size:var(--ak-text-xs);padding:0 var(--ak-space-2);border-radius:var(--ak-radius-sm);border:1px solid var(--ak-color-border-strong);color:var(--ak-color-text)}
.mini-btns span.yes{background:var(--ak-color-accent);border-color:var(--ak-color-accent);color:var(--ak-color-accent-text)}
.caption{margin-top:var(--ak-space-3);font-size:var(--ak-text-xs);color:var(--ak-color-text-muted);text-align:center}

/* Feature catalogue */
.feature-grid{display:grid;gap:var(--ak-space-4);grid-template-columns:1fr}
@media (min-width:768px){.feature-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.feature{background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);padding:var(--ak-space-5) var(--ak-space-6)}
.feature h3{display:flex;align-items:center;gap:var(--ak-space-2);font-size:var(--ak-text-md);margin-bottom:var(--ak-space-4)}
.feature h3 .num{font-family:var(--ak-font-mono);font-size:var(--ak-text-xs);color:var(--ak-color-accent);font-weight:var(--ak-weight-medium)}
.feature ul{margin:0;padding:0;list-style:none;display:grid;gap:var(--ak-space-3)}
.feature li{font-size:var(--ak-text-sm);color:var(--ak-color-text-muted);padding-left:var(--ak-space-4);position:relative}
.feature li::before{content:"";position:absolute;left:0;top:.6em;width:6px;height:6px;border-radius:2px;background:var(--ak-color-accent)}
.feature li strong{display:block;color:var(--ak-color-text);font-weight:var(--ak-weight-semibold)}

/* Steps */
.hero-grid>*,.steps-grid>*,.showcase>*,ol.steps>li,.cases>*,.feature-grid>*{min-width:0}
pre{max-width:100%}
.steps-grid{display:grid;gap:clamp(2rem,4vw,3rem);grid-template-columns:1fr}
@media (min-width:1024px){.steps-grid{grid-template-columns:minmax(0,.8fr) minmax(0,1.2fr)}}
ol.steps{margin:0;padding:0;list-style:none;counter-reset:step;display:grid;gap:var(--ak-space-5)}
ol.steps>li{counter-increment:step;position:relative;padding:0 0 var(--ak-space-5) 3.5rem;border-bottom:1px dashed var(--ak-color-border)}
ol.steps>li:last-child{border-bottom:0;padding-bottom:0}
ol.steps>li::before{content:counter(step,decimal-leading-zero);position:absolute;left:0;top:-2px;width:2.5rem;height:2.5rem;border-radius:var(--ak-radius-md);background:var(--ak-gradient-cta);color:var(--ak-color-on-cta);font-family:var(--ak-font-mono);font-weight:var(--ak-weight-bold);font-size:var(--ak-text-sm);display:flex;align-items:center;justify-content:center;box-shadow:var(--ak-shadow-cta)}
ol.steps h3{font-size:var(--ak-text-lg);margin:0 0 var(--ak-space-2)}
ol.steps p{margin:0 0 var(--ak-space-3);color:var(--ak-color-text-muted);font-size:var(--ak-text-sm)}
pre{background:var(--ak-color-surface-muted);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-md);padding:var(--ak-space-3) var(--ak-space-4);overflow-x:auto;margin:0;color:var(--ak-color-text);font-size:var(--ak-text-sm);line-height:1.6}
pre .p{color:var(--ak-color-accent);user-select:none}
pre.cmd{white-space:pre-wrap;overflow-wrap:anywhere}
pre.cmd code{user-select:all}
.term{background:#0d1117;border-color:#1f2937}
.term .window-bar{background:#161b22;border-color:#1f2937;color:#9ca3af}
.term .dots i{background:#30363d}
.term pre{background:transparent;border:0;color:#e5e7eb;padding:var(--ak-space-4) var(--ak-space-5);border-radius:0}
.term .p{color:#7cb9ea}
.term .ok{color:#34d399}
.term .dim{color:#9ca3af}
.term .warn{color:#fbbf24}
.sticky-term{position:sticky;top:calc(var(--ak-topbar-height) + var(--ak-space-6))}

/* Incoming */
.incoming{display:grid;gap:var(--ak-space-3);grid-template-columns:1fr}
@media (min-width:768px){.incoming{grid-template-columns:repeat(2,minmax(0,1fr))}}
.incoming article{display:grid;gap:var(--ak-space-2);background:var(--ak-color-surface);border:1px dashed var(--ak-color-border-strong);border-radius:var(--ak-radius-lg);padding:var(--ak-space-5)}
.incoming h3{display:flex;flex-wrap:wrap;align-items:center;gap:var(--ak-space-2);font-size:var(--ak-text-md);margin:0}
.incoming p{margin:0;color:var(--ak-color-text-muted);font-size:var(--ak-text-sm)}
.issues a{display:inline-block;padding:var(--ak-space-1) 0;min-height:1.5rem}
.issues{display:flex;flex-wrap:wrap;gap:var(--ak-space-1) var(--ak-space-3);font-family:var(--ak-font-mono);font-size:var(--ak-text-xs)}

/* FAQ */
.faq{display:grid;gap:var(--ak-space-3);max-width:52rem}
.faq details{background:var(--ak-color-surface);border:1px solid var(--ak-color-border);border-radius:var(--ak-radius-lg);transition:border-color var(--ak-duration-fast) var(--ak-ease-out)}
.faq details[open]{border-color:color-mix(in srgb,var(--ak-color-accent) 50%,var(--ak-color-border));box-shadow:var(--ak-shadow-sm)}
.faq summary{cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:var(--ak-space-4);padding:var(--ak-space-4) var(--ak-space-5);font-weight:var(--ak-weight-semibold);min-height:3rem}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"+";content:"+" / "";font-family:var(--ak-font-mono);font-size:var(--ak-text-lg);color:var(--ak-color-accent);transition:transform var(--ak-duration-fast) var(--ak-ease-out);flex:none}
.faq details[open] summary::after{transform:rotate(45deg)}
.faq details p{margin:0;padding:0 var(--ak-space-5) var(--ak-space-5);color:var(--ak-color-text-muted);font-size:var(--ak-text-sm);max-width:68ch}

/* Final CTA */
.cta-band{position:relative;overflow:hidden;border-radius:calc(var(--ak-radius-lg) * 1.5);padding:clamp(2.5rem,6vw,4.5rem);background:var(--ak-gradient-cta);color:var(--ak-color-on-cta);display:grid;gap:var(--ak-space-6);align-items:center}
@media (min-width:900px){.cta-band{grid-template-columns:minmax(0,1.3fr) auto}}
.cta-band::after{content:"";position:absolute;inset:0;background-image:radial-gradient(circle at 85% 20%,rgba(255,255,255,.08),transparent 45%),linear-gradient(rgba(255,255,255,.07) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.07) 1px,transparent 1px);background-size:auto,36px 36px,36px 36px;pointer-events:none}
.cta-band>*{position:relative;z-index:1}
.cta-band h2{margin:0 0 var(--ak-space-2);color:var(--ak-color-on-cta)}
.cta-band p{margin:0;color:#fff;max-width:48ch}
.cta-band :focus-visible{outline-color:#fff;box-shadow:0 0 0 5px #1a3148}
.cta-band .btn-light{background:#fff;color:#1a3148}
.cta-band .btn-light:hover{background:#e0f0fa;color:#1a3148}
.cta-band .btn-outline{color:#fff;border-color:rgba(255,255,255,.8)}
.cta-band .btn-outline:hover{background:rgba(255,255,255,.1);color:#fff}

/* Footer */
footer{border-top:1px solid var(--ak-color-border);padding:var(--ak-space-10) 0;font-size:var(--ak-text-sm);color:var(--ak-color-text-muted)}
footer .wrap{display:flex;flex-wrap:wrap;gap:var(--ak-space-4);justify-content:space-between;align-items:center}
footer nav{display:flex;flex-wrap:wrap;gap:var(--ak-space-5)}
footer a{display:inline-block;padding:var(--ak-space-2) 0;color:var(--ak-color-text-muted);text-decoration:none}
footer a:hover{color:var(--ak-color-text)}

/* Entrance: a short hero slide; it never changes opacity, so the text shows even if the animation never runs */
@keyframes rise{from{transform:translateY(14px)}to{transform:none}}
.rise{animation:rise .7s var(--ak-ease-out) both}
.rise-2{animation-delay:.08s}.rise-3{animation-delay:.16s}.rise-4{animation-delay:.28s}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{animation:none!important;transition:none!important}}
`;

/** Tokens first, so every page rule can read them. */
export const LANDING_CSS = `${DESIGN_TOKENS_CSS}\n${PAGE_CSS.trim()}`;
