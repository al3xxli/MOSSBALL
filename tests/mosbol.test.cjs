const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const S=require('../public/sensor-protocol.js');
const frame=(values={})=>({type:'plantband',v:2,seq:1,imu:true,a:[0,0,16384],g:[0,0,0],flex:275,fsr:0,touch:0,pot:0,mpr:true,...values});

test('serial framing survives every chunk boundary, CRLF, noise and oversized lines',()=>{
  const line=JSON.stringify(frame())+'\r\n';
  for(let split=0;split<=line.length;split++){
    const frames=[],lines=new S.Lines(f=>frames.push(f));
    lines.push(line.slice(0,split));lines.push(line.slice(split));
    assert.equal(frames.length,1);assert.equal(frames[0].flex,275);
  }
  const frames=[],lines=new S.Lines(f=>frames.push(f));
  lines.push('booting\n'+ 'x'.repeat(100000));assert(lines.buffer.length<=256);
  lines.push('\n'+line+line);assert.equal(frames.length,2);
  for(const overrides of [{v:3},{a:[40000,0,0]},{g:[0,0]},{imu:'true'},{flex:-1},{fsr:null},{touch:3},{mpr:'true'},{seq:1.1},{pot:true}])assert.equal(S.parse(JSON.stringify(frame(overrides))),null);
  assert.equal(S.parse('null'),null);
  assert.equal(S.parse(JSON.stringify(frame({mpr:false,touch:1,pot:1}))).touch,0);
});

test('tilt uses gravity in either direction and supports an arbitrary upright mounting',()=>{
  const m=new S.Mapper();
  let r=m.update(frame({a:[8192,0,14189],g:[13100,0,0],flex:430,fsr:800,touch:1,pot:1}));
  assert(r.flex&&r.pinch&&r.touch&&r.pot);assert(r.tilt>.999);assert(r.motion>.5);
  r=m.update(frame({a:[-8192,0,14189],flex:281,fsr:40}));assert(r.tilt<-.999);assert(r.flex&&r.pinch);
  r=m.update(frame());assert(!r.flex&&!r.pinch&&r.tilt===0);
  r=m.update(frame({flex:281,fsr:40}));assert(!r.flex&&!r.pinch);
  const sideways=new S.Mapper({...S.defaults,upright:[1,0,0]});
  assert.equal(sideways.update(frame({a:[16384,0,0]})).tilt,0);
  assert(Math.abs(sideways.update(frame({a:[14189,8192,0]})).tilt)>.99);
  assert.equal(m.update(frame({a:[0,0,0]})).tilt,0);
  assert.equal(m.update(frame({imu:false,a:[8192,0,14189]})).tilt,0);
  assert(!S.validCalibration({...S.defaults,flexSpan:0}));
  assert(!S.validCalibration({...S.defaults,forceSpan:0}));
  assert(!S.validCalibration({...S.defaults,upright:[0,0,0]}));
  assert(!S.validCalibration({...S.defaults,tiltMax:0}));
  const upgraded=S.migrateCalibration({flexRest:250,flexBent:410,forceRest:2,forceFull:900,soilDry:650,soilWet:320});
  assert.equal(upgraded.flexRest,250);assert.equal(upgraded.flexSpan,160);assert.deepEqual(upgraded.upright,[0,0,1]);
  const legacy=S.parse(JSON.stringify({type:'plantband',v:1,seq:1,flex:375,fsr:0,soil:0,touch:0,pot:0,mpr:false}));
  assert(legacy&&!legacy.imu);assert.equal(m.update(legacy).tilt,0);
});

test('serial PWM and Bluetooth motor flags distinguish neutral from legacy readings',()=>{
  const decoder=new S.BluetoothFrames(),mapper=new S.Mapper();
  for(const pwm of [0,1,70,128,255]){
    const usb=S.parse(JSON.stringify(frame({pwm})));
    assert.equal(usb.pwm,pwm);
    assert.equal(mapper.update(usb).tilt,pwm/255);
  }
  for(const pwm of [-1,256,1.5,'128'])assert.equal(S.parse(JSON.stringify(frame({pwm}))),null);
  assert.equal(S.parse(JSON.stringify(frame())).pwm,undefined);
  assert.equal(decoder.decode(blePacket({flags:3})).pwm,undefined);
  for(let level=0;level<=31;level++){
    const input=decoder.decode(blePacket({flags:0x83|(level<<2),a:[-8192,0,14189]}));
    assert.equal(input.pwm,Math.round(level*255/31));
    assert.equal(input.imu,true);assert.equal(input.touch,1);
    assert.equal(mapper.update(input).tilt,level===0?0:-input.pwm/255);
  }
});

