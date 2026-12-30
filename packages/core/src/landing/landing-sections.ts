import type { FeatureGroup } from './landing-content.js';
import * as en from './landing-content.js';
import * as vi from './landing-content-vi.js';
import { chatMockup, ICONS } from './landing-illustrations.js';
import { gatewayScene } from './landing-iso-scene.js';
import { type ConsoleShots, desktopShots, phoneShot } from './landing-shots.js';

/**
 * The landing page's sections, each a pure function of already-escaped instance values. Static text
 * from the English and Vietnamese catalogs is escaped here too, so a later edit cannot inject markup.
 */

export const REPOSITORY = 'https://github.com/bestagentkits/agentkit-mcp';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Instance values, every one already HTML-escaped. */
export interface PageValues {
  mcp: string;
  mcpHost: string;
  issuer: string;
  issuerHost: string;
  consoleEnabled: boolean;
  /** Screenshots of the console, served by this instance. */
  consoleShots: ConsoleShots;
  claudeCode: string;
  jsonConfig: string;
}

type Language = 'en' | 'vi';

const content = { en, vi };

const consoleButton = (v: PageValues, cls: string, lang: Language): string =>
  v.consoleEnabled
    ? `<a class="btn ${cls}" href="/console">${ICONS.console}${lang === 'vi' ? 'Mở bảng điều khiển' : 'Open the console'}</a>`
    : '';

const pad = (n: number): string => String(n).padStart(2, '0');

/** The section kicker, e.g. "01 · How it works". */
const kicker = (n: number, text: string): string => `<p class="kicker">${pad(n)} · ${text}</p>`;

export function heroSection(v: PageValues, lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  const shortcuts = content[lang].PRIMARY_FEATURES.map(
    ({ id, icon, title }) =>
      `<a href="#${escapeHtml(id)}">${ICONS[icon]}<span>${escapeHtml(title)}</span>${ICONS.arrow}</a>`,
  ).join('');
  return `<section class="hero" aria-labelledby="hero-title">
<div class="hero-art">${gatewayScene(lang)}</div>
<div class="wrap hero-copy">
<p class="eyebrow"><span class="dot" aria-hidden="true"></span><span>${vietnamese ? 'Một MCP cho tất cả · Mã nguồn mở' : 'One MCP for all · Open source'}</span></p>
<h1 id="hero-title" class="h1"><span class="h1-a">${vietnamese ? 'Giữa hàng triệu máy chủ MCP,' : 'There are millions of MCP servers,'}</span> <span class="h1-b">${vietnamese ? 'đây là MCP của bạn.' : 'but this one is yours.'}</span></h1>
<p class="hero-sub">${vietnamese ? 'Dùng kỹ năng, máy chủ MCP, API, cơ sở dữ liệu và máy chủ SSH qua một kết nối duy nhất. Với bản thử nghiệm AgentKit Swarm trên staging, agent trên đám mây vẫn làm việc khi bạn gập máy.' : 'Use your skills, MCP servers, APIs, databases and SSH servers through one connection. In the AgentKit Swarm staging preview, cloud agents keep working after you close your laptop.'}</p>
<nav class="feature-links" aria-label="${vietnamese ? 'Khám phá tính năng' : 'Explore features'}">${shortcuts}</nav>
<div class="cta-row">
<a class="btn btn-primary btn-lg" href="#connect">${vietnamese ? 'Kết nối ứng dụng' : 'Connect a client'}${ICONS.arrow}</a>
${consoleButton(v, 'btn-ghost btn-lg', lang)}
</div>
<a class="textlink" href="${REPOSITORY}"><span>${vietnamese ? 'Xem mã nguồn trên GitHub' : 'View the source on GitHub'}</span></a>
</div>
<div class="wrap endpoint-strip">
<span class="strip-label">${vietnamese ? 'Địa chỉ MCP' : 'Endpoint'}</span><code>${v.mcp}</code>
<span class="strip-label">${vietnamese ? 'Đăng nhập qua' : 'Sign-in via'}</span><a href="${v.issuer}">${v.issuerHost}</a>
</div>
</section>`;
}

