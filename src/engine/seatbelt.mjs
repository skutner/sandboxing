// Builds the complete macOS sandbox profile. docs/SPEC.md, "macOS profile", gives the reasons.
//
// The text is the profile that MXC 1.3.0 generates (MIT, see THIRD_PARTY_NOTICES.md), with
// four edits, each marked EDIT below. test/unit/seatbelt.test.mjs compares it with MXC's own
// output. Seatbelt uses the LAST rule that matches, so the order matters.
//
// This is a pure function. It writes every rule or throws; it never drops one and continues.

import { EngineError, MARKER } from '../contracts.mjs';

// EDIT 1. MXC allows reading every system value, which includes the environment and the
// names of the user's other programs. These are the values that ordinary tools need, from
// anthropics/sandbox-runtime (Apache-2.0), changed: `kern.boottime` was added, and the three
// `kern.proc.` prefixes, which list every running program, were removed.
const SYSTEM_VALUES = `
  hw.activecpu hw.busfrequency_compat hw.byteorder hw.cacheconfig hw.cachelinesize_compat
  hw.cpufamily hw.cpufrequency hw.cpufrequency_compat hw.cputype hw.l1dcachesize_compat
  hw.l1icachesize_compat hw.l2cachesize_compat hw.l3cachesize_compat hw.logicalcpu
  hw.logicalcpu_max hw.machine hw.memsize hw.ncpu hw.nperflevels hw.packages
  hw.pagesize_compat hw.pagesize hw.physicalcpu hw.physicalcpu_max hw.tbfrequency_compat
  hw.vectorunit kern.argmax kern.bootargs kern.hostname kern.maxfiles kern.maxfilesperproc
  kern.maxproc kern.ngroups kern.osproductversion kern.osrelease kern.ostype
  kern.osvariant_status kern.osversion kern.secure_kernel kern.tcsm_available
  kern.tcsm_enable kern.usrstack64 kern.version kern.willshutdown machdep.cpu.brand_string
  machdep.ptrauth_enabled security.mac.lockdown_mode_state sysctl.proc_cputype vm.loadavg
  kern.boottime`.trim().split(/\s+/);
const SYSTEM_VALUE_PREFIXES = [
  'hw.optional.arm', 'hw.optional.arm.', 'hw.optional.armv8_', 'hw.perflevel', 'machdep.cpu.', 'net.routetable.',
];

// EDIT 4. MXC also allows com.apple.FSEvents here. Measured on macOS 27.3: with it, sandboxed
// code received the names of files created anywhere in the home folder, and of past ones.
const BASE = `(version 1)
(deny default)
;; --- baseline (required for any process to start) ---
(allow process-fork)
(allow process-exec)
(allow signal (target same-sandbox))
${systemValues()}
(allow file-read-metadata)
(allow mach-lookup
    (global-name "com.apple.system.notification_center")
    (global-name "com.apple.system.logger")
    (global-name "com.apple.distributed_notifications@Uv3")
    (global-name "com.apple.CoreServices.coreservicesd"))
;; --- read-only access to system locations ---
;; \`/\` itself must be readable as data so the shell / loader can resolve
;; path lookups; without this the kernel kills the child during exec.
(allow file-read-data (literal "/"))
(allow file-read*
    (subpath "/bin")
    (subpath "/sbin")
    (subpath "/usr/bin")
    (subpath "/usr/sbin")
    (subpath "/usr/lib")
    (subpath "/usr/libexec")
    (subpath "/usr/share")
    (subpath "/System")
    (subpath "/Library")
    (subpath "/private/var/db/timezone")
    (subpath "/private/var/db/dyld")
    (subpath "/private/var/select")
    (subpath "/private/etc"))
;; Standard bit-bucket / entropy devices — read+write because shell
;; redirections (\`>/dev/null\`, \`</dev/urandom\`) need both directions.
;; Writes to /dev/null and /dev/zero are discarded; /dev/random and
;; /dev/urandom write to the entropy pool, which is harmless.
(allow file-read* file-write*
    (literal "/dev/null")
    (literal "/dev/zero")
    (literal "/dev/random")
    (literal "/dev/urandom"))
`;

// EDIT 2. The two process-info rules. They and EDIT 1 are both needed to hide the environment
// of other programs; neither is enough alone.
function systemValues() {
  return `(allow sysctl-read
${SYSTEM_VALUES.map((name) => `    (sysctl-name "${name}")`).join('\n')}
${SYSTEM_VALUE_PREFIXES.map((prefix) => `    (sysctl-name-prefix "${prefix}")`).join('\n')})
(deny process-info*)
(allow process-info* (target same-sandbox))`;
}