// Run the real browser controller, playroom and audio scheduler with a serial
// ReadableStream and deterministic clock. No USB device or browser is required.
function rig({audioContextClass=null,holdLoad=false,protocol='http:',savedV3=null,saved=null,savedMix=null,requestError=null,openError=null,unsupported=false,bluetooth=null,channels={pinch:true,tilt:true,touch:true}}={}){
  let now=0;
  const intervals=[],elements=new Map(),ranges=[],switches=[];
  class Element extends EventTarget {
    constructor(id){super();this.id=id;this.style={};this.dataset={};this.hidden=false;this.disabled=false;this.textContent='';this.attributes={};this.value=0;this.classList={toggle(){}};}
    setAttribute(k,v){this.attributes[k]=v;}
    getAttribute(k){return this.attributes[k];}
    focus(){} setPointerCapture(){}
  }
  const element=id=>{if(!elements.has(id))elements.set(id,new Element(id));return elements.get(id);};
  for(const key of ['forceSpan','tiltMax']){const el=new Element(key);el.dataset.range=key;ranges.push(el);}
  for(const key of ['pinch','tilt','touch']){const el=new Element(key);el.dataset.channel=key;switches.push(el);}
  const document=new EventTarget();
  Object.assign(document,{hidden:false,activeElement:element('body'),body:element('body'),getElementById:element,
    querySelector:s=>element(s),querySelectorAll:s=>s==='[data-range]'?ranges:s==='[data-channel]'?switches:[]});
  // Keep real controller, serial stream and score lifecycle; record at the Ruby cue boundary.
  const score={runs:[],cues:new Map(),gain:0,stops:0,
    async run(demo,mix){this.runs.push({demo,mix:Array.from(mix)});},
    cue(name,values){this.cues.set(name,Array.from(values));},
    volume(value){this.gain=value;},
    stop(){this.gain=0;this.stops++;this.cues.clear();}};
  let finishLoad;
  const openMosbolScore=async(ctx,visual,onError)=>{
    score.context=ctx;score.visual=visual;score.fail=onError;
    if(holdLoad) await new Promise(resolve=>{finishLoad=resolve;});
    return score;
  };
  class AC {constructor(){this.state='running';}resume(){return Promise.resolve();}}
  class Port {
    async open(options){if(openError)throw openError;this.options=options;this.opened=true;this.readable=new ReadableStream({start:c=>this.controller=c,cancel:()=>this.cancelled=true});}
    async close(){assert(!this.readable?.locked,'stream lock must be released before closing');this.closed=true;}
    send(text){this.controller.enqueue(new TextEncoder().encode(text));}
  }
  const port=new Port(),serial=new EventTarget();
  serial.requestPort=async()=>{if(requestError)throw requestError;return port;};
  const window=new EventTarget(),store=new Map(saved?[["plantband.calibration.v2",JSON.stringify(saved)]]:[]);
  if(savedV3)store.set('plantband.calibration.v3',JSON.stringify(savedV3));
  if(channels)store.set('plantband.channels.v2',JSON.stringify(channels));
  if(savedMix!==null)store.set('plantband.sonicmix.v1',savedMix);
  Object.assign(window,{document,console,Event,Map,Set,Symbol,TextDecoder,MosbolSensors:S,AudioContext:audioContextClass||AC,openMosbolScore,location:{protocol},isSecureContext:true,
    navigator:unsupported?{}:bluetooth?{serial,bluetooth}:{serial},performance:{now:()=>now},localStorage:{getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
    setInterval:(fn,period)=>{const timer={fn,period,next:now+period};intervals.push(timer);return timer;},clearInterval:t=>{t.off=true;},setTimeout:(fn,ms)=>{const t={fn:()=>{t.off=true;fn();},period:0,next:now+ms};intervals.push(t);return t;},clearTimeout:t=>{if(t)t.off=true;}});
  window.window=window;
  const context=vm.createContext(window);
  for(const file of ['audio.js','controls.js','connection.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../public',file),'utf8'),context,{filename:file});
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const advance=async ms=>{for(let end=now+ms;now<end;){now=Math.min(end,now+10);for(const t of intervals)if(!t.off&&now>=t.next){t.next=now+t.period;t.fn();}await flush();}};
  return {window,port,serial,element,ranges,switches,store,score,finishLoad:()=>finishLoad(),flush,advance,
    state:()=>vm.runInContext('({...band.state})',context),
    click:id=>element(id).onclick(),
    send:async values=>{port.send(JSON.stringify(frame(values))+'\n');await flush();},
    connected:()=>window.mosbolHardware.connected,
    run:code=>vm.runInContext(code,context)};
}

test('USB frames drive all three Sonic Pi cues; Stop, stale stream, recovery and disconnect release sound',async()=>{
  const r=rig();await r.click('connect');assert(r.connected());assert.equal(r.port.options.baudRate,115200);
  assert(r.element('tilt').disabled&&r.element('ensemble').disabled);
  for(let seq=1;seq<=9;seq++){await r.send({seq,a:[8192,0,14189],flex:430,fsr:800,touch:1});await r.advance(100);}
  let s=r.state();assert(s.pinching&&s.chime&&s.tilt>.999);
  for(const name of ['pinch','tilt','touch'])assert(r.score.cues.get(name)[0]>0,name);
  assert(!r.score.cues.has('bend'),'the lead is gone, so a stray flex reading sends nothing');
  assert(r.score.gain>0);
  assert.equal(r.element('touch').getAttribute('aria-pressed'),'true');
  assert.equal(r.run("manual()"),false,'virtual input must not overwrite physical readings');
  r.click('stop');await r.send({seq:10,fsr:800,touch:1,a:[8192,0,14189]});
  s=r.state();assert(!s.pinching&&!s.chime&&s.tilt===0);assert(!r.element('resume').hidden);
  assert.equal(r.element('touch').getAttribute('aria-pressed'),'false');
  r.click('resume');assert(!r.state().pinching);
  // A repeated sequence is not a new reading.
  await r.advance(600);await r.send({seq:10,fsr:800});await r.advance(600);
  assert.equal(r.state().pinching,false);assert.match(r.element('connection-status').textContent,/stopped/);
  await r.send({seq:11,fsr:800,touch:1});assert(!r.state().pinching,'recovered stream stays paused');
  r.click('resume');assert(!r.state().pinching);
  await r.send({seq:12,mpr:false,touch:1,fsr:800});
  assert(!r.state().pinching&&!r.state().chime);assert.match(r.element('connection-status').textContent,/missing/);
  assert.equal(r.element('spin-status').textContent,'Spin the ball');
  await r.click('connect');assert(!r.connected());assert(r.port.closed&&r.port.cancelled);
  assert(!r.element('tilt').disabled);assert.equal(r.score.gain,0);
  await r.click('connect');await r.send({seq:0,fsr:800});assert(r.state().pinching);
  r.port.controller.error(new Error('USB removed'));await r.flush();await r.flush();
  assert(!r.connected());assert(!r.state().pinching);assert.match(r.element('connection-status').textContent,/disconnected/);
});

