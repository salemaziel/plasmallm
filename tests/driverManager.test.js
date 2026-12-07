// driverManager.js: StartSessionEx handshake, legacy fallback, owner-aware
// session checks, and cleanup. The Plasma D-Bus binding is replaced by a mock
// bus; the reply shapes match what the real binding returned when probed
// against a throwaway service (strings wrapped as {value}, booleans bare,
// errors as reply.error.{name,message}).
let pass = 0, fail = 0;
const eq = (l, g, w) => JSON.stringify(g) === JSON.stringify(w)
  ? (pass++, console.log('  ok   ' + l))
  : (fail++, console.log(`  FAIL ${l}\n         got  ${JSON.stringify(g)}\n         want ${JSON.stringify(w)}`));

function fresh() {
  delete require.cache[require.resolve('./qmlmodule')];
  return require('./qmlmodule').load('driverManager.js');
}
const w = s => ({ value: s });
const ok = (...values) => ({ isError: false, values });
const dbusErr = (name, message) => ({ isError: true, error: { isValid: true, name, message } });
const UNKNOWN = dbusErr('org.freedesktop.DBus.Error.UnknownMethod', 'Unknown method: x is not a valid method of interface y');

// handlers: member -> function(opts) returning { ok: reply } | { err: reply } | { hold: true }
function mkBus(handlers) {
  const bus = { calls: [], held: {}, handlers };
  bus.asyncCall = (opts, onOk, onErr) => {
    bus.calls.push({ member: opts.member, args: opts.arguments });
    const h = bus.handlers[opts.member];
    const r = h ? h(opts) : { err: UNKNOWN };
    if (r.hold) { bus.held[opts.member] = { onOk, onErr }; return; }
    if (r.err) onErr(r.err); else onOk(r.ok);
  };
  bus.members = () => bus.calls.map(c => c.member);
  return bus;
}
const ex = (accepted, token, reason, detail) => ok(accepted, w(token), w(reason), w(JSON.stringify(detail || {})));
const info = (active, name, pid, started, tid) => ok(active, w(name), pid, started, w(tid));

function start(D, token, opts) {
  let out = null;
  D.startSession(token, function (err, tok, auth) { out = { err, tok, auth }; }, opts);
  return out;
}

console.log('\nStartSessionEx');
{
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ ok: ex(true, 'tok1', 'granted', { token_id: 'id1' }) }),
    IsSessionActive: () => ({ ok: ok(true) }),
  });
  D.init(bus);
  const r = start(D, 'client');
  eq('granted: no error, token, authorized', [r.err, r.tok, r.auth], [null, 'tok1', true]);
  eq('sends (client_token, force=false) as booleans', bus.calls[0].args, ['client', false]);
  start(D, 'client', { force: true });
  eq('force option is passed through', bus.calls.filter(c => c.member === 'StartSessionEx')[1].args, ['client', true]);
}
{
  const D = fresh();
  const bus = mkBus({ StartSessionEx: () => ({ ok: ex(false, '', 'busy', { owner_name: 'plasmallm-cli', owner_pid: 4242, started: 1, pending: false }) }) });
  D.init(bus);
  const r = start(D, 'c');
  eq('busy: reason and detail', [r.err.reason, r.err.detail.owner_pid], ['busy', 4242]);
  eq('busy message names owner and pid', /plasmallm-cli/.test(r.err.error) && /4242/.test(r.err.error), true);
  eq('no IsSessionActive after a refusal', bus.members(), ['StartSessionEx']);
}
{
  const D = fresh();
  D.init(mkBus({ StartSessionEx: () => ({ ok: ex(false, '', 'rate_limited', { retry_after_s: 4 }) }) }));
  const r = start(D, 'c');
  eq('rate_limited carries retry_after_s', [r.err.reason, r.err.detail.retry_after_s], ['rate_limited', 4]);
}
['denied', 'timeout', 'portal_failed', 'superseded', 'stopped'].forEach(reason => {
  const D = fresh();
  D.init(mkBus({ StartSessionEx: () => ({ ok: ex(false, '', reason) }) }));
  const r = start(D, 'c');
  eq('reason ' + reason + ' is reported', [r.err.reason, typeof r.err.error], [reason, 'string']);
});
{
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ ok: [true, 'tokA', 'granted', '{"token_id":"idA"}'] }),
    IsSessionActive: () => ({ ok: [true] }),
  });
  D.init(bus);
  const r = start(D, 'c');
  eq('plain-array reply shape', [r.err, r.tok], [null, 'tokA']);
}
{
  const D = fresh();
  const bus = {
    calls: [],
    asyncCall(opts, onOk) {
      this.calls.push(opts.member);
      if (opts.member === 'StartSessionEx') onOk(true, 'tokP', 'granted', '{}');
      else onOk(true);
    },
  };
  D.init(bus);
  const r = start(D, 'c');
  eq('positional-argument reply shape', [r.err, r.tok], [null, 'tokP']);
}
{
  const D = fresh();
  D.init(mkBus({ StartSessionEx: () => ({ ok: ok(true, w('t')) }) }));
  const r = start(D, 'c');
  eq('short reply is an error', typeof r.err.error, 'string');
}