export function flowSection(v: PageValues, lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  const checkpoints = (
    vietnamese
      ? [
          [
            'Đăng nhập và phân quyền',
            'Bạn đăng nhập bằng tài khoản AgentKit qua OAuth. Cổng MCP kiểm tra từng yêu cầu theo phạm vi quyền bạn đã cấp.',
          ],
          [
            'Chính sách và phê duyệt',
            'Quy tắc của bạn cho phép, từ chối hoặc giữ lượt gọi. Lượt gọi đang chờ chỉ chạy khi bạn duyệt.',
          ],
          [
            'Cách ly thay đổi',
            'Khi định nghĩa công cụ thay đổi, bạn cần duyệt mã nhận dạng trước khi agent dùng bản mới.',
          ],
          ['Nhật ký kiểm tra', 'Cổng MCP ghi lại từng quyết định để bạn có thể truy vết khi cần.'],
        ]
      : [
          [
            'Sign-in and scopes',
            'Your AgentKit account signs you in with OAuth, and every request is checked against the scopes you granted.',
          ],
          [
            'Policy and approvals',
            'Policies allow, deny or hold each tool; a held call runs only after you approve it.',
          ],
          ['Quarantine', 'A tool whose definition changed waits until you approve its new fingerprint.'],
          ['Audit', 'Every decision is written to the audit trail, with traces you can follow later.'],
        ]
  )
    .map(
      ([title, text], i) =>
        `<li><span class="num" aria-hidden="true">${pad(i + 1)}</span><div><h3>${escapeHtml(title ?? '')}</h3><p>${escapeHtml(text ?? '')}</p></div></li>`,
    )
    .join('');
  return `<section id="how" class="band" aria-labelledby="how-title"><div class="wrap split">
<div>${kicker(1, vietnamese ? 'Cách hoạt động' : 'How it works')}
<h2 id="how-title" class="h2">${vietnamese ? 'Bạn kiểm soát từng lượt gọi.' : 'Every call passes your checkpoints.'}</h2>
<p class="lead">${vietnamese ? 'Mọi ứng dụng đều dùng chung một địa chỉ. Trước khi cho phép truy cập máy chủ, kỹ năng hay tệp, cổng MCP xác minh danh tính, quyền đã cấp, chính sách và các thay đổi của công cụ. Mọi quyết định đều được ghi lại.' : 'Your clients talk to your one endpoint. Before anything reaches an upstream server, a skill or a file, the gateway checks who you are, what you granted, what your policy says and whether the tool changed, and writes it all down.'}</p>
<ol class="pains">${checkpoints}</ol></div>
<div class="sticky">${chatMockup(v.mcpHost, lang)}</div>
</div></section>`;
}

export function useCasesSection(lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  const cards = content[lang].USE_CASES.map(
    (c) => `<article class="case">
<p class="case-top"><span class="case-icon">${ICONS[c.icon]}</span><span class="who">${escapeHtml(c.audience)}</span></p>
<h3>${escapeHtml(c.title)}</h3>
<p>${escapeHtml(c.description)}</p>
<p class="snippet"><b aria-hidden="true">›</b> ${escapeHtml(c.snippet)}</p>
</article>`,
  ).join('\n');
  return `<section id="use-cases" class="band band-solid" aria-labelledby="use-cases-title"><div class="wrap">
${kicker(2, vietnamese ? 'Ứng dụng' : 'Use cases')}
<h2 id="use-cases-title" class="h2 h2-xl">${vietnamese ? 'Bạn có thể làm gì với AgentKit MCP?' : 'What you can make yours.'}</h2>
<p class="lead">${vietnamese ? 'Chọn công cụ và thiết lập phù hợp cho từng công việc.' : 'See which tools and settings to use for each job.'}</p>
<div class="cases">${cards}</div>
</div></section>`;
}