test('permission cancellation, busy port, missing sketch and unsupported browsers are recoverable',async()=>{
  for(const settings of [{requestError:Object.assign(new Error(),{name:'NotFoundError'})},{openError:new Error('busy')},{unsupported:true}]){
    const r=rig(settings);await r.click('connect');assert(!r.connected());assert(!r.element('connect').disabled);assert(r.element('connection-status').textContent.length>0);
  }
  const r=rig();await r.click('connect');r.port.send('old firmware\n');await r.advance(5300);
  assert.match(r.element('connection-status').textContent,/Upload/);assert(!r.state().pinching);
  await r.click('connect');assert(r.port.closed);
});

const keyV3='plantband.calibration.v3';
async function stream(r, makeFrame, count=90) {
  for (let i=0;i<count;i++) {await r.advance(20);await r.send({seq:i+2,...makeFrame(i)});}
}

test('one zero captures stable enabled sensors atomically and rejects a spike',async()=>{
  const legacy={flexRest:993,flexBent:375,forceRest:42,forceFull:916,upright:[0,0,1],tiltMax:30};
  const r=rig({saved:legacy});await r.click('connect');
  await r.send({seq:1,fsr:900});r.click('zero-sensors');
  assert(r.element('zero-sensors').disabled);assert(!r.state().pinching);
  await stream(r,i=>({fsr:i===37?600:100+i%3-1,a:[16384,(i%3-1)*24,0]}));
  const c=JSON.parse(r.store.get(keyV3));
  assert.equal(c.forceRest,100);assert.equal(c.forceSpan,874);assert.equal(c.tiltMax,30);
  assert.equal(c.flexRest,993,'the unused flex calibration is left alone');
  assert(c.upright[0]>.999 && c.tiltNoise>=1);assert(!r.state().pinching && !r.state().tilt);
  assert.match(r.element('zero-status').textContent,/Zeroed/);
  assert.equal(r.element('zero-sensors').disabled,false);
  const reopened=rig({savedV3:c});await reopened.click('connect');
  await reopened.send({seq:1,fsr:101,a:[16384,70,0]});
  assert(!reopened.state().pinching && !reopened.state().tilt);
  await reopened.send({seq:2,fsr:974,a:[14189,8192,0],touch:1});
  const s=reopened.state();assert(s.force>.999 && Math.abs(s.tilt)>.999 && s.chime);
  await reopened.click('connect');await r.click('connect');
});

test('movement, spinning, missing sensors and USB gaps keep the entire previous zero',async()=>{
  const saved={...S.defaults,flexRest:622,flexSpan:-300};
  for (const bad of [i=>({fsr:i%2?100:300}),()=>({touch:1}),
    ()=>({mpr:false}),()=>({imu:false}),()=>({g:[0,1000,0]}),
    i=>({a:i<45?[0,0,16384]:[2000,0,16260]})]) {
    const r=rig({savedV3:saved});await r.click('connect');await r.send({seq:1});r.click('zero-sensors');
    await stream(r,bad);
    assert.deepEqual(JSON.parse(r.store.get(keyV3)),saved);
    assert.match(r.element('zero-status').textContent,/Previous calibration kept/);
    assert(r.element('resume').hidden);assert(r.score.gain>0);await r.click('connect');
  }
  for (const interrupt of ['stale','blur','disconnect']) {
    const r=rig({savedV3:saved});await r.click('connect');await r.send({seq:1});r.click('zero-sensors');
    if(interrupt==='stale')await r.advance(1300);
    if(interrupt==='blur')r.window.dispatchEvent(new Event('blur'));
    if(interrupt==='disconnect')await r.click('connect');
    assert.match(r.element('zero-status').textContent,/Previous calibration kept/);
    assert.deepEqual(JSON.parse(r.store.get(keyV3)),saved);
    if(r.connected())await r.click('connect');
  }
});

test('zeroing while paused preserves pause, ignores disabled sensors, and retains their calibration',async()=>{
  const c={...S.defaults,forceRest:42,forceSpan:950,upright:[1,0,0],tiltMax:25};
  const r=rig({savedV3:c,channels:{pinch:true,tilt:false,touch:false}});await r.click('connect');await r.send({seq:1});r.click('stop');
  r.click('zero-sensors');await stream(r,()=>({fsr:325,imu:false,mpr:false}));
  const saved=JSON.parse(r.store.get(keyV3));
  assert.equal(saved.forceRest,325);assert.equal(saved.forceSpan,950);
  assert.deepEqual(saved.upright,[1,0,0]);assert.equal(saved.tiltMax,25);
  assert(!r.element('resume').hidden);assert.equal(r.score.gain,0);
  const range=r.ranges.find(e=>e.dataset.range==='forceSpan');range.value=500;range.onchange();
  assert.equal(JSON.parse(r.store.get(keyV3)).forceSpan,500);
  r.click('resume');await r.send({seq:100,fsr:825});assert.equal(r.state().force,1);
  await r.click('connect');
});

