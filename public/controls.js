const $ = id => document.getElementById(id);
const clip = value => Math.max(0, Math.min(1, value));
const hands = {pinch:new Map(), touch:new Set(), tilt:new Map()};
const keys = new Map();
let playingDemo=false, oldTilt=0;

function setTilt(value,motion=0) {
  band.setTilt(value,motion);
  $('tilt').value=Math.round(band.state.tilt*100);
}
function clearHands() {
  Object.values(hands).forEach(group=>group.clear());
  band.setPinch(false);band.setChime(false);
}
function stopScore(restore=true) {
  if (!playingDemo) return;
  playingDemo=false;band.stop();
  setTilt(restore?oldTilt:0);
  $('ensemble').setAttribute('aria-pressed','false');
  $('ensemble-text').textContent='Play demo';
}
function manual() {
  if (window.mosbolHardware?.connected) return false;
  stopScore();
  return band.activate();
}
function spinBall(on,id) {
  if (on) {if (!manual()) return;hands.touch.add(id);}
  else if (!hands.touch.delete(id)) return;
  band.setChime(hands.touch.size>0);
}
function tiltBall(on,id,amount=0) {
  if(on) {
    if(!hands.tilt.has(id)&&!manual())return;
    hands.tilt.delete(id);hands.tilt.set(id,Math.max(-1,Math.min(1,amount)));
  } else if(!hands.tilt.delete(id))return;
  setTilt([...hands.tilt.values()].pop()??0);
}
function squeezeBall(on,id,pressure) {
  if (on) {
    if (!hands.pinch.has(id) && !manual()) return;
    hands.pinch.set(id,clip(pressure));
  } else if (!hands.pinch.delete(id)) return;
  band.setPinch(hands.pinch.size>0,Math.max(0,...hands.pinch.values()));
}
function stopAll() {
  window.mosbolHardware?.pause();
  stopScore(false);keys.clear();clearHands();band.stop();setTilt(0);
  window.dispatchEvent(new Event('mosbolstop'));
}
function runScore() {
  if (window.mosbolHardware?.connected) return;
  if (playingDemo) {stopScore();return;}
  oldTilt=band.state.tilt;clearHands();band.stop();
  window.dispatchEvent(new Event('mosbolstop'));
  if (!band.activate('demo')) return;
  playingDemo=true;
  $('ensemble').setAttribute('aria-pressed','true');
  $('ensemble-text').textContent='Stop demo';
}
window.addEventListener('mosbolvisual',()=>{
  $('tilt').value=Math.round(band.state.tilt*100);
});
window.addEventListener('mosbolerror',()=>{if(playingDemo)stopScore(false);});
$('ensemble').onclick=runScore;
$('stop').onclick=stopAll;
$('mute').onclick=()=>{
  band.volume(band.state.volume,!band.state.muted);
  $('mute').setAttribute('aria-pressed',String(band.state.muted));
  $('mute').setAttribute('aria-label',band.state.muted?'Unmute sound':'Mute sound');
  $('speaker-waves').setAttribute('d',band.state.muted?'M17 9l5 6m0-6l-5 6':'M16 8c2 2 2 6 0 8m3-11c4 4 4 10 0 14');
};
$('volume').oninput=e=>band.volume(Number(e.target.value)/100,band.state.muted);
const mixNames=Object.keys(band.mixDefaults);
try {
  const saved=JSON.parse(localStorage.getItem('plantband.sonicmix.v1'));
  for (const name of mixNames) if (typeof saved?.[name]==='number') band.setMix(name,saved[name]);
} catch (_) { /* Use the default balance if browser storage is unavailable. */ }
function saveMix() {
  try { localStorage.setItem('plantband.sonicmix.v1',JSON.stringify(band.mix)); } catch (_) {}
}
for (const name of mixNames) {
  const slider=$('mix-'+name);
  slider.value=Math.round(band.mix[name]*100);
  slider.oninput=()=>{band.setMix(name,Number(slider.value)/100);saveMix();};
}
$('reset-mix').onclick=()=>{
  for (const name of mixNames) {
    band.setMix(name,band.mixDefaults[name]);
    $('mix-'+name).value=Math.round(band.mix[name]*100);
  }
  saveMix();
};
$('tilt').oninput=e=>{
  const value=Number(e.target.value)/100;
  if(manual())setTilt(value);
};
function bindPad(el,down,move,up) {
  const captured=new Set();
  window.addEventListener('mosbolstop',()=>captured.clear());
  el.addEventListener('pointerdown',e=>{
    if(e.button!==0)return;
    e.preventDefault();el.focus({preventScroll:true});
    el.setPointerCapture(e.pointerId);captured.add(e.pointerId);down(e);
  });
  el.addEventListener('pointermove',e=>{if(captured.has(e.pointerId))move?.(e);});
  for(const event of ['pointerup','pointercancel','lostpointercapture']) {
    el.addEventListener(event,e=>{if(captured.delete(e.pointerId))up(e);});
  }
}
function relativeX(el,e) {
  const box=el.getBoundingClientRect();
  return clip((e.clientX-box.left)/box.width);
}
function padPressure(e) {
  return e.pointerType==='pen'&&e.pressure>0?e.pressure:Math.max(.15,relativeX($('pinch'),e));
}
const pinchMove=e=>squeezeBall(true,e.pointerId,padPressure(e));
bindPad($('pinch'),pinchMove,pinchMove,e=>squeezeBall(false,e.pointerId));
bindPad($('touch'),e=>spinBall(true,e.pointerId),null,e=>spinBall(false,e.pointerId));

// Also support assistive technology that activates a button through a click alone.
const actions={pinch:squeezeBall,touch:spinBall};
for(const name of ['pinch','touch']) {
  $(name).onclick=e=>{
    if(e.detail!==0)return;
    const id=Symbol(name);
    actions[name](true,id,.65);
    setTimeout(()=>actions[name](false,id),500);
  };
}
const shortcuts={KeyF:'pinch',KeyC:'touch'};
window.addEventListener('keydown',e=>{
  if(e.ctrlKey||e.metaKey||e.altKey)return;
  if(e.code==='Escape') {e.preventDefault();stopAll();return;}
  const focused=document.activeElement.id;
  const local=(e.code==='Space'||e.code==='Enter')&&actions[focused];
  const name=local?focused:shortcuts[e.code];
  if(name) {
    e.preventDefault();if(e.repeat)return;
    keys.set(e.code,name);
    actions[name](true,e.code,e.shiftKey?1:.65);
  }
});
window.addEventListener('keyup',e=>{
  const name=keys.get(e.code);
  if(name) {e.preventDefault();actions[name](false,e.code);keys.delete(e.code);}
});
// The Bluetooth instrument remains playable when its page is in the background.
function releaseOnFocusLoss() {
  if (!window.mosbolHardware?.bluetoothActive) stopAll();
}
window.addEventListener('blur',releaseOnFocusLoss);
document.addEventListener('visibilitychange',()=>{if(document.hidden)releaseOnFocusLoss();});

window.addEventListener('spinchange',()=>{
  const touched=band.state.chime;
  $('touch').setAttribute('aria-pressed',String(touched));
  $('spin-status').textContent=touched?'Spinning':'Spin the ball';
});

function updateControls() {
  for(const [name,on] of [['pinch',band.state.pinching],['bass',band.bassPlaying]]) {
    document.querySelector('.channel.'+name).classList.toggle('active',on);
  }
}
setInterval(updateControls,65);
