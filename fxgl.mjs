/**
 * Суфлёр v1.7 — GPU-маски на WebGL2.
 * Пайплайн и техники позаимствованы из face-beautifier (ctbot000):
 *   разделимое размытие на ½ и ¼ разрешения, крафт-маска областей из
 *   ландмарков (R=кожа, G=зубы, B=глаза), edge-aware сглаживание с
 *   сохранением текстуры, выравнивание тона, отбеливание зубов/глаз
 *   в шейдере, One Euro фильтр против дрожания точек.
 * Без WebGL2 модуль сообщает об отсутствии — приложение упадёт на 2D-путь.
 */

const MAX_MIP = 0; // reserved

export const FACE_OVAL = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379,
  378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127,
  162, 21, 54, 103, 67, 109,
];
export const LIPS_OUTER = [
  61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0,
  37, 39, 40, 185,
];
export const LIPS_INNER = [
  78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13,
  82, 81, 80, 191,
];
export const EYE_L = [
  263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466,
];
export const EYE_R = [
  33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246,
];
export const BROW_L = [276, 283, 282, 295, 285, 336, 296, 334, 293, 300];
export const BROW_R = [46, 53, 52, 65, 55, 107, 66, 105, 63, 70];

/* ---------------------------------------------------------------- shaders */

const VERT = `#version 300 es
precision highp float;
in vec2 aPos;
out vec2 vUv;
uniform float uMirror;
uniform float uFlipY;
void main() {
  vec2 t = aPos * 0.5 + 0.5;
  vUv = vec2(mix(t.x, 1.0 - t.x, uMirror), mix(t.y, 1.0 - t.y, uFlipY));
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const BLUR_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uStep;
const float W0 = 0.2270270270;
const float W1 = 0.3162162162;
const float W2 = 0.0702702703;
const float O1 = 1.3846153846;
const float O2 = 3.2307692308;
void main() {
  vec3 c = texture(uTex, vUv).rgb * W0;
  c += (texture(uTex, vUv + uStep * O1).rgb + texture(uTex, vUv - uStep * O1).rgb) * W1;
  c += (texture(uTex, vUv + uStep * O2).rgb + texture(uTex, vUv - uStep * O2).rgb) * W2;
  fragColor = vec4(c, 1.0);
}
`;

const COMPOSITE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSrc;
uniform sampler2D uFine;
uniform sampler2D uWide;
uniform sampler2D uMask;   // r = кожа, g = зубы (внутр. рот), b = глаза

uniform vec4  uCrop;       // xy origin, zw size — окно кадра в uv источника
uniform float uFace;       // 0..1 — уверенность в ландмарках
uniform float uSmooth;     // сглаживание кожи
uniform float uEven;       // выравнивание тона
uniform float uBright;     // яркость 0..0.4
uniform float uTeeth;      // отбеливание зубов
uniform float uEyeWhite;   // отбеливание глаз
uniform vec3  uLipColor;   // тон губ (макияж)
uniform float uLipAmount;  // сила макияжа губ
uniform vec3  uIrisColor;  // тон радужки
uniform float uIrisAmount; // сила тона

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
float luma(vec3 c) { return dot(c, LUMA); }

vec3 rgb2ycc(vec3 c) {
  float y = dot(c, vec3(0.299, 0.587, 0.114));
  return vec3(y, (c.b - y) * 0.564 + 0.5, (c.r - y) * 0.713 + 0.5);
}
vec3 ycc2rgb(vec3 v) {
  float cb = v.y - 0.5, cr = v.z - 0.5;
  return vec3(v.x + 1.403 * cr, v.x - 0.344 * cb - 0.714 * cr, v.x + 1.773 * cb);
}
vec3 softLight(vec3 b, vec3 s) {
  vec3 lo = 2.0 * b * s + b * b * (1.0 - 2.0 * s);
  vec3 hi = sqrt(max(b, 0.0)) * (2.0 * s - 1.0) + 2.0 * b * (1.0 - s);
  return mix(lo, hi, step(vec3(0.5), s));
}
float skinTone(vec3 c) {
  vec3 v = rgb2ycc(c);
  float w = smoothstep(0.30, 0.36, v.y) * (1.0 - smoothstep(0.48, 0.54, v.y));
  w *= smoothstep(0.51, 0.545, v.z) * (1.0 - smoothstep(0.65, 0.70, v.z));
  w *= smoothstep(0.05, 0.16, v.x) * (1.0 - smoothstep(0.93, 1.0, v.x));
  return w;
}

