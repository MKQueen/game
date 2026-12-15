// 羽球争锋3D · 手机球拍控制页
// 手机连接电脑上的游戏页（通过 WebSocket 配对），发送落点（ax/depth）与击球事件。
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, Number.isFinite(v) ? v : 0));
const SHOT_NAMES = { smash: '杀/扑', clear: '高/挑', drop: '吊/放', dive: '鱼跃' };
const SHOTS = new Set(Object.keys(SHOT_NAMES));

const entry = $('entry');
const pad = $('pad');
const welcome = $('welcome');
const control = $('control');
const entryMessage = $('entryMessage');
const welcomeMessage = $('welcomeMessage');
const message = $('message');
const statusEl = $('status');
const court = $('court');
const target = $('target');

let ws = null;
let pair = null;
let connected = false;
let chosen = false;
let stopping = false;
let hostGone = false;
let reconnectTimer = 0;
let seq = 0;
let lastAimKey = '';
let lastInputAt = 0;
let lastPing = 0;
let wakeLock = null;

const prefs = {
  sensitivity: clamp(Number(localStorage.getItem('racket.sensitivity')) || 2.6, 1.2, 4.5),
  vibrate: localStorage.getItem('racket.vibrate') !== '0',
  swing: localStorage.getItem('racket.swing') !== '0',
  swingSensitivity: clamp(Number(localStorage.getItem('racket.swingSensitivity')) || 1, 0.6, 1.8),
  swingKind: ['auto', 'smash', 'clear', 'drop'].includes(localStorage.getItem('racket.swingKind'))
    ? localStorage.getItem('racket.swingKind')
    : 'auto',
};

const aim = { ax: 0, depth: 0.55 };
let motionOn = false;
let motionAllowed = true;
let orientationReady = false;
let listenersOn = false;
let lastOrientationAt = 0;
let tilt = { x: 0, y: 0 };
let baseline = null;
let swingArmedAt = 0;
let lastSwingAt = 0;
let dragId = null;
let lastButtonShotAt = 0;
let sensorTimer = 0;

function savePref(key, value) {
  try {
    localStorage.setItem('racket.' + key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
  } catch {}
}

function setStatus(text, cls = '') {
  statusEl.textContent = text;
  statusEl.className = 'status' + (cls ? ' ' + cls : '');
}

function say(text) {
  message.textContent = text;
  welcomeMessage.textContent = text;
}

function setEntryMessage(text) {
  entryMessage.textContent = text || '';
}

function showEntry(text = '') {
  entry.hidden = false;
  pad.hidden = true;
  control.hidden = true;
  welcome.hidden = false;
  chosen = false;
  setEntryMessage(text);
  setStatus(text ? '未连接' : '等待连接', text ? 'off' : '');
  stopWakeLock();
}

function showPad() {
  entry.hidden = true;
  pad.hidden = false;
  if (chosen) {
    welcome.hidden = true;
    control.hidden = false;
  } else {
    welcome.hidden = false;
    control.hidden = true;
  }
  setStatus('已连接', 'on');
}

function showControl() {
  entry.hidden = true;
  pad.hidden = false;
  welcome.hidden = true;
  control.hidden = false;
  chosen = true;
  updateMotionUi();
}

function updateSecurityNote() {
  const text = window.isSecureContext
    ? '安全连接：可以开启体感。'
    : '当前是 HTTP 连接：体感不可用，只能触屏控制。要体感，请用电脑上的 HTTPS 地址重新扫码。';
  $('secureNote').textContent = text;
  $('settingsSecure').textContent = text;
}

function updateMotionUi() {
  $('motionToggle').textContent = motionOn ? '关闭体感' : '开启体感';
  const swingBar = document.querySelector('.swingBar');
  if (swingBar) swingBar.hidden = !motionOn;
  $('aimHint').textContent = motionOn ? '倾斜手机选落点' : '拖动球场选落点';
  $('motionState').textContent = motionOn
    ? orientationReady
      ? motionAllowed
        ? '体感在线 · 可倾斜瞄准、挥拍击球'
        : '体感在线 · 可倾斜瞄准（挥拍权限未授予，请用按钮）'
      : '体感已开启 · 等待方向传感器…'
    : '触屏模式 · 可点按钮击球';
  $('swingToggle').disabled = !motionOn || !motionAllowed;
  $('swingToggle').checked = motionOn && motionAllowed ? prefs.swing : false;
  $('calibrate').disabled = !motionOn;
  $('calibrateQuick').disabled = !motionOn;
}

function parsePair(text) {
  const m = /([A-Za-z0-9]{6})\.([a-fA-F0-9]{36})/.exec(String(text || '').trim());
  return m ? [m[1].toUpperCase(), m[2].toLowerCase()] : null;
}

function wsUrl() {
  return (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/racket/ws';
}

function connect() {
  if (!pair || stopping || hostGone) return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  const sock = new CourtLink(false);
  ws = sock;
  setStatus('连接中…', '');
  sock.onopen = () => {
    sock.send(JSON.stringify({ type: 'padJoin', code: pair[0], secret: pair[1] }));
  };
  sock.onmessage = (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m && typeof m.type === 'string') handle(m);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    connected = false;
    if (stopping || hostGone) return;
    setStatus('连接中断，重连中…', 'off');
    say('连接中断，正在重连…');
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 1500);
  };
  sock.onerror = () => {};
}