console.log('\nlegacy fallback');
{
  const D = fresh();
  const bus = mkBus({
    StartSession: () => ({ ok: ok(true, w('legacyTok')) }),
    IsSessionActive: () => ({ ok: ok(true) }),
  });
  D.init(bus);
  const r = start(D, 'c');
  eq('UnknownMethod error name -> StartSession', [r.err, r.tok, r.auth], [null, 'legacyTok', true]);
  eq('call order', bus.members(), ['StartSessionEx', 'StartSession', 'IsSessionActive']);
  eq('legacy call sends only the client token', bus.calls[1].args, ['c']);
}
{
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ err: { isError: true, error: { name: '', message: 'Unknown method: StartSessionEx' } } }),
    StartSession: () => ({ ok: ok(true, w('t2')) }),
    IsSessionActive: () => ({ ok: ok(true) }),
  });
  D.init(bus);
  eq('UnknownMethod matched by message text alone', start(D, 'c').tok, 't2');
}
{
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ ok: dbusErr('org.freedesktop.DBus.Error.UnknownMethod', 'nope') }),
    StartSession: () => ({ ok: ok(true, w('t3')) }),
    IsSessionActive: () => ({ ok: ok(true) }),
  });
  D.init(bus);
  eq('UnknownMethod delivered as an error reply on the success callback', start(D, 'c').tok, 't3');
}
{
  const D = fresh();
  const bus = mkBus({ StartSessionEx: () => ({ err: dbusErr('org.freedesktop.DBus.Error.AccessDenied', 'Rejected send message') }) });
  D.init(bus);
  const r = start(D, 'c');
  eq('other D-Bus errors do not fall back or retry', [/Rejected send message/.test(r.err.error), bus.members()], [true, ['StartSessionEx']]);
}

console.log('\nNoReply (binding ignores timeout; 25 s default)');
const NOREPLY = dbusErr('org.freedesktop.DBus.Error.NoReply', 'Did not receive a reply. Possible causes include: ...');
{
  const D = fresh();
  let n = 0;
  const bus = mkBus({
    StartSessionEx: () => (++n < 3 ? { err: NOREPLY } : { ok: ex(true, 'late', 'granted', { token_id: 'idL' }) }),
    IsSessionActive: () => ({ ok: ok(true) }),
  });
  D.init(bus);
  const r = start(D, 'c');
  eq('StartSessionEx re-sent after NoReply until it replies', [r.err, r.tok, n], [null, 'late', 3]);
}
{
  const D = fresh();
  const bus = mkBus({ StartSessionEx: () => ({ ok: NOREPLY }) });
  D.init(bus);
  const r = start(D, 'c');
  eq('gives up after 3 retries (4 calls) with the NoReply error',
    [/Did not receive a reply/.test(r.err.error), bus.members().length], [true, 4]);
}
{
  const D = fresh();
  let n = 0;
  const bus = mkBus({
    StartSession: () => (++n < 2 ? { err: NOREPLY } : { ok: ok(true, w('legacyLate')) }),
    IsSessionActive: () => ({ ok: ok(false) }),
  });
  D.init(bus);
  const r = start(D, 'c');
  eq('legacy StartSession re-sent after NoReply; pending token comes back',
    [r.err, r.tok, r.auth, n], [null, 'legacyLate', false, 2]);
}

console.log('\nGetSessionInfo');
{
  const D = fresh();
  D.init(mkBus({ GetSessionInfo: () => ({ ok: info(true, 'cli', 77, 1700000000, 'idX') }) }));
  let got;
  D.getSessionInfo(i => { got = i; });
  eq('unpacked', got, { active: true, ownerName: 'cli', ownerPid: 77, started: 1700000000, tokenId: 'idX' });
  D.init(mkBus({}));
  D.getSessionInfo(i => { got = i; });
  eq('old daemon -> null', got, null);
}