const TERMINAL = `;; --- controlling terminal and sandbox-allocated pseudo-terminals ---
(allow file-read* file-write* file-ioctl (literal "/dev/tty"))
(allow file-read* file-write* file-ioctl
    (require-all
        (regex #"^/dev/ttys[0-9]+$")
        (extension "com.apple.sandbox.pty")))
(allow file-read* (subpath "/dev/fd"))
`;

const NETWORK_OFF = `;; --- network: default-deny egress (no general outbound grant) ---
`;

// EDIT 3. MXC's own rules also reach Unix sockets outside every grant, and this computer
// through ::ffff:<its address>. Never add an unfiltered (allow network-outbound). Other
// combinations of these filters gave surprising results, so any change needs the full probe.
const NETWORK_ON = `;; --- network: IPv4 to other computers, and name lookup ---
(allow network-outbound (remote ip4 "*:*"))
(allow network-bind (local ip4 "*:*"))
(allow system-socket)
(allow network-outbound (literal "/private/var/run/mDNSResponder"))
(deny network-outbound (remote ip "localhost:*"))
`;

const END = `;; --- nestedPty: allow inner process to allocate its own pty ---
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl
    (literal "/dev/ptmx"))
;; --- keychainAccess=false: deny Keychain servers ---
(deny mach-lookup
    (global-name "com.apple.SecurityServer")
    (global-name-prefix "com.apple.securityd")
)
`;

const NO_UI = `;; --- ui.disable: deny WindowServer + related ---
(deny mach-lookup
    (global-name "com.apple.windowserver.active")
    (global-name "com.apple.windowserver.session")
    (global-name "com.apple.coreservices.launchservicesd")
)
;; --- ui.clipboard=none: deny pasteboard servers ---
(deny mach-lookup (global-name-prefix "com.apple.pasteboard."))
;; --- ui.injection=false: deny HID iokit access ---
(deny iokit-open (iokit-user-client-class "IOHIDLibUserClient"))
`;

export const UNSAFE_PATH = "This folder's path contains a character the sandbox cannot handle safely. Rename it.";

/** The only place where a path enters the profile. It accepts or refuses; it never escapes. */
function quotePath(folder) {
  if (typeof folder !== 'string' || !folder.startsWith('/') || folder === '/') {
    throw new EngineError('refused', 'The sandbox needs the full path of a folder.');
  }
  if (!folder.isWellFormed() || /["\\\p{Cc}\uFFFD]/u.test(folder)) throw new EngineError('refused', UNSAFE_PATH);
  return `"${folder}"`;
}

const readOnly = (folder) => `(allow file-read*
    (subpath ${quotePath(folder)})
)
(deny file-write* network-bind network-outbound
    (subpath ${quotePath(folder)})
)
`;

const writableRule = (folder) => `(allow file-read* file-write* network-bind network-outbound
    (subpath ${quotePath(folder)})
)
`;

/** Apple's command line tools. Tools inside Xcode load frameworks from the rest of the app. */
function developerRule(folder) {
  if (folder === undefined) return '';
  const granted = folder.match(/^(.+\.app)\/Contents\/Developer$/)?.[1] ?? folder;
  return `;; --- active developer directory (xcrun shims in /usr/bin) ---
(allow file-read* (subpath ${quotePath(granted)}))
`;
}

/** With one folder inside another, the later rule would silently win. */
function refuseNested(folders) {
  const names = folders.map((folder) => `${quotePath(folder).slice(1, -1).replace(/\/+$/, '').normalize('NFC').toLowerCase()}/`);
  if (names.some((name, i) => names.some((other, j) => i !== j && name.startsWith(other)))) {
    throw new EngineError('refused', 'One of the chosen folders is inside another.');
  }
}

/**
 * Paths must already be resolved. `developerDir` is the folder that macOS uses for its
 * command line tools, or undefined.
 * @param {{ writable: string[], readable: string[], network: 'off' | 'on', marker: string, developerDir?: string }} request
 * @returns {string}
 */
export function buildProfile({ writable, readable, network, marker, developerDir }) {
  if (network !== 'off' && network !== 'on') throw new EngineError('refused', 'The network setting is not valid.');
  if (typeof marker !== 'string' || !MARKER.test(marker)) throw new EngineError('refused', 'The run marker is not valid.');
  refuseNested([...readable, ...writable]);
  return [
    BASE,
    developerRule(developerDir),
    TERMINAL,
    ';; --- policy.readonlyPaths / policy.readwritePaths (shallow-to-deep) ---\n',
    ...readable.map(readOnly),
    ...writable.map(writableRule),
    network === 'on' ? NETWORK_ON : NETWORK_OFF,
    END,
    `;; --- extraMachLookups: caller-provided Mach services ---
(allow mach-lookup
    (global-name "${marker}")
)
`,
    NO_UI,
  ].join('');
}
