import { holdsSecret } from './secrets.js';
import { fitsPin, SETUP_VERSIONS } from './setup-plan-pins.js';

export { SETUP_VERSIONS };

export interface SetupPlan {
  status: 'READY' | 'NOT_VERIFIED' | 'RUNTIME_MISSING';
  /** All argv below run here, relative to the checkout. */
  root: string;
  runtime: 'node' | 'python' | 'go' | 'rust' | 'unknown';
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'uv' | 'pip' | null;
  install: string[][];
  checks: string[][];
  versions: Record<string, string>;
  /** Names of signals only. Never copy instructions, script bodies or configuration values into a plan. */
  hints: string[];
  reasons: string[];
  reproducible: boolean;
}

type Files = Readonly<Record<string, string>>;
type Fields = Record<string, unknown>;
const locks = {
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
} as const;

const join = (dir: string, file: string) => (dir === '.' ? file : `${dir}/${file}`);
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/'))) || '.';
const below = (dir: string, path: string) => dir === '.' || path === dir || path.startsWith(`${dir}/`);
const relative = (root: string, path: string) => (root === '.' ? path : path.slice(root.length + 1));
function ancestors(dir: string): string[] {
  const result = [];
  for (let d = dir; d !== '.'; d = parent(d)) result.push(d);
  return [...result, '.'];
}
function safe(dir: string): boolean {
  return (
    dir === '.' ||
    (dir.length < 256 &&
      !holdsSecret(dir) &&
      dir
        .split('/')
        .every(
          (segment) =>
            /^[A-Za-z0-9_@.][A-Za-z0-9_@.-]*$/.test(segment) &&
            !['.', '..', '.git', '.venv', 'node_modules'].includes(segment),
        ))
  );
}
function fields(value: unknown): Fields | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : null;
}
function manifest(data: string | undefined): Fields | null {
  if (!data) return null;
  try {
    return fields(JSON.parse(data));
  } catch {
    return null;
  }
}
function stop(plan: SetupPlan, reason: string, missing = false): SetupPlan {
  return {
    ...plan,
    status: missing ? 'RUNTIME_MISSING' : 'NOT_VERIFIED',
    reasons: [...plan.reasons, reason],
    install: [],
    checks: [],
    reproducible: false,
  };
}

// A named local package is an input to the root install, not a second application to guess at.
function localDependency(files: Files, root: string, dir: string) {
  const pkg = manifest(files[join(root, 'package.json')]);
  const local = manifest(files[join(dir, 'package.json')]);
  if (!pkg || typeof local?.name !== 'string' || !safe(dir)) return false;
  const path = relative(root, dir);
  return ['dependencies', 'devDependencies', 'optionalDependencies'].some((key) => {
    const value = fields(pkg[key])?.[local.name as string];
    return value === 'file:' + path || value === 'file:./' + path;
  });
}