console.log('\nowner-aware checkDriverSession');
function granted(infoHandler) {
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ ok: ex(true, 'tok', 'granted', { token_id: 'mine' }) }),
    IsSessionActive: () => ({ ok: ok(true) }),
    GetSessionInfo: infoHandler,
    ExecuteCommand: () => ({ ok: ok(w(JSON.stringify({ status: 'success', operating_context_uuid: 'w1', windows_summary: [{ id: 'w1' }], operating_context_generation: 3 }))) }),
  });
  D.init(bus);
  start(D, 'c');
  return { D, bus };
}
{
  const { D } = granted(() => ({ ok: info(true, 'plasmallm', 1, 1, 'mine') }));
  let res;
  D.checkDriverSession((alive, i) => { res = [alive, i && i.tokenId]; });
  eq('own session -> alive', res, [true, 'mine']);
}
{
  const { D, bus } = granted(() => ({ ok: info(true, 'plasmallm-cli', 99, 2, 'theirs') }));
  D.executeCommand('get_desktop_state', {}, () => {});
  eq('context cached before takeover', D.getActiveContext(), 'w1');
  let res;
  D.checkDriverSession((alive, i) => { res = [alive, i.ownerName, i.ownerPid]; });
  eq("another owner's session -> not alive, info passed", res, [false, 'plasmallm-cli', 99]);
  eq('takeover clears the context cache', [D.getActiveContext(), D.getOpenWindows()], ['', []]);
  let err;
  D.executeCommand('click', {}, e => { err = e; });
  eq('token dropped: commands refused locally', typeof err, 'string');
  eq('no ExecuteCommand sent after takeover', bus.members().filter(m => m === 'ExecuteCommand').length, 1);
}
{
  const { D } = granted(() => ({ ok: info(false, '', 0, 0, '') }));
  let res;
  D.checkDriverSession(alive => { res = alive; });
  eq('no active session -> not alive', res, false);
}
{
  const { D, bus } = granted(() => ({ err: UNKNOWN }));
  let res;
  D.checkDriverSession(alive => { res = alive; });
  eq('daemon without GetSessionInfo -> IsSessionActive', res, true);
  eq('fallback used IsSessionActive', bus.members().slice(-2), ['GetSessionInfo', 'IsSessionActive']);
}
{
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ err: UNKNOWN }),
    StartSession: () => ({ ok: ok(true, w('lt')) }),
    IsSessionActive: () => ({ ok: ok(true) }),
    GetSessionInfo: () => ({ ok: info(true, 'x', 1, 1, 'whatever') }),
  });
  D.init(bus);
  start(D, 'c');
  let res;
  D.checkDriverSession(alive => { res = alive; });
  eq('legacy session (no token id) uses IsSessionActive only', [res, bus.members().indexOf('GetSessionInfo')], [true, -1]);
}
{
  const { D } = granted(() => ({ ok: info(false, '', 0, 0, '') }));
  let res;
  D.checkDriverSession(alive => { res = alive; }, true);
  let err = 'unset';
  D.executeCommand('click', {}, e => { err = e; });
  eq('keepTokenIfInactive keeps the token', [res, err], [false, null]);
}

console.log('\nstopSession ownership and handshake counter');
{
  const D = fresh();
  const bus = mkBus({});
  D.init(bus);
  let e = 'unset';
  D.stopSession(x => { e = x; });
  eq('nothing owned -> no StopSession sent', [bus.calls.length, e], [0, null]);
}
{
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ hold: true }),
    StopSession: () => ({ ok: ok() }),
  });
  D.init(bus);
  D.startSession('c', () => {});
  D.stopSession();
  eq('handshake in flight -> StopSession sent', bus.members(), ['StartSessionEx', 'StopSession']);
}
{
  // Two overlapping handshakes: finishing the first must not make the second look done.
  const D = fresh();
  let n = 0;
  const bus = mkBus({
    StartSessionEx: () => (++n === 1 ? { ok: ex(false, '', 'rate_limited', { retry_after_s: 1 }) } : { hold: true }),
    StopSession: () => ({ ok: ok() }),
  });
  D.init(bus);
  D.startSession('c', () => {});
  D.startSession('c', () => {});
  D.stopSession();
  eq('counter stays above zero while the second handshake is open', bus.members().filter(m => m === 'StopSession').length, 1);
  // Release the held one with a refusal, then there is nothing left to stop.
  bus.held.StartSessionEx.onOk(ex(false, '', 'denied'));
  const before = bus.calls.length;
  D.stopSession();
  eq('both finished -> StopSession no longer sent', bus.calls.length, before);
}
{
  const { D, bus } = granted(() => ({ ok: info(true, 'p', 1, 1, 'mine') }));
  bus.handlers.StopSession = () => ({ ok: ok() });
  D.executeCommand('get_desktop_state', {}, () => {});
  let e = 'unset';
  D.stopSession(x => { e = x; });
  eq('owned session: StopSession sent', bus.members().filter(m => m === 'StopSession').length, 1);
  eq('stop clears context, windows and token', [e, D.getActiveContext(), D.getOpenWindows()], [null, '', []]);
  let err;
  D.executeCommand('click', {}, x => { err = x; });
  eq('commands refused after stop', typeof err, 'string');
}

