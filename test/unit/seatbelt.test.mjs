// The macOS profile, rule by rule. Runs on every OS. The expected text is written out here
// and never taken from the builder, so a changed rule in the builder fails a test.
//
// The golden files hold the profile that MXC 1.3.0 itself generates for `request` below.
// test/sandbox/seatbelt-drift.test.mjs checks that the installed MXC still does.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { EngineError } from '../../src/contracts.mjs';
import { buildProfile } from '../../src/engine/seatbelt.mjs';

const golden = (network) => fs.readFileSync(new URL(`../fixtures/mxc-1.3.0-seatbelt-${network}.sb`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const marker = 'dev.sandboxing.run.00000000-0000-4000-8000-000000000000';
const request = {
  readable: ['/private/tmp/mxc-golden/tools'],
  writable: ['/private/tmp/mxc-golden/box/work', '/private/tmp/mxc-golden/box/home'],
  marker,
  developerDir: '/Library/Developer/CommandLineTools',
};

const SYSTEM_VALUES = `(allow sysctl-read
    (sysctl-name "hw.activecpu")
    (sysctl-name "hw.busfrequency_compat")
    (sysctl-name "hw.byteorder")
    (sysctl-name "hw.cacheconfig")
    (sysctl-name "hw.cachelinesize_compat")
    (sysctl-name "hw.cpufamily")
    (sysctl-name "hw.cpufrequency")
    (sysctl-name "hw.cpufrequency_compat")
    (sysctl-name "hw.cputype")
    (sysctl-name "hw.l1dcachesize_compat")
    (sysctl-name "hw.l1icachesize_compat")
    (sysctl-name "hw.l2cachesize_compat")
    (sysctl-name "hw.l3cachesize_compat")
    (sysctl-name "hw.logicalcpu")
    (sysctl-name "hw.logicalcpu_max")
    (sysctl-name "hw.machine")
    (sysctl-name "hw.memsize")
    (sysctl-name "hw.ncpu")
    (sysctl-name "hw.nperflevels")
    (sysctl-name "hw.packages")
    (sysctl-name "hw.pagesize_compat")
    (sysctl-name "hw.pagesize")
    (sysctl-name "hw.physicalcpu")
    (sysctl-name "hw.physicalcpu_max")
    (sysctl-name "hw.tbfrequency_compat")
    (sysctl-name "hw.vectorunit")
    (sysctl-name "kern.argmax")
    (sysctl-name "kern.bootargs")
    (sysctl-name "kern.hostname")
    (sysctl-name "kern.maxfiles")
    (sysctl-name "kern.maxfilesperproc")
    (sysctl-name "kern.maxproc")
    (sysctl-name "kern.ngroups")
    (sysctl-name "kern.osproductversion")
    (sysctl-name "kern.osrelease")
    (sysctl-name "kern.ostype")
    (sysctl-name "kern.osvariant_status")
    (sysctl-name "kern.osversion")
    (sysctl-name "kern.secure_kernel")
    (sysctl-name "kern.tcsm_available")
    (sysctl-name "kern.tcsm_enable")
    (sysctl-name "kern.usrstack64")
    (sysctl-name "kern.version")
    (sysctl-name "kern.willshutdown")
    (sysctl-name "machdep.cpu.brand_string")
    (sysctl-name "machdep.ptrauth_enabled")
    (sysctl-name "security.mac.lockdown_mode_state")
    (sysctl-name "sysctl.proc_cputype")
    (sysctl-name "vm.loadavg")
    (sysctl-name "kern.boottime")
    (sysctl-name-prefix "hw.optional.arm")
    (sysctl-name-prefix "hw.optional.arm.")
    (sysctl-name-prefix "hw.optional.armv8_")
    (sysctl-name-prefix "hw.perflevel")
    (sysctl-name-prefix "machdep.cpu.")
    (sysctl-name-prefix "net.routetable."))
(deny process-info*)
(allow process-info* (target same-sandbox))
`;

/** Replaces text that must be there exactly once. */
function edit(text, from, to) {
  assert.equal(text.split(from).length, 2, `once in the golden file: ${from}`);
  return text.replace(from, () => to);
}

const EVENTS = `    (global-name "com.apple.CoreServices.coreservicesd")
    (global-name "com.apple.FSEvents"))
`;
/** Edits 1, 2 and 4: system values, other programs, and names of changed files. */
const alwaysEdited = (text) => edit(edit(text, '(allow sysctl-read)\n', SYSTEM_VALUES), EVENTS, '    (global-name "com.apple.CoreServices.coreservicesd"))\n');

const MXC_NETWORK_ON = `;; --- network: outbound allowed (any host) ---
(allow network-outbound)
(allow network-bind (local ip))
(allow system-socket)
;; --- network: ingress.hostLoopback=deny — close host loopback,
;;     including this host's own non-loopback addresses ---
(deny network-outbound (remote ip "localhost:*"))
`;
const NETWORK_ON = `;; --- network: IPv4 to other computers, and name lookup ---
(allow network-outbound (remote ip4 "*:*"))
(allow network-bind (local ip4 "*:*"))
(allow system-socket)
(allow network-outbound (literal "/private/var/run/mDNSResponder"))
(deny network-outbound (remote ip "localhost:*"))
`;

test('network off: exactly the documented edits', () => {
  assert.equal(buildProfile({ ...request, network: 'off' }), alwaysEdited(golden('off')));
});

test('network on: exactly the documented edits', () => {
  assert.equal(buildProfile({ ...request, network: 'on' }), edit(alwaysEdited(golden('on')), MXC_NETWORK_ON, NETWORK_ON));
});

test('no rule opens the network without a filter, in any order of the text', () => {
  for (const network of ['off', 'on']) {
    assert.doesNotMatch(buildProfile({ ...request, network }), /\(allow network-(outbound|inbound|\*)\s*\)|\(allow (default|network\*|sysctl\*|sysctl-read|process-info\*|file-read\*|mach-lookup)\s*\)/);
  }
});

const GOLDEN_FOLDERS = `(allow file-read*
    (subpath "/private/tmp/mxc-golden/tools")
)
(deny file-write* network-bind network-outbound
    (subpath "/private/tmp/mxc-golden/tools")
)
(allow file-read* file-write* network-bind network-outbound
    (subpath "/private/tmp/mxc-golden/box/work")
)
(allow file-read* file-write* network-bind network-outbound
    (subpath "/private/tmp/mxc-golden/box/home")
)
`;

test('no folders', () => {
  assert.equal(buildProfile({ ...request, readable: [], writable: [], network: 'off' }), edit(alwaysEdited(golden('off')), GOLDEN_FOLDERS, ''));
});

test('several folders of each kind, read-only first', () => {
  const profile = buildProfile({ ...request, readable: ['/opt/a', '/opt/b c'], writable: ['/x/work', '/x/tmp'], network: 'off' });
  assert.equal(profile, edit(alwaysEdited(golden('off')), GOLDEN_FOLDERS, `(allow file-read*
    (subpath "/opt/a")
)
(deny file-write* network-bind network-outbound
    (subpath "/opt/a")
)
(allow file-read*
    (subpath "/opt/b c")
)
(deny file-write* network-bind network-outbound
    (subpath "/opt/b c")
)
(allow file-read* file-write* network-bind network-outbound
    (subpath "/x/work")
)
(allow file-read* file-write* network-bind network-outbound
    (subpath "/x/tmp")
)
`));
});

const DEVELOPER = `;; --- active developer directory (xcrun shims in /usr/bin) ---
(allow file-read* (subpath "/Library/Developer/CommandLineTools"))
`;

// MXC's text for Xcode is taken from its documentation: "MXC grants read-only access to the
// enclosing app bundle". No Xcode was installed where the golden files were made.
test('the developer folder: Xcode grants the enclosing app', () => {
  assert.equal(
    buildProfile({ ...request, developerDir: '/Applications/Xcode.app/Contents/Developer', network: 'off' }),
    alwaysEdited(golden('off')).replace('/Library/Developer/CommandLineTools', '/Applications/Xcode.app'),
  );
});

test('the developer folder: none adds nothing', () => {
  assert.equal(buildProfile({ ...request, developerDir: undefined, network: 'off' }), edit(alwaysEdited(golden('off')), DEVELOPER, ''));
});

const refusedBy = (change) => assert.throws(() => buildProfile({ ...request, network: 'off', ...change }), (error) => error instanceof EngineError && error.kind === 'refused');

test('a path that could end its quotes, or that is not plain text, is refused everywhere', () => {
  const bad = ['/x")(allow default)("', '/a"b', '/a\\b', '/a\nb', '/a\rb', '/a\u2028b\u0085', '/a\tb', '/a\0b', '/a\u007Fb', '/a\u009Bb', '/a\uD800b', '/a\uDC00', '/a\uFFFDb'];
  for (const path of bad) {
    refusedBy({ readable: [path] });
    refusedBy({ writable: [path] });
    refusedBy({ developerDir: path });
  }
});

test('a path that is not a full path of a folder is refused', () => {
  for (const path of ['', 'relative', '~/x', '/', undefined, null, 7, ['/x']]) {
    refusedBy({ readable: [path] });
    refusedBy({ writable: [path] });
  }
});

test('characters that mean something to Seatbelt stay inside the quotes', () => {
  for (const [path, kind] of [['/tmp/a(b);c # d', 'writable'], ['/tmp/é 日本 (1)', 'readable']]) {
    const profile = buildProfile({ ...request, readable: [], writable: [], [kind]: [path], network: 'off' });
    const lines = profile.split('\n').filter((line) => line.includes(path));
    // A read-only folder has two rules: what is allowed and what is not.
    assert.deepEqual(lines, Array(kind === 'writable' ? 1 : 2).fill(`    (subpath "${path}")`));
  }
});

test('a folder inside another is refused, because the later rule would win', () => {
  refusedBy({ readable: ['/x/work/secret'], writable: ['/x/work'] });
  refusedBy({ readable: ['/x'], writable: ['/x/work'] });
  refusedBy({ readable: ['/x/a', '/x/a'], writable: [] });
  refusedBy({ readable: ['/x/A'], writable: ['/x/a/b'] }); // most Mac disks ignore case
  assert.ok(buildProfile({ ...request, readable: ['/x/work2'], writable: ['/x/work'], network: 'off' }));
});

test('a marker that is not one of ours is refused', () => {
  for (const bad of [undefined, '', 'dev.sandboxing.run.', `${marker}x`, ` ${marker}`, `${marker}\n`, marker.toUpperCase(), 'dev.sandboxing.run.x")(allow default)("', 'com.apple.FSEvents', `com.microsoft.mxc.run.${marker.slice(-36)}`]) refusedBy({ marker: bad });
});

test('an unknown network setting is refused', () => {
  for (const network of [undefined, '', true, 'ON', 'allow']) refusedBy({ network });
});