export function connectSection(v: PageValues, lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  return `<section id="connect" class="band" aria-labelledby="connect-title"><div class="wrap split">
<div><div class="sticky">${kicker(3, vietnamese ? 'Bắt đầu' : 'Get started')}
<h2 id="connect-title" class="h2">${vietnamese ? 'Kết nối trong bốn bước.' : 'Connected in four steps.'}</h2>
<p class="lead">${vietnamese ? 'Các ứng dụng hỗ trợ Streamable HTTP và MCP OAuth dự kiến đều có thể kết nối. Bạn cần tài khoản AgentKit để đăng nhập trên trình duyệt. Tệp cấu hình không cần chứa thông tin bí mật.' : 'Any client that speaks Streamable HTTP and MCP OAuth should be able to connect. You need an AgentKit account; the sign-in happens in your browser, so no secret ever goes into a config file.'}</p>
<div class="cta-row"><a class="btn btn-ghost" href="${v.issuer}">${vietnamese ? 'Mở trang đăng nhập AgentKit' : 'Open AgentKit sign-in'}${ICONS.arrow}</a></div></div></div>
<ol class="steps">
<li><span class="num" aria-hidden="true">01</span><div><h3>${vietnamese ? 'Thêm địa chỉ MCP vào ứng dụng' : 'Add the endpoint to your client'}</h3><p><b>Claude Code:</b> ${vietnamese ? 'chạy lệnh sau trong terminal.' : 'run this in your terminal.'}</p><pre class="cmd-line" tabindex="0"><code>${v.claudeCode}</code></pre></div></li>
<li><span class="num" aria-hidden="true">02</span><div><h3>${vietnamese ? 'Hoặc dùng Claude Desktop, claude.ai hay ứng dụng khác' : 'Or use Claude Desktop, claude.ai or another client'}</h3><p>${vietnamese ? 'Thêm kết nối tùy chỉnh đến máy chủ MCP từ xa bằng địa chỉ dưới đây. Nếu ứng dụng đọc cấu hình JSON, bạn thường có thể dùng mẫu thứ hai.' : 'Add a custom connector (remote MCP server) with the endpoint below. Clients that read a JSON config usually accept the second form.'}</p><pre class="cmd-line" tabindex="0"><code>${v.mcp}</code></pre><pre class="code" tabindex="0"><code>${v.jsonConfig}</code></pre></div></li>
<li><span class="num" aria-hidden="true">03</span><div><h3>${vietnamese ? 'Đăng nhập bằng AgentKit' : 'Sign in with AgentKit'}</h3><p>${vietnamese ? 'Trong Claude Code, chạy ' : 'In Claude Code run '}<code>/mcp</code>${vietnamese ? ' và chọn Authenticate. Bước này đã được kiểm chứng trong ứng dụng Claude trên máy tính, còn đăng nhập qua CLI chưa được thử. Ứng dụng khác sẽ yêu cầu đăng nhập ở lần dùng đầu tiên. Trình duyệt mở trang ' : ' and choose Authenticate (verified in the Claude desktop app; the CLI sign-in has not been run yet); other clients prompt on first use. Your browser opens '}<a href="${v.issuer}">${v.issuerHost}</a>${vietnamese ? '. Sau khi bạn đồng ý, ứng dụng sẽ lưu token.' : '; approve, and the client keeps the token.'}</p></div></li>
<li><span class="num" aria-hidden="true">04</span><div><h3>${vietnamese ? 'Kiểm tra rồi kết nối máy chủ' : 'Check, then connect your servers'}</h3><p>${vietnamese ? 'Yêu cầu agent gọi ' : 'Ask your agent to call '}<code>server_info</code>${vietnamese ? ' để xem phiên bản giao thức, các mô-đun và phạm vi quyền của bạn. Sau đó, thêm các máy chủ MCP' : ' to see protocol versions, modules and your scopes. Then add your upstream MCP servers'}${v.consoleEnabled ? ` ${vietnamese ? 'trong' : 'in the'} <a href="/console">${vietnamese ? 'bảng điều khiển' : 'console'}</a>` : ''}${vietnamese ? ' và để agent tìm công cụ bằng ' : ' and let the agent find their tools with '}<code>mcp_search_tools</code>.</p></div></li>
</ol>
</div></section>`;
}