test('two-sided flex respects rest noise, short ADC headroom, and reversed wiring',()=>{
  for(const sign of [1,-1]){
    const m=new S.Mapper({...S.defaults,flexRest:985,flexSpan:sign*500,flexNoise:2});
    const result=flex=>m.update(frame({flex}));
    assert(!result(986).flex);
    let v=result(1023);assert(v.flex);assert.equal(v.bend,sign);
    v=result(975);assert(v.flex);assert(Math.sign(v.bend)===-sign);
    assert.equal(result(985).bend,0);assert(!result(984).flex);
    v=result(485);assert(v.flex);assert.equal(v.bend,-sign);
  }
});

test('a fresh start plays squeeze, tilt and spin and ignores the unused flex input',async()=>{
  const r=rig({channels:null});await r.click('connect');
  await r.send({seq:1,flex:375,fsr:1000,a:[8192,0,14189],touch:1});
  assert(!r.score.cues.has('bend'));await r.advance(800);
  const s=r.state();assert(s.pinching&&s.chime&&s.tilt>.999);
  assert.equal(r.element('spin-status').textContent,'Spinning');
  await r.click('connect');
});

test('switched-off sensors stay silent; channels can join and leave independently',async()=>{
  const r=rig({channels:{pinch:true,tilt:false,touch:false}});await r.click('connect');
  await r.send({seq:1,fsr:1000,a:[8192,0,14189],touch:1});await r.advance(800);
  let s=r.state();assert(s.pinching&&!s.chime&&s.tilt===0);
  const tilt=r.switches.find(el=>el.dataset.channel==='tilt');tilt.checked=true;tilt.onchange();
  assert(r.state().tilt>.999);tilt.checked=false;tilt.onchange();assert.equal(r.state().tilt,0);
  await r.send({seq:2,fsr:0});assert(r.state().pinching);
  assert.equal(JSON.parse(r.store.get('plantband.channels.v2')).tilt,false);await r.click('connect');
});

test('MPU loss silences only tilt',async()=>{
  const r=rig();await r.click('connect');
  await r.send({seq:1,a:[8192,0,14189],fsr:800});assert(r.state().tilt>.999&&r.state().pinching);
  await r.send({seq:2,imu:false,fsr:800});
  assert(!r.state().tilt&&r.state().pinching);await r.click('connect');
});

test('Ruby mix and master controls preserve gestures and calibration',async()=>{
  const calibration={flexRest:993,flexBent:375,forceRest:0,forceFull:800,upright:[0,0,1],tiltMax:30};
  const r=rig({saved:calibration,savedMix:'{"keys":0.7,"pad":0,"drums":1}'});
  await r.click('connect');await r.send({flex:375,fsr:800,touch:1,a:[8192,0,14189]});
  assert.deepEqual(r.score.cues.get('mix'),[.7,0,1]);
  r.element('mix-drums').value=25;r.element('mix-drums').oninput();
  assert.deepEqual(r.score.cues.get('mix'),[.7,0,.25]);assert(r.state().chime&&r.state().pinching);
  assert.equal(JSON.parse(r.store.get('plantband.sonicmix.v1')).drums,.25);
  r.click('mute');assert.equal(r.score.gain,0);r.click('mute');assert(r.score.gain>0);
  r.click('reset-mix');assert.deepEqual(r.score.cues.get('mix'),[1,1,1]);
  assert.deepEqual(JSON.parse(r.store.get('plantband.calibration.v2')),calibration);
  await r.click('connect');
});

test('gyro tilt, latched arpeggio and spin stay independent on one score clock',async()=>{
  const r=rig();await r.click('connect');await r.send({seq:1,fsr:800,touch:1,a:[8192,0,14189]});
  const count=r.score.runs.length;
  await r.send({seq:2,fsr:400,touch:0,g:[13000,0,0]});
  assert.equal(r.score.runs.length,count);
  assert.equal(r.score.cues.get('touch')[0],0);assert.equal(r.score.cues.get('tilt')[0],0);
  assert.equal(r.score.cues.get('pinch')[0],1);
  await r.click('connect');
});

test('Stop during a cold load cannot start the delayed score',async()=>{
  const r=rig({holdLoad:true});
  r.click('ensemble');r.click('stop');r.finishLoad();await r.flush();
  assert.equal(r.score.runs.length,0);assert.equal(r.score.gain,0);
  r.click('ensemble');await r.flush();assert.equal(r.score.runs.at(-1).demo,true);
  r.score.visual(.8,.7,1);assert(r.state().chime&&r.state().pinching&&r.state().tilt===.7);
  assert.equal(r.score.cues.has('touch'),false,'visual events must not override the Ruby self-play');
  r.click('stop');r.score.visual(1,1,1);assert(!r.state().chime);assert.equal(r.score.gain,0);
});

test('a file URL explains how to launch the score',async()=>{
  const r=rig({protocol:'file:'});
  r.click('ensemble');await r.flush();assert.equal(r.score.runs.length,0);
  assert.match(r.element('error').textContent,/localhost or HTTPS/);
});

test('stem feedback follows E0 edges even between UI refreshes; legacy pot input is ignored',async()=>{
  const r=rig();await r.click('connect');
  await r.send({seq:1,pot:1});await r.advance(800);
  assert.equal(r.score.cues.get('touch')[0],0);
  await r.send({seq:2,touch:1,pot:1});
  assert.equal(r.element('spin-status').textContent,'Spinning');
  assert.equal(r.element('touch').getAttribute('aria-pressed'),'true');
  await r.send({seq:3,touch:0,pot:1});
  assert.equal(r.element('spin-status').textContent,'Spin the ball');
  assert.equal(r.element('touch').getAttribute('aria-pressed'),'false');
  await r.send({seq:4,touch:1});
  await r.click('connect');
  assert.equal(r.element('touch').getAttribute('aria-pressed'),'false');
});