void main() {
  vec2 suv = uCrop.xy + vUv * uCrop.zw;
  vec3 src  = texture(uSrc,  suv).rgb;
  vec3 fine = texture(uFine, suv).rgb;
  vec3 wide = texture(uWide, suv).rgb;
  vec3 mk   = texture(uMask, suv).rgb;
  vec3 col  = src;

  // ---- кожа: edge-aware сглаживание с сохранением текстуры ----
  if (uSmooth > 0.001 && uFace > 0.01) {
    float tone = skinTone(src);
    float skin = mk.r * mix(0.45, 1.0, tone) * uFace;
    vec3 detail = src - fine;
    float edge = smoothstep(0.030, 0.115, abs(dot(detail, LUMA)));
    float amount = uSmooth * skin;
    float keep = mix(mix(1.0 - amount, 1.0, 0.30), 1.0, edge);
    col = fine + detail * keep;

    // выравнивание тона: тёмные пятна тянутся к окружению
    if (uEven > 0.001) {
      vec3 cv = rgb2ycc(col);
      vec3 wv = rgb2ycc(wide);
      float spot = smoothstep(0.0, -0.055, cv.x - wv.x);
      float lifted = mix(cv.x, wv.x, spot * 0.85);
      float k = uEven * skin;
      col = ycc2rgb(vec3(
        mix(cv.x, lifted, k),
        mix(cv.y, wv.y, k * 0.7),
        mix(cv.z, wv.z, k * 0.7)));
    }
  }

  // ---- зубы: канал B (внутренность рта), светлые малонасыщенные пиксели ----
  float tm = mk.b * uTeeth * uFace;
  if (tm > 0.001) {
    vec3 cv = rgb2ycc(col);
    float sat = clamp(length(vec2(cv.y - 0.5, cv.z - 0.5)) * 2.2, 0.0, 1.0);
    float win = smoothstep(0.14, 0.24, cv.x) * (1.0 - smoothstep(0.95, 1.0, cv.x));
    float f = clamp(tm * max(0.0, 1.0 - sat * 1.8) * win, 0.0, 1.0) * 0.9;
    vec3 whiter = ycc2rgb(vec3(min(1.0, cv.x + 0.25 * f), mix(cv.y, 0.5, 0.5), mix(cv.z, 0.5, 0.5)));
    col = mix(col, whiter, f);
  }

  // ---- макияж губ: плотная помада с сохранением светотени + глянец ----
  float lipM = mk.g * uLipAmount * uFace;
  if (lipM > 0.001) {
    float lipLuma = max(0.05, luma(uLipColor));
    float shade = luma(src) / lipLuma;               // светотень губ переносится на помаду
    vec3 lip = clamp(uLipColor * mix(1.0, shade, 0.85), 0.0, 1.0);
    col = mix(col, lip, min(1.0, lipM * 1.1));
    float gloss = smoothstep(0.62, 0.95, luma(src));
    col += vec3(gloss * lipM * 0.25);
  }

  // ---- глаза: белки чуть ярче, радужка глубже ----
  float eyeM = mk.b * uEyeWhite * uFace;
  if (eyeM > 0.001) {
    vec3 cv = rgb2ycc(col);
    float whites = smoothstep(0.26, 0.62, cv.x);
    vec3 whiter = ycc2rgb(vec3(
      min(1.0, cv.x + 0.16 * eyeM),
      mix(cv.y, 0.5, 0.75),
      mix(cv.z, 0.5, 0.75)));
    col = mix(col, whiter, eyeM * whites);
  }

  // ---- тон радужки: тёмные пиксели глаз области B ----
  if (uIrisAmount > 0.001) {
    float dark = 1.0 - smoothstep(0.22, 0.58, luma(col));
    float a = uIrisAmount * mk.b * uFace * dark * 0.85;
    col = mix(col, softLight(clamp(col, 0.0, 1.0), uIrisColor), a);
  }

  // ---- яркость ----
  if (uBright > 0.001) col += uBright * (1.0 - col) * 0.9;

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

const MASK_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSrc;
uniform sampler2D uMask;
uniform vec4 uCrop;
void main() {
  vec2 suv = uCrop.xy + vUv * uCrop.zw;
  vec3 src = texture(uSrc, suv).rgb;
  vec3 mk = texture(uMask, suv).rgb;
  fragColor = vec4(mix(src * 0.45, src * 0.45 + mk * 0.85, min(1.0, mk.r + mk.g + mk.b)), 1.0);
}
`;

/* --------------------------------------------------------------- painter */

class MaskPainter {
  constructor(width = 320) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = width;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: false });
  }
  setAspect(aspect) {
    const w = this.canvas.width;
    const h = Math.max(32, Math.round(w / Math.max(0.2, aspect)));
    if (h !== this.canvas.height) this.canvas.height = h;
  }
  paint(pts) {
    const { ctx, canvas } = this;
    const W = canvas.width, H = canvas.height;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    if (!pts) return canvas;

    const soft = Math.max(2, W * 0.024);
    const path = (idx, scale) => {
      ctx.beginPath();
      const c = centroid(pts, idx);
      for (let i = 0; i < idx.length; i++) {
        const j = idx[i] * 2;
        const px = (c[0] + (pts[j] - c[0]) * scale) * W;
        const py = (c[1] + (pts[j + 1] - c[1]) * scale) * H;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
    };

    // R: овал лица, чуть подтянутый, чтобы волосы и край челюсти не трогать
    ctx.filter = `blur(${(soft * 1.35).toFixed(1)}px)`;
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = '#ff0000';
    path(FACE_OVAL, 0.965);

    // G: губы — внешний контур (тинт); B: глазные щели + внутренность рта (зубы)
    ctx.filter = `blur(${(soft * 0.6).toFixed(1)}px)`;
    ctx.fillStyle = '#00ff00';
    path(LIPS_OUTER, 1.0);
    ctx.fillStyle = '#0000ff';
    path(EYE_L, 1.08);
    path(EYE_R, 1.08);
    // зубы: тонкая зона, blur её съедает — рисуем почти без размытия
    ctx.filter = 'blur(1px)';
    path(LIPS_INNER, 1.05);

    // вырубаем из R всё, что не должно сглаживаться
    ctx.globalCompositeOperation = 'multiply';
    ctx.filter = `blur(${(soft * 0.8).toFixed(1)}px)`;
    ctx.fillStyle = '#00ffff';
    path(LIPS_OUTER, 1.18);
    path(EYE_L, 1.45);
    path(EYE_R, 1.45);
    path(BROW_L, 1.3);
    path(BROW_R, 1.3);
    // и вырубаем внутренность рта из G, чтобы тинт не красил зубы
    ctx.filter = 'none';
    ctx.fillStyle = '#ff00ff';
    path(LIPS_INNER, 1.0);

    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    return canvas;
  }
}
function centroid(pts, idx) {
  let sx = 0, sy = 0;
  for (const i of idx) { sx += pts[i * 2]; sy += pts[i * 2 + 1]; }
  return [sx / idx.length, sy / idx.length];
}

/* -------------------------------------------------------------- one euro */

class OneEuroArray {
  constructor(size, { minCutoff = 1.1, beta = 0.02, dCutoff = 1.0 } = {}) {
    this.size = size; this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff;
    this.x = new Float32Array(size); this.dx = new Float32Array(size);
    this.ready = false; this.lastTime = 0;
  }
  reset() { this.ready = false; }
  filter(sample, timeSec) {
    const { x, dx, size } = this;
    if (!this.ready) {
      for (let i = 0; i < size; i++) { x[i] = sample[i]; dx[i] = 0; }
      this.ready = true; this.lastTime = timeSec;
      return x;
    }
    let dt = timeSec - this.lastTime;
    if (!(dt > 0) || dt > 0.2) dt = 1 / 60;
    this.lastTime = timeSec;
    const aD = alpha(this.dCutoff, dt);
    for (let i = 0; i < size; i++) {
      const raw = sample[i];
      const rate = (raw - x[i]) / dt;
      dx[i] += aD * (rate - dx[i]);
      const cutoff = this.minCutoff + this.beta * Math.abs(dx[i]);
      const a = alpha(cutoff, dt);
      x[i] += a * (raw - x[i]);
    }
    return x;
  }
}
function alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt); }

/* -------------------------------------------------------------- renderer */

class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      desynchronized: true, powerPreference: 'high-performance', preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl; this.canvas = canvas; this.width = 0; this.height = 0;
    this.programs = {
      blur: buildProgram(gl, VERT, BLUR_FRAG),
      composite: buildProgram(gl, VERT, COMPOSITE_FRAG),
      mask: buildProgram(gl, VERT, MASK_FRAG),
    };
    this.quad = gl.createVertexArray();
    gl.bindVertexArray(this.quad);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.srcTex = createTexture(gl);
    this.maskTex = createTexture(gl);
    this.srcSize = [0, 0]; this.maskSize = [0, 0];
    this.targets = { halfA: null, halfB: null, quarterA: null, quarterB: null };
  }
  resize(width, height) {
    const w = Math.max(16, Math.round(width)), h = Math.max(16, Math.round(height));
    if (w === this.width && h === this.height) return;
    this.width = w; this.height = h;
    this.canvas.width = w; this.canvas.height = h;
    const gl = this.gl;
    for (const key of Object.keys(this.targets)) {
      if (this.targets[key]) {
        gl.deleteTexture(this.targets[key].tex);
        gl.deleteFramebuffer(this.targets[key].fbo);
      }
    }
    this.targets.halfA = createTarget(gl, Math.max(8, w >> 1), Math.max(8, h >> 1));
    this.targets.halfB = createTarget(gl, Math.max(8, w >> 1), Math.max(8, h >> 1));
    this.targets.quarterA = createTarget(gl, Math.max(8, w >> 2), Math.max(8, h >> 2));
    this.targets.quarterB = createTarget(gl, Math.max(8, w >> 2), Math.max(8, h >> 2));
  }
  uploadSource(source, width, height) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (width !== this.srcSize[0] || height !== this.srcSize[1]) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      this.srcSize = [width, height];
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    }
  }
  uploadMask(canvas) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    if (canvas.width !== this.maskSize[0] || canvas.height !== this.maskSize[1]) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
      this.maskSize = [canvas.width, canvas.height];
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    }
  }
  _pass(program, target, setup, { mirror = 0, flipY = 0 } = {}) {
    const gl = this.gl;
    gl.useProgram(program.id);
    gl.bindVertexArray(this.quad);
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.w, target.h);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
    }
    program.set1f('uMirror', mirror);
    program.set1f('uFlipY', flipY);
    setup(program);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  _blur(from, to, dx, dy) {
    const blur = this.programs.blur;
    this._pass(blur, to, (p) => {
      this.gl.activeTexture(this.gl.TEXTURE0);
      this.gl.bindTexture(this.gl.TEXTURE_2D, from.tex ?? from);
      p.set1i('uTex', 0);
      p.set2f('uStep', dx, dy);
    });
  }
  render(o) {
    const gl = this.gl;
    const { halfA, halfB, quarterA, quarterB } = this.targets;
    const p = o.params;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);

    const rx = (o.blurScale * 1.15) / Math.max(1, halfA.w);
    const ry = (o.blurScale * 1.15) / Math.max(1, halfA.h);
    this._blur({ tex: this.srcTex }, halfA, rx, 0);
    this._blur(halfA, halfB, 0, ry);
    this._blur(halfB, quarterA, (o.blurScale * 2.6) / Math.max(1, quarterA.w), 0);
    this._blur(quarterA, quarterB, 0, (o.blurScale * 2.6) / Math.max(1, quarterB.h));

    if (o.showMask) {
      this._pass(this.programs.mask, null, (prog) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
        prog.set1i('uSrc', 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
        prog.set1i('uMask', 1);
        prog.set4f('uCrop', o.crop[0], o.crop[1], o.crop[2], o.crop[3]);
      }, { mirror: o.mirror, flipY: 1 });
      return;
    }

    this._pass(this.programs.composite, null, (prog) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      prog.set1i('uSrc', 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, halfB.tex);
      prog.set1i('uFine', 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, quarterB.tex);
      prog.set1i('uWide', 2);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      prog.set1i('uMask', 3);

      prog.set4f('uCrop', o.crop[0], o.crop[1], o.crop[2], o.crop[3]);
      prog.set1f('uFace', o.face);
      prog.set1f('uSmooth', p.smooth);
      prog.set1f('uEven', p.even);
      prog.set1f('uBright', p.bright);
      prog.set1f('uTeeth', p.teeth);
      prog.set1f('uEyeWhite', p.eyeWhite);
      prog.set3f('uLipColor', p.lipColor[0], p.lipColor[1], p.lipColor[2]);
      prog.set1f('uLipAmount', p.lipAmount);
      prog.set3f('uIrisColor', p.irisColor[0], p.irisColor[1], p.irisColor[2]);
      prog.set1f('uIrisAmount', p.irisAmount);
    }, { mirror: o.mirror, flipY: 1 });
  }
}

function createTexture(gl) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}
function createTarget(gl, w, h) {
  const tex = createTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`Render target ${w}x${h} incomplete`);
  return { tex, fbo, w, h };
}
function compile(gl, type, source) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'unknown error';
    gl.deleteShader(sh);
    throw new Error(`shader compile failed: ${log}`);
  }
  return sh;
}
function buildProgram(gl, vertSrc, fragSrc) {
  const vs = compile(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fragSrc);
  const id = gl.createProgram();
  gl.attachShader(id, vs); gl.attachShader(id, fs);
  gl.bindAttribLocation(id, 0, 'aPos');
  gl.linkProgram(id);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!gl.getProgramParameter(id, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(id) || 'unknown'}`);
  }
  const cache = new Map();
  const loc = (name) => { if (!cache.has(name)) cache.set(name, gl.getUniformLocation(id, name)); return cache.get(name); };
  return {
    id, loc,
    set1i: (n, v) => gl.uniform1i(loc(n), v),
    set1f: (n, v) => gl.uniform1f(loc(n), v),
    set2f: (n, a, b) => gl.uniform2f(loc(n), a, b),
    set3f: (n, a, b, c) => gl.uniform3f(loc(n), a, b, c),
    set4f: (n, a, b, c, d) => gl.uniform4f(loc(n), a, b, c, d),
    set4fv: (n, v) => gl.uniform4fv(loc(n), v),
  };
}

