/* USB and Bluetooth readings stay on this laptop. The browser owns Sonic Pi score. */
window.mosbolHardware = (() => {
  'use strict';
  const button=$('connect'),bluetoothButton=$('connect-bluetooth'),status=$('connection-status'),resume=$('resume');
  // Must match BLE_SERVICE_UUID and BLE_READINGS_UUID in MOSBOL.ino.
  const BLE_SERVICE='2b282183-b383-4466-82bf-590c4f313309';
  const BLE_READINGS='74f478bb-8a74-4da3-90b3-2cf77eb1df89';
  const storageKey='plantband.calibration.v3';
  const channelKey='plantband.channels.v2';
  const enabled={pinch:true,tilt:true,touch:true};
  try {
    const config=JSON.parse(localStorage.getItem(channelKey));
    if(config && Object.keys(enabled).every(key=>typeof config[key]==='boolean')) {
      for(const key of Object.keys(enabled))enabled[key]=config[key];
    }
    else {
      const old=JSON.parse(localStorage.getItem('plantband.channels.v1'));
      if(old)for(const key of ['pinch','touch'])if(typeof old[key]==='boolean')enabled[key]=old[key];
    }
  }catch {}
  function stored(key) {
    try {return JSON.parse(localStorage.getItem(key));} catch {return null;}
  }
  const saved=stored(storageKey);
  const calibration=MosbolSensors.validCalibration(saved)?saved:
    MosbolSensors.migrateCalibration(stored('plantband.calibration.v2')??stored('plantband.calibration.v1'));
  const mapper=new MosbolSensors.Mapper(calibration);
  const zero=$('zero-sensors'),feedback=$('zero-status');
  const ranges=Array.from(document.querySelectorAll('[data-range]'));
  const switches=Array.from(document.querySelectorAll('[data-channel]'));
  const restHint='Sound plays through this computer. Tap the FSR to start or stop the arpeggio. Tilt or spin for the other sounds.';
  let learnRest=!MosbolSensors.validCalibration(saved) && !stored('plantband.calibration.v2') && !stored('plantband.calibration.v1');
  let restWindow=null;
  let droppedDevice=null;

  // Play immediately with the default mapping. Capture the first quiet, unpressed
  // pose opportunistically. A held squeeze or spin must never become the new zero.
  function learnBluetoothRest(frame,time) {
    if (!learnRest || session.kind!=='bluetooth') return;
    if (!frame.imu || frame.touch || frame.pwm>0 || frame.fsr>32 || Math.hypot(...frame.g)>900) {
      restWindow=null;
      return;
    }
    if(!restWindow)restWindow=new MosbolSensors.RestWindow(time,{pinch:true,tilt:true},mapper.calibration);
    const result=restWindow.add(frame,time);
    if (!result) return;
    restWindow=null;
    if (result.calibration) {
      saveCalibration(result.calibration,restHint);
    }
  }
  let session=null,busy=false,paused=false,latest=null,lastFrame=0,lastUI=0,stale=false;
  let zeroing=null;
  const BLE_GRACE_MS = 2500;
  const streamTimeout = () => session?.kind === 'bluetooth' ? BLE_GRACE_MS : 1000;
  const fresh=()=>latest && performance.now()-lastFrame < streamTimeout();
  function zeroControls() {
    const boardTilt=latest?.pwm!==undefined;
    const canZero=boardTilt?enabled.pinch:Object.values(enabled).some(Boolean);
    zero.disabled=!session || session.closing || !fresh() || !!zeroing || !canZero;
    zero.textContent=zeroing?'Measuring…':boardTilt?'Zero squeeze':'Zero sensors';
    $('tilt-range').hidden=$('browser-tilt-reading').hidden=boardTilt;
    $('tilt-range-help').hidden=boardTilt;
    for(const el of [...ranges,...switches])el.disabled=!!zeroing;
  }
  function saveCalibration(next,success) {
    learnRest=false;restWindow=null;
    mapper.calibration=next; mapper.reset();
    try {localStorage.setItem(storageKey,JSON.stringify(next));feedback.textContent=success;}
    catch {feedback.textContent=success+' Saved for this session only.';}
  }
  function cancelZero(reason) {
    if (!zeroing) return;
    zeroing=null;
    band.setCalibrationQuiet(false);
    feedback.textContent=reason+' Previous calibration kept.';
    zeroControls();
  }
  function sampleZero(frame,time) {
    const result=zeroing.add(frame,time);
    if (!result) return;
    if (result.error) {
      cancelZero(result.error+' Try Zero sensors again.');
      return;
    }
    zeroing=null;
    saveCalibration(result.calibration,frame.pwm!==undefined?'Squeeze zero saved.':'Zeroed. The current resting position is silent.');
    band.setCalibrationQuiet(false);
    zeroControls();
  }
  function message(text) {if(status.textContent!==text)status.textContent=text;}
  let arpeggioOn = false;
  let tapArmed = true;
  let releasedAt = null;
  const RELEASE_MS = 120;

  function resetTap() {
    arpeggioOn = false;
    tapArmed = true;
    releasedAt = null;
    if (session) $('fsr-action').textContent = 'Tap to start arpeggio';
  }
  function readTap(pressed, time) {
    if (pressed) {
      if (tapArmed) arpeggioOn = !arpeggioOn;
      tapArmed = false;
      releasedAt = null;
    } else {
      if(releasedAt===null)releasedAt=time;
      if (time - releasedAt >= RELEASE_MS) tapArmed = true;
    }
  }
  function silence(keepTap=false) {
    if (!keepTap) resetTap();
    mapper.reset();band.stop();setTilt(0);
  }
  function controls(connected) {
    document.body.classList.toggle('hardware',connected);
    for(const id of ['ensemble','pinch','touch','tilt'])$(id).disabled=connected;
    $('sensor-setup').hidden=!connected;
    // While connected, the button for the link in use becomes Disconnect; the other hides.
    const kind=connected?session?.kind:null;
    button.textContent=kind==='usb'?'Disconnect':'Connect Feather (USB)';
    bluetoothButton.textContent=kind==='bluetooth'?'Disconnect':'Connect Feather (Bluetooth)';
    button.hidden=kind==='bluetooth';bluetoothButton.hidden=kind==='usb';
    resume.hidden=!connected||!paused;
    zero.hidden=feedback.hidden=!connected;
    $('fsr-action').textContent = connected ? 'Tap to start arpeggio' : 'Squeeze the ball';
    zeroControls();
  }
  function report() {
    if(!session)return;
    if(!latest)message(stale ? 'No moss ball readings. Check power and connection. Upload the moss ball sketch if needed.' : 'Waiting for the moss ball sketch.');
    else if(zeroing)message('Zeroing sensors…');
    else if(stale)message(session.kind==='bluetooth'?'Readings stopped. Bring the ball closer or check its battery.':'Readings stopped. Check the USB cable or sketch.');
    else if(enabled.tilt&&latest.v<2)message('Upload the moss ball sketch for tilt.');
    else if(enabled.tilt&&!latest.imu)message(paused?'Paused · MPU6050 missing':'Live · MPU6050 missing; check its wiring.');
    else if(!latest.mpr && enabled.touch)message(paused?'Paused · spin readings missing':'Live · spin readings missing; upload the moss ball sketch.');
    else if(!paused && !Object.values(enabled).some(Boolean))
      message('Enable a sensor in Sensor setup to hear sound.');
    else message(paused?'Paused':session.kind==='bluetooth'?'Bluetooth live · Sound on this computer':'Live');
    resume.hidden=!session||!paused||!!zeroing;
    resume.disabled=!fresh();
  }
  function apply(frame, newReading = false) {
    const input=mapper.update(frame);
    band.setTilt(enabled.tilt?input.tilt:0,enabled.tilt?input.motion:0);
    if (enabled.pinch && newReading) readTap(input.pinch,lastFrame);
    band.setPinch(enabled.pinch && arpeggioOn, 1);
    const label = arpeggioOn ? 'Tap to stop arpeggio' : 'Tap to start arpeggio';
    if ($('fsr-action').textContent !== label) $('fsr-action').textContent = label;
    band.setChime(enabled.touch&&input.touch);
  }
  function receive(frame,owner) {
    if(session!==owner||owner.closing)return;
    // Reject repeated packets. A sequence gap during zeroing cannot bridge an outage.
    if(latest?.seq===frame.seq)return;
    if(zeroing && latest && ((frame.seq-latest.seq)>>>0)>10) {
      cancelZero('The sensor stream skipped readings.');
    }
    const refreshUI = !latest || stale || frame.imu!==latest.imu || frame.mpr!==latest.mpr ||
      frame.v!==latest.v || (frame.pwm===undefined)!==(latest.pwm===undefined) || performance.now()-lastUI>=100;
    latest=frame;lastFrame=performance.now();stale=false;
    if (!zeroing && !paused) learnBluetoothRest(frame,lastFrame);
    if(zeroing)sampleZero(frame,lastFrame);
    if(!zeroing && !paused && (owner.kind==='bluetooth' || !document.hidden))apply(frame,true);
    if(refreshUI) {
      $('tilt').value=Math.round(band.state.tilt*100);
      lastUI=lastFrame;
      $('raw-fsr').textContent=frame.fsr;
      if(frame.pwm===undefined) {
        const pose=frame.imu?MosbolSensors.unit(frame.a):null;
        $('raw-tilt').textContent=pose?Math.round(MosbolSensors.angle(mapper.calibration.upright,pose))+'°':'—';
        $('raw-motor').textContent='Unavailable on this firmware';
      } else {
        $('raw-motor').textContent=Math.round(frame.pwm*100/255)+'%';
      }
      const motion=$('motion-readings');
      if(frame.v<2)motion.textContent='Upload the updated sketch to use MPU6050.';
      else if(!frame.imu)motion.textContent='MPU6050 not detected. Check the STEMMA QT cable.';
      else motion.textContent=frame.pwm===undefined?'MPU6050 connected.':'The Feather uses its power-on resting angle for both the motor and the pad.';
      $('touch-readings').textContent=frame.mpr?(frame.touch?'Spinning: drums on.':'Not spinning.'):'No spin readings. Upload the moss ball sketch.';
      zeroControls();report();
    }
  }
  async function read(owner) {
    const lines=new MosbolSensors.Lines(frame=>receive(frame,owner));
    const decoder=new TextDecoder();
    try {
      owner.reader=owner.port.readable.getReader();
      while(!owner.closing) {
        const {value,done}=await owner.reader.read();
        if(done)break;
        if(value)lines.push(decoder.decode(value,{stream:true}));
      }
    } catch {owner.failed=true;}
    finally {
      owner.reader?.releaseLock();owner.reader=null;
      if(!owner.closing)void disconnect('Feather disconnected. Connect again to play.');
    }
  }
  async function disconnect(text='Disconnected') {
    const owner=session;
    if(!owner||owner.closing)return;
    owner.closing=true;busy=true;lockButtons(true);
    silence();
    cancelZero('Feather disconnected.');
    try {
      await owner.close();
    } finally {
      if(session===owner)session=null;
      latest=null;paused=false;busy=false;stale=false;
      controls(false);lockButtons(false);message(text);
    }
  }
  function lockButtons(locked) {button.disabled=bluetoothButton.disabled=locked;}
  // Shared by USB and Bluetooth once the link is open and readings can arrive.
  function begin(owner) {
    resetTap();
    stopAll(); // Release every demo/keyboard/pointer voice before taking ownership.
    latest=null;restWindow=null;lastFrame=performance.now();stale=false;paused=false;
    $('raw-motor').textContent='Waiting for readings';
    $('touch-readings').textContent='Waiting for spin readings.';
    session=owner;
    feedback.textContent=restHint;
    controls(true);report();
    if(!band.activate())pause();
  }
  // USB IDs of the moss ball's ESP32 boards (and the original plant's UNO).
  // Opening the port usually restarts an ESP32; the sketch then needs ~1.5 s to
  // calibrate its gyro, well inside the 5 s wait for the first reading.
  const boardIds=[
    [0x1A86,0x55D4],  // WCH CH9102: Adafruit Feather ESP32 V2
    [0x1A86,0x7523],  // WCH CH340: many ESP32 dev boards
    [0x10C4,0xEA60],  // Silicon Labs CP210x: original Feather HUZZAH32 and others
    [0x303A,null],    // Espressif native USB (ESP32-S2/S3/C3)
    [0x239A,null],    // Adafruit native USB (Feather ESP32-S2/S3)
    [0x2341,0x0043],[0x2341,0x0001],[0x2A03,0x0043],[0x2A03,0x0001]  // Arduino UNO
  ];
  function knownBoard(info) {
    return boardIds.some(([vendor,product])=>info.usbVendorId===vendor && (product===null || info.usbProductId===product));
  }
  async function connect() {
    if(busy)return;
    if(session) {await disconnect();return;}
    if(!window.isSecureContext || !navigator.serial) {
      message('For USB, open this page in desktop Chrome or Edge using HTTPS or localhost.');return;
    }
    if(!band.unlock())return; // Keep the click's audio permission while the port chooser is open.
    busy=true;lockButtons(true);message('Choose the Feather\'s port.');
    let port,opened=false;
    try {
      // A single previously allowed board reconnects without the chooser; otherwise ask.
      const remembered=await navigator.serial.getPorts?.() || [];
      const boards=remembered.filter(candidate=>knownBoard(candidate.getInfo()));
      port=boards.length===1?boards[0]:await navigator.serial.requestPort();
      await port.open({baudRate:115200});opened=true;
      if(!port.readable)throw new Error('No readable port');
      const owner={kind:'usb',port,reader:null,closing:false};
      owner.close=async()=>{
        await owner.reader?.cancel().catch(()=>{});
        await owner.task;
        await port.close().catch(()=>{});
      };
      begin(owner);
      owner.task=read(owner);
    } catch(error) {
      if(opened)await port.close().catch(()=>{});
      message(error.name==='NotFoundError'?'No board selected.':error.name==='SecurityError'?'USB access is blocked here. Open this page directly in desktop Chrome or Edge.':'Could not open the Feather. Close Serial Monitor and other apps using the port, then try again.');
    } finally {busy=false;lockButtons(false);}
  }
  // Bluetooth LE: the Feather sends each reading as a 17-byte notification. Chrome shows
  // its chooser for the first connection. Reuse the granted device after a link loss.
  async function connectBluetooth() {
    if(busy)return;
    if(session) {await disconnect();return;}
    if(!window.isSecureContext || !navigator.bluetooth) {
      message('For Bluetooth, open this page in desktop Chrome or Edge using HTTPS or localhost.');return;
    }
    if(!band.prepare())return;
    busy=true;lockButtons(true);message('Choose MOSBOL or Party Moss Ball.');
    let device,owner;
    try {
      device=droppedDevice || await navigator.bluetooth.requestDevice({filters:[{services:[BLE_SERVICE]}]});
      message('Connecting over Bluetooth…');
      const server=await device.gatt.connect();
      const readings=await (await server.getPrimaryService(BLE_SERVICE)).getCharacteristic(BLE_READINGS);
      const frames=new MosbolSensors.BluetoothFrames();
      owner={kind:'bluetooth',device,closing:false};
      let firstFrame=null;
      const onReading=event=>{
        const frame=frames.decode(event.target.value);
        if (!frame) return;
        if (session===owner) receive(frame,owner);
        else firstFrame=frame;
      };
      const onLost=()=>{
        if (!owner.closing && session===owner) {
          droppedDevice=device;
          void disconnect('Feather disconnected. Click Bluetooth to reconnect.');
        }
      };
      owner.close=async()=>{
        readings.removeEventListener('characteristicvaluechanged',onReading);
        device.removeEventListener('gattserverdisconnected',onLost);
        if(device.gatt.connected) {
          await readings.stopNotifications().catch(()=>{});
          device.gatt.disconnect();
        }
      };
      readings.addEventListener('characteristicvaluechanged',onReading);
      device.addEventListener('gattserverdisconnected',onLost);
      await readings.startNotifications();
      if (!device.gatt.connected) throw new Error('Bluetooth disconnected during setup.');
      droppedDevice=null;
      begin(owner);
      if (firstFrame) receive(firstFrame,owner);
    } catch(error) {
      droppedDevice=null;
      if(owner?.close)await owner.close();
      else if(device?.gatt?.connected)device.gatt.disconnect();
      message(error.name==='NotFoundError'?'No moss ball selected. Check that Bluetooth is on.':
        error.name==='SecurityError'?'Bluetooth is blocked here. Open this page directly in desktop Chrome or Edge.':
        'Could not connect over Bluetooth. Make sure the ball is on and no phone is connected to it, then try again.');
    } finally {busy=false;lockButtons(false);}
  }
  function pause(reason='Zeroing cancelled.',keepTap=false) {
    if(!session)return;
    paused=true;silence(keepTap);cancelZero(reason);report();
  }
  // Resume restores the player's tap selection after an audio interruption.
  window.addEventListener('mosbolerror',()=>pause('Audio interrupted.',true));
  button.onclick=connect;
  bluetoothButton.onclick=connectBluetooth;
  for(const el of switches) {
    el.checked=enabled[el.dataset.channel];
    el.onchange=()=>{
      if(zeroing)return;
      enabled[el.dataset.channel]=el.checked;
      if (el.dataset.channel==='pinch') {
        resetTap();
        if (latest && el.checked) tapArmed = !mapper.update(latest).pinch;
      }
      zeroControls();
      try {localStorage.setItem(channelKey,JSON.stringify(enabled));}catch {}
      mapper.reset();
      if(session&&!paused&&fresh())apply(latest);
      report();
    };
  }
  resume.onclick=()=>{
    if(!session||zeroing||!fresh()||!band.activate())return;
    paused=false;mapper.reset();tapArmed=!mapper.update(latest).pinch;apply(latest);report();
  };
  zero.onclick=()=>{
    zeroControls();
    if(zero.disabled)return;
    restWindow=null;
    if(!paused && !band.unlock())return;
    resetTap();
    const channels=latest.pwm!==undefined?{pinch:true}:enabled;
    zeroing=new MosbolSensors.RestWindow(performance.now(),channels,mapper.calibration);
    // Calibration is a temporary mute. Keep the Ruby job, cue listeners and clock alive.
    band.setCalibrationQuiet(true);
    mapper.reset();setTilt(0);band.setPinch(false,0);band.setChime(false);
    feedback.textContent='Hold still for two seconds. Keep hands off the moss ball.';
    zeroControls();report();
  };
  for (const el of ranges) {
    const key=el.dataset.range;
    el.value=mapper.calibration[key];
    el.onchange=()=>{
      if(zeroing)return;
      const next={...mapper.calibration,[key]:Number(el.value)};
      if(!MosbolSensors.validCalibration(next)) {
        el.value=mapper.calibration[key];
        feedback.textContent='Use a squeeze travel of 12–1023 counts or a tilt of 6–60°.';
        return;
      }
      saveCalibration(next,'Playing range saved.');
      if(session&&!paused&&fresh())apply(latest);
    };
  }
  setInterval(()=>{
    if(!session||session.closing)return;
    const timeout=latest?streamTimeout():5000;
    if(performance.now()-lastFrame>timeout && !stale) {
      stale=true;restWindow=null;
      if (session.kind==='bluetooth') {
        // Mute stale controls, retaining the last deliberate tap selection. A
        // squeeze held over the gap must release before it can toggle it again.
        tapArmed = !latest;releasedAt = null;
        mapper.reset();setTilt(0);band.setPinch(false,0);band.setChime(false);
      } else {
        paused=true;silence();
      }
      $('touch-readings').textContent='Waiting for spin readings.';
      $('raw-motor').textContent='Waiting for readings';
      cancelZero('Readings stopped.');
      report();
    }
    if(zeroing && (performance.now()-zeroing.started>3500 || performance.now()-lastFrame>250)) {
      cancelZero('Too few fresh readings.');report();
    }
    zeroControls();
    resume.disabled=!fresh();
  },200);
  navigator.serial?.addEventListener('disconnect',event=>{
    if(session && (event.target===session.port || event.port===session.port))void disconnect('Feather unplugged. Connect again to play.');
  });
  return {get connected(){return !!session;},get bluetoothActive(){return session?.kind==='bluetooth';},pause};
})();
