// Everything outside this computer, played by servers of the journey: the public name server, two relays with their ssh command,
// and Tailscale. The shapes follow adapters/evidence and the adapters; the names and addresses are invented.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

export const RELAY = '104.16.1.1', NODE = 'ada-laptop.invented-net.ts.net';
const body = async stream => { let text = ''; for await (const chunk of stream) text += chunk; return text; };

export class Outside {
  constructor(run) {
    Object.assign(this, { run, world: path.join(run.home, 'world'), questions: [], visits: [], own: {} });
    fs.mkdirSync(this.world, { mode: 0o700 });
    this.cert = path.join(this.world, 'cert.pem');
    const key = path.join(this.world, 'key.pem');
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=stand-in',
      '-addext', `subjectAltName=IP:1.1.1.1,DNS:*.tunnl.gg,DNS:*.lhr.life,DNS:${NODE},DNS:photos.example,DNS:localhost,IP:127.0.0.1,IP:::1,IP:192.168.7.20,IP:0.0.0.0,IP:::,IP:::ffff:127.0.0.1,IP:::127.0.0.1,IP:64:ff9b::127.0.0.1,IP:fd00::20,IP:fe80::20`, '-keyout', key, '-out', this.cert], { encoding: 'utf8' });
    if (made.status !== 0) throw new Error(`openssl: ${made.stderr}`);
    this.tls = { key: fs.readFileSync(key), cert: fs.readFileSync(this.cert) };
    fs.writeFileSync(path.join(this.world, 'world.mjs'), fs.readFileSync(new URL('./world.mjs', import.meta.url)));
    Object.assign(run.env, { NODE_OPTIONS: `--import=file://${this.world}/world.mjs`, NODE_EXTRA_CA_CERTS: this.cert, VERIFY_WORLD: this.world });
    this.addresses = {};
  }
  answer(address, port) { this.addresses[address] = port; fs.writeFileSync(path.join(this.world, 'addresses.json'), JSON.stringify(this.addresses)); }
  // The person's own web address: their proxy sends its visitors to the port that `target` names at that moment.
  async ownAddress(name, target) {
    this.own[name] = target;
    this.answer(`${name}:443`, this.addresses[`${RELAY}:443`]);
  }
  // A visit from another of the person's devices on their Tailscale network.
  visitFromDevice(url) { return this.visit(url, {}, this.addresses[`${NODE}:${new URL(url).port || 443}`]); }
  connections() { try { return fs.readFileSync(path.join(this.world, 'connections.txt'), 'utf8').split('\n').filter(Boolean); } catch { return []; } }

  async start() {
    const { run } = this;
    // The public name server knows a relay name only while its connection is open.
    this.answer('1.1.1.1:443', await run.listen(https.createServer(this.tls, (request, response) => {
      const ask = new URL(request.url, 'https://1.1.1.1').searchParams, name = ask.get('name'), type = Number(ask.get('type'));
      this.questions.push(name);
      // The name server has a bad day: `nameTrouble` says what it does with this question.
      if (this.nameTrouble?.(response, { name, type, n: this.questions.length })) return;
      const known = this.tunnel(name) || this.own[name] || (name === NODE && [443, 8443, 10000].some(port => this.publicOnTailscale?.(port)));
      response.setHeader('content-type', 'application/dns-json');
      response.end(JSON.stringify({ Status: known ? 0 : 3, TC: false, Question: [{ name, type }], Answer: known && type === 1 ? [{ name, type, TTL: 60, data: RELAY }] : undefined }));
    })));
    this.answer(`${RELAY}:443`, await run.listen(https.createServer(this.tls, (request, response) => {
      const name = request.headers.host.split(':')[0], tunnel = this.tunnel(name);
      this.visits.push(`${name}${request.url.split('?')[0]}`);
      const target = tunnel ? tunnel.port : this.own[name] ? this.own[name]() : name === NODE ? this.publicOnTailscale?.(request.headers.host.split(':')[1]) : null;
      if (fs.existsSync(path.join(this.world, 'offline'))) return response.writeHead(504).end('no answer from the computer');
      if (!target) return response.writeHead(502).end('no such tunnel');
      this.forward(target, request, response);
    })));
    // The relay's side of the ssh command. It keeps the connection open and says the address, as the relays do.
    const bin = path.join(run.home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ssh'), `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), dir = ${JSON.stringify(path.join(this.world, 'tunnels'))};
if (args.includes('-V')) { console.error('OpenSSH_9.6p1, stand-in'); process.exit(0); }
const forward = args[args.indexOf('-R') + 1], port = Number(forward.split(':').pop()), to = args.find(a => a.includes('@'));
fs.appendFileSync(dir + '/calls.txt', args.join(' ') + '\\n');
let n = 0;
for (;; n++) try { fs.writeFileSync(dir + '/' + n + '.json', '{}', { flag: 'wx' }); break; } catch {}
const open = name => { fs.writeFileSync(dir + '/' + n + '.json', JSON.stringify({ n, to, name, port, pid: process.pid, open: true }));
  console.log(to.includes('tunnl.gg') ? JSON.stringify({ event: 'tunnel', url: 'https://' + name, upgrade: 'https://tunnl.gg/pricing' }) : name + ' tunneled with tls termination, https://' + name); };
open(['calm-river', 'tall-cedar', 'blue-stone'][n % 3] + n + (to.includes('tunnl.gg') ? '.tunnl.gg' : '.lhr.life'));
const end = () => { fs.writeFileSync(dir + '/' + n + '.json', JSON.stringify({ port, open: false })); process.exit(0); };
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, end);
// The relay may give the connection a new address, or end it.
setInterval(() => { try { const told = fs.readFileSync(dir + '/' + n + '.tell', 'utf8'); fs.unlinkSync(dir + '/' + n + '.tell'); told === 'end' ? end() : open(told); } catch {} }, 100);
`, { mode: 0o755 });
    fs.mkdirSync(path.join(this.world, 'tunnels'));
    // This computer has every usual program, but Tailscale only where a journey installs it.
    for (const name of fs.readdirSync('/usr/bin')) if (!/^(ssh|tailscaled?)$/.test(name)) fs.symlinkSync(`/usr/bin/${name}`, path.join(bin, name));
    run.env.PATH = bin;
    return this;
  }
  forward(port, request, response) {
    const onward = http.request({ host: '127.0.0.1', port, path: request.url, method: request.method, headers: request.headers }, reply => { response.writeHead(reply.statusCode, reply.headers); reply.pipe(response); });
    onward.on('error', () => (response.headersSent ? response.destroy() : response.writeHead(502).end()));
    request.pipe(onward);
  }
  // The computer leaves its network, or is back in it. As in real life, an open connection to a relay only falls silent.
  network(there) {
    if (there) return fs.rmSync(path.join(this.world, 'offline'));
    fs.writeFileSync(path.join(this.world, 'offline'), '');
  }
  tunnels() {
    const dir = path.join(this.world, 'tunnels');
    return fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8') || '{}')).filter(one => one.open);
  }
  tunnel(name) { return this.tunnels().find(one => one.name === name); }
  tell(n, words) { fs.writeFileSync(path.join(this.world, `tunnels/${n}.tell`), words); }
  sshCalls() { try { return fs.readFileSync(path.join(this.world, 'tunnels/calls.txt'), 'utf8').split('\n').filter(Boolean); } catch { return []; } }

  // A visitor somewhere on the internet: asks the public relay, not this computer.
  visit(url, options = {}, port = this.addresses[`${RELAY}:443`]) {
    const where = new URL(url);
    return new Promise(resolve => {
      const request = https.request({ host: '127.0.0.1', port, servername: where.hostname, ca: this.tls.cert, agent: false, timeout: 5000,
        method: options.method ?? 'GET', path: where.pathname + where.search, headers: { host: where.host, connection: 'close' } },
        async reply => resolve(`${reply.statusCode} ${await body(reply)}`));
      request.on('timeout', () => request.destroy()).on('error', error => resolve(error.code)).end(options.body);
    });
  }

  // Tailscale's own program on this computer, with one signed-in account and the rules another program already made.
  async tailscale({ socket = '/run/tailscale/tailscaled.sock', config = {}, funnel = true } = {}) {
    this.rules = config; this.n = 0; this.funnelAllowed = funnel;
    const etag = () => createHash('sha256').update(JSON.stringify(this.rules)).digest('hex'), own = this.running = { state: 'Running' };
    fs.mkdirSync(path.dirname(socket), { recursive: true });
    const server = http.createServer(async (request, response) => {
      const text = await body(request), where = request.url.split('?')[0];
      if (where === '/localapi/v0/status') return response.end(JSON.stringify({ Version: '1.104.6', BackendState: own.state, CurrentTailnet: { Name: 'ada@invented.example', MagicDNSSuffix: NODE.split('.').slice(1).join('.'), MagicDNSEnabled: true }, User: { 7: { ID: 7, LoginName: 'ada@invented.example' } }, Self: { ID: 'n1', UserID: 7, DNSName: `${NODE}.`, Online: true,
        CapMap: this.funnelAllowed ? { 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000': null, funnel: null, https: null } : { https: null } }, CertDomains: [NODE] }));
      if (where === '/localapi/v0/serve-config' && request.method === 'GET') return response.setHeader('etag', etag()).end(JSON.stringify(this.rules));
      if (where === '/localapi/v0/serve-config') {
        if (request.headers['if-match'] !== etag()) return response.writeHead(412).end('etag mismatch');
        this.rules = JSON.parse(text);
        return response.end();
      }
      // `tailscale funnel` without --bg: the rule belongs to that command and goes when the command or Tailscale ends.
      if (where === '/stand-in/funnel') {
        const { port, target } = JSON.parse(text), session = `s${++this.n}`, name = `${NODE}:${port}`;
        this.rules = { ...this.rules, Foreground: { ...this.rules.Foreground, [session]: { TCP: { [port]: { HTTPS: true } }, Web: { [name]: { Handlers: { '/': { Proxy: target } } } }, AllowFunnel: { [name]: true } } } };
        response.on('close', () => { const { [session]: gone, ...left } = this.rules.Foreground; this.rules = { ...this.rules, Foreground: left }; });
        return response.write(`Available on the internet:\n\nhttps://${NODE}${port === '443' ? '' : `:${port}`}/\n|-- proxy ${target}\n\nPress Ctrl+C to exit.\n`);
      }
      if (where === '/localapi/v0/query-feature') return response.end(JSON.stringify({ Complete: true }));
      response.writeHead(404).end();
    });
    const listen = () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
    await listen();
    // The person quits Tailscale, or starts it again.
    this.tailscaleRuns = there => (there ? listen() : new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    // The command that comes with it. Gozar only reads the status with it; anything else is noted and refused.
    fs.writeFileSync(path.join(this.run.home, 'bin/tailscale'), `#!${process.execPath}
const args = process.argv.slice(2).filter(word => !word.startsWith('--socket='));
if (args[0] === 'version') { console.log('1.104.6'); process.exit(0); }
const rules = args.slice(0, 2).join(' ') === 'serve status', socketPath = ${JSON.stringify(socket)}, headers = { host: 'local-tailscaled.sock' };
const funnel = /^funnel --yes --https=(\\d+) --set-path=\\/ (http:\\S+)$/.exec(args.join(' '));
if (funnel) require('http').request({ method: 'POST', socketPath, path: '/stand-in/funnel', headers }, reply => reply.pipe(process.stdout)).on('error', () => process.exit(1)).on('close', () => process.exit(0)).end(JSON.stringify({ port: funnel[1], target: funnel[2] }));
else {
if (args[0] !== 'status' && !rules) { require('fs').appendFileSync(${JSON.stringify(path.join(this.world, 'tailscale-calls.txt'))}, args.join(' ') + '\\n'); process.exit(97); }
require('http').get({ socketPath, path: rules ? '/localapi/v0/serve-config' : '/localapi/v0/status', headers }, reply => reply.pipe(process.stdout)).on('error', () => { console.error('failed to connect to local tailscaled'); process.exit(1); });
}
`, { mode: 0o755 });
    const all = () => [this.rules, ...Object.values(this.rules.Foreground ?? {})];
    const at = port => { const proxy = all().map(one => one.Web?.[`${NODE}:${port}`]?.Handlers?.['/']?.Proxy).find(Boolean); return proxy ? Number(new URL(proxy).port) : null; };
    this.publicOnTailscale = (port = 443) => (all().some(one => one.AllowFunnel?.[`${NODE}:${port}`]) ? at(port) : null);
    for (const port of [443, 8443, 10000]) this.answer(`${NODE}:${port}`, await this.run.listen(https.createServer(this.tls, (request, response) => (at(port) ? this.forward(at(port), request, response) : response.writeHead(502).end()))));
    this.node = NODE;
  }
}