test('a rejected zero and retry keep one live score, restore sound, and deliver new gestures',async()=>{
  const r=rig();await r.click('connect');await r.send({seq:1,touch:1});
  const starts=r.score.runs.length,stops=r.score.stops;
  r.click('zero-sensors');assert.equal(r.score.gain,0);
  r.element('volume').oninput({target:{value:48}});assert.equal(r.score.gain,0);
  await stream(r,()=>({touch:1}),22);
  assert.match(r.element('zero-status').textContent,/Previous calibration kept/);
  assert.equal(r.score.gain,.48);assert(r.element('resume').hidden);
  await r.send({seq:24,touch:0});r.click('zero-sensors');
  for(let i=0;i<95;i++){await r.advance(20);await r.send({seq:25+i,fsr:35});}
  assert.match(r.element('zero-status').textContent,/Zeroed/);
  assert.equal(r.score.gain,.48);assert.equal(r.score.runs.length,starts);assert.equal(r.score.stops,stops);
  await r.send({seq:120,touch:1,fsr:835});assert.equal(r.score.cues.get('touch')[0],1);assert.equal(r.score.cues.get('pinch')[0],1);
  await r.click('connect');
});

test('calibration does not leak sound during cold start or override master mute',async()=>{
  const r=rig({holdLoad:true});await r.click('connect');await r.send({seq:1});r.click('zero-sensors');
  r.finishLoad();await r.flush();assert.equal(r.score.gain,0);
  r.click('mute');await stream(r,()=>({}));assert.equal(r.score.gain,0);
  r.click('mute');assert(r.score.gain>0);await r.click('connect');
});

test('an asynchronous score failure exposes Resume and restores the tap selection',async()=>{
  const r=rig();await r.click('connect');await r.send({seq:1,fsr:900,touch:1});
  r.score.fail('Audio lost');await r.send({seq:2,touch:1});
  assert(!r.element('resume').hidden);assert.equal(r.score.gain,0);assert.match(r.element('connection-status').textContent,/Paused/);
  r.click('resume');await r.flush();assert(r.score.gain>0);assert.equal(r.score.cues.get('touch')[0],1);
  assert.equal(r.score.cues.get('pinch')[0],1,'resume restores the arpeggio without another tap');
  await r.click('connect');
});

test('a remembered ESP32 reconnects without the chooser and survives its restart on connect',async()=>{
  const r=rig({channels:null});
  let asked=0;
  r.port.getInfo=()=>({usbVendorId:0x1A86,usbProductId:0x55D4});  // Feather ESP32 V2 (CH9102)
  const other={getInfo:()=>({usbVendorId:0x05AC,usbProductId:0x1234})};
  r.serial.getPorts=async()=>[other,r.port];
  r.serial.requestPort=async()=>{asked++;return r.port;};
  await r.click('connect');
  assert(r.connected());assert.equal(asked,0);assert.equal(r.port.options.baudRate,115200);
  // The ESP32 restarts: ROM boot text, then ~1.5 s of silence while the sketch calibrates.
  r.port.send('ets Jun  8 2016 00:22:57\r\nrst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\n');
  await r.advance(1500);
  assert(r.element('resume').hidden,'the startup gap must not pause the moss ball');
  await r.send({seq:1,fsr:1000,touch:1,a:[8192,0,14189]});await r.advance(100);
  const s=r.state();assert(s.pinching&&s.chime&&s.tilt>.999);
  await r.click('connect');
});

test('an unknown remembered port still opens the chooser',async()=>{
  const r=rig();
  let asked=0;
  r.serial.getPorts=async()=>[{getInfo:()=>({usbVendorId:0x05AC,usbProductId:0x1234})}];
  r.serial.requestPort=async()=>{asked++;return r.port;};
  await r.click('connect');assert.equal(asked,1);assert(r.connected());
  await r.click('connect');
});

test('the moss ball sketch line, which has no flex field, is accepted and still checked',()=>{
  const {flex,...noFlex}=frame({fsr:512,touch:1});
  const parsed=S.parse(JSON.stringify(noFlex));
  assert(parsed);assert.equal(parsed.flex,0);assert.equal(parsed.fsr,512);assert.equal(parsed.touch,1);
  assert.equal(S.parse(JSON.stringify({...noFlex,flex:-1})),null,'a present flex value must still be valid');
  assert.equal(S.parse(JSON.stringify({...noFlex,fsr:undefined})),null,'fsr is still required');
  // The exact line the Feather sends.
  const line='{"type":"plantband","v":2,"seq":7,"fsr":300,"touch":1,"pot":0,"mpr":true,"imu":true,"a":[0,0,16384],"g":[1,2,3]}';
  assert.equal(S.parse(line).touch,1);
});

