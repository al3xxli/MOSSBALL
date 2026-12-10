const band = (() => {
  const state = {tilt:0, motion:0, force:0, pinching:false, chime:false, muted:false, volume:0.65};
  const mixDefaults = Object.freeze({keys:1, pad:1, drums:1});
  const mix = {...mixDefaults};
  const clamp = value => Math.max(0, Math.min(1, value));
  let context, loading, host, mode = 'off', ready = false, generation = 0;
  let adaptive = false;
  let resumeTask = null;
  let calibrationQuiet = false;
  let jobs = Promise.resolve();
  const sent = new Map();

  function message(text) {
    const el = document.getElementById('score-status');
    el.textContent = text;
    el.hidden = !text;
  }
  function contact(on) {
    if (state.chime === on) return;
    state.chime = on;
    window.dispatchEvent(new Event('spinchange'));
  }
  function showDemo(pinch, tilt, touch) {
    if (mode !== 'demo') return;
    state.force = pinch; state.pinching = pinch > 0;
    state.tilt = tilt; contact(touch > 0);
    window.dispatchEvent(new Event('mosbolvisual'));
  }
  function reportError(error) {
    const el = document.getElementById('error');
    el.hidden = false;
    el.textContent = 'Audio: ' + (error.message || error);
    window.dispatchEvent(new Event('mosbolerror'));
    stop();
  }
  function send(name, value) {
    if (!ready || mode !== 'manual' || context.state !== 'running') return;
    const previous = sent.get(name);
    if (previous !== undefined && (previous === value ||
        (previous !== 0 && value !== 0 && Math.abs(value - previous) < 0.01))) return;
    host.cue(name,[value]);
    sent.set(name,value);
  }
  function sendInputs() {
    send('pinch',state.pinching ? state.force : 0);
    send('tilt',Math.abs(state.tilt));
    send('touch',Number(state.chime));
  }
  // Start resume() on the click, and wait for it before booting the audio worklet.
  // Browsers can leave its promise pending until a fresh user gesture.
  function resumeContext(owner) {
    if (owner.state === 'running') return Promise.resolve();
    if (resumeTask) return resumeTask;
    let timer;
    const deadline = new Promise((_,reject) => {
      timer = setTimeout(() => reject(Error('Computer audio is paused. Click Resume sound.')),4000);
    });
    const pending = Promise.race([owner.resume(),deadline]).then(() => {
      if (owner.state !== 'running') throw Error('Computer audio is paused. Click Resume sound.');
    }).finally(() => {
      clearTimeout(timer);
      if (resumeTask === pending) resumeTask = null;
    });
    resumeTask = pending;
    return pending;
  }

  function releaseHost() {
    host?.dispose?.();
    host = null;
    loading = null;
    // A crashed worker may never resolve a run already in progress.
    jobs = Promise.resolve();
  }

  function unlock() {
    if (location.protocol === 'file:') {
      reportError('Open this instrument on localhost or HTTPS. The Setup page has the local server command.');
      return false;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!context || context.state === 'closed') {
        releaseHost();
        resumeTask = null;
        const owner = new AC({latencyHint:'balanced'});
        context = owner;
        owner.addEventListener?.('statechange', () => {
          if (owner !== context) return;
          if (owner.state === 'closed') {
            releaseHost();
            if (mode !== 'off') reportError('Computer audio closed. Click Resume sound.');
          } else if (ready && owner.state !== 'running') {
            const token = generation;
            resumeContext(owner).catch(error => {
              if (owner === context && token === generation && owner.state !== 'running') reportError(error);
            });
          }
        });
      }
      // loadScore() and activate() surface failures of the same resume attempt.
      if (context.state !== 'running') resumeContext(context).catch(() => {});
      return true;
    } catch (error) { reportError(error); return false; }
  }
  function loadScore(manual = true) {
    const useAdaptive = manual && typeof openAdaptiveMosbolScore === 'function';
    if (loading && useAdaptive !== adaptive) releaseHost();
    if (loading) return loading;
    adaptive = useAdaptive;
    const owner = context;
    const factory = adaptive ? openAdaptiveMosbolScore : openMosbolScore;
    const open = () => Promise.resolve(factory(owner,showDemo,error => {
      if (loading === pending && mode !== 'off') reportError(error);
    },error => {
      if (loading !== pending) return;
      releaseHost();
      if (mode !== 'off') reportError(error || 'The computer audio engine stopped. Click Resume sound.');
    }));
    const start = owner.state === 'running' ? open() : resumeContext(owner).then(open);
    const pending = start.then(result => {
      if (loading !== pending || owner !== context || owner.state === 'closed') {
        result.dispose?.();
        throw Error('Audio session was replaced.');
      }
      host = result;
      return result;
    }).catch(error => {
      if (loading === pending) loading = null;
      throw error;
    });
    loading = pending;
    return pending;
  }
  // Load the silent engine while the Bluetooth chooser is open. Only activate()
  // starts the music, after notifications have been subscribed successfully.
  function prepare() {
    if (!unlock()) return false;
    if (mode !== 'demo') loadScore().catch(() => {}); // Keep an active demo until the chooser succeeds.
    return true;
  }
  function activate(nextMode = 'manual') {
    if (!unlock()) return false;
    try {
      if (mode === nextMode) return true;
      if (mode !== 'off') host?.stop();
      const token = ++generation;
      mode = nextMode;
      ready = false;
      sent.clear();
      document.getElementById('error').hidden = true;
      if (!host) message('Starting computer audio…');
      const pending = loadScore(nextMode !== 'demo');
      jobs = jobs.then(async () => {
        const engine = await pending;
        if (token !== generation) return;
        if (context.state !== 'running') await resumeContext(context);
        if (token !== generation) return;
        await engine.run(nextMode === 'demo', Object.values(mix));
        if (token === generation && context.state !== 'running') await resumeContext(context);
        if (token !== generation) { engine.stop(); return; }
        ready = true;
        updateOutput();
        engine.cue('mix', Object.values(mix));
        sendInputs();
        message('');
      }).catch(error => { if (token === generation) reportError(error); });
      return true;
    } catch (error) { reportError(error); return false; }
  }
  function setPinch(on, pressure = state.force) {
    state.pinching = on; state.force = on ? clamp(pressure) : 0;
    send('pinch',state.force);
  }
  function setChime(on) { contact(on); send('touch',Number(on)); }
  function setTilt(value, motion = 0) {
    state.tilt = Math.max(-1,Math.min(1,value)); state.motion = clamp(motion);
    send('tilt',Math.abs(state.tilt));
  }
  function stop() {
    generation++;
    const wasPlaying = mode !== 'off';
    mode = 'off'; ready = false; calibrationQuiet = false; sent.clear();
    if (wasPlaying) host?.stop();
    setPinch(false,0); setChime(false); setTilt(0);
    message('');
  }
  function setMix(name, value) {
    if (!Object.prototype.hasOwnProperty.call(mix,name) || !Number.isFinite(value)) return;
    mix[name] = clamp(value);
    if (ready) host.cue('mix',Object.values(mix));
  }
  function updateOutput() {
    if (ready) host.volume(state.muted || calibrationQuiet ? 0 : state.volume);
  }
  function setCalibrationQuiet(quiet) {
    calibrationQuiet = quiet;
    updateOutput();
  }
  function volume(value, muted) {
    state.volume = clamp(value); state.muted = muted;
    updateOutput();
  }
  // Repeat the current values in case a listener was starting when a gesture arrived.
  setInterval(() => {
    if (ready && mode === 'manual') { sent.clear(); sendInputs(); }
  },500);
  return {state, unlock, prepare, activate, setPinch, setChime, setTilt, stop, setMix, setCalibrationQuiet, volume, mixDefaults,
    get mix() { return {...mix}; }, get bassPlaying() { return Math.abs(state.tilt) > 0.01; }};
})();
