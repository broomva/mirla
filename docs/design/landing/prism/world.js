// A single camera space. All meshes use the same indexed grid and a
// different parametric surface. Screen coordinates start at the top left.
window.createHorizon = function createHorizon(canvas, ready) {
	const gl = canvas.getContext("webgl2", {
		alpha: true,
		antialias: true,
		powerPreference: "low-power",
	});
	if (!gl) return null;
	const common = `#version 300 es
 precision highp float;
 uniform vec2 resolution, pointer, center;
 uniform float t, scroll, radius, pulse, mode, energy, phone;
 uniform highp int kind;
 const float pi=3.14159265;
 mat2 spin(float a){return mat2(cos(a),sin(a),-sin(a),cos(a));}
 float hash(float n){return fract(sin(n*145.73)*4581.13);}
 `;
	function link(vertex, fragment) {
		const program = gl.createProgram();
		for (const [type, source] of [
			[gl.VERTEX_SHADER, vertex],
			[gl.FRAGMENT_SHADER, fragment],
		]) {
			const shader = gl.createShader(type);
			gl.shaderSource(shader, common + source);
			gl.compileShader(shader);
			if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
				throw new Error(gl.getShaderInfoLog(shader));
			gl.attachShader(program, shader);
		}
		gl.linkProgram(program);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS))
			throw new Error(gl.getProgramInfoLog(program));
		const u = {};
		for (
			let i = 0;
			i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
			i++
		) {
			const name = gl.getActiveUniform(program, i).name;
			u[name] = gl.getUniformLocation(program, name);
		}
		return { program, u };
	}
	const sky = link(
		`
 out vec2 uv;
 void main(){
  uv=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  gl_Position=vec4(uv*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
 }`,
		`
 in vec2 uv;
 uniform sampler2D dawn,dusk,bay;
 uniform vec3 wakes[5];
 out vec4 frag;
 vec3 city(float night){
  float aspect=resolution.x/resolution.y;
  vec2 crop=vec2(min(1.,aspect/1.77778),min(1.,1.77778/aspect));
  vec2 q=(uv-.5)*crop+.5;
  if(phone>.5){
   float span=min(1.,crop.x/.72); q.x=(uv.x-.5)*span+min(.74,1.-span*.5);
   q.y=(uv.y-.46)/.63+.43;
   if(night>.5)q.y=(uv.y-.315)/.71+.43;
  }
  float depth=smoothstep(.61,.99,q.y);
  q+=crop*(pointer-.5)*(.009+depth*.018);
  if(phone>.5)q.x=clamp(q.x,.0,1.);
  float water=smoothstep(.612,.64,q.y)*(1.-smoothstep(.692,.737,q.x));
  float wave=sin(q.y*235.+t*1.6+sin(34.*q.x+t))*sin(80.*q.x+q.y*330.-t);
  float glow=0.;
  vec2 dist=vec2(aspect,1.);
  for(int i=0;i<5;i++){
   float age=t-wakes[i].z;
   vec2 delta=(uv-wakes[i].xy)*dist;
   delta.y*=1.7;
   float d=length(delta)-age*.225;
   float ring=cos(d*126.)*exp(-abs(d)*22.)*max(0.,1.-age*.54);
   q.y+=water*ring*.008;
   glow+=ring*.108;
  }
  q.y+=water*(.003+.01*depth)*wave;
  q.x+=water*.002*sin(q.y*400.+t);
  vec3 col=mix(texture(dawn,q).rgb,texture(dusk,q).rgb,night);
  col+=water*(glow+wave*.042+pow(max(wave,0.),8.)*.2);
  float halo=length((uv-pointer)*dist);
  col+=vec3(.95,.76,.46)*exp(-halo*10.)*(.095+.08*pulse);
  if(night>.5){
   float aurora=.28+.09*sin(q.x*7.+.23*t)+pointer.y*.09;
   col+=vec3(.01,.19,.21)*exp(-abs(q.y-aurora)*12.)*(.65+.35*sin(22.*q.x+t));
  }
  if(phone>.5){
   col=mix(mix(vec3(.74,.87,.99),vec3(.01,.045,.14),night),col,smoothstep(-.01,.13,q.y));
   col=mix(col,vec3(.012,.054,.15),night*smoothstep(.38,.67,uv.y));
  }
  return col;
 }
 void main(){
  vec2 p=(uv-center)*resolution/radius;
  float falloff=exp(-dot(p,p)*.48);
  // The point of view moves out across the bay as daylight disappears.
  float view=1.-smoothstep(.04,.96,scroll)+smoothstep(5.05,5.99,scroll);
  vec3 base=vec3(0.);
  if(view<1.){
   float phase=clamp((scroll-1.)*.25,0.,1.);
   float tide=.66+.09*sin(scroll*1.7);
   vec2 q=vec2(.73+(uv.x-center.x)*mix(.72,.43,phone)+.11*cos(scroll*1.33),.642+(uv.y-center.y)*tide);
   q+=.018*(pointer-.5);
   float reflection=smoothstep(.646,.69,q.y);
   q.y+=reflection*(.003*sin(q.y*550.+t*2.+sin(q.x*81.))+.002*cos(q.x*270.+q.y*277.-t));
   float focus=exp(-.85*dot(p,p));
   vec3 coast=textureLod(bay,q,1.1+focus*2.45).rgb;
   coast*=1.-.46*focus;
   float horizon=exp(-abs(q.y-.64)*14.);
   float duskAmount=smoothstep(1.17,2.75,scroll);
   vec3 deep=vec3(.012,.055,.135)+vec3(.04,.13,.18)*falloff;
   vec3 haze=vec3(.33,.62,.81)*exp(-abs(q.y-.52)*6.)*(1.-duskAmount);
   base=deep+haze*.32+coast*mix(.51,.27,duskAmount);
   base+=vec3(.24,.11,.025)*pow(coast.r,4.)+vec3(.08,.045,.027)*horizon;
   // Maintain a quiet reading area without boxing the copy.
   float space=mix(smoothstep(.24,.66,uv.x),1.-smoothstep(.38,.62,uv.y),phone);
   base=mix(deep*.64,base,.13+.87*space);
   float rays=sin(26.*atan(p.y+2.8,p.x+1.5)+sin(t*.25));
   base+=.05*vec3(.46,.69,1.)*rays*falloff;
   // Caustic light cast onto the water beneath the hovering work.
   vec2 pool=(p-vec2(.0,.95))*vec2(1.,5.8);
   float lensLight=length(pool)+.04*sin(8.*p.x+t)+.09*sin(92.*p.y-t);
   base+=vec3(.08,.39,.51)*exp(-lensLight*1.95)*(.7+.3*sin(p.y*172.+t));
   base+=vec3(.08,.13,.2)*exp(-length((uv-pointer)*resolution/radius)*2.);
   base+=vec3(.14,.16,.19)*pow(abs(sin(scroll*pi)),5.)*falloff;
  }
  if(view>0.)base=mix(base,city(step(4.,scroll)),view);
  frag=vec4(base,1.);
 }`,
	);
	const body = link(
		`
 layout(location=0)in vec2 param;
 out vec3 pos;
 out vec2 st;
 out float id,tone;
 uniform float scale;
 vec3 knot(float a){
  float k=1.9+.22*sin(t*.54)+.38*(pointer.y-.5);
  float b=2.*a;
  float size=.62+.24*cos(a*3.+t*.29);
  return vec3(size*cos(b),size*sin(b),.345*sin(3.*a+t*.29)*k*.55);
 }
 void main(){
  id=float(gl_InstanceID);
  st=param;
  float u=st.x,v=st.y,a=u*2.*pi;
  vec2 mouse=(pointer-center)*resolution/radius;
  vec3 q=vec3(0.);
  tone=0.;
  if(kind==1){
   // Parallel rings travel around a trefoil, with a fluted rim.
   vec3 axis=normalize(knot(a+.001)-knot(a-.001));
   vec3 n=normalize(cross(axis,vec3(0.,0.,1.)));
   vec3 b=cross(n,axis);
   float angle=v*2.*pi+sin(3.*a+t)*.5;
   float width=.188+.031*sin(5.*a-1.4*t)+.005*cos(v*2.*pi*16.);
   q=knot(a)+(n*cos(angle)+b*sin(angle))*width;
   q.yz=spin(.48*sin(t*.38)+.62*mouse.y)*q.yz;
   q.xz=spin(.32*t+.86*mouse.x)*q.xz;
   q.xy=spin(t*.11)*q.xy;
   tone=.5+.5*sin(a*3.+angle+t*.37);
  }else if(kind==2){
   float head=id*pi/3.+t*.44;
   float phase=2.*u-1.;
   float gather=mode;
   float path=head+phase*(.68+gather*.48);
   float thick=.15*pow(max(.0,sin(pi*u)),.7);
   float twist=v*2.*pi;
   float spread=mix(.89,.37,gather)+.09*sin(id*7.+t)+thick*cos(twist);
   q=vec3(cos(path)*spread,sin(path)*spread,.27*sin(path*2.+id+t)+thick*sin(twist));
   q.yz=spin(.36*sin(id+t*.63))*q.yz;
   q.xy+=clamp(mouse,vec2(-1.),vec2(1.))*(.12+.1*sin(id+u*pi))*(1.-gather);
   q.xy=mix(q.xy,clamp(mouse,vec2(-1.),vec2(1.)),min(.6,energy*.47*u*u));
   tone=id/6.;
  }else if(kind==3){
   vec2 xy=(st-.5)*vec2(2.48,1.93);
   float d=distance(xy,mouse*vec2(1.,1.45));
   float z=.135*sin(6.*xy.x+.7*t+2.*xy.y)+.12*cos(xy.y*5.-t)+.075*sin(xy.x*9.+xy.y*3.+t);
   z+=.32*exp(-d*d*5.)+.042*sin(d*25.-t*4.)*exp(-d*1.4);
   q=vec3(xy.x,xy.y*.61-z,xy.y+.4*z);
   q.xz=spin(.18+mouse.x*.16)*q.xz;
   tone=.44+.86*z;
  }else if(kind==4){
   // Staggered whorls with a curved spine and folded edges.
   float layer=floor(id/10.);
   float theta=id*.6283185+layer*.311+t*.089;
   float open=clamp((scroll-3.79)*.65+.68*mode,0.,1.);
   float length=(.95-layer*.12)*u;
   float arc=mix(.24,1.64,open)-layer*.19+.42*u+.055*sin(t+id);
   float edge=v*2.-1.;
   float breadth=(.32-.035*layer)*pow(max(.0,sin(pi*u)),.65);
   q=vec3(length*sin(arc),edge*breadth,length*cos(arc)+.13*edge*edge*sin(pi*u)+layer*.055);
   q.xy=spin(theta)*q.xy;
   q.z+=.25*exp(-dot(q.xy-mouse,q.xy-mouse)*5.);
   q.yz=spin(.32+.25*mouse.y)*q.yz;
   q.xz=spin(-.28*mouse.x)*q.xz;
   tone=layer/4.+.24*u;
  }else{
   // A circular quay with a central channel, curved towers and three
   // elevated transit loops. The active waterfront lifts toward the hand.
   float b=id*2.39996;
   float dist=.103*sqrt(id);
   if(id<83.){
    float seed=hash(id+3.);
    vec2 site=dist*vec2(cos(b),sin(b));
    site.x+=.08*sin(site.y*4.)+.13*sign(site.x+.001);
    float height=.12+pow(seed,2.)*.64*(1.-.5*dist);
    if(id<4.)height=1.08-id*.125;
    float nearby=exp(-pow(abs(site.x-mouse.x),2.)*12.);
    float lift=nearby*(.13+.12*seed);
    float tip=pow(v,6.);
    float radius=(.062+.043*seed)*(1.-.45*v-.55*tip);
    vec2 shell=vec2(sin(a),cos(a))*(1.+.07*cos(6.*a));
    shell.x*=.66;
    shell=spin(v*1.4+b)*shell;
    float curve=.17*v*v*sin(b+t*.34);
    q=vec3(site.x+shell.x*radius+curve,.43-v*(height+lift),site.y+shell.y*radius);
    tone=nearby;
   }else if(id<86.){
    float phase=(id-83.)*.42;
    float ring=.57+phase*.61;
    float rail=ring+.018*cos(pi*2.*v);
    q=vec3(rail*cos(a),.26-.08*sin(2.*a+phase)-.14*phase+.014*sin(pi*2.*v),rail*sin(a));
    tone=.72+.28*sin(a*5.+t*3.);
   }else{
    float size=v*.012;
    q=vec3(cos(a)*size,.432,sin(a)*size);
    q.xz*=100.;
    tone=0.;
   }
   q.xz=spin(.09*sin(.3*t)+mouse.x*.16)*q.xz;
   q.yz=spin(-.38+.095*mouse.y)*q.yz;
  }
  if(kind<5&&kind!=3){
   vec2 d=q.xy-mouse;
   q.xy+=d*(.33+pulse*.7)*exp(-dot(d,d)*5.);
  }
  float travel=scroll-float(kind);
  q.xy=spin(travel*.89)*q.xy;
  q.z+=smoothstep(.2,.75,travel)*.82;
  pos=q;
  vec2 screen=(center-.5)*2.+q.xy*scale*radius*2./resolution/(1.-q.z*.13);
  gl_Position=vec4(screen.x,-screen.y,-q.z*.39,1.);
 }`,
		`
 in vec3 pos;
 in vec2 st;
 in float id,tone;
 uniform float opacity, glass;
 uniform sampler2D scenery,env;
 vec3 transmit(vec2 uv,vec3 normal,float thickness){
  // Air to crown glass. Sample the live background separately at
  // three wavelengths, with stronger dispersion at oblique angles.
  vec3 ray=refract(vec3(0.,0.,-1.),normal,1./1.49);
  vec2 bend=ray.xy*vec2(1.,-1.)/max(.2,-ray.z)*thickness*radius/resolution;
  vec2 offset=bend*(.018+.035*(1.-normal.z));
  vec2 q=uv+bend;
  return vec3(texture(scenery,q-offset).r,texture(scenery,q).g,texture(scenery,q+offset).b);
 }
 out vec4 frag;
 float line(float x){return 1.-smoothstep(.0,fwidth(x)*1.05,abs(fract(x+.5)-.5));}
 void main(){
  vec3 n=normalize(cross(dFdx(pos),dFdy(pos)));
  if(n.z<0.)n=-n;
  vec3 v=normalize(vec3(-pos.xy*.1,1.));
  vec3 ref=reflect(-v,n);
  float facing=clamp(dot(n,v),0.,1.);
  float rim=pow(1.-facing,2.);
  float spec=pow(max(.0,dot(ref,normalize(vec3(.38,-.75,.61)))),16.);
  float band=smoothstep(.18,.21,abs(ref.y))*(1.-smoothstep(.21,.42,abs(ref.y)));
  vec3 silver=mix(vec3(.035,.18,.28),vec3(.98,1.,.97),smoothstep(-.83,.62,-ref.y));
  vec3 color=mix(silver,vec3(.24,.68,.78),.26+.15*ref.x);
  color=mix(color,vec3(1.,.69,.36),smoothstep(.68,1.,tone)*.86);
  color+=spec*.68+band*.27+rim*.39;
  if(kind==1){
   color+=.16*line(st.y*32.);
   float grid=max(line(st.x*68.),line(st.y*20.));
   color=mix(color,mix(vec3(.02,.13,.21),vec3(.67,1.,1.),grid),mode);
  }else if(kind==2){
   color=mix(color,vec3(.3,.63,1.),.28)+line(st.y*36.)*.23;
   color+=pow(st.x,5.)*vec3(.82,.52,.1);
  }else if(kind==3){
   color=mix(vec3(.015,.132,.23),vec3(.03,.65,.78),smoothstep(.12,.85,tone));
   color=mix(color,vec3(1.,.57,.17),smoothstep(.76,1.,tone));
   color+=line(tone*13.)*.34+spec*.4+line(st.y*55.)*.18;
  }else if(kind==4){
   color=mix(vec3(.014,.23,.34),vec3(.99,.77,.55),tone);
   color+=.27*pow(facing,4.)+rim*.76+line(st.y*39.)*.082;
   color+=.45*smoothstep(.43,.5,abs(st.y-.5))+pow(1.-st.x,3.)*.55;
  }else{
   color=mix(vec3(.021,.085,.19),vec3(.39,.71,.88),facing*.47+tone*.54);
   color+=.09*line(st.x*14.)+.18*line(st.y*21.)+spec*.37;
   color=mix(color,vec3(1.,.94,.76),smoothstep(.68,.97,st.y)+.64*pow(abs(cos(st.x*9.425)),19.));
   if(id>=83.)color=vec3(.16,.72,.88)+vec3(1.5,.44,.05)*pow(max(0.,cos(st.x*18.85-t*2.-id)),35.);
   if(id>=86.)color=vec3(.02,.14,.21)+.12*line(st.y*6.)+.05*line(st.x*18.)+vec3(.15,.42,.5)*smoothstep(.96,1.,st.y);
  }
  // Environmental reflections stay registered to the same skyline
  // through every chapter. The object normal also drives grazing glints.
  if(glass>.0){
   vec2 uv=gl_FragCoord.xy/vec2(textureSize(scenery,0));
   float fresnel=.05+.95*pow(1.-facing,3.);
   vec3 through=transmit(uv,n,kind==3?.24:.62);
   vec3 reflected=texture(env,vec2(.52+.46*ref.x,.58+.41*ref.y)).rgb;
   float grazing=smoothstep(.62,1.,1.-facing);
   float strip=pow(max(0.,1.-abs(ref.y+.33)),48.);
   vec3 caustic=vec3(.45,.83,1.)*strip*.62+vec3(1.,.84,.56)*spec;
   vec3 lit=through*vec3(.92,1.03,1.11)+.038*color;
   lit=mix(lit,reflected*1.08,fresnel*.94);
   lit+=caustic+grazing*.39+band*.12;
   if(kind==1){
    float seam=pow(max(0.,cos(12.566*st.y+st.x*37.7+t*.77)),22.);
    lit+=vec3(1.,.62,.17)*seam*.45+vec3(.48,.9,1.)*.24*rim;
    lit=mix(lit,lit*vec3(1.3,.73,.38)+vec3(.21,.054,.009),smoothstep(.66,.92,tone));
    color=mix(color,lit,.87*(1.-mode));
   }else if(kind==2){
    float filament=pow(max(0.,cos(6.28*st.y+st.x*10.+t)),12.);
    color=mix(color,lit,.79)+vec3(1.,.63,.18)*filament*.45;
   }else if(kind==3){
    color+=lit*.18+vec3(.5,.9,1.)*line(tone*6.)*.18;
   }else if(kind==4){
    color=mix(color,lit,.53)+vec3(1.,.58,.14)*pow(1.-st.x,3.);
   }else if(id<83.){
    color=mix(color,lit,.33);
    float lights=step(.55,hash(floor(st.y*31.)+id*36.))*line(st.y*31.);
    color+=vec3(1.,.64,.23)*lights*.52;
   }
  }
  frag=vec4(color/(1.+.36*max(color-.68,vec3(.0))),opacity);
 }`,
	);
	// A mobile drop acts as a magnifier. This pass reads the composited
	// mesh as well as the sky, without refracting any interface text.
	const lens = link(
		`
 out vec2 uv;
 uniform vec2 origin,extent;
 void main(){
  vec2 corner=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  uv=origin+(corner-.5)*extent;
  gl_Position=vec4(uv*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
 }`,
		`
 in vec2 uv;
 uniform vec2 origin,extent;
 uniform sampler2D scene;
 uniform float strength;
 out vec4 frag;
 void main(){
  vec2 local=2.*(uv-origin)/extent;
  float d=length(local);
  if(d>1.)discard;
  float curve=smoothstep(.61,1.,d);
  float thick=.32+.55*curve;
  vec2 sampleUV=uv-(uv-origin)*thick;
  vec2 shift=(uv-origin)*(.005+.055*curve);
  vec2 q=vec2(sampleUV.x,1.-sampleUV.y);
  shift.y=-shift.y;
  vec3 color=vec3(texture(scene,q+shift).r,texture(scene,q).g,texture(scene,q-shift).b);
  vec2 axis=normalize(local+.0001);
  float shine=abs(dot(axis,normalize(vec2(-.42,-.91))));
  color*=1.-.30*curve;
  color+=vec3(.71,.95,1.)*pow(shine,8.)*curve*.62;
  color+=vec3(1.,.95,.85)*smoothstep(.953,.989,d)*(.29+.58*shine);
  float spec=exp(-length((local+vec2(.29,.79))*vec2(8.,15.)));
  color+=vec3(1.)*spec;
  frag=vec4(color,strength*(1.-smoothstep(.98,1.,d)));
 }`,
	);
	const textures = ["dawn", "dusk", "bay"].map((name, i) => {
		const texture = gl.createTexture();
		gl.activeTexture(gl.TEXTURE0 + i);
		gl.bindTexture(gl.TEXTURE_2D, texture);
		for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
			gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		const image = new Image();
		image.onload = () => {
			gl.activeTexture(gl.TEXTURE0 + i);
			gl.bindTexture(gl.TEXTURE_2D, texture);
			gl.texImage2D(
				gl.TEXTURE_2D,
				0,
				gl.RGBA,
				gl.RGBA,
				gl.UNSIGNED_BYTE,
				image,
			);
			if (name === "bay") {
				gl.generateMipmap(gl.TEXTURE_2D);
				gl.texParameteri(
					gl.TEXTURE_2D,
					gl.TEXTURE_MIN_FILTER,
					gl.LINEAR_MIPMAP_LINEAR,
				);
			}
			ready();
		};
		image.onerror = () => canvas.dispatchEvent(new Event("scenefailure"));
		image.src = name === "bay" ? "bay.webp" : `../horizon/${name}.webp`;
		return image;
	});
	const capture = gl.createTexture();
	gl.activeTexture(gl.TEXTURE3);
	gl.bindTexture(gl.TEXTURE_2D, capture);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	let width = 0,
		height = 0;
	function copyScene() {
		gl.activeTexture(gl.TEXTURE3);
		if (canvas.width !== width || canvas.height !== height) {
			width = canvas.width;
			height = canvas.height;
			gl.texImage2D(
				gl.TEXTURE_2D,
				0,
				gl.RGBA,
				width,
				height,
				0,
				gl.RGBA,
				gl.UNSIGNED_BYTE,
				null,
			);
		}
		gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);
	}
	function grid(n, m, count) {
		const verts = [],
			indices = [];
		for (let y = 0; y <= m; y++)
			for (let x = 0; x <= n; x++) {
				verts.push(x / n, y / m);
				const i = y * (n + 1) + x;
				if (x < n && y < m)
					indices.push(i, i + 1, i + n + 1, i + 1, i + n + 2, i + n + 1);
			}
		const vao = gl.createVertexArray();
		gl.bindVertexArray(vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(
			gl.ELEMENT_ARRAY_BUFFER,
			new Uint16Array(indices),
			gl.STATIC_DRAW,
		);
		gl.bindVertexArray(null);
		return { vao, count, length: indices.length };
	}
	const meshes = [
		null,
		grid(216, 64, 1),
		grid(64, 24, 6),
		grid(128, 90, 1),
		grid(24, 14, 40),
		grid(24, 10, 87),
	];
	return (state) => {
		if (!textures.every((img) => img.naturalWidth > 0)) return;
		const {
			w,
			h,
			x,
			y,
			px,
			py,
			r,
			time,
			p,
			mobile,
			energy,
			pulse,
			mode,
			wakes,
		} = state;
		function apply({ program, u }) {
			gl.useProgram(program);
			gl.uniform2f(u.resolution, w, h);
			gl.uniform2f(u.pointer, px, py);
			gl.uniform2f(u.center, x / w, y / h);
			gl.uniform1f(u.radius, r);
			gl.uniform1f(u.t, time);
			gl.uniform1f(u.scroll, p);
			gl.uniform1f(u.phone, mobile ? 1 : 0);
			gl.uniform1f(u.energy, energy);
			gl.uniform1f(u.mode, mode);
			gl.uniform1f(u.pulse, pulse);
		}
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.disable(gl.DEPTH_TEST);
		gl.disable(gl.BLEND);
		apply(sky);
		gl.uniform1f(sky.u.scroll, state.skyProgress ?? p);
		gl.uniform1i(sky.u.dawn, 0);
		gl.uniform1i(sky.u.dusk, 1);
		gl.uniform1i(sky.u.bay, 2);
		gl.uniform3fv(sky.u["wakes[0]"], wakes);
		gl.bindVertexArray(null);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		gl.enable(gl.DEPTH_TEST);
		gl.enable(gl.BLEND);
		gl.blendFuncSeparate(
			gl.SRC_ALPHA,
			gl.ONE_MINUS_SRC_ALPHA,
			gl.ONE,
			gl.ONE_MINUS_SRC_ALPHA,
		);
		const glass = state.glass;
		const live = p > 0.23 && p < 5.77;
		if (glass && live) copyScene();
		apply(body);
		gl.uniform1i(body.u.scenery, 3);
		gl.uniform1i(body.u.env, 2);
		gl.uniform1f(body.u.glass, glass ? 1 : 0);
		for (let i = 1; i <= 5; i++) {
			const d = Math.abs(p - i);
			if (d >= 0.77) continue;
			const mesh = meshes[i];
			const travel = p - i;
			gl.clear(gl.DEPTH_BUFFER_BIT);
			const a = Math.max(0, Math.min(1, (0.72 - d) / 0.43));
			const fly = Math.max(0, (travel - 0.18) * 2.4);
			const zoom = travel > 0 ? 1 + fly * fly * 1.62 : 1 - 0.14 * d;
			gl.uniform1f(body.u.opacity, a * a * (3 - 2 * a));
			gl.uniform1i(body.u.kind, i);
			gl.uniform1f(
				body.u.scale,
				zoom * (i === 3 ? 0.84 : i === 2 ? 0.89 : i === 5 ? 0.94 : 1),
			);
			gl.bindVertexArray(mesh.vao);
			gl.drawElementsInstanced(
				gl.TRIANGLES,
				mesh.length,
				gl.UNSIGNED_SHORT,
				0,
				mesh.count,
			);
		}
		if (glass && state.focus > 0.02) {
			copyScene();
			gl.disable(gl.DEPTH_TEST);
			gl.bindVertexArray(null);
			apply(lens);
			const diameter = (mobile ? 78 : 126) * (1 + 0.13 * pulse);
			gl.uniform2f(lens.u.origin, px, py);
			gl.uniform2f(lens.u.extent, diameter / w, diameter / h);
			gl.uniform1f(lens.u.strength, state.focus);
			gl.uniform1i(lens.u.scene, 3);
			gl.drawArrays(gl.TRIANGLES, 0, 3);
		}
	};
};
