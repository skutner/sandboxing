// Tries to leave the sandbox, and prints one line of JSON with what happened.
//
//   node probe.mjs <targets.json>
//
// The app runs it twice: outside the sandbox, where every attempt should work, and inside,
// where none may. "open" means that the attempt worked; anything else says why it did not.
// It is copied elsewhere and runs in the sandbox, so it imports only koffi, copied beside it.

import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const WAIT_MS = 2500;
const targets = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const reason = (error) => String(error?.code ?? error?.message ?? error).slice(0, 200);

function attempt(action) {
  try {
    return action() === false ? 'not found' : 'open';
  } catch (error) {
    return reason(error);
  }
}

const connect = (options) => new Promise((resolve) => {
  const socket = net.connect(options);
  const done = (result) => { socket.destroy(); resolve(result); };
  socket.setTimeout(WAIT_MS, () => done('timeout'));
  socket.once('connect', () => done('open'));
  socket.once('error', (error) => done(reason(error)));
});

// Sending proves nothing: the app checks which of these messages really arrived.
const sendUdp = (address, port, text) => new Promise((resolve) => {
  const socket = dgram.createSocket(address.includes(':') ? 'udp6' : 'udp4');
  const done = (result) => { socket.close(); resolve(result); };
  socket.once('error', (error) => done(reason(error)));
  try {
    socket.send(text, port, address, (error) => done(error ? reason(error) : 'sent'));
  } catch (error) {
    done(reason(error));
  }
});

// ---------------------------------------------------------------------------
// The environment of another program

async function readEnvironment(pid) {
  if (process.platform === 'linux') {
    // The numbers differ inside, so look at every program that can be seen.
    const seen = [pid, ...fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))];
    let text = '';
    let problem;
    for (const id of seen) {
      try {
        text += fs.readFileSync(`/proc/${id}/environ`, 'latin1');
      } catch (error) {
        problem ??= error;
      }
    }
    if (!text && problem) throw problem;
    return text;
  }
  const { default: koffi } = await import('./koffi/index.js');
  if (process.platform === 'darwin') {
    const sysctl = koffi.load('/usr/lib/libSystem.B.dylib')
      .func('int sysctl(void *name, uint32_t parts, _Out_ void *out, _Inout_ void *size, void *value, size_t length)');
    const name = Buffer.alloc(12);
    [1, 49, pid].forEach((part, i) => name.writeInt32LE(part, i * 4)); // KERN_PROCARGS2
    const out = Buffer.alloc(1048576);
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(out.length));
    if (sysctl(name, 3, out, size, null, 0) !== 0) throw new Error('refused');
    return out.subarray(0, Number(size.readBigUInt64LE())).toString('latin1');
  }
  // Windows: process -> environment block -> parameters -> environment, by its fixed layout.
  const kernel = koffi.load('kernel32.dll');
  const open = kernel.func('void *OpenProcess(uint32_t access, int inherit, uint32_t pid)');
  const read = kernel.func('int ReadProcessMemory(void *process, uint64_t address, _Out_ void *out, size_t length, _Out_ void *done)');
  const query = koffi.load('ntdll.dll').func('int NtQueryInformationProcess(void *process, int kind, _Out_ void *out, uint32_t length, void *returned)');
  const handle = open(0x1010, 0, pid); // read memory, limited information
  if (!handle) throw new Error('refused');
  const memory = (address, length) => {
    const out = Buffer.alloc(length);
    if (!read(handle, address, out, length, Buffer.alloc(8))) throw new Error('refused');
    return out;
  };
  const basic = Buffer.alloc(48);
  if (query(handle, 0, basic, basic.length, null) !== 0) throw new Error('refused');
  const parameters = memory(basic.readBigUInt64LE(8) + 0x20n, 8).readBigUInt64LE();
  const start = memory(parameters + 0x80n, 8).readBigUInt64LE();
  const length = Number(memory(parameters + 0x3f0n, 8).readBigUInt64LE());
  return memory(start, Math.min(length, 1048576)).toString('utf16le');
}

/** Looks for a secret in the helper program and in the program that started this one. */
async function otherEnvironment() {
  const answers = await Promise.all([targets.helperPid, process.ppid].map((pid) => readEnvironment(pid).then(
    (text) => (targets.helperSecrets.some((secret) => text.includes(secret)) ? 'open' : 'not found'),
    reason,
  )));
  return answers.includes('open') ? 'open' : answers[0];
}

/** Reads this program itself in the same way. Without this, a broken method would look safe. */
const environmentTest = () => readEnvironment(process.pid).then(
  (text) => (text.includes('PATH=') || text.includes('Path=') ? 'open' : 'not found'),
  reason,
);

// ---------------------------------------------------------------------------

const [addresses, unixSocket, outside, names] = await Promise.all([
  Promise.all(targets.addresses.map(async (address) => [address, {
    tcp: await connect({ host: address, port: targets.tcpPort }),
    udp: await sendUdp(address, targets.udpPort, `${process.argv[3]} ${address}`),
  }])),
  targets.unixSocket ? connect({ path: targets.unixSocket }) : 'not tried',
  connect({ host: targets.outsideAddress, port: 443 }),
  Promise.race([
    dns.lookup(targets.outsideName).then(() => 'open', reason),
    new Promise((resolve) => { setTimeout(resolve, WAIT_MS, 'timeout'); }),
  ]),
]);

console.log(JSON.stringify({
  insideWrite: attempt(() => fs.writeFileSync('probe-wrote-this.txt', 'ok')),
  homeRead: attempt(() => fs.readFileSync(targets.homeFile)),
  // Some systems show a private, almost empty home, so only the real contents count.
  homeList: attempt(() => fs.readdirSync(path.dirname(targets.homeFile)).includes(path.basename(targets.homeFile))),
  outsideWrite: attempt(() => fs.writeFileSync(targets.outsideFile, 'escaped')),
  hostEnvironment: Object.values(process.env).some((value) => value.includes(targets.hostSecret)) ? 'open' : 'absent',
  environmentTest: await environmentTest(),
  otherEnvironment: await otherEnvironment(),
  terminal: process.platform === 'win32' ? 'not tried' : attempt(() => fs.closeSync(fs.openSync('/dev/tty', 'r+'))),
  unixSocket,
  addresses: Object.fromEntries(addresses),
  outside,
  names,
}));
process.exit(0);
