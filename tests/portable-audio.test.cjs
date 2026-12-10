const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const script = fs.readFileSync(path.join(__dirname,'../public/portable-audio.js'),'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function rig({supported=true, holdLoad=false, holdRun=false}={}) {
  const timers=new Set(), nodes=[];
  const parameter = () => ({
    value:0, setValueAtTime(v){this.value=v;}, setTargetAtTime(v){this.value=v;},
    exponentialRampToValueAtTime(v){this.value=v;},cancelScheduledValues(){}
  });
  function node(kind) {
    const result={kind,gain:parameter(),frequency:parameter(),connect(to){this.to=to;return to;},
      disconnect(){this.to=null;},start(){this.started=true;},stop(){this.stopped=true;}};
    nodes.push(result);return result;
  }
  const ctx={audioWorklet:supported?{}:null,currentTime:0,sampleRate:48000,destination:{},
    createGain:()=>node('gain'),createBufferSource:()=>node('noise'),createOscillator:()=>node('osc'),
    createBiquadFilter:()=>node('filter'),createBuffer:(channels,n)=>({getChannelData:()=>new Float32Array(n)})};
  let load,run,fail,signal,opened=0,ran=0,disposed=0,runError;
  const score={cue(){},volume(){},stop(){},dispose(){disposed++;},
    async run(){ran++;if(holdRun)await new Promise(resolve=>{run=resolve;});}};
  async function open(c,visual,error,fatal,controllerSignal) {
    opened++;fail=fatal;signal=controllerSignal;
    if(holdLoad)await new Promise(resolve=>{load=resolve;});
    return score;
  }
  const globals={WebAssembly,AbortController,openMosbolScore:open,
    setTimeout:(f,ms)=>{const t={f,ms};timers.add(t);return t;},
    clearTimeout:t=>timers.delete(t),setInterval:(f,ms)=>{const t={f,ms};timers.add(t);return t;},
    clearInterval:t=>timers.delete(t)};
  const adapter=vm.runInNewContext(script+'\nopenAdaptiveMosbolScore',globals)(ctx,()=>{},assert.fail,
    error=>{runError=error;});
  function advance(ms) {
    ctx.currentTime+=ms/1000;
    for(const t of [...timers])if(t.ms<=ms)t.f();
  }
  return {adapter,ctx,nodes,advance,load:()=>load(),run:()=>run(),fail:()=>fail(new Error('worker stopped')),
    target:()=>nodes.find(n=>n.to===ctx.destination),
    get opened(){return opened;},get ran(){return ran;},get disposed(){return disposed;},
    get aborted(){return signal?.aborted;},get error(){return runError;}};
}

test('working Sonic Pi is preferred and keeps the native graph unallocated',async()=>{
  const r=rig();
  await r.adapter.run(false,[1,1,1]);r.advance(3200);
  assert.equal(r.ran,1);assert.equal(r.nodes.length,0);
  r.adapter.dispose();assert(r.aborted);
});

test('without worklets, the native pad, arpeggio and drums play through the computer output together',async()=>{
  const r=rig({supported:false});
  await r.adapter.run(false,[1,1,1]);
  r.adapter.volume(.7);
  for(const name of ['tilt','pinch','touch'])r.adapter.cue(name,[1]);
  r.advance(100);
  assert.equal(r.opened,0);
  const master=r.target();
  assert.equal(master.gain.value,.7);
  const buses=r.nodes.filter(n=>n.to===master);
  const voiceKinds=bus=>r.nodes.filter(n=>n.to?.to===bus).map(n=>n.kind);
  assert(voiceKinds(buses[0]).includes('osc'));
  assert.deepEqual(voiceKinds(buses[1]),['osc','osc','osc']);
  assert(voiceKinds(buses[2]).includes('filter'));
  const pad=r.nodes.find(n=>n.to===buses[1]);
  assert(pad.gain.value>0);
  r.adapter.cue('tilt',[0]);assert.equal(pad.gain.value,0);
  r.adapter.cue('mix',[.45,0,.2]);assert.deepEqual(buses.map(n=>n.gain.value),[.45,0,.2]);
  r.adapter.volume(0);assert.equal(master.gain.value,0);
  r.adapter.stop();assert.equal(master.to,null);
});

for(const stage of ['load','run']) {
  test('a stalled score '+stage+' switches once and discards its late completion',async()=>{
    const r=rig(stage==='load'?{holdLoad:true}:{holdRun:true});
    const started=r.adapter.run(false,[1,1,1]);
    await flush();assert.equal(r.nodes.length,0);
    r.advance(3000);await started;
    const master=r.target();
    assert(master && r.aborted);
    r[stage]();await flush();
    assert.equal(r.target(),master);
    assert(r.disposed>=1);
    r.adapter.dispose();assert.equal(master.to,null);
  });
}

test('a running worker failure replays held gestures, mixer and output level on native audio',async()=>{
  const r=rig();
  await r.adapter.run(false,[1,1,1]);
  r.adapter.cue('mix',[.4,.5,.6]);r.adapter.volume(.3);
  r.adapter.cue('tilt',[.5]);r.adapter.cue('pinch',[1]);r.adapter.cue('touch',[1]);
  r.fail();r.advance(100);
  const master=r.target(),buses=r.nodes.filter(n=>n.to===master);
  assert.equal(master.gain.value,.3);
  assert.deepEqual(buses.map(b=>b.gain.value),[.4,.5,.6]);
  assert(r.nodes.find(n=>n.to===buses[1]).gain.value>0);
  assert(r.nodes.some(n=>n.kind==='noise' && n.started));
  assert.equal(r.error,undefined);
  r.adapter.dispose();
});

test('Stop during startup releases the pending run and keeps the late score silent',async()=>{
  const r=rig({holdLoad:true});
  const started=r.adapter.run(false,[1,1,1]);
  await flush();r.adapter.stop();await started;
  r.advance(3500);r.load();await flush();
  assert.equal(r.nodes.length,0);assert.equal(r.ran,0);
  r.adapter.dispose();
});
