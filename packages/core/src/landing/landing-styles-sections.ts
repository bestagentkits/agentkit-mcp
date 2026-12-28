/**
 * Rules for the sections below the hero: numbered bands, the agent panel, use-case cards, setup
 * steps, the console mockup, the feature list, the roadmap tags, the FAQ and the closing call to
 * action. Colours come from the page tokens in landing-styles.ts, so both themes follow them.
 */
export const SECTION_CSS = `
.band{position:relative;padding:clamp(88px,14vh,150px) 0}
.band-solid{background:var(--bg-2);border-top:1px solid var(--line-2);border-bottom:1px solid var(--line-2)}
.split{display:grid;gap:48px;align-items:start}
.split > *,.showcase > *{min-width:0}
.showcase{display:grid;gap:48px;align-items:center}
.sticky{position:sticky;top:calc(var(--hdr) + 32px)}
.kicker{font:500 12px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--accent);margin:0 0 18px}
.h2{font-size:clamp(30px,4.6vw,60px);line-height:1.08;letter-spacing:-.03em;font-weight:700;margin:0 0 20px;max-width:16ch;color:var(--fg);text-wrap:balance}
.h2-xl{font-size:clamp(38px,6.4vw,96px);letter-spacing:-.04em;line-height:1;font-weight:800;max-width:none}
html:lang(vi) .h2{line-height:1.17}
html:lang(vi) .kicker{line-height:1.5;letter-spacing:.1em}
.lead{font-size:clamp(17px,1.4vw,20px);line-height:1.65;color:var(--fg-2);margin:0 0 28px;max-width:660px}
.lead-narrow{max-width:40ch}
.center{text-align:center}
.center .lead,.center .h2{margin-left:auto;margin-right:auto}
.center .cta-row{justify-content:center}
.film{padding-top:clamp(40px,7vh,80px)}
.film-frame{margin:40px auto 0;max-width:1120px;border:1px solid var(--line);border-radius:16px;overflow:hidden;background:#000;aspect-ratio:16/9}
.film-video{display:block;width:100%;height:100%;object-fit:cover}
.fine{font-size:13.5px;line-height:1.65;color:var(--fg-2);margin:12px 0 0}

/* numbered lists with outlined numerals */
.pains,.steps{list-style:none;margin:8px 0 0;padding:0;display:grid}
.pains li,.steps li{display:grid;grid-template-columns:72px minmax(0,1fr);gap:12px;align-items:start;padding:20px 0;border-top:1px solid var(--line)}
.num{font:800 52px/1 var(--font);letter-spacing:-.04em;color:transparent;-webkit-text-stroke:1.2px var(--accent)}
.pains h3,.steps h3{margin:4px 0 6px;font-size:19px;line-height:1.3;letter-spacing:-.01em;font-weight:700;color:var(--fg)}
.pains p,.steps p{margin:0 0 12px;font-size:15.5px;line-height:1.65;color:var(--fg-2)}
.steps p b{color:var(--fg)}
.cmd-line{position:relative;font:500 14px/1.55 var(--mono);padding:13px 16px;border-radius:12px;background:var(--surface);border:1px solid var(--line);margin:0 0 10px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--fg)}
.cmd-line code{font:inherit;background:none;border:0;padding:0;white-space:inherit;user-select:all}
/* Keep the decorative shell prompt out of the command a reader selects and copies. */
.steps li:first-child .cmd-line::before{content:"$ ";content:"$ " / "";color:var(--accent);font-weight:700;user-select:none}
.steps li:first-child .cmd-line code::after{content:"";display:inline-block;width:8px;height:1.1em;background:var(--accent);vertical-align:-3px;margin-left:6px;animation:caret 1s steps(2) infinite}
@keyframes caret{50%{opacity:0}}
pre.code{font:13px/1.6 var(--mono);margin:0;padding:14px 16px;border-radius:12px;background:var(--surface-2);border:1px solid var(--line);overflow:auto;color:var(--fg-2)}
pre.code code{font:inherit;background:none;border:0;padding:0;white-space:pre}

/* the agent panel */
.chat{margin:0;border-radius:18px;background:var(--surface);border:1px solid var(--line);overflow:hidden;font-size:14px;box-shadow:0 40px 100px -50px var(--glow)}
.chat-hd{display:flex;align-items:center;gap:8px;padding:12px 16px;overflow-wrap:anywhere;font:600 12px/1.4 var(--mono);letter-spacing:.04em;color:var(--fg);border-bottom:1px solid var(--line)}
.chat-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 10px var(--glow)}
.chat-tag{margin-left:auto;font-weight:500;color:var(--fg-2);letter-spacing:.1em;text-transform:uppercase;font-size:10px}
.msg{display:grid;grid-template-columns:72px minmax(0,1fr);gap:8px;padding:14px 16px;border-top:1px solid var(--line)}
.chat-hd + .msg{border-top:0}
.msg .who{font:600 10.5px/1.7 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--fg-2)}
.msg.agent .who{color:var(--accent)}
.msg p{margin:0;line-height:1.65;color:var(--fg)}
.msg b{font:600 12.5px/1 var(--mono);color:var(--accent-2);background:var(--accent-bg);border-radius:6px;padding:3px 7px;margin-right:6px}
.msg .ok{color:var(--accent);margin-right:8px}
.chip{display:inline-flex;align-items:center;gap:6px;margin:10px 6px 0 0;font:500 11.5px/1 var(--mono);padding:6px 8px;border-radius:7px;background:var(--accent-bg);border:1px solid var(--accent-line);color:var(--fg)}
.chip em{font-style:normal;color:var(--accent)}
.chip-warn{background:var(--warn-bg);border-color:var(--warn-line)}
.chip-warn em{color:var(--warn)}
.msg.gate{background:var(--warn-bg)}
.msg.gate .who{color:var(--warn)}
.msg.gate b{color:var(--warn);background:transparent;padding:0;display:block;margin:0 0 4px}

/* use cases */
.cases{display:grid;gap:18px;margin-top:12px}
.case{display:flex;flex-direction:column;padding:26px 24px 22px;border-radius:18px;background:var(--surface);border:1px solid var(--line);transition:transform .35s var(--ease),border-color .35s,box-shadow .35s var(--ease)}
.case:hover{transform:translateY(-4px);border-color:var(--accent-line);box-shadow:0 30px 70px -40px var(--glow)}
.case-top{display:flex;align-items:center;gap:12px;margin:0 0 18px}
.case-icon{display:grid;place-items:center;width:40px;height:40px;border-radius:12px;background:var(--accent-bg);border:1px solid var(--accent-line);color:var(--accent)}
.case-icon svg{width:20px;height:20px}
.who{font:500 11px/1.3 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--fg-2)}
.case h3{margin:0 0 10px;font-size:21px;line-height:1.25;letter-spacing:-.02em;font-weight:700;color:var(--fg)}
.case p{margin:0 0 18px;font-size:15px;line-height:1.65;color:var(--fg-2)}
.case .snippet{margin:auto 0 0;padding-top:14px;border-top:1px dashed var(--line);font:500 12.5px/1.5 var(--mono);color:var(--fg);overflow-wrap:anywhere}
.snippet b{color:var(--accent)}

/* web console */
.callouts{list-style:none;margin:0 0 28px;padding:0;display:grid}
.callouts li{display:flex;align-items:baseline;gap:14px;font-size:16px;line-height:1.55;padding:12px 0;border-top:1px solid var(--line);color:var(--fg-2)}
.callouts li::before{content:"";width:28px;height:1px;background:var(--accent-strong);flex:0 0 auto;transform:translateY(-4px)}
.callouts b{color:var(--fg)}
.window{border-radius:18px;background:var(--surface);border:1px solid var(--line);overflow:hidden;box-shadow:0 40px 100px -50px var(--glow)}
.window-bar{overflow-wrap:anywhere;display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line);font:500 12px/1.4 var(--mono);color:var(--fg-2)}
.dots{display:flex;gap:6px}
.dots i{width:9px;height:9px;border-radius:50%;background:var(--line-2);border:1px solid var(--line)}
.console{display:grid;grid-template-columns:150px minmax(0,1fr)}
.console-nav{display:grid;align-content:start;gap:2px;padding:14px 10px;border-right:1px solid var(--line);font-size:13px;color:var(--fg-2)}
.console-nav span{padding:8px 10px;border-radius:8px}
.console-nav .on{background:var(--accent-bg);color:var(--fg);box-shadow:inset 2px 0 0 var(--accent)}
.console-main{padding:16px 18px 20px;min-width:0}
.console-main h4{margin:6px 0 10px;font:600 11px/1.4 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
.rows{display:grid;gap:8px;margin-bottom:14px}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;border-radius:12px;background:var(--surface-2);border:1px solid var(--line)}
.row .name{display:grid;gap:3px;font:600 13.5px/1.3 var(--mono);color:var(--fg);min-width:0}
.row small{font:400 12px/1.4 var(--font);color:var(--fg-2)}
.mini-btns{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.mini-btns span{font:600 11.5px/1 var(--font);padding:7px 10px;border-radius:999px;border:1px solid var(--line);color:var(--fg);white-space:nowrap}
.mini-btns .yes{background:var(--btn-bg);color:var(--btn-fg);border-color:transparent}
.pill{display:inline-flex;align-items:center;font:600 11px/1 var(--mono);letter-spacing:.04em;padding:6px 9px;border-radius:999px;white-space:nowrap}
.pill-ok{background:var(--ok-bg);color:var(--ok)}
.pill-warn{background:var(--warn-bg);color:var(--warn)}
.caption{margin:12px 0 0;font:400 12px/1.4 var(--mono);color:var(--fg-2)}

/* the feature list: giant group names, quiet details */
.values{margin:36px 0 0;padding:0}
.value{display:grid;gap:14px;padding:30px 0;border-top:1px solid var(--line)}
.value:last-child{border-bottom:1px solid var(--line)}
.value dt{font-size:clamp(30px,4.4vw,62px);line-height:1;font-weight:800;letter-spacing:-.04em;color:var(--display);transition:color .3s var(--ease),transform .5s var(--ease)}
html:lang(vi) .value dt{line-height:1.13}
.value:hover dt{color:var(--accent);transform:translateX(8px)}
.value:target{border-color:var(--accent)}
.value:target dt{color:var(--accent)}
.preview-note{margin:0 0 14px;font-size:15px;color:var(--fg-2)}
.preview-note strong{display:inline-block;margin-right:6px;font:600 12px/1.6 var(--mono);color:var(--accent);background:var(--accent-bg);padding:3px 8px;border-radius:6px}
.value-no{display:block;font:500 12px/1 var(--mono);letter-spacing:.14em;color:var(--accent);margin:0 0 12px}
.value dd{margin:0}
.value ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.value li{font-size:15px;line-height:1.6;color:var(--fg-2)}
.value strong{color:var(--fg);font-weight:600}

/* roadmap: tags pinned to a wall */
.tags{list-style:none;margin:20px 0 0;padding:0;display:grid;gap:20px}
.tags li{position:relative;padding:22px 22px 14px 32px;border-radius:14px;background:var(--surface);border:1px solid var(--line);transform:rotate(-.6deg);transition:transform .35s var(--ease),border-color .3s,background .3s}
.tags li:nth-child(even){transform:rotate(.7deg)}
.tags li:hover{transform:rotate(0) translateY(-4px);background:var(--surface-2);border-color:var(--accent-line)}
.tags li::before{content:"";position:absolute;left:12px;top:24px;width:9px;height:9px;border-radius:50%;background:var(--bg);box-shadow:inset 0 0 0 1.5px var(--accent)}
.tag-badge{display:inline-block;margin:0 0 12px;font:600 10.5px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--accent);border:1px solid var(--accent-line);border-radius:999px;padding:5px 8px}
.tags h3{margin:0 0 8px;font-size:19px;line-height:1.3;letter-spacing:-.01em;color:var(--fg)}
.tags p{margin:0 0 8px;font-size:14.5px;line-height:1.6;color:var(--fg-2)}
.issues{display:flex;flex-wrap:wrap;gap:0 4px}
.issues a{display:inline-flex;align-items:center;min-height:44px;padding:0 6px;font:500 12px/1 var(--mono);color:var(--fg-2)}
.issues a:hover{color:var(--accent)}

/* FAQ */
.faq details{border-top:1px solid var(--line)}
.faq details:last-child{border-bottom:1px solid var(--line)}
.faq summary{display:flex;justify-content:space-between;align-items:center;gap:20px;min-height:44px;padding:22px 0;font-size:clamp(17px,1.5vw,20px);font-weight:600;letter-spacing:-.01em;line-height:1.35;cursor:pointer;list-style:none;color:var(--fg)}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"+";content:"+" / "";flex:0 0 auto;display:grid;place-items:center;width:32px;height:32px;border-radius:50%;border:1px solid var(--line);font:400 20px/1 var(--mono);color:var(--accent);transition:transform .3s var(--ease)}
.faq details[open] summary::after{transform:rotate(45deg)}
.faq summary:hover{color:var(--accent)}
.faq details p{margin:0;padding:0 0 24px;max-width:70ch;font-size:16px;line-height:1.7;color:var(--fg-2)}

/* closing call to action */
.dawn{position:relative;overflow:clip;background:var(--bg-2);padding:clamp(110px,18vh,190px) 0;border-top:1px solid var(--line-2)}
.dawn::before{content:"";position:absolute;left:50%;bottom:-120px;width:min(1100px,120%);height:420px;transform:translateX(-50%);background:radial-gradient(50% 60% at 50% 100%,var(--glow),transparent 75%);pointer-events:none}
.dawn .wrap{position:relative}
.dawn .lead code{display:block;width:fit-content;max-width:100%;margin:16px auto 0;padding:.5em .3em;font-size:clamp(12px,3.5vw,16px);color:var(--fg);user-select:all}

@media (min-width:640px){
  .cases{grid-template-columns:repeat(2,minmax(0,1fr))}
  .tags{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media (min-width:1024px){
  .split{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:72px}
  .showcase{grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:72px}
  .value{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:40px;align-items:start}
}
@media (min-width:1200px){
  .cases{grid-template-columns:repeat(4,minmax(0,1fr))}
}
@media (max-width:1023px){
  .sticky{position:static}
}
@media (max-width:640px){
  .pains li,.steps li{grid-template-columns:48px minmax(0,1fr);gap:8px}
  .num{font-size:34px}
  .console{grid-template-columns:1fr}
  .console-nav{display:flex;flex-wrap:wrap;border-right:0;border-bottom:1px solid var(--line);padding:8px}
  .console-nav span{white-space:nowrap}
  .row{flex-direction:column;align-items:flex-start}
  .mini-btns{justify-content:flex-start}
  .msg{grid-template-columns:minmax(0,1fr);gap:6px}
}
@media (max-width:359px){
  .window-bar .dots{display:none}
  .window-bar,.chat-hd{font-size:11px}
}
`;