// ---- Bluetooth LE -----------------------------------------------------------
const BLE_SERVICE='2b282183-b383-4466-82bf-590c4f313309', BLE_READINGS='74f478bb-8a74-4da3-90b3-2cf77eb1df89';
// The 17-byte packet MOSBOL.ino sends, little-endian.
function blePacket({seq=0,fsr=0,flags=2,a=[0,0,16384],g=[0,0,0]}={}) {
  const view=new DataView(new ArrayBuffer(17));
  view.setUint16(0,seq,true);view.setUint16(2,fsr,true);view.setUint8(4,flags);
  for(let i=0;i<3;i++){view.setInt16(5+i*2,a[i],true);view.setInt16(11+i*2,g[i],true);}
  return view;
}
// A stand-in for Chrome's Web Bluetooth device, service and characteristic.
function fakeBluetooth() {
  const readings=new EventTarget();readings.started=false;
  readings.startNotifications=async()=>{readings.started=true;return readings;};
  readings.stopNotifications=async()=>{readings.started=false;};
  const device=new EventTarget();
  device.gatt={connected:false,
    async connect(){this.connected=true;return {getPrimaryService:async id=>{device.service=id;
      return {getCharacteristic:async id=>{device.characteristic=id;return readings;}};}};},
    disconnect(){if(!this.connected)return;this.connected=false;device.dispatchEvent(new Event('gattserverdisconnected'));}};
  const bluetooth={requests:[],error:null,
    async requestDevice(options){this.requests.push(options);if(this.error)throw this.error;return device;}};
  const notify=values=>{readings.value=blePacket(values);readings.dispatchEvent(new Event('characteristicvaluechanged'));};
  return {bluetooth,device,readings,notify};
}

test('Bluetooth packets decode to the USB frame shape, and the 16-bit counter keeps counting past a wrap',()=>{
  const d=new S.BluetoothFrames();
  assert.deepEqual(d.decode(blePacket({seq:65534,fsr:800,flags:3,a:[8192,0,14189],g:[-5,6,7]})),
    {v:2,seq:65534,flex:0,fsr:800,touch:1,pot:0,mpr:true,imu:true,a:[8192,0,14189],g:[-5,6,7]});
  assert.equal(d.decode(blePacket({seq:65535})).seq,65535);
  assert.equal(d.decode(blePacket({seq:0})).seq,65536);
  assert.equal(d.decode(blePacket({seq:3})).seq,65539);
  assert.equal(d.decode(blePacket({seq:3})).seq,65539,'a repeated packet keeps its count, so the page ignores it');
  const noImu=d.decode(blePacket({seq:4,flags:0,a:[1,2,3],g:[4,5,6]}));
  assert(!noImu.imu&&!noImu.touch);assert.deepEqual(noImu.a,[0,0,0]);assert.deepEqual(noImu.g,[0,0,0]);
  assert.equal(d.decode(new DataView(new ArrayBuffer(16))),null);
  assert.equal(d.decode(blePacket({fsr:1024})),null);
});

test('Bluetooth connects to the moss ball service, plays all three sounds, and releases them when the ball drops out',async()=>{
  const bt=fakeBluetooth();const r=rig({channels:null,bluetooth:bt.bluetooth});
  await r.click('connect-bluetooth');
  assert(r.connected());
  assert.deepEqual(JSON.parse(JSON.stringify(bt.bluetooth.requests[0])),{filters:[{services:[BLE_SERVICE]}]});
  assert.equal(bt.device.service,BLE_SERVICE);assert.equal(bt.device.characteristic,BLE_READINGS);assert(bt.readings.started);
  assert(r.element('connect').hidden);assert.equal(r.element('connect-bluetooth').textContent,'Disconnect');
  for(let seq=1;seq<=5;seq++){bt.notify({seq,fsr:800,flags:3,a:[8192,0,14189]});await r.advance(20);}
  const s=r.state();assert(s.pinching&&s.chime&&s.tilt>.999);
  for(const name of ['pinch','tilt','touch'])assert(r.score.cues.get(name)[0]>0,name);
  // Out of range or switched off: Chrome reports the lost link.
  bt.device.gatt.disconnect();await r.flush();
  assert(!r.connected());assert(!r.state().pinching&&!r.state().chime);
  assert.match(r.element('connection-status').textContent,/disconnected/);
  assert(!r.element('connect').hidden);assert.equal(r.element('connect-bluetooth').textContent,'Connect Feather (Bluetooth)');
});

for(const transport of ['bluetooth','usb']){
  test(transport+' pad tracks the motor through opposed resting poses while arpeggio and drums play',async()=>{
    const bt=fakeBluetooth(),savedV3={...S.defaults,upright:[1,0,0]};
    const r=rig({bluetooth:bt.bluetooth,savedV3});
    const connect=transport==='bluetooth'?'connect-bluetooth':'connect';
    await r.click(connect);
    async function send(seq,level,a,fsr,touch) {
      await r.advance(100);
      const pwm=Math.round(level*255/31);
      if(transport==='bluetooth')bt.notify({seq,fsr,a,flags:0x82|(level<<2)|touch});
      else await r.send({seq,fsr,a,touch,pwm});
      await r.flush();
      return pwm/255;
    }
    // The previously saved browser upright is sideways from the Feather's power-on pose.
    const level=await send(1,16,[16384,0,0],900,1);
    assert.equal(r.score.cues.get('tilt')[0],level);
    assert.equal(r.score.cues.get('pinch')[0],1);
    assert.equal(r.score.cues.get('touch')[0],1);
    assert.equal(r.element('raw-motor').textContent,'52%');
    assert.equal(r.element('tilt-range').hidden,true);
    assert.equal(r.element('zero-sensors').textContent,'Zero squeeze');
    await send(2,0,[0,0,16384],0,1);
    assert.equal(r.score.cues.get('tilt')[0],0);
    assert.equal(r.score.cues.get('pinch')[0],1);
    assert.equal(r.score.cues.get('touch')[0],1);
    assert.equal(r.element('raw-motor').textContent,'0%');
    const tilt=r.switches.find(e=>e.dataset.channel==='tilt');
    tilt.checked=false;tilt.onchange();
    await send(3,31,[16384,0,0],0,0);
    assert.equal(r.score.cues.get('tilt')[0],0);
    assert.equal(r.score.cues.get('pinch')[0],1);
    assert.equal(r.element('raw-motor').textContent,'100%');
    await r.click(connect);
  });
}

