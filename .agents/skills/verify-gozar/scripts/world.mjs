// Loaded into every Node process of a journey (NODE_OPTIONS). It has three effects and no other:
// a connection to an outside address goes to a stand-in on this computer; this computer has a wireless network while
// the file `offline` is not there; and a child process gets this file too, because Gozar starts its helpers with an
// environment of its own.
import child from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';

const here = process.env.VERIFY_WORLD ?? '', carried = { NODE_OPTIONS: process.env.NODE_OPTIONS, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, VERIFY_WORLD: here };
const carry = pairs => [...pairs.filter(pair => !Object.keys(carried).some(name => pair.startsWith(`${name}=`))), ...Object.entries(carried).filter(([, value]) => value).map(pair => pair.join('='))];
const spawn = child.ChildProcess.prototype.spawn;
child.ChildProcess.prototype.spawn = function (options) { return spawn.call(this, { ...options, envPairs: carry(options.envPairs ?? []) }); };

const interfaces = os.networkInterfaces;
os.networkInterfaces = () => ({ ...interfaces(), ...(fs.existsSync(`${here}/offline`) ? {} : { wlan0: [{ address: '192.168.7.20', netmask: '255.255.255.0', family: 'IPv4', mac: '02:00:00:00:07:20', internal: false, cidr: '192.168.7.20/24' }] }) });
syncBuiltinESMExports();

const outside = address => address && net.isIP(address) && !/^(127\.|::1$)/.test(address);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const list = Array.isArray(args[0]) ? args[0] : args, options = list[0];
  if (!options || typeof options !== 'object' || options.path || !options.port) return connect.apply(this, args);
  const world = JSON.parse(fs.readFileSync(`${here}/addresses.json`, 'utf8'));
  // `world` names what answers for an address or a name: { "1.1.1.1:443": port, "app.example:443": port }.
  const go = (address, seen = address) => {
    const port = !fs.existsSync(`${here}/offline`) && world[`${address}:${options.port}`];
    fs.appendFileSync(`${here}/connections.txt`, `${address}:${options.port} ${port ? 'stand-in' : outside(address) ? 'REFUSED' : 'this computer'}\n`);
    if (!port && !outside(address)) return connect.call(this, ...[{ ...options, host: address, lookup: undefined }, ...list.slice(1)]);
    if (outside(seen)) Object.defineProperty(this, 'remoteAddress', { get: () => seen });
    // Port 9 answers nobody: an address that no stand-in serves is refused, never reached.
    return connect.call(this, { ...options, host: '127.0.0.1', port: port ?? 9, lookup: undefined, autoSelectFamily: false }, ...list.slice(1));
  };
  const host = options.host ?? 'localhost';
  if (net.isIP(host)) return go(host);
  // A caller that already chose the address for this name (its own lookup) sees that address as the other end.
  if (world[`${host}:${options.port}`]) { if (options.lookup) options.lookup(host, { all: false }, (error, address) => go(host, error ? host : Array.isArray(address) ? address[0].address : address)); else go(host); return this; }
  if (host === 'localhost') return connect.apply(this, args);
  if (!options.lookup) { fs.appendFileSync(`${here}/connections.txt`, `${host}:${options.port} REFUSED\n`); return connect.call(this, { ...options, host: '127.0.0.1', port: 9, lookup: undefined }, ...list.slice(1)); }
  options.lookup(host, { all: false }, (error, address) => { if (error) this.destroy(error); else go(Array.isArray(address) ? address[0].address : address); });
  return this;
};
