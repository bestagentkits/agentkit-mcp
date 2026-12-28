/**
 * The hero's isometric scene, drawn as static SVG at render time: MCP clients on the left send
 * requests along a belt through the sign-in ring and the policy arch into the gateway tower, and a
 * second belt carries approved calls past the quarantine cage to the upstream servers, skills and
 * artifacts. Faces are coloured by material classes in landing-styles.ts so the scene follows the
 * page theme; packets move by CSS animation only and sit at rest when motion is reduced.
 */

const COS30 = Math.sqrt(3) / 2;
const round = (n: number): number => Math.round(n * 10) / 10;

type ScreenPoint = readonly [number, number];

/** World (x right-down, y left-down, z up) to screen, classic 2:1 isometric. */
const project = (x: number, y: number, z = 0): ScreenPoint => [round((x - y) * COS30), round((x + y) / 2 - z)];

const polygon = (points: readonly ScreenPoint[], cls: string): string =>
  `<path class="${cls}" d="M${points.map((p) => `${p[0]} ${p[1]}`).join('L')}Z"/>`;

/** An axis-aligned box; `mat` picks the material, whose t/l/r classes shade top, left and right. */
function box(x: number, y: number, z: number, w: number, d: number, h: number, mat: string): string {
  const left = polygon(
    [project(x, y + d, z), project(x + w, y + d, z), project(x + w, y + d, z + h), project(x, y + d, z + h)],
    `${mat}l`,
  );
  const right = polygon(
    [project(x + w, y, z), project(x + w, y + d, z), project(x + w, y + d, z + h), project(x + w, y, z + h)],
    `${mat}r`,
  );
  const top = polygon(
    [project(x, y, z + h), project(x + w, y, z + h), project(x + w, y + d, z + h), project(x, y + d, z + h)],
    `${mat}t`,
  );
  return left + right + top;
}

/** A flat quad on the floor plane at height z. */
const slab = (x: number, y: number, z: number, w: number, d: number, cls: string): string =>
  polygon([project(x, y, z), project(x + w, y, z), project(x + w, y + d, z), project(x, y + d, z)], cls);

/** A vertical cylinder: lit and shaded halves of the side, then the top ellipse. */
function cylinder(cx: number, cy: number, z: number, radius: number, h: number, mat: string): string {
  const [bx, by] = project(cx, cy, z);
  const [tx, ty] = project(cx, cy, z + h);
  const rx = round(radius * Math.SQRT2 * COS30);
  const ry = round(radius * Math.SQRT2 * 0.5);
  const left = `<path class="${mat}l" d="M${round(bx - rx)} ${by}A${rx} ${ry} 0 0 0 ${bx} ${round(by + ry)}L${tx} ${round(ty + ry)}A${rx} ${ry} 0 0 1 ${round(tx - rx)} ${ty}Z"/>`;
  const right = `<path class="${mat}r" d="M${bx} ${round(by + ry)}A${rx} ${ry} 0 0 0 ${round(bx + rx)} ${by}L${round(tx + rx)} ${ty}A${rx} ${ry} 0 0 1 ${tx} ${round(ty + ry)}Z"/>`;
  return `${left}${right}<ellipse class="${mat}t" cx="${tx}" cy="${ty}" rx="${rx}" ry="${ry}"/>`;
}

/** A ring standing across a belt that runs along x (it faces the viewer's left-front). */
function ringAcrossX(x: number, cy: number, cz: number, radius: number, cls: string): string {
  const [px, py] = project(x, cy, cz);
  return `<circle class="${cls}" r="${radius}" transform="matrix(${round(COS30)} 0.5 0 -1 ${px} ${py})"/>`;
}

/** Dashed wireframe edges of a box, for the quarantine cage. */
function wireBox(x: number, y: number, z: number, w: number, d: number, h: number, cls: string): string {
  const corners = [
    [x, y, z],
    [x + w, y, z],
    [x + w, y + d, z],
    [x, y + d, z],
    [x, y, z + h],
    [x + w, y, z + h],
    [x + w, y + d, z + h],
    [x, y + d, z + h],
  ] as const;
  const edges = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 0],
    [4, 5],
    [5, 6],
    [6, 7],
    [7, 4],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
  ] as const;
  const path = edges
    .map(([a, b]) => {
      const p = project(...corners[a]);
      const q = project(...corners[b]);
      return `M${p[0]} ${p[1]}L${q[0]} ${q[1]}`;
    })
    .join('');
  return `<path class="${cls}" d="${path}"/>`;
}

/** A screen-aligned label anchored at a world point. */
function label(x: number, y: number, z: number, text: string, cls = 'lb'): string {
  const [px, py] = project(x, y, z);
  return `<text class="${cls}" x="${px}" y="${py}">${text}</text>`;
}

/** A small packet cube that rides a belt; its class picks the belt and the stagger. */
function packet(x: number, y: number, z: number, cls: string): string {
  return `<g class="pk ${cls}">${box(x, y, z, 7, 7, 7, 'n')}</g>`;
}

/** Window lights on the left face of a box (the y + d plane), in rows and columns. */
function windows(x: number, y: number, z: number, cols: number, rows: number, gapX: number, gapZ: number): string {
  let out = '';
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = x + c * gapX;
      const z0 = z + r * gapZ;
      out += polygon(
        [
          project(x0, y, z0),
          project(x0 + gapX * 0.55, y, z0),
          project(x0 + gapX * 0.55, y, z0 + gapZ * 0.45),
          project(x0, y, z0 + gapZ * 0.45),
        ],
        'win',
      );
    }
  }
  return out;
}

