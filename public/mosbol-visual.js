// A moss ball resting in a shallow dish. It mirrors the moss ball's three controls:
//   squeeze the ball (FSR)       -> arpeggio   ball squashes
//   tilt the dish (MPU6050)      -> pad        whole scene tips
//   spin the ball (gyro yaw)     -> drums      moss turns and swoosh arcs glow
// With the hardware connected the drawing only follows band.state; without it,
// the same three gestures can be played with a mouse, pen or finger.
new p5(p => {
  const host=document.getElementById('mosbol-stage');
  const hitContext=document.createElement('canvas').getContext('2d');
  const W=540,H=420;                  // design size; layout() scales it to the page
  const BALL={x:270,y:204,r:118};     // ball centre and radius at rest; its base sits in the water
  const DISH={x:270,y:318};           // centre of the dish rim, also the tilt pivot
  const dishFront=new Path2D('M 120 318 C 132 362 200 382 270 382 C 340 382 408 362 420 318 C 380 336 330 342 270 342 C 210 342 160 336 120 318 Z');
  const SPIN_HOLD_MS=600, SPIN_TRIGGER=.35;   // same feel as the firmware: keep turning to keep the drums
  const pointers=new Map();
  let canvas,scale=1,ox=0,oy=0,visualTilt=0,visualSquash=0,mossAngle=0,spinGlow=0;
  let painted=null;

  // Moss tufts scattered over the sphere, in longitude/latitude so they can turn with yaw.
  // A fixed pseudo-random sequence keeps the ball looking the same on every load.
  const tufts=Array.from({length:420},(_,i)=>{
    const u=(Math.sin(i*12.9898)*43758.5453)%1, v=(Math.sin(i*78.233)*12345.6789)%1;
    const lat=Math.asin(2*Math.abs(v)-1), lon=Math.abs(u)*Math.PI*2;
    const shade=['#3f5f22','#4f7a2a','#5f8c33','#77a142','#8db552','#355019'][i%6];
    return {y:-BALL.r*Math.sin(lat),ring:Math.cos(lat),lon,size:3+(i%5)*1.1,shade};
  });

  function layout() {
    const w=Math.max(1,host.clientWidth),h=Math.max(1,host.clientHeight);
    painted=null;
    scale=Math.min(w/W,h/H);ox=(w-W*scale)/2;oy=(h-H*scale)/2;
    p.resizeCanvas(w,h);
  }
  // Squeezing flattens the ball while its base stays seated in the dish.
  function ballShape() {
    const sx=1+.14*visualSquash, sy=1-.2*visualSquash;
    return {x:BALL.x, y:BALL.y+BALL.r*(1-sy), sx, sy};
  }

  function drawDishBack(ctx) {
    const rim=new Path2D();rim.ellipse(DISH.x,DISH.y,150,26,0,0,Math.PI*2);
    const glaze=ctx.createLinearGradient(120,300,420,340);
    glaze.addColorStop(0,'#cfd8d3');glaze.addColorStop(.5,'#eef2ee');glaze.addColorStop(1,'#bfcac4');
    ctx.fillStyle=glaze;ctx.fill(rim);
    const water=new Path2D();water.ellipse(DISH.x,DISH.y+3,136,19,0,0,Math.PI*2);
    ctx.fillStyle='#9fc3c0';ctx.fill(water);
    ctx.strokeStyle='#8e9c96';ctx.lineWidth=1.2;ctx.stroke(rim);
  }
  function drawDishFront(ctx) {
    const glaze=ctx.createLinearGradient(120,320,420,380);
    glaze.addColorStop(0,'#b8c4be');glaze.addColorStop(.45,'#e4ebe6');glaze.addColorStop(1,'#a9b6af');
    ctx.fillStyle=glaze;ctx.fill(dishFront);
    ctx.strokeStyle='#8e9c96';ctx.lineWidth=1.2;ctx.stroke(dishFront);
  }

  function drawBall(ctx) {
    const s=ballShape(), r=BALL.r;
    // Contact shadow on the water.
    ctx.fillStyle='#2c3d2a40';
    ctx.beginPath();ctx.ellipse(s.x,DISH.y+2,r*s.sx*.78,12,0,0,Math.PI*2);ctx.fill();

    ctx.save();ctx.translate(s.x,s.y);ctx.scale(s.sx,s.sy);
    const body=new Path2D();body.arc(0,0,r,0,Math.PI*2);
    const base=ctx.createRadialGradient(-r*.35,-r*.4,r*.1,0,0,r);
    base.addColorStop(0,'#7fae45');base.addColorStop(.6,'#4d7a28');base.addColorStop(1,'#2b4716');
    ctx.fillStyle=base;ctx.fill(body);
    ctx.save();ctx.clip(body);
    // Only tufts on the front half are drawn; they slide sideways as mossAngle turns.
    for(const t of tufts) {
      const lon=t.lon+mossAngle, cosLon=Math.cos(lon), depth=t.ring*cosLon;
      if(depth<=0)continue;
      const x=r*t.ring*Math.sin(lon);
      ctx.globalAlpha=.35+.65*depth;ctx.fillStyle=t.shade;
      ctx.beginPath();ctx.ellipse(x,t.y,t.size*(.35+.65*Math.abs(cosLon)),t.size,0,0,Math.PI*2);ctx.fill();
    }
    ctx.globalAlpha=1;
    // Soft highlight and rim shading give it volume.
    const shine=ctx.createRadialGradient(-r*.4,-r*.45,0,-r*.4,-r*.45,r*.7);
    shine.addColorStop(0,'#e8f5c033');shine.addColorStop(1,'#e8f5c000');
    ctx.fillStyle=shine;ctx.fill(body);
    const rim=ctx.createRadialGradient(0,0,r*.7,0,0,r);
    rim.addColorStop(0,'#00000000');rim.addColorStop(1,'#14200c66');
    ctx.fillStyle=rim;ctx.fill(body);
    ctx.restore();

    // Squeeze: a warm glow that strengthens with force.
    if(band.state.pinching) {
      ctx.strokeStyle=`rgba(246,170,78,${.35+.5*band.state.force})`;ctx.lineWidth=5;ctx.stroke(body);
    }
    ctx.restore();
  }

  // Spin: swoosh arcs orbit the ball's middle while the drums play. Each arc is split
  // into short pieces; pieces on the far side are drawn before the ball, the rest after.
  function drawSwoosh(ctx,front) {
    if(spinGlow<=.01)return;
    const s=ballShape(), rx=BALL.r*s.sx+16, ry=BALL.r*s.sy*.42+16;
    ctx.save();ctx.translate(s.x,s.y);ctx.globalAlpha=spinGlow;ctx.lineCap='round';
    // White outline first, orange on top, so the pieces join into one smooth stroke.
    for(const [color,width] of [['#ffffff',9],['#f6aa4e',5]]) {
      ctx.strokeStyle=color;ctx.lineWidth=width;ctx.beginPath();
      for(let i=0;i<3;i++) {
        const start=-mossAngle*1.4+i*Math.PI*2/3;
        for(let k=0;k<9;k++) {
          const a=start+k*.1;
          if((Math.sin(a+.05)>=0)!==front)continue;  // lower half of the ellipse is nearer the viewer
          ctx.moveTo(rx*Math.cos(a),ry*Math.sin(a));
          ctx.ellipse(0,0,rx,ry,0,a,a+.1);
        }
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  function scene() {
    const ctx=p.drawingContext;ctx.save();
    drawDishBack(ctx);
    drawSwoosh(ctx,false);
    drawBall(ctx);
    drawSwoosh(ctx,true);
    drawDishFront(ctx);
    ctx.restore();
  }

  // Undo the scene's tilt so hit tests and drags use the drawing's own coordinates.
  function point(e) {
    const box=canvas.elt.getBoundingClientRect();
    const x=(e.clientX-box.left-ox)/scale-DISH.x,y=(e.clientY-box.top-oy)/scale-DISH.y;
    return {x:DISH.x+Math.cos(visualTilt)*x+Math.sin(visualTilt)*y,y:DISH.y-Math.sin(visualTilt)*x+Math.cos(visualTilt)*y};
  }
  // Centre of the ball squeezes, its outer ring spins, and the dish tilts.
  function target({x,y}) {
    const s=ballShape(), d=Math.hypot((x-s.x)/s.sx,(y-s.y)/s.sy);
    if(d<BALL.r*.68)return {part:'ball'};
    if(d<=BALL.r*1.18)return {part:'rim'};
    if(hitContext.isPointInPath(dishFront,x,y) ||
       ((x-DISH.x)/150)**2+((y-DISH.y)/26)**2<=1)return {part:'dish'};
    return null;
  }
  function angleAt(pos) {const s=ballShape();return Math.atan2(pos.y-s.y,pos.x-s.x);}

  function play(e,hand,initial) {
    const pos=point(e),id='moss'+e.pointerId;
    if(hand.part==='ball') {
      // Pen pressure when available; otherwise dragging farther from the press squeezes harder.
      const pressure=e.pointerType==='pen'&&e.pressure>0?e.pressure:clip(.45+Math.hypot(pos.x-hand.start.x,pos.y-hand.start.y)/80);
      squeezeBall(true,id,pressure);
    }
    if(hand.part==='rim') {
      const angle=angleAt(pos);
      if(!initial) {
        let delta=angle-hand.angle;
        if(delta>Math.PI)delta-=Math.PI*2;
        if(delta<-Math.PI)delta+=Math.PI*2;
        mossAngle-=delta;                // the moss follows the finger
        hand.travel+=Math.abs(delta);
        if(hand.travel>=SPIN_TRIGGER) {
          hand.travel=0;hand.lastTurn=performance.now();
          if(!hand.spinning) {hand.spinning=true;spinBall(true,id);}
        }
      }
      hand.angle=angle;
    }
    if(hand.part==='dish') {
      const distance=(e.clientX-hand.startClientX)/scale;
      if(Math.abs(distance)>8||hand.tilting) {
        hand.tilting=true;tiltBall(true,id,distance/90);
      }
    }
  }
  function release(e,hand) {
    const id='moss'+e.pointerId;
    if(hand.part==='ball')squeezeBall(false,id);
    if(hand.part==='rim'&&hand.spinning)spinBall(false,id);
    if(hand.part==='dish')tiltBall(false,id);
  }

  p.setup=()=>{
    p.pixelDensity(Math.min(window.devicePixelRatio||1,2));
    canvas=p.createCanvas(1,1);canvas.parent(host);canvas.elt.style.touchAction='none';
    canvas.elt.setAttribute('aria-label','Moss ball in a dish. Press the middle of the ball to squeeze it for the arpeggio, drag around its edge to spin it for the drums, and drag the dish sideways to tilt it for the pad. Keyboard controls F, C and the tilt slider also work.');
    p.frameRate(30);layout();new ResizeObserver(layout).observe(host);
    window.addEventListener('mosbolstop',()=>pointers.clear());
    canvas.elt.addEventListener('pointerdown',e=>{
      if(window.mosbolHardware?.connected)return;
      const pos=point(e),part=target(pos);
      if(e.button!==0||!part)return;
      e.preventDefault();canvas.elt.setPointerCapture(e.pointerId);
      const hand={...part,start:pos,startClientX:e.clientX,tilting:false,
        angle:angleAt(pos),travel:0,lastTurn:0,spinning:false};
      pointers.set(e.pointerId,hand);play(e,hand,true);
    });
    for(const event of ['pointerup','pointercancel','lostpointercapture']) {
      canvas.elt.addEventListener(event,e=>{
        const hand=pointers.get(e.pointerId);
        if(!hand)return;
        pointers.delete(e.pointerId);release(e,hand);
      });
    }
    canvas.elt.addEventListener('pointermove',e=>{
      const held=pointers.get(e.pointerId),part=held||target(point(e));
      canvas.elt.style.cursor=({ball:'pointer',rim:'grab',dish:'grab'})[part?.part]||'default';
      if(held)play(e,held,false);
    });
  };

  p.draw=()=>{
    const now=performance.now();
    // A held spin stops once the finger hasn't turned for SPIN_HOLD_MS, like the firmware.
    let dragging=false;
    for(const [pointerId,hand] of pointers) {
      if(hand.part!=='rim')continue;
      dragging=true;
      hand.travel*=.8;
      if(hand.spinning && now-hand.lastTurn>SPIN_HOLD_MS) {hand.spinning=false;spinBall(false,'moss'+pointerId);}
    }
    // Hardware and the demo only say "spinning or not", so turn the moss at a steady pace then.
    if(band.state.chime && !dragging)mossAngle+=.09;
    spinGlow+=((band.state.chime?1:0)-spinGlow)*.2;
    visualSquash+=((band.state.pinching?band.state.force:0)-visualSquash)*.25;
    visualTilt+=(band.state.tilt*.24-visualTilt)*.18;
    // Keep polling gestures, but reuse the canvas until a change is visible.
    const outline=band.state.pinching?band.state.force:-1;
    if(painted && Math.abs(visualTilt-painted.tilt)<.001 && Math.abs(mossAngle-painted.angle)<.001 &&
       Math.abs(visualSquash-painted.squash)<.003 && Math.abs(spinGlow-painted.glow)<.003 &&
       Math.abs(outline-painted.outline)<.003)return;
    painted={tilt:visualTilt,angle:mossAngle,squash:visualSquash,glow:spinGlow,outline};
    p.clear();p.push();p.translate(ox,oy);p.scale(scale);
    p.translate(DISH.x,DISH.y);p.rotate(visualTilt);p.translate(-DISH.x,-DISH.y);
    scene();p.pop();
  };
},document.getElementById('mosbol-stage'));