function handle(m) {
  if (m.type === 'welcome') {
    connected = true;
    hostGone = false;
    stopping = false;
    lastAimKey = '';
    showPad();
    sendInput(true);
    requestWakeLock();
    return;
  }
  if (m.type === 'error') {
    stopping = true;
    clearTimeout(reconnectTimer);
    showEntry(m.reason || '配对失败，请重新扫码。');
    return;
  }
  if (m.type === 'hostGone') {
    hostGone = true;
    connected = false;
    clearTimeout(reconnectTimer);
    showEntry(m.reason === 'host reconnected' ? '电脑已刷新，请重新扫码。' : '电脑已断开，请重新扫码。');
    return;
  }
  if (m.type === 'replaced') {
    stopping = true;
    connected = false;
    clearTimeout(reconnectTimer);
    showEntry('另一部手机接管了球拍，本页已断开。');
    return;
  }
  if (m.type === 'command' && m.action === 'calibrate') {
    calibrate();
    return;
  }
}

function sendInput(force = false) {
  if (!connected || !ws || ws.readyState !== 1) return;
  const key = aim.ax.toFixed(3) + '|' + aim.depth.toFixed(3);
  const now = performance.now();
  if (!force && key === lastAimKey && now - lastInputAt < 250) return;
  lastAimKey = key;
  lastInputAt = now;
  ws.send(
    JSON.stringify({
      type: 'padInput',
      ax: Math.round(aim.ax * 1000) / 1000,
      depth: Math.round(aim.depth * 1000) / 1000,
      seq: ++seq,
      t: Date.now(),
    }),
  );
}

function renderAim() {
  target.style.left = 50 + aim.ax * 50 + '%';
  target.style.top = 100 - aim.depth * 100 + '%';
}

function flashShot(kind) {
  const btn = document.querySelector('.shotRow button[data-shot="' + kind + '"]');
  if (!btn) return;
  btn.classList.add('flash');
  setTimeout(() => btn.classList.remove('flash'), 140);
}

function fireShot(kind, power) {
  if (!connected || !ws || ws.readyState !== 1) {
    say('还没连上电脑，请重新扫码连接。');
    return;
  }
  if (document.hidden) return;
  const k = SHOTS.has(kind) ? kind : 'smash';
  ws.send(JSON.stringify({ type: 'padShot', k, power, seq: ++seq, t: Date.now() }));
  if (power != null) {
    $('aimHint').textContent = ({smash:'杀/扑', clear:'高/挑', drop:'吊/放'})[k] + ' · ' + Math.round(power * 100) + '%';
  }
  flashShot(k);
  if (prefs.vibrate && navigator.vibrate) {
    try {
      navigator.vibrate(k === 'dive' ? 24 : 15);
    } catch {}
  }
}

function buttonShot(kind) {
  const now = performance.now();
  if (now - lastButtonShotAt < 90) return;
  lastButtonShotAt = now;
  swingArmedAt = now + 450;
  fireShot(kind);
}

// ---------- 触屏落点 ----------
function aimFromPointer(e) {
  const r = court.getBoundingClientRect();
  if (!r.width || !r.height) return;
  aim.ax = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
  aim.depth = clamp((r.bottom - e.clientY) / r.height, 0, 1);
  renderAim();
  sendInput(true);
}

court.addEventListener('pointerdown', (e) => {
  if (dragId !== null) return;
  e.preventDefault();
  dragId = e.pointerId;
  try {
    court.setPointerCapture(dragId);
  } catch {}
  aimFromPointer(e);
});
court.addEventListener('pointermove', (e) => {
  if (dragId !== e.pointerId) return;
  e.preventDefault();
  aimFromPointer(e);
});
function endDrag(e) {
  if (dragId === null || (e && e.pointerId !== dragId)) return;
  dragId = null;
}
court.addEventListener('pointerup', endDrag);
court.addEventListener('pointercancel', endDrag);
court.addEventListener('lostpointercapture', endDrag);

// ---------- 击球按钮 ----------
document.querySelectorAll('.shotRow button').forEach((btn) => {
  const kind = btn.dataset.shot;
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    buttonShot(kind);
  });
  btn.addEventListener('click', (e) => {
    if (e.detail === 0) buttonShot(kind);
  });
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      buttonShot(kind);
    }
  });
});

