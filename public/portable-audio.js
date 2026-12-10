// The hardware and mouse instruments can also play through standard Web Audio nodes.
// Keep the score's tempo, chord progression, independent parts and mixer controls.
function openPortableMosbolScore(context) {
  const chords = [[57,60,64],[53,57,60],[60,64,67],[55,59,62]];
  const arp = [0,1,2,3,5,3,2,1];
  const stepTime = 60 / 96 / 4;
  const hz = note => 440 * Math.pow(2,(note-69)/12);
  let master, buses, padGain, padVoices, clock, timer, nextStep;
  let pinch = 0, tilt = 0, spin = 0;
  const noise = context.createBuffer(1,Math.ceil(context.sampleRate * 0.14),context.sampleRate);
  const samples = noise.getChannelData(0);
  for (let i=0; i<samples.length; i++) samples[i] = Math.random()*2-1;

  function gainTo(target, initial) {
    const node = context.createGain();
    node.gain.value = initial;
    node.connect(target);
    return node;
  }
  function ramp(node, value) {
    const now = context.currentTime;
    node.gain.cancelScheduledValues(now);
    node.gain.setTargetAtTime(value,now,0.018);
  }
  function pluck(target, type, frequency, endFrequency, amplitude, at, duration) {
    const voice = context.createOscillator();
    const level = gainTo(target,0);
    voice.type = type;
    voice.frequency.setValueAtTime(frequency,at);
    if (endFrequency) voice.frequency.exponentialRampToValueAtTime(endFrequency,at+duration);
    level.gain.setValueAtTime(0.0001,at);
    level.gain.exponentialRampToValueAtTime(amplitude,at+0.006);
    level.gain.exponentialRampToValueAtTime(0.0001,at+duration);
    voice.connect(level);
    voice.onended = () => {voice.disconnect();level.disconnect();};
    voice.start(at);voice.stop(at+duration);
  }
  function percussion(at, snap) {
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const level = gainTo(buses[2],0);
    const length = snap ? 0.105 : 0.045;
    source.buffer = noise;
    filter.type = 'highpass';
    filter.frequency.value = snap ? 1500 : 7200;
    level.gain.setValueAtTime(snap ? 0.23 : 0.09,at);
    level.gain.exponentialRampToValueAtTime(0.0001,at+length);
    source.connect(filter).connect(level);
    source.onended = () => {source.disconnect();filter.disconnect();level.disconnect();};
    source.start(at);source.stop(at+length);
  }
  function schedule() {
    const now = context.currentTime;
    // If the browser delayed our timer, continue on the current beat without replaying a backlog.
    nextStep = Math.max(nextStep,Math.ceil((now-clock)/stepTime-0.1));
    while (clock+nextStep*stepTime < now+0.11) {
      const at = Math.max(now,clock+nextStep*stepTime);
      const bar = Math.floor(nextStep/16);
      const chord = chords[bar%chords.length];
      const step = nextStep%16;
      for (let i=0; i<3; i++) padVoices[i].frequency.setValueAtTime(hz(chord[i]),at);
      if (pinch>0) {
        const degree = arp[step%arp.length];
        pluck(buses[0],'triangle',hz(chord[degree%3]+(degree>=3 ? 12 : 0)),0,0.3*pinch,at,0.15);
        if (step===0 && pinch>0.4)
          for (const note of chord) pluck(buses[0],'sine',hz(note),0,0.055*pinch,at,0.6);
      }
      if (spin>0) {
        if (step===0 || step===6 || step===8) pluck(buses[2],'sine',130,44,0.40,at,0.16);
        percussion(at,step===4 || step===12);
      }
      nextStep++;
    }
  }
  function stop() {
    if (!master) return;
    clearInterval(timer);
    master.disconnect();
    for (const voice of padVoices) { voice.stop();voice.disconnect(); }
    for (const bus of buses) bus.disconnect();
    padGain.disconnect();
    master = null;
    pinch = tilt = spin = 0;
  }
  return {
    run(demo, mix) {
      stop();
      master = gainTo(context.destination,0);
      buses = mix.map(value => gainTo(master,value));
      padGain = gainTo(buses[1],0);
      padVoices = chords[0].map(note => {
        const voice = context.createOscillator();
        voice.type = 'triangle';
        voice.frequency.value = hz(note);
        voice.connect(padGain);voice.start();
        return voice;
      });
      nextStep = 0;clock = context.currentTime;
      schedule();timer = setInterval(schedule,40);
    },
    cue(name, values) {
      if (!master) return;
      const value = values[0];
      if (name==='pinch') pinch=value;
      if (name==='touch') spin=value;
      if (name==='tilt' && tilt!==value) {tilt=value;ramp(padGain,tilt*0.14);}
      if (name==='mix') values.forEach((v,i) => ramp(buses[i],v));
    },
    volume(value) { if (master) ramp(master,value); },
    stop, dispose:stop
  };
}

// Start loading the original score during the chooser. A slow or failed backend can
// yield to local synthesis without taking ownership of the Bluetooth connection.
function openAdaptiveMosbolScore(context, onVisual, onError, onFatal) {
  let full, portable, active, pendingRun, running=false, disposed=false;
  let levels, volume=0, revision=0;
  const cues = new Map();
  const supported = context.audioWorklet && typeof WebAssembly==='object' &&
    typeof WebAssembly.Tag==='function' && typeof AbortController==='function';
  const lifetime = supported ? new AbortController() : null;

  function finish(error) {
    if (!pendingRun) return;
    const {resolve,reject,timer} = pendingRun;
    pendingRun = null;
    clearTimeout(timer);
    if (error) reject(error); else resolve();
  }
  function usePortable() {
    if (disposed || !running || (portable && active===portable)) return;
    try {
      lifetime?.abort();
      full?.dispose();full=null;
      portable = portable || openPortableMosbolScore(context);
      active = portable;
      portable.run(false,levels);
      portable.volume(volume);
      for (const [name,values] of cues) portable.cue(name,values);
      finish();
    } catch (error) {
      if (pendingRun) finish(error); else onFatal(error);
    }
  }
  function fullFailed() {
    if (running) usePortable();
    else { lifetime?.abort();full?.dispose();full=null; }
  }
  const preload = supported ? Promise.resolve().then(() =>
    openMosbolScore(context,onVisual,fullFailed,fullFailed,lifetime.signal)
  ).then(result => {
    if (disposed || lifetime.signal.aborted) {result.dispose();return null;}
    full = result;return result;
  }).catch(() => null) : Promise.resolve(null);

  function stop() {
    revision++;running=false;
    active?.stop();
    active=null;
    cues.clear();volume=0;
    finish();
  }
  return {
    run(demo, mix) {
      stop();
      const token = revision;
      running=true;levels=mix.slice();
      return new Promise((resolve,reject) => {
        pendingRun={resolve,reject,timer:setTimeout(usePortable,3000)};
        if (!supported || portable || lifetime.signal.aborted) {usePortable();return;}
        preload.then(async result => {
          if (disposed || revision!==token || portable) return;
          if (!result) {usePortable();return;}
          active = result;
          await result.run(false,levels);
          if (revision===token && !portable) finish();
        }).catch(() => {if (revision===token) usePortable();});
      });
    },
    cue(name, values) { cues.set(name,values);active?.cue(name,values); },
    volume(value) { volume=value;active?.volume(value); },
    stop,
    dispose() {
      if (disposed) return;
      disposed=true;stop();lifetime?.abort();full?.dispose();portable?.dispose();
    }
  };
}