test('Bluetooth readings that stop pause the sound with a range hint, and Disconnect closes the link',async()=>{
  const bt=fakeBluetooth();const r=rig({bluetooth:bt.bluetooth});
  await r.click('connect-bluetooth');bt.notify({seq:1,fsr:800});await r.advance(20);assert(r.state().pinching);
  await r.advance(1300);
  assert(r.state().pinching,'a short sensor gap must not cut the arpeggio');
  await r.advance(1500);
  assert(!r.state().pinching);assert.match(r.element('connection-status').textContent,/closer/);
  await r.click('connect-bluetooth');
  assert(!r.connected());assert(!bt.device.gatt.connected);assert(!bt.readings.started);
  assert.equal(r.element('connection-status').textContent,'Disconnected');
});

test('a cancelled Bluetooth chooser and a browser without Web Bluetooth are explained',async()=>{
  const bt=fakeBluetooth();bt.bluetooth.error=Object.assign(new Error(),{name:'NotFoundError'});
  let r=rig({bluetooth:bt.bluetooth});await r.click('connect-bluetooth');
  assert(!r.connected());assert(!r.element('connect-bluetooth').disabled);
  assert.match(r.element('connection-status').textContent,/No moss ball selected/);
  r=rig();await r.click('connect-bluetooth');
  assert(!r.connected());assert.match(r.element('connection-status').textContent,/Bluetooth/);
  // USB keeps working with Bluetooth present.
  r=rig({bluetooth:fakeBluetooth().bluetooth});await r.click('connect');
  assert(r.connected());assert(r.element('connect-bluetooth').hidden);await r.click('connect');
});

test('battery-only Bluetooth keeps playing across focus changes and fresh packets after a gap',async()=>{
  const bt=fakeBluetooth();
  const r=rig({bluetooth:bt.bluetooth});
  delete r.window.navigator.serial;
  await r.click('connect-bluetooth');
  bt.notify({seq:1,fsr:800,flags:3,a:[8192,0,14189]});
  await r.flush();
  r.window.dispatchEvent(new Event('blur'));
  assert.equal(r.score.runs.length,1);
  assert(r.score.gain>0);
  for(const name of ['pinch','tilt','touch'])assert(r.score.cues.get(name)[0]>0);
  await r.advance(1300);
  for(const name of ['pinch','tilt','touch'])assert(r.score.cues.get(name)[0]>0);
  await r.advance(1500);
  for(const name of ['pinch','tilt','touch'])assert.equal(r.score.cues.get(name)[0],0);
  bt.notify({seq:20,fsr:0,flags:3});
  assert(r.score.cues.get('pinch')[0]>0 && r.score.cues.get('touch')[0]>0);
  assert(r.element('resume').hidden);
  r.click('stop');
  await r.advance(1300);
  bt.notify({seq:22,fsr:800});
  assert.equal(r.score.gain,0,'an explicit Stop stays in effect');
  await r.click('connect-bluetooth');
});

test('a Bluetooth reconnect after power loss reuses permission and removes old listeners',async()=>{
  const bt=fakeBluetooth(),r=rig({bluetooth:bt.bluetooth});
  await r.click('connect-bluetooth');
  bt.device.gatt.disconnect();await r.flush();
  await r.click('connect-bluetooth');await r.flush();
  assert.equal(bt.bluetooth.requests.length,1);
  bt.notify({seq:0,fsr:800});
  assert(r.state().pinching);
  await r.click('connect-bluetooth');
  bt.notify({seq:1,fsr:800});
  assert(!r.state().pinching);
});

test('Bluetooth delivers a first packet raised inside startNotifications during a cold audio load',async()=>{
  const bt=fakeBluetooth(),r=rig({holdLoad:true,bluetooth:bt.bluetooth});
  bt.readings.startNotifications=async()=>{bt.notify({seq:1,fsr:900,flags:3});};
  await r.click('connect-bluetooth');
  r.finishLoad();await r.flush();
  assert(r.score.gain>0);
  assert(r.score.cues.get('pinch')[0]>0);
  assert.equal(r.score.cues.get('touch')[0],1);
  await r.click('connect-bluetooth');
});

test('first Bluetooth use learns a quiet resting pose without swallowing a held squeeze',async()=>{
  const bt=fakeBluetooth(),r=rig({bluetooth:bt.bluetooth});
  await r.click('connect-bluetooth');
  let seq=0;
  const steady=async(fsr)=>{
    for(let i=0;i<100;i++){bt.notify({seq:seq++,fsr,a:[16384,0,0]});await r.advance(20);}
  };
  await steady(800);
  assert(!r.store.has(keyV3));
  assert(r.state().pinching);
  await steady(12);
  const cal=JSON.parse(r.store.get(keyV3));
  assert.equal(cal.forceRest,12);
  assert.deepEqual(cal.upright,[1,0,0]);
  assert.equal(r.state().tilt,0);
  bt.notify({seq:seq++,fsr:850,a:[14189,0,8192]});
  assert(!r.state().pinching && Math.abs(r.state().tilt)>.99);
  await r.click('connect-bluetooth');
});


