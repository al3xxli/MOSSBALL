// The score runs in Sonic Pi's Ruby VM; the Web Audio node only sets master volume.
async function openMosbolScore(context, onVisual, onError, onFatal, signal) {
  const root = new URL('./vendor/sonic-pi/', document.baseURI).href;
  let worker, engine, master, session, rejectStage;
  let disposed = false;
  let score;

  // A terminated worker can leave both engine.init() and the first run RPC pending.
  // Only one stage is outstanding because the caller serializes score runs.
  async function waitFor(task, ms, failure) {
    let timer;
    const deadline = new Promise((_, reject) => {
      rejectStage = reject;
      timer = setTimeout(() => reject(Error(failure)),ms);
    });
    try { return await Promise.race([task,deadline]); }
    finally { clearTimeout(timer); rejectStage = null; }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort',dispose);
    rejectStage?.(Error('Audio session was replaced.'));
    worker?.removeEventListener('error',backendFailed);
    engine?.node?.input?.removeEventListener?.('processorerror',backendFailed);
    master?.disconnect();
    if (!worker && session) session.stop();
    worker?.terminate();
    engine?.destroy().catch(() => {});
  }
  function failHost(error) {
    if (disposed) return;
    rejectStage?.(error);
    dispose();
    if (session) onFatal(error);
  }
  function backendFailed() {
    failHost(Error('The computer audio engine stopped. Click Resume sound.'));
  }

  try {
    if (signal?.aborted) throw Error('Audio session was replaced.');
    signal?.addEventListener('abort',dispose,{once:true});
    const assets = Promise.all([
      import(root + 'sonic_pi.js'),
      fetch('./score/mosbol.rb?v=linked-haptics-1',{signal}).then(response => {
        if (!response.ok) throw Error('Could not load mosbol.rb');
        return response.text();
      })
    ]);
    const [api, source] = await waitFor(assets,45000,'The score did not load. Click Resume sound.');
    if (disposed) throw Error('Audio session was replaced.');
    score = source;
    // Own the worker even before it sends ready, so a stalled first load can be released.
    if (typeof Worker === 'function') {
      try { worker = new Worker(root + 'live-worker.js',{type:'module',name:'sonic-pi runtime'}); }
      catch { /* loadLiveRuntime also supports running on the page. */ }
    }
    const runtime = await waitFor(api.loadLiveRuntime(root,{worker}),45000,
      'The sound runtime did not start. Click Resume sound.');
    if (disposed) throw Error('Audio session was replaced.');
    worker = runtime.worker;
    worker?.addEventListener('error',backendFailed);
    const boot = api.bootEngine({
      audioContext:context, autoConnect:false, gamepad:false,
      synthdefBaseURL:root + 'engine/synthdefs/'
    }, {runtime, beforeInit(candidate) {
      if (disposed) throw Error('Audio session was replaced.');
      engine = candidate;
    }}).then(result => {
      if (disposed) {
        result.destroy().catch(() => {});
        throw Error('Audio session was replaced.');
      }
      return result;
    });
    engine = await waitFor(boot,45000,'The computer audio engine did not start. Click Resume sound.');
    engine.node.input?.addEventListener?.('processorerror',backendFailed);
    master = context.createGain();
    master.gain.value = 0;
    engine.node.connect(master).connect(context.destination);
    // In postMessage mode, wait for the first worklet clock snapshot before running a job.
    const deadline = performance.now() + 8000;
    while (engine.clock.now() < 2208988800) {
      if (disposed || context.state === 'closed' || performance.now() >= deadline)
        throw Error('The computer audio clock did not start. Click Resume sound.');
      await new Promise(resolve => setTimeout(resolve,20));
    }
    if (disposed) throw Error('The computer audio engine stopped during startup.');
    session = api.createLiveSession(runtime,engine,{
      error(record) {
        if (disposed) return;
        const detail = record.message || String(record);
        if (record.class === 'LoadError') failHost(Error(detail));
        else onError(detail);
      },
      record(record,time,stale) {
        if (!disposed && !stale && record.kind === 'cue' && record.address?.endsWith('/mosbol_visual')) {
          const values = String(record.val).match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi);
          if (values?.length === 3) onVisual(...values.map(Number));
        }
      }
    });
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    dispose,
    async run(demo, levels) {
      const prelude = 'set :browser_manual, ' + !demo + '\nset :browser_mix, [' + levels.join(',') + ']\n';
      try {
        return await waitFor(session.run(prelude + score),30000,
          'The sound runtime did not start the score. Click Resume sound.');
      } catch (error) { failHost(error); throw error; }
    },
    cue(name, values) { session.cue('/osc:localhost:0/mosbol/' + name, values); },
    volume(gain) { master.gain.setTargetAtTime(gain, context.currentTime, 0.008); },
    stop() {
      if (disposed) return;
      master.gain.cancelScheduledValues(context.currentTime);
      master.gain.setValueAtTime(0,context.currentTime);
      session.stop();
    }
  };
}
