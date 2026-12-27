import {test} from 'node:test';
import assert from 'node:assert/strict';
import {tailscalePlatformHelp} from '../../adapters/providers/tailscale-private/setup.mjs';
test('only Linux with systemd has a systemctl command, and operator uses a known nonroot user', () => {
  const linux=tailscalePlatformHelp('linux',{systemd:true,username:"a'b"});
  assert.deepEqual(linux.daemon.command,['sudo','systemctl','start','tailscaled']);
  assert.deepEqual(linux.operator.command,['sudo','tailscale','set',"--operator=a'b"]);
  assert.match(linux.operator.text,/--operator=a'\\''b/);
  for(const p of ['darwin','win32']){
    const help=tailscalePlatformHelp(p,{systemd:true,username:"someone"});
    assert.equal(help.daemon.command,undefined);
    assert.equal(help.operator.command,undefined);
    assert.doesNotMatch(help.daemon.text,/systemctl/);
    assert.doesNotMatch(help.operator.text,/<local-user>/);
  }
  assert.equal(tailscalePlatformHelp('linux',{systemd:false,username:'root'}).operator.command,undefined);
  assert.equal(tailscalePlatformHelp('linux',{systemd:false,username:null}).daemon.command,undefined);
});

test('macOS tells the person to open the Tailscale app', () => {
  const help = tailscalePlatformHelp('darwin');
  assert.match(help.daemon.text, /Open the Tailscale app and connect it/);
  assert.match(help.operator.text, /Open the Tailscale app as the same user/);
  assert.doesNotMatch(help.daemon.text, /administrator/);
});