/* -------------------------------------------------------------- facade */

function hex2rgb01(h) {
  const n = parseInt(h.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export class FXGL {
  constructor() {
    this.renderers = new Map(); // "WxH" -> { renderer, canvas }
    this.mask = new MaskPainter(320);
    this.filter = null;
    this.faceConf = 0;
    this.pts = new Float32Array(478 * 2);
    this.tmp = null;
  }
  static get supported() {
    try { const c = document.createElement('canvas'); return !!c.getContext('webgl2'); } catch (e) { return false; }
  }
  _rendererFor(W, H) {
    const key = W + 'x' + H;
    let e = this.renderers.get(key);
    if (e === undefined) {
      const canvas = document.createElement('canvas');
      try {
        const renderer = new Renderer(canvas);
        e = { renderer, canvas };
      } catch (err) {
        e = null; // помечаем: этот размер не работает (нет WebGL2 и т.п.)
      }
      this.renderers.set(key, e);
    }
    return e;
  }
  /**
   * Рисует кадр с GPU-эффектами в 2D-контекст ctx (W×H).
   * o: { vidW, vidH, sx, sy, sw, sh, fx, landmarks, mirror, showMask }
   */
  draw(ctx, source, W, H, o) {
    const entry = this._rendererFor(W, H);
    if (!entry) return false;
    const { renderer, canvas } = entry;
    renderer.resize(W, H);

    // сглаживание ландмарков
    let pts = null;
    const tSec = performance.now() / 1000;
    if (o.landmarks && o.landmarks.length === 478) {
      const arr = this.pts;
      for (let i = 0; i < 478; i++) {
        arr[i * 2] = o.landmarks[i].x;
        arr[i * 2 + 1] = o.landmarks[i].y;
      }
      if (!this.filter) this.filter = new OneEuroArray(956);
      pts = this.filter.filter(arr, tSec);
    } else if (this.filter) {
      this.filter.reset();
    }
    const target = pts ? 1 : 0;
    this.faceConf += (target - this.faceConf) * 0.2;

    renderer.uploadSource(source, o.vidW, o.vidH);
    this.mask.setAspect(o.vidW / o.vidH);
    renderer.uploadMask(this.mask.paint(pts));

    // радиус размытия ~ ширина лица, чтобы эффект не «плыл» при движении
    let blurScale = 3.0;
    if (pts) {
      let xmin = 1, xmax = 0;
      for (const i of FACE_OVAL) {
        if (pts[i * 2] < xmin) xmin = pts[i * 2];
        if (pts[i * 2] > xmax) xmax = pts[i * 2];
      }
      blurScale = Math.min(10, Math.max(2.2, (xmax - xmin) * o.vidW / 55));
    }

    const fx = o.fx;
    const iris = (fx.eyeColor && fx.eyeColor !== 'off') ? hex2rgb01(fx.eyeColor) : [0, 0, 0];
    const lip = (fx.lipColor && fx.lipColor !== 'off') ? hex2rgb01(fx.lipColor) : [0.6, 0.1, 0.15];
    renderer.render({
      crop: [o.sx / o.vidW, o.sy / o.vidH, o.sw / o.vidW, o.sh / o.vidH],
      face: this.faceConf,
      blurScale,
      mirror: o.mirror ? 1 : 0,
      showMask: !!o.showMask,
      params: {
        smooth: (fx.skin / 100) * 0.92,
        even: (fx.skin / 100) * 0.55,
        bright: (fx.bright / 30) * 0.35,
        teeth: fx.teeth / 100,
        eyeWhite: (fx.eyeColor && fx.eyeColor !== 'off') ? 0.32 : 0.0,
        lipColor: lip,
        lipAmount: (fx.lipColor && fx.lipColor !== 'off') ? Math.min(0.95, fx.lipI / 100) : 0,
        irisColor: iris,
        irisAmount: (fx.eyeColor && fx.eyeColor !== 'off') ? Math.min(0.95, fx.eyeI / 100) : 0,
      },
    });
    ctx.drawImage(canvas, 0, 0, W, H);
    return true;
  }
}
