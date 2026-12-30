/**
 * Screenshots of the web console on the landing page, taken with example data. The instance serves
 * them itself beside the console bundle, so each comes in the theme the visitor reads in.
 */

/** What a screenshot shows (`home-light`) to the name of its file under `/console/assets`. */
export type ConsoleShots = Readonly<Record<string, string>>;

interface Shot {
  width: number;
  height: number;
  alt: { en: string; vi: string };
  caption: { en: string; vi: string };
}

const desktop = { width: 1600, height: 1000 };

const SHOTS = {
  home: {
    ...desktop,
    alt: {
      en: 'Console home: four things wait for your answer, above the list of agent sessions.',
      vi: 'Trang chủ bảng điều khiển: bốn việc đang chờ bạn trả lời, phía trên danh sách các phiên agent.',
    },
    caption: { en: 'Everything that waits for you, in one list.', vi: 'Mọi việc đang chờ bạn, trong một danh sách.' },
  },
  session: {
    ...desktop,
    alt: {
      en: 'An agent session: the agent asks before it opens a pull request, with its spend and limit beside it.',
      vi: 'Một phiên agent: agent hỏi trước khi mở pull request, bên cạnh là chi phí và hạn mức.',
    },
    caption: {
      en: 'Watch a session and approve its next step. AgentKit Swarm is a staging preview.',
      vi: 'Theo dõi một phiên và duyệt bước tiếp theo. AgentKit Swarm đang thử nghiệm trên staging.',
    },
  },
  servers: {
    ...desktop,
    alt: {
      en: 'The list of connected servers with their status and tool counts; one of them offers to try again.',
      vi: 'Danh sách máy chủ đã kết nối kèm trạng thái và số công cụ; một máy chủ có nút thử lại.',
    },
    caption: { en: 'Every server behind one address.', vi: 'Mọi máy chủ sau một địa chỉ.' },
  },
  phone: {
    width: 600,
    height: 1200,
    alt: {
      en: 'The same agent session on a phone, with Approve and Decline.',
      vi: 'Cùng phiên agent đó trên điện thoại, với nút duyệt và từ chối.',
    },
    caption: { en: 'Answer from your phone.', vi: 'Trả lời ngay trên điện thoại.' },
  },
} satisfies Record<string, Shot>;

/** One screenshot, or nothing when this build does not carry both of its themes. */
function figure(shots: ConsoleShots, id: keyof typeof SHOTS, lang: 'en' | 'vi'): string {
  const light = shots[`${id}-light`];
  const dark = shots[`${id}-dark`];
  if (!light || !dark) return '';
  const { width, height, alt, caption } = SHOTS[id];
  // The page is dark unless the visitor's system asks for light, and so are the screenshots.
  return `<figure class="shot shot-${id}"><picture><source srcset="/console/assets/${light}" media="(prefers-color-scheme: light)"><img src="/console/assets/${dark}" alt="${alt[lang]}" width="${width}" height="${height}" loading="lazy" decoding="async"></picture><figcaption>${caption[lang]}</figcaption></figure>`;
}

export const phoneShot = (shots: ConsoleShots, lang: 'en' | 'vi'): string => figure(shots, 'phone', lang);

/** The wide screenshots below the text, with the note that nothing in them is real. */
export function desktopShots(shots: ConsoleShots, lang: 'en' | 'vi'): string {
  const [home, session, servers] = (['home', 'session', 'servers'] as const).map((id) => figure(shots, id, lang));
  if (!home && !session && !servers) return '';
  const note = lang === 'vi' ? 'Ảnh chụp dùng dữ liệu ví dụ.' : 'Screenshots show example data.';
  return `<div class="shots">${home}<div class="shot-pair">${session}${servers}</div><p class="shot-note">${note}</p></div>`;
}