console.log('\nreview regressions');
{
  const { D, bus } = granted(() => ({ err: dbusErr('org.freedesktop.DBus.Error.NoReply', 'timeout') }));
  let result;
  D.checkDriverSession(x => { result = x; });
  eq('transient owner check returns unknown', result, null);
  eq('transient owner check does not fall back to an owner-blind check', bus.members().slice(-1), ['GetSessionInfo']);
  bus.handlers.StopSession = () => ({ ok: ok() });
  D.stopSession();
  eq('session remains stoppable after check failure', bus.members().slice(-1), ['StopSession']);
}
{
  const { D, bus } = granted(() => ({ err: UNKNOWN }));
  bus.handlers.IsSessionActive = () => ({ err: dbusErr('org.freedesktop.DBus.Error.NoReply', 'timeout') });
  let result;
  D.checkDriverSession(x => { result = x; });
  eq('legacy check failure returns unknown', result, null);
  bus.handlers.StopSession = () => ({ ok: ok() });
  D.stopSession();
  eq('legacy check failure keeps session stoppable', bus.members().slice(-1), ['StopSession']);
}
{
  const D = fresh();
  const bus = mkBus({
    StartSessionEx: () => ({ ok: ex(true, 'tok', 'granted', { token_id: 'mine' }) }),
    IsSessionActive: () => ({ err: dbusErr('org.freedesktop.DBus.Error.NoReply', 'timeout') }),
    StopSession: () => ({ ok: ok() }),
  });
  D.init(bus);
  const result = start(D, 'c');
  eq('failed grant confirmation releases session', bus.members(), ['StartSessionEx', 'IsSessionActive', 'StopSession']);
  eq('confirmation error reported', /IsSessionActive failed/.test(result.err.error), true);
}
{
  const D = fresh();
  const bus = { asyncCall(opts, onOk) {
    if (opts.member === 'StartSessionEx') onOk(w(true), w('tok'), w('granted'), w('{}'));
    else onOk(true);
  } };
  D.init(bus);
  eq('wrapped positional reply shape', start(D, 'c').tok, 'tok');
  eq('retry text rounds up', D.reasonMessage('rate_limited', { retry_after_s: 4.1 }), 'Session requests are rate limited; try again in 5 s.');
  eq('takeover wording', D.reasonMessage('superseded', {}), 'Another client took over the desktop session.');
}
{
  const { D, bus } = granted(() => ({ ok: info(true, 'p', 1, 1, 'mine') }));
  bus.handlers.StopSession = () => ({ hold: true });
  D.stopSession();
  start(D, 'c');
  bus.held.StopSession.onOk(ok());
  let result;
  D.checkDriverSession(x => { result = x; });
  eq('late stop reply does not erase a newer session', result, true);
}
{
  const fs = require('fs');
  const path = require('path');
  const qml = fs.readFileSync(path.join(__dirname, '../package/contents/ui/main.qml'), 'utf8');
  const toggle = qml.slice(qml.indexOf('onSessionAutoModeChanged:'), qml.indexOf('property int driverHandshakeSeq'));
  eq('toggle clears active before stop', toggle.indexOf('root.isDrivingActive = false') < toggle.indexOf('DriverManager.stopSession('), true);
  const stopped = qml.slice(qml.indexOf('err && err.reason === "stopped"'), qml.indexOf('err && err.reason === "rate_limited"'));
  eq('stopped turns auto mode off', stopped.includes('root.sessionAutoMode = false'), true);
  eq('retry timer rounds up', qml.includes('Math.max(1, Math.ceil(retryAfter)) * 1000'), true);
}
{
  const D = fresh();
  D.init(mkBus({ StartSessionEx: () => ({ ok: ex(false, '', 'rate_limited', { retry_after_s: 4.1 }) }) }));
  const tool = require('./qmlmodule').load('tools/driver/StartSession.js');
  // The tool loader has a distinct module instance: initialize its imported manager.
  const manager = require('./qmlmodule').load('driverManager.js');
  manager.init(mkBus({ StartSessionEx: () => ({ ok: ex(false, '', 'rate_limited', { retry_after_s: 4.1 }) }) }));
  let error;
  tool.execute({}, { config: {}, onDone: (out, err) => { error = err; } });
  eq('model retry text rounds up', /retry no sooner than 5 seconds/.test(error), true);
}

console.log('\nexecuteCommand');
{
  const D = fresh();
  let err;
  D.executeCommand('click', {}, e => { err = e; });
  eq('no bus -> string error', err, 'DBus not initialized');
  D.init(mkBus({}));
  D.executeCommand('click', {}, e => { err = e; });
  eq('no session -> string error', /plm_StartSession/.test(err), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