/** A subset of workspace globs with explicit directory segments. Never compile repository data as a regexp. */
function member(files: Files, root: string, leaf: string): boolean | null {
  const yaml = files[join(root, 'pnpm-workspace.yaml')];
  const ws = manifest(files[join(root, 'package.json')])?.workspaces;
  let patterns: unknown = fields(ws)?.packages ?? ws;
  if (yaml !== undefined) {
    const block = /^packages:\s*([^\n#]*)(?:#.*)?$/m.exec(yaml);
    if (!block) return null;
    const entries = yaml.slice(block.index).split('\n');
    const list = entries.shift()?.slice('packages:'.length).split('#')[0]?.trim();
    if (list && !(list.startsWith('[') && list.endsWith(']'))) return null;
    const items = list ? list.slice(1, -1).split(',') : [];
    if (!list) {
      for (const line of entries) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        if (!/^\s*-\s+/.test(line)) break;
        items.push(line.replace(/^\s*-\s+/, '').split('#')[0] ?? '');
      }
    }
    patterns = items.map((s) => s.trim().replace(/^['"]|['"]$/g, ''));
  }
  if (patterns === undefined) return false;
  if (!Array.isArray(patterns) || !patterns.length) return null;
  const path = relative(root, leaf).split('/');
  let matches = false;
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') return null;
    const segments = pattern.replace(/^!/, '').replace(/^\.\//, '').replace(/\/$/, '').split('/');
    const recursive = segments.at(-1) === '**';
    if (recursive) segments.pop();
    if (segments.some((s) => s !== '*' && !/^[\w@.-]+$/.test(s))) return null;
    if (
      (recursive ? path.length >= segments.length : path.length === segments.length) &&
      segments.every((s, i) => s === '*' || s === path[i])
    ) {
      if (pattern.startsWith('!')) return false;
      matches = true;
    }
  }
  return matches;
}

function hints(files: Files, dirs: string[]): string[] {
  const result = new Set<string>();
  for (const [path, data] of Object.entries(files)) {
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || path === '.gitlab-ci.yml') {
      result.add('CI');
      if (/\b(?:test|pytest|unittest)\b/.test(data)) result.add('CI tests');
    }
  }
  for (const d of dirs) {
    const instructions = files[join(d, 'AGENTS.md')];
    if (instructions !== undefined) {
      result.add('AGENTS.md');
      if (/\b(?:test|pytest|unittest)\b/.test(instructions)) result.add('AGENTS.md tests');
    }
    const make = files[join(d, 'Makefile')];
    if (make !== undefined) result.add(/^test\s*:/m.test(make) ? 'Makefile test' : 'Makefile');
  }
  return [...result].sort();
}

function supportsRuntime(files: Files, dirs: string[], runtime: 'node' | 'python3') {
  const pins = runtime === 'node' ? ['.nvmrc', '.node-version'] : ['.python-version'];
  for (const dir of dirs) {
    const version = SETUP_VERSIONS[runtime];
    for (const file of pins) {
      const pin = files[join(dir, file)];
      if (pin !== undefined && !fitsPin(pin.trim(), version)) return false;
    }
    const asdf = files[join(dir, '.tool-versions')] ?? '';
    for (const line of asdf.split('\n')) {
      const [tool, pin, extra] = line.split('#')[0]?.trim().split(/\s+/) ?? [];
      if ((runtime === 'node' ? tool === 'nodejs' : tool === 'python') && (!pin || extra || !fitsPin(pin, version)))
        return false;
    }
  }
  return true;
}

const nodeTest = /(?:\.(?:test|spec)|(?:^|\/)test(?:\/[^/]+)?)\.(?:[mc]?js|[mc]?ts)$/;
const pythonTest = /(?:^|\/)(?:test[^/]*|[^/]+_test)\.py$/;

function python(plan: SetupPlan, files: Files, names: string[], dirs: string[]): SetupPlan {
  const file = (s: string) => files[join(plan.root, s)];
  const toml = file('pyproject.toml');
  const uv = file('uv.lock') !== undefined;
  const req = file('requirements.txt');
  const executable = '.venv/bin/python';
  plan.manager = uv ? 'uv' : 'pip';
  plan.versions.python3 = SETUP_VERSIONS.python3;
  if (uv && (req !== undefined || toml === undefined))
    return stop(plan, 'Provide one Python install plan with pyproject.toml and uv.lock, or requirements.txt.');
  if (toml !== undefined && !uv && req === undefined)
    return stop(plan, 'Provide uv.lock or requirements.txt before installing a Python project.');
  for (const config of [toml, file('uv.lock')]) {
    const pin = config?.match(/^\s*requires-python\s*=\s*(.*)$/m)?.[1];
    if (pin !== undefined && !fitsPin(/^["']([^"']+)["']/.exec(pin)?.[1] ?? '', SETUP_VERSIONS.python3, true))
      return stop(plan, 'Use a Python image satisfying requires-python.', true);
  }
  if (!supportsRuntime(files, dirs, 'python3'))
    return stop(plan, 'Use a Python image matching the repository runtime pin.', true);
  if (uv) {
    plan.versions.uv = SETUP_VERSIONS.uv;
    plan.install.push(['uv', 'sync', '--frozen', '--no-python-downloads']);
    plan.reasons.push('Use uv.lock in the project virtual environment.');
  } else {
    plan.versions.pip = SETUP_VERSIONS.pip;
    plan.install.push(['python3', '-m', 'venv', '.venv']);
    if (req !== undefined) {
      plan.install.push([
        executable,
        '-m',
        'pip',
        'install',
        '--disable-pip-version-check',
        '--no-input',
        '-r',
        'requirements.txt',
      ]);
      plan.reproducible = false;
      plan.reasons.push(
        'requirements.txt may leave transitive dependencies unpinned. Use uv.lock for frozen resolution.',
      );
    } else plan.reasons.push('Use an isolated Python environment without third-party dependencies.');
  }
  const tests = names.filter((n) => pythonTest.test(n));
  if (file('pytest.ini') !== undefined || /\bpytest\b/.test([req, toml, file('uv.lock')].join('\n'))) {
    plan.checks.push([executable, '-m', 'pytest']);
  } else if (tests.length) {
    const underTests = tests.every((p) => p.startsWith('tests/'));
    plan.checks.push([executable, '-m', 'unittest', 'discover', ...(underTests ? ['-s', 'tests'] : [])]);
  }
  return plan;
}

type NodeManager = (typeof locks)[keyof typeof locks];
function node(
  plan: SetupPlan,
  files: Files,
  names: string[],
  dirs: string[],
  projects: string[],
  leaf: string,
): SetupPlan {
  const { root } = plan;
  const file = (name: string) => files[join(root, name)];
  if (!supportsRuntime(files, dirs, 'node'))
    return stop(plan, 'Use a Node image matching the repository runtime pin.', true);
  const own = Object.keys(locks).filter((key) => file(key) !== undefined) as (keyof typeof locks)[];
  if (own.length > 1) return stop(plan, 'Conflicting Node lockfiles. Choose a single package manager and lockfile.');
  const lock = own[0];
  const members = [root];
  for (const path of projects) {
    if (path === root || !below(root, path) || !Object.hasOwn(files, join(path, 'package.json'))) continue;
    const included = member(files, root, path);
    if (included === null)
      return stop(plan, 'The workspace package list is ambiguous. Specify an explicit project root.');
    if (!included) continue;
    if (!safe(path)) return stop(plan, 'Use safe, checkout-relative workspace directories.');
    if (!supportsRuntime(files, [path], 'node'))
      return stop(plan, 'A workspace member requires a different Node image.', true);
    if (Object.keys(locks).some((key) => Object.hasOwn(files, join(path, key))))
      return stop(plan, 'The selected workspace contains a second lockfile. Resolve its ownership before installing.');
    members.push(path);
  }
  if (members.length > 1) plan.reasons.push('Install once at the owning workspace root.');
  let manager: NodeManager | undefined = lock ? locks[lock] : undefined;
  let hasDependencies = false;
  const scripts = new Map<string, string>();
  const pins = new Set<string>();
  const enginePins: Fields[] = [];
  for (const dir of members) {
    const data = files[join(dir, 'package.json')];
    if (data === undefined) {
      if (
        dir === root &&
        ((lock && manager === 'pnpm' && members.length > 1) || (!lock && names.some((n) => nodeTest.test(n))))
      )
        continue;
      return stop(plan, 'Provide the package.json that owns this lockfile.');
    }
    const pkg = manifest(data);
    if (!pkg) return stop(plan, 'Provide a valid package.json.');
    const pin = pkg.packageManager;
    if (pin !== undefined) {
      const match =
        typeof pin === 'string'
          ? /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+)(?:\+sha(?:224|256|384|512)\.[a-f\d]+)?$/i.exec(pin)
          : null;
      if (!match?.[2] || !['npm', 'pnpm', 'yarn', 'bun'].includes(match[1] ?? ''))
        return stop(plan, 'Pin a supported package manager with an exact version.');
      if (manager && manager !== match[1])
        return stop(plan, 'The declared package manager conflicts with the lockfile or a workspace member.');
      manager = match[1] as NodeManager;
      pins.add(match[2]);
    }
    if (pkg.engines !== undefined) {
      const engine = fields(pkg.engines);
      if (!engine) return stop(plan, 'Provide valid package.json engine requirements.');
      enginePins.push(engine);
    }
    const volta = fields(pkg.volta);
    if (volta) enginePins.push(volta);
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      if (pkg[key] === undefined) continue;
      const entries = fields(pkg[key]);
      if (!entries) return stop(plan, 'Provide valid package dependencies.');
      if (Object.keys(entries).length) hasDependencies = true;
    }
    const commands = fields(pkg.scripts);
    if (commands) {
      for (const key of ['test', 'test:ci', 'test:unit']) {
        const command = commands[key];
        if (
          typeof command === 'string' &&
          command.trim() &&
          !/^(?:echo\s+[^&;|]*$|echo\b.*no test specified|true$|:$)/i.test(command.trim())
        ) {
          scripts.set(dir, key);
          break;
        }
      }
    }
  }
  if (pins.size > 1) return stop(plan, 'Workspace members declare incompatible package manager versions.');
  if (!manager && file('pnpm-workspace.yaml') !== undefined) manager = 'pnpm';
  manager ??= 'npm';
  if (manager !== 'pnpm' && file('pnpm-workspace.yaml') !== undefined)
    return stop(plan, 'The package manager conflicts with pnpm-workspace.yaml.');
  plan.manager = manager;
  plan.versions.node = SETUP_VERSIONS.node;
  const format = file('pnpm-lock.yaml')?.match(/^lockfileVersion:[ \t]*['"]?(\d+)/m)?.[1];
  if (format && format !== SETUP_VERSIONS.pnpm.split('.')[0])
    return stop(plan, 'Use a lockfile compatible with the pinned pnpm version.');
  const yarn = file('yarn.lock') ?? '';
  const berry = /^__metadata:/m.test(yarn);
  const classic = /^# yarn lockfile v1\s*$/m.test(yarn);
  if (manager === 'yarn' && ((classic && berry) || (!berry && !classic && !pins.size)))
    return stop(plan, 'Specify a Yarn version to distinguish Classic and modern lockfiles.');
  const tool = manager === 'yarn' && (berry || (!classic && pins.has(SETUP_VERSIONS.yarn4))) ? 'yarn4' : manager;
  const version = SETUP_VERSIONS[tool];
  plan.versions[tool] = version;
  if (pins.size && !pins.has(version))
    return stop(plan, 'Pin a package manager matching the selected image and lockfile.', true);
  for (const engines of enginePins) {
    for (const name of ['node', manager]) {
      const required = engines[name];
      if (
        required !== undefined &&
        (typeof required !== 'string' || !fitsPin(required, name === 'node' ? SETUP_VERSIONS.node : version))
      )
        return stop(plan, 'Use an image matching the declared runtime and package manager requirements.', true);
    }
  }
  if (lock) {
    const install = {
      npm: ['npm', 'ci', '--no-audit', '--no-fund'],
      pnpm: ['pnpm', 'install', '--frozen-lockfile'],
      yarn: ['yarn', 'install', '--frozen-lockfile', '--non-interactive'],
      yarn4: ['yarn4', 'install', '--immutable'],
      bun: ['bun', 'install', '--frozen-lockfile'],
    };
    plan.install.push(install[tool]);
    plan.reasons.push(`Use ${lock} without updating the lockfile.`);
    if (file('binding.gyp') !== undefined) plan.hints.push('Native addon');
  } else if (hasDependencies || file('binding.gyp') !== undefined) {
    return stop(plan, 'Commit a lockfile before installing Node dependencies.');
  } else {
    plan.reasons.push('No Node dependencies to install.');
  }
  const check = (dir: string, script: string) => {
    const target = `./${relative(root, dir)}`;
    const prefix =
      dir === root
        ? []
        : manager === 'npm'
          ? [`--workspace=${target}`]
          : [manager === 'pnpm' ? '--dir' : '--cwd', target];
    plan.checks.push([tool, ...prefix, 'run', script]);
  };
  const specific = scripts.get(leaf);
  const entry = scripts.get(root);
  if (specific) check(leaf, specific);
  else if (entry) check(root, entry);
  else if (scripts.size > 8)
    return stop(plan, 'Choose a package directory or define an aggregate test script for this workspace.');
  else for (const [dir, key] of scripts) check(dir, key);
  if (!plan.checks.length && names.some((n) => nodeTest.test(n)))
    plan.checks.push(manager === 'bun' ? ['bun', 'test'] : ['node', '--test']);
  return plan;
}

/**
 * Files come from a bounded scan of a pinned checkout. Install and test commands use the image tools and
 * fixed entry points only. The caller authorizes and meters each command independently.
 */
export function planSetup(files: Files, cwd = '.'): SetupPlan {
  const plan: SetupPlan = {
    status: 'READY',
    root: '.',
    runtime: 'unknown',
    manager: null,
    install: [],
    checks: [],
    versions: {},
    hints: [],
    reasons: [],
    reproducible: true,
  };
  const dir = cwd.replace(/^\.\//, '').replace(/\/$/, '') || (cwd === './' ? '.' : '');
  if (!safe(dir)) return stop(plan, 'Specify a valid checkout-relative working directory.');
  const paths = Object.keys(files).sort();
  const projects = [
    ...new Set(
      paths
        .filter((path) =>
          /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|uv\.lock|requirements\.txt|go\.mod|Cargo\.toml)$/.test(
            path.slice(path.lastIndexOf('/') + 1),
          ),
        )
        .map(parent),
    ),
  ];
  // Bound the workspace membership scan even for a checkout containing thousands of tiny manifests.
  if (projects.length > 256)
    return stop(plan, 'The workspace contains too many candidate project roots to inspect safely.');
  let leaf = ancestors(dir).find((path) => projects.includes(path));
  if (!leaf) {
    const candidates = projects.filter(
      (p) => below(dir, p) && !projects.some((other) => other !== p && below(other, p)),
    );
    if (candidates.length > 1) return stop(plan, 'Multiple project roots. Select a working directory.');
    leaf = candidates[0] ?? dir;
  }
  if (!safe(leaf)) return stop(plan, 'Select a safe checkout-relative project directory.');
  let root = leaf;
  if (Object.hasOwn(files, join(leaf, 'package.json'))) {
    for (const dir of ancestors(leaf).slice(1)) {
      const owner = member(files, dir, leaf);
      if (owner === null) return stop(plan, 'Cannot establish workspace ownership from these patterns.');
      if (owner) {
        if (root !== leaf) return stop(plan, 'Overlapping workspaces. Resolve ownership before installing.');
        root = dir;
      }
    }
  }
  if (
    dir === '.' &&
    !Object.hasOwn(files, join(root, 'pnpm-workspace.yaml')) &&
    !manifest(files[join(root, 'package.json')])?.workspaces &&
    projects.some(
      (p) => p !== root && below(root, p) && !localDependency(files, root, p) && member(files, root, p) !== true,
    )
  )
    return stop(plan, 'Nested projects outside the workspace. Select one working directory.');
  plan.root = root;
  const dirs = ancestors(below(leaf, dir) ? dir : leaf);
  plan.hints = hints(files, dirs);
  const names = paths.filter((p) => below(root, p)).map((p) => relative(root, p));
  const nodeFiles = ['package.json', 'pnpm-workspace.yaml', ...Object.keys(locks)].some((key) => names.includes(key));
  const pythonFiles = ['requirements.txt', 'pyproject.toml', 'uv.lock'].some((key) => names.includes(key));
  const go = names.includes('go.mod');
  const rust = names.includes('Cargo.toml');
  if ([go, rust, nodeFiles, pythonFiles].filter(Boolean).length > 1)
    return stop(plan, 'Multiple runtimes own this directory. Select a single project.');
  if (go || rust) {
    plan.runtime = go ? 'go' : 'rust';
    return stop(
      plan,
      go ? 'Go requires a sandbox image with a Go toolchain.' : 'Rust requires a sandbox image with Cargo and rustc.',
      true,
    );
  }
  const nodeTests = names.some((p) => nodeTest.test(p));
  const pythonTests = names.some((p) => pythonTest.test(p));
  if (!nodeFiles && !pythonFiles && nodeTests && pythonTests)
    return stop(plan, 'Provide an explicit project root for the selected test runtime.');
  if (pythonFiles || (!nodeFiles && pythonTests)) {
    plan.runtime = 'python';
    const result = python(plan, files, names, dirs);
    if (result.status !== 'READY') return result;
  } else if (nodeFiles || nodeTests) {
    plan.runtime = 'node';
    const result = node(plan, files, names, dirs, projects, leaf);
    if (result.status !== 'READY') return result;
  } else return stop(plan, 'No supported project was found. Provide a Node or Python manifest and a test entry point.');
  if (!plan.checks.length && /^test\s*:/m.test(files[join(root, 'Makefile')] ?? '')) plan.checks.push(['make', 'test']);
  if (!plan.checks.length)
    plan.reasons.push('No test entry point was discovered. Add a test script or discoverable tests.');
  return plan;
}
