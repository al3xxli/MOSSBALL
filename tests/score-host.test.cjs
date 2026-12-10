const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('the Sonic Pi output façade connects the score and monitors its underlying worklet', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/score-host.js'), 'utf8');
  const processor = new EventTarget();
  const graph = [];
  let gainDisconnected = false;
  const master = {
    gain: {value: 1},
    connect(target) { graph.push(target); return target; },
    disconnect() { gainDisconnected = true; }
  };
  const context = {state: 'running', destination: {}, createGain: () => master};
  let destroyed = 0;
  const engine = {
    // The bundled engine exposes an output façade, whose input is the AudioWorkletNode.
    node: Object.freeze({input: processor, connect(target) { graph.push(target); return target; }}),
    clock: {now: () => 3000000000},
    async destroy() { destroyed++; }
  };
  let workerStopped = false;
  const worker = Object.assign(new EventTarget(), {terminate() { workerStopped = true; }});
  let played;
  const vendor = {
    async loadLiveRuntime() { return {worker}; },
    async bootEngine(options, {beforeInit}) {
      assert.equal(options.audioContext, context);
      beforeInit(engine);
      return engine;
    },
    createLiveSession() { return {async run(code) { played = code; return 7; }}; }
  };
  const open = vm.runInNewContext(
    source.replace("import(root + 'sonic_pi.js')", 'Promise.resolve(vendor)') + '\nopenMosbolScore',
    {URL, document: {baseURI: 'https://example.invalid/'}, vendor, performance, setTimeout, clearTimeout,
      fetch: async () => ({ok: true, text: async () => 'play 60'})}
  );
  const failures = [];
  const host = await open(context, () => {}, assert.fail, error => failures.push(error.message));
  assert.deepEqual(graph, [master, context.destination]);
  assert.equal(await host.run(false, [1, 1, 1]), 7);
  assert.match(played, /play 60/);
  processor.dispatchEvent(new Event('processorerror'));
  assert.equal(failures.length, 1);
  assert.equal(gainDisconnected, true);
  assert.equal(workerStopped, true);
  assert.equal(destroyed, 1);
  processor.dispatchEvent(new Event('processorerror'));
  host.dispose();
  assert.equal(failures.length, 1);
  assert.equal(destroyed, 1);
});