export function consoleSection(v: PageValues, lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  const items = (
    vietnamese
      ? [
          ['Xem thay đổi của công cụ', 'và duyệt mã nhận dạng của đúng phiên bản mới.'],
          ['Xem các lượt gọi đang chờ', 'và mở liên kết phê duyệt cho từng lượt.'],
          ['Thêm hoặc nhập kết nối', 'rồi đăng nhập vào máy chủ qua OAuth trên trình duyệt.'],
          ['Ghim công cụ và chọn cách hiển thị', 'để agent thấy những công cụ cần dùng.'],
          ['Xem nhật ký, truy vết và trạng thái', 'để tìm hiểu điều gì đã xảy ra.'],
        ]
      : [
          ['Review changed tool definitions', 'and approve the exact new fingerprint.'],
          ['See every held call', 'with a link to the approval page that decides it.'],
          ['Add and import connections', 'and finish upstream OAuth in the browser.'],
          ['Pin tools and set the exposure mode', 'so agents see what they need.'],
          ['Review audit, traces and health', 'when you need to know what happened.'],
        ]
  )
    .map(([title, rest]) => `<li><span><b>${escapeHtml(title ?? '')}</b> ${escapeHtml(rest ?? '')}</span></li>`)
    .join('');
  const cta = v.consoleEnabled
    ? `<div class="cta-row">${consoleButton(v, 'btn-primary', lang)}</div>`
    : `<p class="fine">${vietnamese ? 'Cổng MCP này không có bảng điều khiển.' : 'This instance does not serve the console.'}</p>`;
  const shots = v.consoleEnabled ? v.consoleShots : {};
  return `<section id="console" class="band band-solid" aria-labelledby="console-title"><div class="wrap">
<div class="showcase"><div>${kicker(4, vietnamese ? 'Bảng điều khiển web' : 'Web console')}
<h2 id="console-title" class="h2">${vietnamese ? 'Quản lý cổng MCP trên trình duyệt.' : 'Your gateway, run from the browser.'}</h2>
<p class="lead">${vietnamese ? 'Đăng nhập bằng AgentKit để quản lý kết nối, xét duyệt công cụ và kiểm tra lỗi ngay trên trình duyệt. Bạn không cần sửa tệp cấu hình.' : 'Sign in with your AgentKit account and manage your connections, tool reviews and diagnostics, without editing a config file.'}</p>
<ul class="callouts">${items}</ul>${cta}</div>
${phoneShot(shots, lang)}</div>
${desktopShots(shots, lang)}
</div></section>`;
}

export function featuresSection(lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  const groups = [...content[lang].PRIMARY_FEATURES, ...content[lang].OTHER_FEATURES]
    .map(
      (group: FeatureGroup, i) => `<div class="value"${group.id ? ` id="${escapeHtml(group.id)}" tabindex="-1"` : ''}>
<dt><span class="value-no">${pad(i + 1)}</span>${escapeHtml(group.title)}</dt>
<dd>${group.note ? `<p class="preview-note">${group.note.preview ? `<strong>${vietnamese ? 'Bản thử nghiệm trên staging' : 'Staging preview'}</strong> ` : ''}${escapeHtml(group.note.text)} <a href="${REPOSITORY}/${escapeHtml(group.note.path)}">${escapeHtml(group.note.link)}</a></p>` : ''}<ul>${group.items
        .map((item) => `<li><strong>${escapeHtml(item.name)}.</strong> ${escapeHtml(item.description)}</li>`)
        .join('')}</ul></dd>
</div>`,
    )
    .join('\n');
  return `<section id="features" class="band" aria-labelledby="features-title"><div class="wrap">
${kicker(5, vietnamese ? 'Tính năng' : 'Features')}
<h2 id="features-title" class="h2 h2-xl">${vietnamese ? 'Tất cả tính năng.' : 'The full feature list.'}</h2>
<p class="lead">${vietnamese ? 'Yêu cầu ứng dụng gọi ' : 'Ask your client to call '}<code>server_info</code>${vietnamese ? ' để xem cổng MCP này đang bật những mô-đun nào. Xem hướng dẫn thiết lập trong ' : ' to see which modules this gateway has enabled. Find setup guides in the '}<a href="${REPOSITORY}">${vietnamese ? 'kho mã nguồn' : 'repository'}</a>.</p>
<dl class="values">${groups}</dl>
</div></section>`;
}