for (const transport of ['usb','bluetooth']) {
  test(transport + ' FSR spikes toggle once per tap at a fixed level',async()=>{
    const bt=fakeBluetooth(),r=rig({bluetooth:bt.bluetooth});
    await r.click(transport==='usb'?'connect':'connect-bluetooth');
    let seq=0;
    async function sample(fsr) {
      const frame={seq:++seq,fsr};
      if (transport==='usb') await r.send(frame);
      else bt.notify(frame);
      await r.advance(20);
    }
    for (const value of [0,85,0,0,500,0,1000,0]) await sample(value);
    assert.equal(r.score.cues.get('pinch')[0],1,'bounce must leave the first tap on');
    for (let i=0;i<24;i++) await sample(0);
    assert.equal(r.score.cues.get('pinch')[0],1,'release keeps playing');
    await sample(90);
    assert.equal(r.score.cues.get('pinch')[0],0,'the second tap stops playback');
    for (let i=0;i<12;i++) await sample(900);
    assert.equal(r.score.cues.get('pinch')[0],0,'continuous contact is one touch');
  });
}


test('Bluetooth waits for audio permission to finish resuming before booting the score',async()=>{
  let context,finishResume;
  class ColdAudio extends EventTarget {
    constructor(){super();this.state='suspended';context=this;}
    resume(){
      return this.pending ??= new Promise(resolve=>{finishResume=()=>{
        this.state='running';this.dispatchEvent(new Event('statechange'));resolve();
      };});
    }
  }
  const bt=fakeBluetooth(),r=rig({bluetooth:bt.bluetooth,audioContextClass:ColdAudio});
  const connect=r.click('connect-bluetooth');
  await r.flush();
  assert(context && finishResume,'Connect must request audio permission in the click handler');
  assert.equal(r.score.context,undefined,'a suspended context cannot drive the audio clock');
  finishResume();await connect;await r.flush();
  bt.notify({seq:1,fsr:900});
  assert.equal(r.score.context,context);
  assert.equal(r.score.runs.length,1);
  assert(r.score.cues.get('pinch')[0]>0);
  await r.click('connect-bluetooth');
});

test('a blocked audio start exposes Resume and retries with the same Bluetooth connection',async()=>{
  let allowSound=false;
  class BlockedAudio extends EventTarget {
    constructor(){super();this.state='suspended';}
    resume(){
      if(!allowSound)return new Promise(()=>{});
      this.state='running';this.dispatchEvent(new Event('statechange'));
      return Promise.resolve();
    }
  }
  const bt=fakeBluetooth(),r=rig({bluetooth:bt.bluetooth,audioContextClass:BlockedAudio});
  await r.click('connect-bluetooth');
  for(let seq=1;seq<=9;seq++){
    bt.notify({seq});
    await r.advance(500);
  }
  assert.equal(r.score.runs.length,0);
  assert.equal(r.element('resume').hidden,false);
  assert.match(r.element('error').textContent,/Resume sound/);
  allowSound=true;
  await r.click('resume');await r.flush();
  bt.notify({seq:10,fsr:900});
  assert.equal(r.score.runs.length,1);
  assert.equal(r.score.cues.get('pinch')[0],1);
  assert.equal(bt.bluetooth.requests.length,1);
  await r.click('connect-bluetooth');
});

test('a temporary computer audio interruption recovers a latched Bluetooth gesture',async()=>{
  class RecoverableAudio extends EventTarget {
    constructor(){super();this.state='running';}
    async resume(){this.state='running';this.dispatchEvent(new Event('statechange'));}
  }
  const bt=fakeBluetooth(),r=rig({bluetooth:bt.bluetooth,audioContextClass:RecoverableAudio});
  await r.click('connect-bluetooth');await r.flush();
  bt.notify({seq:1,fsr:900});
  const ctx=r.score.context;
  ctx.state='suspended';ctx.dispatchEvent(new Event('statechange'));
  await r.advance(200);
  bt.notify({seq:2,fsr:0});await r.flush();
  assert.equal(ctx.state,'running');
  assert.equal(r.score.runs.length,1);
  assert.equal(r.score.cues.get('pinch')[0],1);
  assert(r.element('resume').hidden);
  await r.click('connect-bluetooth');
});

test('a hidden Bluetooth page plays fresh gestures, honors Stop and silences on link loss',async()=>{
  const bt=fakeBluetooth(),r=rig({bluetooth:bt.bluetooth});
  await r.click('connect-bluetooth');await r.flush();
  bt.notify({seq:1,fsr:900});
  r.window.document.hidden=true;
  r.window.document.dispatchEvent(new Event('visibilitychange'));
  assert(r.score.gain>0);
  bt.notify({seq:2,flags:3,a:[8192,0,14189]});
  for(const name of ['pinch','tilt','touch'])assert(r.score.cues.get(name)[0]>0,name);
  await r.advance(180);
  bt.notify({seq:3,fsr:0});
  bt.notify({seq:4,fsr:900});
  assert.equal(r.score.cues.get('pinch')[0],0,'a second tap turns the arpeggio off in the background');

  r.click('stop');
  bt.notify({seq:5,flags:3});
  assert(!r.state().chime);assert.equal(r.score.gain,0);
  r.window.document.hidden=false;
  r.window.document.dispatchEvent(new Event('visibilitychange'));
  r.click('resume');await r.flush();
  r.window.document.hidden=true;
  r.window.document.dispatchEvent(new Event('visibilitychange'));
  bt.notify({seq:6,fsr:900,flags:3});
  assert(r.state().pinching && r.state().chime && r.score.gain>0);
  bt.device.gatt.disconnect();await r.flush();
  bt.notify({seq:7,fsr:900,flags:3});
  assert(!r.connected() && !r.state().pinching && !r.state().chime);
  assert.equal(r.score.gain,0);
});