// ---------- 体感 ----------
function tiltFromEvent(e) {
  const beta = ((e.beta ?? 0) * Math.PI) / 180;
  const gamma = ((e.gamma ?? 0) * Math.PI) / 180;
  const gx = Math.sin(gamma) * Math.cos(beta);
  const gy = -Math.sin(beta);
  const angle =
    ((window.screen?.orientation?.angle ??
      (typeof window.orientation === 'number' ? window.orientation : 0)) *
      Math.PI) /
    180;
  return {
    x: gx * Math.cos(angle) - gy * Math.sin(angle),
    y: -gx * Math.sin(angle) - gy * Math.cos(angle),
  };
}

function onOrientation(e) {
  if (!motionOn || e.beta == null || e.gamma == null) return;
  lastOrientationAt = performance.now();
  const first = !orientationReady;
  orientationReady = true;
  tilt = tiltFromEvent(e);
  if (!baseline) baseline = { ...tilt };
  if (first) {
    say(
      motionAllowed
        ? '体感在线：可倾斜瞄准、挥拍击球；握稳后点「校准中心」。'
        : '体感在线：可倾斜瞄准；挥拍未授权，请用按钮击球。',
    );
    updateMotionUi();
  }
}

import { Swing } from './swing.js';
const swing = new Swing();
function onMotion(e) {
  if (!motionOn || !motionAllowed || document.hidden) return;
  if (!prefs.swing || dragId !== null) return;
  const now = performance.now();
  if (now < swingArmedAt) return;
  const angle = (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180;
  const shot = swing.feed(e, now, prefs.swingSensitivity, angle);
  if (shot) {
    lastSwingAt = now;
    swingArmedAt = now + 250;
    fireShot(prefs.swingKind === 'auto' ? shot.kind : prefs.swingKind, shot.power);
  }
}

function onOrientationTurn() {
  if (!motionOn) return;
  baseline = null;
  swingArmedAt = performance.now() + 700;
}

function attachMotionListeners() {
  if (listenersOn) return;
  listenersOn = true;
  window.addEventListener('deviceorientation', onOrientation);
  window.addEventListener('devicemotion', onMotion);
  window.addEventListener('orientationchange', onOrientationTurn);
  window.screen?.orientation?.addEventListener?.('change', onOrientationTurn);
}

async function enableMotion() {
  if (motionOn) return;
  if (!window.isSecureContext) {
    say('体感需要 HTTPS 安全连接，当前只能用触屏。');
    return;
  }
  if (typeof DeviceOrientationEvent === 'undefined') {
    say('这台设备或浏览器不支持方向传感器，请用触屏。');
    return;
  }
  motionAllowed = true;
  try {
    const asks = [];
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      asks.push(['orientation', DeviceOrientationEvent.requestPermission()]);
    }
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      asks.push(['motion', DeviceMotionEvent.requestPermission()]);
    }
    const results = {};
    for (const [name, promise] of asks) results[name] = await promise;
    if (results.orientation && results.orientation !== 'granted') {
      say('未允许「动作与方向」权限，体感未开启。');
      return;
    }
    motionAllowed =
      typeof DeviceMotionEvent !== 'undefined' && (!results.motion || results.motion === 'granted');
    if (!motionAllowed) {
      // 先提示，等方向传感器数据到达后会再显示“体感在线（仅倾斜）”。
      say('已允许倾斜瞄准；「运动与健身」未允许，挥拍不可用，可用按钮击球。');
    }
  } catch (err) {
    say('体感授权失败：' + (err?.message || '请检查浏览器权限'));
    return;
  }
  motionOn = true;
  orientationReady = false;
  baseline = null;
  lastOrientationAt = 0;
  swingArmedAt = performance.now() + 1200;
  attachMotionListeners();
  showControl();
  updateMotionUi();
  say(
    motionAllowed
      ? '体感已开启：握稳手机后点「校准中心」。'
      : '体感已开启（可倾斜瞄准）；「运动与健身」未允许，挥拍不可用，请用按钮。',
  );
  clearTimeout(sensorTimer);
  sensorTimer = setTimeout(() => {
    if (!motionOn) return;
    if (!orientationReady || performance.now() - lastOrientationAt > 2000) {
      say('没有收到方向传感器数据，请检查系统权限或改用触屏。');
    }
  }, 2200);
  requestWakeLock();
}

function disableMotion() {
  if (!motionOn) return;
  motionOn = false;
  orientationReady = false;
  baseline = null;
  clearTimeout(sensorTimer);
  updateMotionUi();
  say('已关闭体感，改成拖动球场选落点。');
}