/** The hero scene; decorative, so it is hidden from assistive technology. */
export function gatewayScene(lang: 'en' | 'vi' = 'en'): string {
  const vi = lang === 'vi';
  const floor = slab(-10, -16, 0, 350, 280, 'floor') + slab(-10, -16, 0, 350, 280, 'floorgrid');

  // Belt A runs along x from the clients into the gateway; belt B runs along -y out to the servers.
  const beltA = box(52, 196, 0, 100, 16, 5, 'k') + slab(52, 196, 5, 100, 16, 'beltpat');
  const beltB = box(170, 64, 0, 16, 116, 5, 'k') + slab(170, 64, 5, 16, 116, 'beltpatb');

  const clients =
    box(6, 178, 0, 40, 18, 26, 'd') +
    box(10, 181, 26, 32, 12, 4, 'h') +
    box(6, 200, 0, 40, 18, 18, 'd') +
    box(6, 222, 0, 40, 18, 22, 'd') +
    box(11, 225, 22, 30, 12, 3, 'p');

  const signIn = ringAcrossX(84, 204, 14, 20, 'ring') + ringAcrossX(84, 204, 14, 14, 'ring ring-in');
  const policyArch =
    box(112, 190, 0, 8, 6, 34, 'h') + box(112, 212, 0, 8, 6, 34, 'h') + box(112, 190, 34, 8, 28, 6, 'p');

  const tower =
    slab(148, 168, 0.5, 70, 70, 'pool') +
    box(152, 176, 0, 56, 56, 22, 'd') +
    box(158, 182, 22, 44, 44, 96, 'h') +
    windows(161, 226, 30, 4, 7, 10, 12) +
    box(162, 186, 118, 36, 36, 10, 'p') +
    box(170, 194, 128, 20, 20, 16, 'n') +
    cylinder(180, 204, 144, 3, 20, 'n') +
    `<circle class="beacon" cx="${project(180, 204, 168)[0]}" cy="${project(180, 204, 168)[1]}" r="4"/>`;

  const audit = cylinder(246, 214, 0, 16, 30, 'd') + cylinder(246, 214, 30, 12, 6, 'p');
  const quarantine = wireBox(164, 100, 5, 28, 26, 26, 'cage') + box(172, 108, 5, 12, 10, 10, 'h');

  const servers =
    box(150, 2, 0, 28, 46, 64, 'd') +
    windows(152, 48, 8, 2, 4, 12, 13) +
    box(184, 2, 0, 28, 46, 78, 'd') +
    windows(186, 48, 8, 2, 5, 12, 13) +
    box(218, 2, 0, 28, 46, 52, 'd') +
    windows(220, 48, 8, 2, 3, 12, 13);
  const skills = box(262, 70, 0, 30, 30, 22, 'p') + box(266, 74, 22, 22, 22, 16, 'n');
  const artifacts = cylinder(300, 24, 0, 14, 44, 'h') + cylinder(300, 24, 44, 9, 6, 'p');

  const packetsA = packet(56, 200, 5, 'pa pa-1') + packet(56, 200, 5, 'pa pa-2') + packet(56, 200, 5, 'pa pa-3');
  const packetsB = packet(174, 168, 5, 'pb pb-1') + packet(174, 168, 5, 'pb pb-2') + packet(174, 168, 5, 'pb pb-3');

  const labels =
    label(40, 236, 40, vi ? 'ỨNG DỤNG MCP' : 'MCP CLIENTS') +
    label(80, 214, 40, vi ? 'ĐĂNG NHẬP' : 'SIGN-IN') +
    label(118, 196, 82, vi ? 'QUY TẮC' : 'POLICY') +
    label(180, 204, 196, 'AGENTKIT MCP', 'lb hot') +
    label(178, 113, 46, vi ? 'CÁCH LY' : 'QUARANTINE') +
    label(246, 214, 54, vi ? 'NHẬT KÝ' : 'AUDIT') +
    label(198, 20, 98, vi ? 'MÁY CHỦ MCP' : 'UPSTREAM SERVERS') +
    label(277, 85, 56, vi ? 'KỸ NĂNG' : 'SKILLS') +
    label(300, 24, 70, vi ? 'TỆP' : 'ARTIFACTS');

  // Painter's order: farther objects (smaller x + y) first; both belts end behind the tower.
  return `<svg class="iso" viewBox="-250 -30 560 330" preserveAspectRatio="xMaxYMid meet" aria-hidden="true" focusable="false">
<defs>
<pattern id="iso-grid" width="20" height="20" patternUnits="userSpaceOnUse" patternTransform="matrix(${round(COS30)} 0.5 ${round(-COS30)} 0.5 0 0)"><path class="gridline" d="M20 0H0V20"/></pattern>
<pattern id="iso-belt" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="matrix(${round(COS30)} 0.5 ${round(-COS30)} 0.5 0 0)"><path class="beltline" d="M0 0V10"/></pattern>
<pattern id="iso-belt-b" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="matrix(${round(COS30)} 0.5 ${round(-COS30)} 0.5 0 0)"><path class="beltline" d="M0 0H10"/></pattern>
<radialGradient id="iso-pool"><stop offset="0" class="pool-a"/><stop offset="1" class="pool-b"/></radialGradient>
</defs>
${floor}
${servers}${artifacts}${skills}
${beltB}${quarantine}${packetsB}
${clients}${beltA}${packetsA}${policyArch}${signIn}
${tower}${audit}
${labels}
</svg>`;
}