export function incomingSection(lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  const items = content[lang].INCOMING_FEATURES.map(
    (item) => `<li>
<p class="tag-badge">${vietnamese ? 'Trong kế hoạch' : 'Incoming'}</p>
<h3>${escapeHtml(item.name)}</h3>
<p>${escapeHtml(item.description)}</p>
<p class="issues">${item.issues
      .map(
        (n) =>
          `<a href="${REPOSITORY}/issues/${n}" aria-label="${vietnamese ? 'Theo dõi issue' : 'Issue'} ${n}">#${n}</a>`,
      )
      .join('')}</p>
</li>`,
  ).join('\n');
  return `<section id="incoming" class="band band-solid" aria-labelledby="incoming-title"><div class="wrap">
${kicker(6, vietnamese ? 'Lộ trình' : 'Roadmap')}
<h2 id="incoming-title" class="h2 h2-xl">${vietnamese ? 'Trong kế hoạch.' : 'Incoming.'}</h2>
<p class="lead">${vietnamese ? 'Các tính năng dưới đây chưa dùng được. Theo dõi tiến độ từng mục qua các issue đang mở trên GitHub.' : 'Planned work, tracked in open issues. None of it is available yet; follow an issue for status.'}</p>
<ul class="tags">${items}</ul>
</div></section>`;
}

export function faqSection(lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  const items = content[lang].FAQ.map(
    (item, i) =>
      `<details${i === 0 ? ' open' : ''}><summary>${escapeHtml(item.question)}</summary><p>${escapeHtml(item.answer)}</p></details>`,
  ).join('\n');
  return `<section id="faq" class="band" aria-labelledby="faq-title"><div class="wrap split">
<div>${kicker(7, vietnamese ? 'Hỏi đáp' : 'FAQ')}<h2 id="faq-title" class="h2">${vietnamese ? 'Câu hỏi thường gặp.' : 'Questions, answered.'}</h2>
<p class="lead lead-narrow">${vietnamese ? 'Bạn còn thắc mắc? Hãy mở một issue trong ' : 'Something missing? Open an issue in the '}<a href="${REPOSITORY}">${vietnamese ? 'kho mã nguồn' : 'repository'}</a>.</p></div>
<div class="faq">${items}</div>
</div></section>`;
}

export function ctaSection(v: PageValues, lang: Language = 'en'): string {
  const vietnamese = lang === 'vi';
  return `<section class="dawn" aria-labelledby="cta-title"><div class="wrap center">
<p class="kicker">${vietnamese ? 'Bắt đầu ngay' : 'Start now'}</p>
<h2 id="cta-title" class="h2 h2-xl">${vietnamese ? 'Kết nối MCP của bạn.' : 'Make one MCP yours.'}</h2>
<p class="lead">${vietnamese ? 'Thêm địa chỉ MCP này vào ứng dụng rồi đăng nhập bằng AgentKit để dùng máy chủ, API và kỹ năng theo quy tắc của bạn.' : 'Add this MCP endpoint to your client, sign in with AgentKit, and bring your servers, APIs and skills together under your own rules.'}<code>${v.mcp}</code></p>
<div class="cta-row"><a class="btn btn-primary btn-lg" href="#connect">${vietnamese ? 'Kết nối ứng dụng' : 'Connect a client'}${ICONS.arrow}</a>${consoleButton(v, 'btn-ghost btn-lg', lang)}<a class="btn btn-ghost btn-lg" href="${REPOSITORY}">${ICONS.github}GitHub</a></div>
</div></section>`;
}