function calibrate() {
  if (!motionOn) {
    say('先点「开启体感」再校准。');
    return;
  }
  if (!orientationReady) {
    say('还没收到方向传感器数据，请稍等。');
    return;
  }
  baseline = { ...tilt };
  swingArmedAt = performance.now() + 700;
  say('已按当前握法校准中心。');
  sendInput(true);
}

function enterTouch() {
  motionOn = false;
  updateMotionUi();
  showControl();
  say('触屏模式：拖动球场选落点，点下方按钮击球。');
  sendInput(true);
}

$('motionBtn').onclick = enableMotion;
$('touchBtn').onclick = enterTouch;
$('motionToggle').onclick = () => (motionOn ? disableMotion() : enableMotion());
$('calibrate').onclick = calibrate;
$('calibrateQuick').onclick = calibrate;
$('swingToggle').checked = prefs.swing;
$('swingToggle').onchange = () => {
  prefs.swing = $('swingToggle').checked;
  savePref('swing', prefs.swing);
};
$('swingKind').value = prefs.swingKind;
$('swingKind').onchange = () => {
  prefs.swingKind = $('swingKind').value;
  savePref('swingKind', prefs.swingKind);
};
$('vibrate').checked = prefs.vibrate;
$('vibrate').onchange = () => {
  prefs.vibrate = $('vibrate').checked;
  savePref('vibrate', prefs.vibrate);
};
$('sensitivity').value = String(prefs.sensitivity);
$('sensitivity').oninput = () => {
  prefs.sensitivity = clamp(Number($('sensitivity').value) || 2.6, 1.2, 4.5);
  savePref('sensitivity', prefs.sensitivity);
};
$('swingSensitivity').value = String(prefs.swingSensitivity);
$('swingSensitivity').oninput = () => {
  prefs.swingSensitivity = clamp(Number($('swingSensitivity').value) || 1, 0.6, 1.8);
  savePref('swingSensitivity', prefs.swingSensitivity);
};

$('disconnect').onclick = () => {
  stopping = true;
  connected = false;
  clearTimeout(reconnectTimer);
  try {
    ws?.close();
  } catch {}
  ws = null;
  showEntry('已断开连接。');
};

// ---------- 连接表单 ----------
$('joinForm').onsubmit = (e) => {
  e.preventDefault();
  const parsed = parsePair($('pairing').value);
  if (!parsed) {
    setEntryMessage('配对串不完整：应为「6位配对码.密钥」。');
    return;
  }
  stopping = false;
  hostGone = false;
  pair = parsed;
  setEntryMessage('正在连接电脑…');
  connect();
};

function readHash() {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return '';
  }
}

// ---------- 主循环 ----------
function loop(now) {
  const dt = Math.min(0.05, Math.max(0.001, (now - (loop.last || now)) / 1000));
  loop.last = now;
  if (motionOn && orientationReady && baseline && !document.hidden && now >= swing.until) {
    let dx = tilt.x - baseline.x;
    let dy = tilt.y - baseline.y;
    const dead = 0.025;
    dx = Math.abs(dx) < dead ? 0 : dx - Math.sign(dx) * dead;
    dy = Math.abs(dy) < dead ? 0 : dy - Math.sign(dy) * dead;
    if (dx) aim.ax = clamp(aim.ax + dx * prefs.sensitivity * dt, -1, 1);
    if (dy) aim.depth = clamp(aim.depth - dy * prefs.sensitivity * dt, 0, 1);
  }
  renderAim();
  if (connected && now - lastAimKeyTime > 30) {
    lastAimKeyTime = now;
    sendInput();
  }
  requestAnimationFrame(loop);
}
let lastAimKeyTime = 0;
requestAnimationFrame(loop);

// ---------- 连接状态与系统事件 ----------
function onVisibility() {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify({ type: 'padPresence', away: document.hidden }));
    } catch {}
  }
  if (!document.hidden) {
    requestWakeLock();
    lastAimKey = '';
    sendInput(true);
    if (motionOn) {
      baseline = null;
      swingArmedAt = performance.now() + 1000;
    }
  }
}
document.addEventListener('visibilitychange', onVisibility);

setInterval(() => {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
  }
}, 3000);

async function requestWakeLock() {
  try {
    if (!('wakeLock' in navigator) || wakeLock) return;
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch {}
}
function stopWakeLock() {
  try {
    wakeLock?.release();
  } catch {}
  wakeLock = null;
}
document.addEventListener('pointerdown', requestWakeLock, { passive: true });

for (const event of ['contextmenu', 'selectstart', 'copy', 'cut', 'dragstart']) {
  document.addEventListener(event, (e) => e.preventDefault());
}

updateSecurityNote();
updateMotionUi();
showEntry('');
const initial = parsePair(readHash());
if (initial) {
  pair = initial;
  setEntryMessage('正在连接电脑…');
  connect();
} else {
  setEntryMessage('');
}
