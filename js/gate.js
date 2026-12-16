/* TrueLedger — gate.js
   Post-intro Auth, Name Onboarding & AES-256-GCM PIN Gate:
   1. 'auth'   : Sign in / Register with Supabase (Email or Google OAuth)
   2. 'name'   : Ask the user's name after login/registration (+ optional 4-6 digit PIN)
   3. 'unlock' : Returning signed-in users unlock their encrypted vault with PIN only. */
(function () {
  'use strict';

  var root = document.documentElement;
  var gate = document.getElementById('gate');
  window.TL = window.EF = window.TL || window.EF || {};
  if (!gate) { window.TL.Gate = window.EF.Gate = { lock: function () {}, hasPin: function () { return false; } }; return; }

  var LOCK_KEY = 'trueledger.lock';
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var finePointer = window.matchMedia('(hover:hover) and (pointer:fine)').matches;

  function $(id) { return document.getElementById(id); }
  var panel = $('g-panel'), form = $('g-form'), card = $('g-card'), word = $('g-word');
  var eyebrowT = $('g-eyebrow-t');
  var authWrap = $('g-auth-wrap'), authAux = $('g-auth-aux'), forgotPwBtn = $('g-forgot-pw'), tabLogin = $('g-tab-login'), tabSignup = $('g-tab-signup');
  var googleBtn = $('g-google'), emailIn = $('g-email'), passIn = $('g-pass');
  var resetWrap = $('g-reset-wrap'), resetPassIn = $('g-reset-pass'), resetConfirmIn = $('g-reset-confirm');
  var nameWrap = $('g-name-wrap'), nameIn = $('gt-name'), pinWrap = $('g-pin-wrap'), pinEl = $('g-pin'), pinIn = $('g-pin-input');
  var pinLab = $('g-pin-lab'), msg = $('g-msg'), submit = $('g-submit'), submitT = $('g-submit-t');
  var demoBtn = $('g-demo'), forgot = $('g-forgot'), switchBtn = $('g-switch'), fine = $('g-fine'), eye = $('g-eye');
  var title = $('g-title'), sub = $('g-sub'), holder = $('g-holder'), last = $('g-last');
  var cells = Array.prototype.slice.call(pinEl.querySelectorAll('i'));
  var pars = Array.prototype.slice.call(gate.querySelectorAll('.g-par'));
  var dotsCanvas = $('g-dots'), dctx = dotsCanvas.getContext('2d');

  var mode = 'auth', authTab = 'login', lockRec = null, pinMax = 6, busy = false, looping = false, raf = 0;
  var W = 0, H = 0, dpr = 1, gs = 24;
  var mx = 0.5, my = 0.5, tmx = 0.5, tmy = 0.5, lastMove = 0, pulses = [];
  var tiles = null, forgotTimer = 0, lockTimer = 0;

  /* ---------- storage + hashing (per-user scoped) ---------- */
  function lockKey() {
    var Sec = window.EF && window.EF.Security;
    return Sec && Sec.scopedKey ? Sec.scopedKey(LOCK_KEY) : LOCK_KEY;
  }
  function pinLenKey() {
    var Sec = window.EF && window.EF.Security;
    return Sec && Sec.scopedKey ? Sec.scopedKey('trueledger.pin_len') : 'trueledger.pin_len';
  }
  function getLock() {
    try {
      var Sec = window.EF && window.EF.Security;
      var uid = Sec && Sec.getActiveUserId ? Sec.getActiveUserId() : 'guest';
      var raw = localStorage.getItem(lockKey());
      if (!raw && uid === 'guest') raw = localStorage.getItem(LOCK_KEY) || localStorage.getItem('expenseflow.lock');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function saveLock(rec) { try { localStorage.setItem(lockKey(), JSON.stringify(rec)); } catch (e) {} }
  function randomSalt() {
    try { var a = new Uint8Array(12); crypto.getRandomValues(a); return Array.prototype.map.call(a, function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
    catch (e) { return String(Math.random()).slice(2) + Date.now(); }
  }
  function hasSubtle() { return !!(window.crypto && crypto.subtle && window.TextEncoder); }
  function hashPin(pin, salt, alg) {
    if (alg === 'sha256' && hasSubtle()) {
      return crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin)).then(function (b) {
        return Array.prototype.map.call(new Uint8Array(b), function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
      });
    }
    var h = 2166136261, s = salt + ':' + pin;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return Promise.resolve('f' + h.toString(16));
  }
  function bestAlg() { return hasSubtle() ? 'sha256' : 'fnv'; }
  function emit(name, detail) { document.dispatchEvent(new CustomEvent(name, { detail: detail })); }

  function hasAnyLock() {
    var Sec = window.EF && window.EF.Security;
    return !!(getLock() || (Sec && Sec.hasVault()));
  }

  /* ---------- attempts ---------- */
  function lockoutLeft() {
    var Sec = window.EF && window.EF.Security;
    if (Sec && Sec.getLockoutInfo) {
      var info = Sec.getLockoutInfo();
      if (info.isHardLockout) return 86400000;
      return info.remainingSeconds * 1000;
    }
    var u = 0; try { u = +sessionStorage.getItem('ef-until') || 0; } catch (e) {} return Math.max(0, u - Date.now());
  }
  function bumpAttempts() {
    var Sec = window.EF && window.EF.Security;
    if (Sec && Sec.recordFailedAttempt) return Sec.recordFailedAttempt().failedAttempts;
    var n = 0; try { n = (+sessionStorage.getItem('ef-tries') || 0) + 1; sessionStorage.setItem('ef-tries', String(n)); if (n >= 5) { sessionStorage.setItem('ef-until', String(Date.now() + 30000)); sessionStorage.setItem('ef-tries', '0'); } } catch (e) {}
    return n;
  }
  function resetAttempts() {
    var Sec = window.EF && window.EF.Security;
    if (Sec && Sec.resetFailedAttempts) Sec.resetFailedAttempts();
    try { sessionStorage.removeItem('ef-tries'); sessionStorage.removeItem('ef-until'); } catch (e) {}
  }
  function tickLockout() {
    clearInterval(lockTimer);
    if (mode !== 'unlock') { submit.disabled = false; return; }
    var Sec = window.EF && window.EF.Security;
    var info = Sec && Sec.getLockoutInfo ? Sec.getLockoutInfo() : null;
    if (info && info.isHardLockout) {
      submit.disabled = true;
      say('Maximum PIN attempts reached. Switch account or re-verify.', false);
      return;
    }
    var left = lockoutLeft();
    if (!left) { submit.disabled = false; return; }
    submit.disabled = true;
    lockTimer = setInterval(function () {
      var l = lockoutLeft();
      if (!l) { clearInterval(lockTimer); submit.disabled = false; say('', false); return; }
      say('Too many tries. Try again in ' + Math.ceil(l / 1000) + 's.', false);
    }, 250);
  }

  /* ---------- copy + modes ---------- */
  function say(text, ok) { msg.textContent = text || ''; msg.classList.toggle('ok', !!ok); }

  function setTitle(text) {
    title.textContent = '';
    title.setAttribute('aria-label', text);
    var words = text.split(' '), idx = 0;
    words.forEach(function (w, wi) {
      var wordEl = document.createElement('span'); wordEl.className = 'kin-word'; wordEl.setAttribute('aria-hidden', 'true');
      w.split('').forEach(function (ch) { var s = document.createElement('span'); s.className = 'kin-ch'; s.style.setProperty('--i', idx++); s.textContent = ch; wordEl.appendChild(s); });
      title.appendChild(wordEl);
      if (wi < words.length - 1) title.appendChild(document.createTextNode(' '));
    });
  }

  function updateAuthTabUI() {
    if (!tabLogin || !tabSignup) return;
    var isLogin = authTab === 'login';
    tabLogin.classList.toggle('on', isLogin);
    tabSignup.classList.toggle('on', !isLogin);
    tabLogin.setAttribute('aria-selected', String(isLogin));
    tabSignup.setAttribute('aria-selected', String(!isLogin));
    if (authAux) authAux.hidden = !isLogin;
    if (mode === 'auth') {
      setTitle(isLogin ? 'SIGN IN' : 'CREATE ACCOUNT');
      submitT.textContent = isLogin ? 'Sign in with Email' : 'Create account';
      if (passIn) passIn.autocomplete = isLogin ? 'current-password' : 'new-password';
    }
  }

  function setMode(m) {
    mode = m; lockRec = getLock();
    var Sec = window.EF && window.EF.Security;
    var auth = Sec && Sec.getAuthSession ? Sec.getAuthSession() : null;
    var name = '';
    try { name = (EF.Store && EF.Store.state.profile.name) || ''; } catch (e) {}

    if (m === 'auth') {
      if (eyebrowT) eyebrowT.textContent = 'TRUELEDGER // SIGN IN';
      if (authWrap) authWrap.hidden = false;
      if (resetWrap) resetWrap.hidden = true;
      nameWrap.hidden = true;
      pinWrap.hidden = true;
      demoBtn.hidden = true;
      forgot.hidden = true;
      if (switchBtn) switchBtn.hidden = true;
      if (word) word.textContent = 'ACCESS';
      sub.textContent = 'Sign in or register once with Google or Email. Each user gets an isolated ₹0 ledger.';
      fine.textContent = 'One-time sign-in: once registered, you can set a PIN so future opens only ask for your PIN.';
      holder.textContent = 'YOUR ACCOUNT';
      submit.disabled = false;
      updateAuthTabUI();
    } else if (m === 'reset') {
      if (eyebrowT) eyebrowT.textContent = 'TRUELEDGER // PASSWORD RESET';
      if (authWrap) authWrap.hidden = true;
      if (resetWrap) resetWrap.hidden = false;
      nameWrap.hidden = true;
      pinWrap.hidden = true;
      demoBtn.hidden = true;
      forgot.hidden = true;
      if (switchBtn) switchBtn.hidden = false;
      if (word) word.textContent = 'RESET';
      setTitle('NEW PASSWORD');
      sub.textContent = 'Recovery verified' + (auth && auth.email ? ' for ' + auth.email : '') + '. Choose a new password (at least 6 characters).';
      submitT.textContent = 'Save new password';
      fine.textContent = 'Your new password updates immediately on your Supabase account.';
      holder.textContent = ((auth && (auth.name || auth.email)) || 'YOUR ACCOUNT').toUpperCase();
      if (resetPassIn) resetPassIn.value = '';
      if (resetConfirmIn) resetConfirmIn.value = '';
      submit.disabled = false;
    } else if (m === 'name') {
      pinMax = 6;
      if (eyebrowT) eyebrowT.textContent = 'TRUELEDGER // YOUR PROFILE';
      if (authWrap) authWrap.hidden = true;
      if (resetWrap) resetWrap.hidden = true;
      nameWrap.hidden = false;
      pinWrap.hidden = false;
      demoBtn.hidden = false;
      demoBtn.textContent = 'Skip PIN & open wallet';
      forgot.hidden = true;
      if (switchBtn) switchBtn.hidden = false;
      if (word) word.textContent = 'WALLET';
      setTitle('YOUR NAME');
      sub.textContent = 'Welcome' + (auth && auth.email ? ' (' + auth.email + ')' : '') + '! Enter your name and an optional 4-6 digit PIN for future opens.';
      pinLab.textContent = 'OPTIONAL PIN (4 TO 6 DIGITS)';
      submitT.textContent = 'Save name & continue';
      fine.textContent = 'With a PIN, all local data is encrypted with AES-256-GCM (PBKDF2 100,000 iterations).';
      var prefill = (auth && auth.name) || name || '';
      nameIn.value = prefill;
      holder.textContent = (prefill || 'YOUR NAME').toUpperCase();
      submit.disabled = false;
    } else if (m === 'unlock' && hasAnyLock()) {
      var storedLen = 6;
      try { storedLen = parseInt(localStorage.getItem(pinLenKey()) || (lockRec && lockRec.len) || '6', 10); } catch (e) {}
      pinMax = (storedLen >= 4 && storedLen <= 6) ? storedLen : 6;
      if (eyebrowT) eyebrowT.textContent = 'TRUELEDGER // WALLET GATE';
      if (authWrap) authWrap.hidden = true;
      if (resetWrap) resetWrap.hidden = true;
      nameWrap.hidden = true;
      pinWrap.hidden = false;
      demoBtn.hidden = true;
      forgot.hidden = false;
      if (switchBtn) switchBtn.hidden = false;
      if (word) word.textContent = 'WALLET';
      setTitle('UNLOCK VAULT');
      var userGreet = (auth && (auth.name || auth.email)) ? (auth.name || auth.email.split('@')[0]) : name;
      sub.textContent = 'Welcome back' + (userGreet ? ', ' + userGreet : '') + '. Enter your passcode to decrypt your AES-256-GCM ledger.';
      pinLab.textContent = 'VAULT PASSCODE';
      submitT.textContent = 'Unlock vault';
      fine.textContent = 'Military-grade AES-256-GCM encrypted. Your plaintext ledger is never stored.';
      holder.textContent = (userGreet || 'VAULT HOLDER').toUpperCase();
    } else {
      setMode('auth');
      return;
    }

    pinIn.maxLength = pinMax; pinIn.value = '';
    cells.forEach(function (c, i) { c.hidden = i >= pinMax; });
    say('', false); updatePin(); tickLockout();
  }

  /* ---------- passcode cells ---------- */
  function updatePin() {
    var v = pinIn.value.replace(/\D/g, '').slice(0, pinMax);
    if (v !== pinIn.value) pinIn.value = v;
    cells.forEach(function (c, i) {
      c.classList.toggle('on', i < v.length);
      c.classList.toggle('cur', i === v.length && i < pinMax);
      if (i < v.length) c.setAttribute('data-d', v.charAt(i)); else c.removeAttribute('data-d');
    });
    var r = pinMax ? v.length / pinMax : 0;
    card.style.setProperty('--open', (mode === 'unlock' ? r : Math.min(1, v.length / 4)).toFixed(2));
    last.classList.toggle('live', v.length > 0);
    return v;
  }

  function pulse(big) {
    var rect = card.getBoundingClientRect();
    pulses.push({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, r: 10, a: big ? 1 : 0.7, max: big ? Math.max(W, H) : 420 });
  }

  /* ---------- motion loop: card tilt, parallax, halftone dot field ---------- */
  function sizeDots() {
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    W = window.innerWidth; H = window.innerHeight;
    dotsCanvas.width = Math.round(W * dpr); dotsCanvas.height = Math.round(H * dpr);
    gs = W < 760 ? 20 : 24;
  }

  function drawDots(t) {
    var c = dctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    var px = mx * W, py = my * H, i;
    var base = new Path2D(), mid = new Path2D(), hot = new Path2D();
    for (var y = gs / 2; y < H; y += gs) {
      for (var x = gs / 2; x < W; x += gs) {
        var dx = x - px, dy = y - py, d = Math.sqrt(dx * dx + dy * dy);
        var inf = Math.max(0, 1 - d / 200);
        var wave = (Math.sin(x * 0.018 + y * 0.012 + t * 0.0014) + 1) * 0.5;
        var r = 0.8 + wave * 0.7 + inf * inf * 5.2;
        var ring = 0;
        for (i = 0; i < pulses.length; i++) {
          var p = pulses[i], ex = x - p.x, ey = y - p.y;
          var dd = Math.abs(Math.sqrt(ex * ex + ey * ey) - p.r);
          if (dd < 46) ring = Math.max(ring, (1 - dd / 46) * p.a);
        }
        r += ring * 4.2;
        var path = (inf > 0.55 || ring > 0.5) ? hot : (inf > 0.14 || ring > 0.12) ? mid : base;
        path.moveTo(x + r, y); path.arc(x, y, r, 0, 6.2832);
      }
    }
    c.fillStyle = 'rgba(232,229,223,.15)'; c.fill(base);
    c.fillStyle = 'rgba(243,166,184,.62)'; c.fill(mid);
    c.fillStyle = 'rgba(239,64,54,.92)'; c.fill(hot);
    for (i = pulses.length - 1; i >= 0; i--) {
      pulses[i].r += 11; pulses[i].a *= 0.985;
      if (pulses[i].r > pulses[i].max || pulses[i].a < 0.05) pulses.splice(i, 1);
    }
  }

  function loop(now) {
    raf = 0;
    if (!looping) return;
    if (now - lastMove > 2200) { tmx = 0.58 + Math.sin(now / 1900) * 0.14; tmy = 0.5 + Math.cos(now / 2400) * 0.09; }
    mx += (tmx - mx) * 0.07; my += (tmy - my) * 0.07;

    var ry = (mx - 0.5) * 36 - 4, rx = -(my - 0.5) * 24;
    card.style.setProperty('--rx', rx.toFixed(2) + 'deg');
    card.style.setProperty('--ry', ry.toFixed(2) + 'deg');
    card.style.setProperty('--fx', (50 + (mx - 0.5) * 90).toFixed(1) + '%');
    card.style.setProperty('--fy', (50 + (my - 0.5) * 90).toFixed(1) + '%');
    card.style.setProperty('--fa', (ry * 4 + rx * 2).toFixed(1));
    card.style.setProperty('--fo', (0.2 + Math.min(0.4, (Math.abs(ry) + Math.abs(rx)) / 50)).toFixed(2));
    card.style.setProperty('--gx', (50 + (mx - 0.5) * 150).toFixed(1) + '%');
    card.style.setProperty('--gy', (45 + (my - 0.5) * 150).toFixed(1) + '%');
    for (var i = 0; i < pars.length; i++) {
      var dep = +pars[i].getAttribute('data-depth') || 0;
      pars[i].style.transform = 'translate3d(' + ((mx - 0.5) * dep).toFixed(1) + 'px,' + ((my - 0.5) * dep * 0.7).toFixed(1) + 'px,0)';
    }
    gate.style.setProperty('--wx', ((mx - 0.5) * -50).toFixed(1) + 'px');
    gate.style.setProperty('--wy', ((my - 0.5) * -30).toFixed(1) + 'px');
    if (!reduce) drawDots(now);
    raf = requestAnimationFrame(loop);
  }
  function startLoop() { if (looping) return; looping = true; raf = requestAnimationFrame(loop); }
  function stopLoop() { looping = false; cancelAnimationFrame(raf); }

  /* ---------- show / hide ---------- */
  function setInert(on) {
    ['bar', 'top', 'fab', 'side-menu', 'side-menu-backdrop', 'mobile-nav', 'pwa-banner'].forEach(function (id) {
      var e = $(id);
      if (e) { if (on) e.setAttribute('inert', ''); else e.removeAttribute('inert'); }
    });
    document.querySelectorAll('main, .foot').forEach(function (e) { if (on) e.setAttribute('inert', ''); else e.removeAttribute('inert'); });
  }

  function enter() {
    if (gate.classList.contains('in')) return;
    gate.classList.add('in');
    setTimeout(function () {
      try {
        if (mode === 'auth' && emailIn) emailIn.focus({ preventScroll: true });
        else if (mode === 'name') nameIn.focus({ preventScroll: true });
        else pinIn.focus({ preventScroll: true });
      } catch (e) {}
    }, 650);
  }

  function open(m) {
    setInert(true);
    root.classList.add('gate-lock');
    gate.classList.remove('leaving', 'err', 'in');
    gate.style.webkitMaskImage = gate.style.maskImage = '';
    gate.classList.add('show');
    form.reset(); busy = false;
    setMode(m);
    sizeDots(); startLoop();
    if (root.classList.contains('intro-lock')) {
      var go = function () { document.removeEventListener('ef:intro-dissolve', go); document.removeEventListener('ef:intro-done', go); enter(); };
      document.addEventListener('ef:intro-dissolve', go); document.addEventListener('ef:intro-done', go);
    } else {
      requestAnimationFrame(function () { requestAnimationFrame(enter); });
    }
  }

  /* ---------- halftone exit onto the live site ---------- */
  function buildTiles() {
    if (tiles) return tiles;
    tiles = []; var N = 14, S = 18, k;
    for (k = 0; k < N; k++) {
      var c = document.createElement('canvas'); c.width = c.height = S;
      var x = c.getContext('2d'), r = Math.max(0, (1 - k / (N - 1)) * S * 0.74);
      if (r > 0.2) { x.fillStyle = '#000'; x.beginPath(); x.arc(S / 2, S / 2, r, 0, 6.2832); x.fill(); }
      tiles.push('url(' + c.toDataURL() + ')');
    }
    return tiles;
  }
  function halftoneOut(done) {
    if (reduce) { done(); return; }
    var T = buildTiles(), start = performance.now(), D = 850;
    (function step(n) {
      var u = Math.min(1, (n - start) / D), e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
      var img = T[Math.min(T.length - 1, Math.floor(e * (T.length - 1) + 0.0001))];
      gate.style.webkitMaskImage = gate.style.maskImage = img;
      if (u < 1) requestAnimationFrame(step); else done();
    })(start);
  }

  function success(fast) {
    try { sessionStorage.setItem('ef-unlocked', '1'); } catch (e) {}
    try { localStorage.setItem('ef-onboarded', '1'); } catch (e) {}
    resetAttempts();
    var isMob = window.innerWidth < 768;
    var wait = 0;
    if (!fast && !reduce && !isMob) {
      card.style.setProperty('--open', '1'); card.classList.add('open');
      gate.classList.add('leaving'); pulse(true);
      say('Unlocked.', true); wait = 900;
    }
    setTimeout(function () {
      root.classList.remove('gate-lock');
      setInert(false);
      emit('ef:unlocked');
      if (isMob || reduce) {
        gate.classList.remove('show', 'in', 'leaving', 'err');
        card.classList.remove('open');
        gate.style.webkitMaskImage = gate.style.maskImage = '';
        stopLoop(); form.reset(); busy = false; submit.disabled = false;
      } else {
        halftoneOut(function () {
          gate.classList.remove('show', 'in', 'leaving', 'err');
          card.classList.remove('open');
          gate.style.webkitMaskImage = gate.style.maskImage = '';
          stopLoop(); form.reset(); busy = false; submit.disabled = false;
        });
      }
    }, wait);
  }

  /* ---------- feedback ---------- */
  function fail(text) {
    say(text, false);
    gate.classList.add('err');
    card.classList.remove('err'); void card.offsetWidth; card.classList.add('err');
    if (panel.animate && !reduce) panel.animate([{ translate: '0 0' }, { translate: '-12px 0' }, { translate: '10px 0' }, { translate: '-8px 0' }, { translate: '6px 0' }, { translate: '0 0' }], { duration: 480, easing: 'ease-out' });
    setTimeout(function () { gate.classList.remove('err'); card.classList.remove('err'); }, 650);
    if (mode === 'unlock') {
      pinIn.value = ''; updatePin();
      try { pinIn.focus({ preventScroll: true }); } catch (e) {}
    }
  }

  /* ---------- events ---------- */
  if (tabLogin) tabLogin.addEventListener('click', function () { authTab = 'login'; updateAuthTabUI(); say('', false); });
  if (tabSignup) tabSignup.addEventListener('click', function () { authTab = 'signup'; updateAuthTabUI(); say('', false); });

  if (forgotPwBtn) {
    forgotPwBtn.addEventListener('click', function () {
      var Sec = window.EF && window.EF.Security;
      var email = emailIn ? emailIn.value.trim() : '';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        fail('Enter your email address above first, then tap Forgot password.');
        try { if (emailIn) emailIn.focus(); } catch (e) {}
        return;
      }
      if (!Sec || !Sec.requestPasswordReset) {
        fail('Password reset is unavailable right now.');
        return;
      }
      busy = true; submit.disabled = true;
      say('Sending password reset link...', true);
      Sec.requestPasswordReset(email).then(function () {
        busy = false; submit.disabled = false;
        say('Password reset link sent to ' + email + '. Check your inbox.', true);
      }).catch(function (err) {
        busy = false; submit.disabled = false;
        fail((err && err.message) || 'Could not send reset email.');
      });
    });
  }

  if (googleBtn) {
    googleBtn.addEventListener('click', function () {
      var Sec = window.EF && window.EF.Security;
      if (Sec && Sec.isSupabaseConfigured && Sec.isSupabaseConfigured()) {
        say('Redirecting to Google...', true);
        if (Sec.startGoogleOAuth) {
          Sec.startGoogleOAuth().catch(function (err) {
            fail((err && err.message) || 'Could not start Google login.');
          });
        } else {
          window.location.href = Sec.getGoogleOAuthUrl();
        }
      } else {
        fail('Google sign-in is not yet connected by the site owner — use Email below for now.');
      }
    });
  }

  pinIn.addEventListener('input', function () {
    var before = pinIn.value.length;
    var v = updatePin();
    if (v.length) pulse(false);
    if (!msg.classList.contains('ok')) say('', false);
    if (mode === 'unlock' && v.length === pinMax && before === v.length) {
      setTimeout(function () { form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true })); }, 140);
    }
  });
  pinIn.addEventListener('focus', updatePin);
  pinEl.addEventListener('pointerdown', function () {
    setTimeout(function () {
      pinIn.focus();
      if (window.innerWidth < 768) {
        setTimeout(function () { try { pinEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {} }, 120);
      }
    }, 0);
  });
  nameIn.addEventListener('input', function () { holder.textContent = (nameIn.value.trim() || 'YOUR NAME').toUpperCase(); });
  eye.addEventListener('click', function () {
    var on = eye.getAttribute('aria-pressed') !== 'true';
    eye.setAttribute('aria-pressed', String(on)); eye.textContent = on ? 'Hide digits' : 'Show digits';
    pinEl.classList.toggle('show', on);
  });

  gate.addEventListener('pointermove', function (e) {
    if (e.pointerType && e.pointerType === 'touch') return;
    tmx = e.clientX / (W || window.innerWidth); tmy = e.clientY / (H || window.innerHeight); lastMove = performance.now();
  }, { passive: true });
  window.addEventListener('resize', function () { if (looping) sizeDots(); });

  function finishNameStep(withPin) {
    var Sec = window.EF && window.EF.Security;
    var nm = nameIn.value.trim();
    if (!nm) { fail('Please enter your name to continue.'); try { nameIn.focus(); } catch (e) {} return; }
    var pin = pinIn.value.replace(/\D/g, '');
    if (withPin && pin.length > 0 && (pin.length < 4 || pin.length > 6)) {
      fail('PIN must be 4 to 6 digits (or tap Skip PIN).');
      return;
    }
    var uid = (Sec && Sec.getActiveUserId) ? Sec.getActiveUserId() : 'guest';
    busy = true; submit.disabled = true;

    try { if (EF.Store) EF.Store.setProfile({ name: nm }); } catch (e) {}
    if (Sec && Sec.setUserOnboarded) Sec.setUserOnboarded(uid, nm);
    var settingPin = !!(withPin && pin.length >= 4);
    if (Sec && Sec.updateProfileNameInSupabase) {
      Sec.updateProfileNameInSupabase(nm, { tl_onboarded: true, pin_configured: settingPin }).catch(function () {});
    }

    if (withPin && pin.length >= 4) {
      var setupOp = (Sec && Sec.hasCrypto && Sec.hasCrypto() && EF.Store && EF.Store.state)
        ? Sec.setupVault(pin, EF.Store.state, uid).then(function () {
            try { localStorage.removeItem(lockKey()); } catch (e) {}
          })
        : (function () {
            var salt = randomSalt(), a = bestAlg();
            return hashPin(pin, salt, a).then(function (h) {
              saveLock({ salt: salt, hash: h, len: pin.length, alg: a });
              if (Sec && EF.Store && EF.Store.state) return Sec.setupVault(pin, EF.Store.state, uid);
            });
          })();
      setupOp.then(function () {
        if (Sec && Sec.isSupabaseConfigured && Sec.isSupabaseConfigured()) {
          Sec.syncVaultToSupabase().catch(function () {});
        }
        busy = false; submit.disabled = false; success(false);
      }).catch(function (err) {
        busy = false; submit.disabled = false;
        fail(err.message || 'Failed to encrypt vault.');
      });
    } else {
      busy = false; submit.disabled = false;
      success(true);
    }
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (busy) return;
    var Sec = window.EF && window.EF.Security;

    if (mode === 'auth') {
      var email = emailIn ? emailIn.value.trim() : '';
      var pass = passIn ? passIn.value : '';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { fail('Enter a valid email address.'); return; }
      if (!pass || pass.length < 6) { fail('Password must be at least 6 characters.'); return; }

      busy = true; submit.disabled = true;
      say(authTab === 'signup' ? 'Creating account...' : 'Signing in...', true);
      var op = authTab === 'signup'
        ? Sec.signUpAccount({ email: email, password: pass })
        : Sec.signInAccount({ email: email, password: pass });

      op.then(function (res) {
        busy = false; submit.disabled = false;
        if (res && res.needsEmailConfirmation) {
          authTab = 'login';
          updateAuthTabUI();
          say('Account created! Check your email to confirm, then sign in.', true);
          return;
        }
        var u = res.user;
        if (EF.Store && EF.Store.switchUser) EF.Store.switchUser(u.id, { name: u.name });
        if (res.needsName || !(Sec && Sec.isUserOnboarded && Sec.isUserOnboarded(u.id))) {
          setMode('name');
          setTimeout(function () { try { nameIn.focus(); } catch (er) {} }, 60);
        } else if (hasAnyLock()) {
          setMode('unlock');
          setTimeout(function () { try { pinIn.focus(); } catch (er) {} }, 60);
        } else {
          success(false);
        }
      }).catch(function (err) {
        busy = false; submit.disabled = false;
        fail((err && err.message) || 'Authentication failed.');
      });
      return;
    }

    if (mode === 'reset') {
      var newPw = resetPassIn ? resetPassIn.value : '';
      var confPw = resetConfirmIn ? resetConfirmIn.value : '';
      if (!newPw || newPw.length < 6) { fail('Password must be at least 6 characters.'); return; }
      if (newPw !== confPw) { fail('Passwords do not match.'); return; }
      busy = true; submit.disabled = true;
      say('Updating password...', true);
      Sec.updateAccountPassword(newPw).then(function () {
        busy = false; submit.disabled = false;
        emit('ef:toast', 'Password updated successfully.');
        var authNow = Sec.getAuthSession ? Sec.getAuthSession() : null;
        if (authNow && EF.Store && EF.Store.switchUser) EF.Store.switchUser(authNow.id, { name: authNow.name });
        if (authNow && Sec.isUserOnboarded && !Sec.isUserOnboarded(authNow.id)) {
          setMode('name');
        } else if (hasAnyLock()) {
          setMode('unlock');
        } else {
          success(false);
        }
      }).catch(function (err) {
        busy = false; submit.disabled = false;
        fail((err && err.message) || 'Could not update password.');
      });
      return;
    }

    if (mode === 'name') {
      finishNameStep(true);
      return;
    }

    if (Sec && Sec.getLockoutInfo) {
      var lockInfo = Sec.getLockoutInfo();
      if (lockInfo.isHardLockout) { fail('Maximum PIN attempts reached. Switch account or re-verify.'); return; }
      if (lockInfo.isLockedOut) { fail('Too many tries. Try again in ' + lockInfo.remainingSeconds + 's.'); tickLockout(); return; }
    } else if (lockoutLeft()) {
      return;
    }

    var pin = pinIn.value.replace(/\D/g, '');
    if (!hasAnyLock()) { setMode('name'); return; }
    if (pin.length < 4) { fail('Enter all ' + pinMax + ' digits.'); return; }
    busy = true; submit.disabled = true;

    if (Sec && Sec.hasVault()) {
      Sec.unlockVault(pin).then(function (decryptedState) {
        busy = false; submit.disabled = false;
        if (EF.Store && EF.Store.restoreDecryptedState) EF.Store.restoreDecryptedState(decryptedState);
        success(false);
      }).catch(function (err) {
        busy = false; submit.disabled = false;
        fail(err.message || 'Wrong passcode.');
        tickLockout();
      });
    } else if (lockRec) {
      var alg = lockRec.alg || 'sha256';
      if (alg === 'sha256' && !hasSubtle()) { busy = false; submit.disabled = false; fail('Open the HTTPS page to verify passcode.'); return; }
      hashPin(pin, lockRec.salt, alg).then(function (h) {
        if (h === lockRec.hash) {
          if (Sec && EF.Store && EF.Store.state) {
            Sec.setupVault(pin, EF.Store.state).then(function () {
              try { localStorage.removeItem(lockKey()); } catch (e) {}
            }).catch(function () {});
          }
          busy = false; submit.disabled = false;
          success(false);
        } else {
          busy = false; submit.disabled = false;
          var n = bumpAttempts();
          if (lockoutLeft()) { fail('Too many tries. Try again in 30s.'); tickLockout(); }
          else fail('Wrong passcode. ' + (5 - n) + (5 - n === 1 ? ' try' : ' tries') + ' left.');
        }
      });
    }
  });

  demoBtn.addEventListener('click', function () {
    if (mode === 'reset') {
      var newPw = resetPassIn ? resetPassIn.value : '';
      var confPw = resetConfirmIn ? resetConfirmIn.value : '';
      if (!newPw || newPw.length < 6) { fail('Password must be at least 6 characters.'); return; }
      if (newPw !== confPw) { fail('Passwords do not match.'); return; }
      busy = true; submit.disabled = true;
      say('Updating password...', true);
      Sec.updateAccountPassword(newPw).then(function () {
        busy = false; submit.disabled = false;
        emit('ef:toast', 'Password updated successfully.');
        var authNow = Sec.getAuthSession ? Sec.getAuthSession() : null;
        if (authNow && EF.Store && EF.Store.switchUser) EF.Store.switchUser(authNow.id, { name: authNow.name });
        if (authNow && Sec.isUserOnboarded && !Sec.isUserOnboarded(authNow.id)) {
          setMode('name');
        } else if (hasAnyLock()) {
          setMode('unlock');
        } else {
          success(false);
        }
      }).catch(function (err) {
        busy = false; submit.disabled = false;
        fail((err && err.message) || 'Could not update password.');
      });
      return;
    }

    if (mode === 'name') {
      finishNameStep(false);
    } else {
      success(true);
    }
  });

  if (switchBtn) {
    switchBtn.addEventListener('click', function () {
      var Sec = window.EF && window.EF.Security;
      if (Sec && Sec.signOutAccount) Sec.signOutAccount();
      if (EF.Store && EF.Store.switchUser) EF.Store.switchUser('guest');
      setMode('auth');
    });
  }

  forgot.addEventListener('click', function () {
    if (!forgot.classList.contains('sure')) {
      forgot.classList.add('sure'); forgot.textContent = 'This erases this account\u2019s data on this device. Click again to confirm.';
      clearTimeout(forgotTimer);
      forgotTimer = setTimeout(function () { forgot.classList.remove('sure'); forgot.textContent = 'Forgot your passcode? Erase this wallet'; }, 5000);
      return;
    }
    try {
      var Sec = window.EF && window.EF.Security;
      if (Sec && Sec.clearUserData) Sec.clearUserData();
      if (Sec && Sec.signOutAccount) Sec.signOutAccount();
      sessionStorage.clear();
    } catch (e) {}
    location.reload();
  });

  /* ---------- public API ---------- */
  function lock(targetMode) {
    var Sec = window.EF && window.EF.Security;
    if (!targetMode && !hasAnyLock()) return;
    if (Sec && Sec.lockVault) Sec.lockVault();
    if (Sec && Sec.hasVault && Sec.hasVault() && EF.Store && EF.Store.wipeMemoryState) {
      EF.Store.wipeMemoryState();
    }
    try {
      document.querySelectorAll('dialog[open]').forEach(function (d) { d.close(); });
      var sm = $('side-menu'), smb = $('side-menu-backdrop'), mb = $('menu-btn');
      if (sm) { sm.classList.remove('open'); sm.setAttribute('aria-hidden', 'true'); }
      if (smb) { smb.classList.remove('open'); smb.hidden = true; }
      if (mb) mb.setAttribute('aria-expanded', 'false');
    } catch (e) {}
    try { sessionStorage.removeItem('ef-unlocked'); } catch (e) {}
    root.classList.add('gate-lock');
    window.scrollTo(0, 0);
    open(targetMode || 'unlock');
    lastMove = 0;
  }

  /* ---------- settings: app lock + PIN dialog ---------- */
  var settingsModal = $('settings-modal'), pinModal = $('pin-modal'), pinForm = $('pin-form');
  var pmMode = 'set';

  function refreshLockUI() {
    var Sec = window.EF && window.EF.Security;
    var has = hasAnyLock();
    var hasV = Sec && Sec.hasVault();
    var auth = Sec && Sec.getAuthSession ? Sec.getAuthSession() : null;

    var statusText = '';
    if (hasV) {
      statusText = 'Vault is encrypted with AES-256-GCM. Your cached ledger is 100% ciphertext without your PIN.';
    } else if (has) {
      statusText = 'PIN lock is active. Data is not yet encrypted. Update PIN to enable AES-256-GCM.';
    } else {
      statusText = 'No PIN set. Add a 4-6 digit PIN to encrypt your local data with Web Crypto PBKDF2 + AES-GCM.';
    }
    if (auth && auth.email) {
      statusText += ' [One-time sign-in active: ' + auth.email + ']';
    }
    $('lock-status').textContent = statusText;
    $('lock-set').textContent = has ? 'Change PIN' : 'Set PIN';
    $('lock-now').hidden = !has; $('lock-remove').hidden = !has;

    var autoSelect = $('lock-autolock-select');
    if (autoSelect && Sec && Sec.getAutoLockMinutes) {
      autoSelect.value = String(Sec.getAutoLockMinutes());
    }
    emit('ef:lock-changed');
  }

  var autoSelect = $('lock-autolock-select');
  if (autoSelect) {
    autoSelect.addEventListener('change', function () {
      var Sec = window.EF && window.EF.Security;
      if (Sec && Sec.setAutoLockMinutes) {
        var m = parseInt(autoSelect.value, 10);
        Sec.setAutoLockMinutes(m);
        emit('ef:toast', m === 0 ? 'Auto-lock disabled' : 'Auto-lock set to ' + m + 'm');
      }
    });
  }

  function openPinModal(m) {
    pmMode = m; var has = hasAnyLock();
    $('pin-title').textContent = m === 'remove' ? 'Remove PIN' : (has ? 'Change PIN' : 'Set PIN');
    $('pm-cur-wrap').hidden = !has; $('pm-new-wrap').hidden = m === 'remove'; $('pm-rep-wrap').hidden = m === 'remove';
    $('pm-save').textContent = m === 'remove' ? 'Remove PIN' : 'Save PIN';
    ['pm-cur', 'pm-new', 'pm-rep'].forEach(function (id) { $(id).value = ''; });
    $('pm-error').hidden = true;
    if (!pinModal.open) pinModal.showModal();
    if (EF.Cursor) EF.Cursor.restack();
    setTimeout(function () { (has ? $('pm-cur') : $('pm-new')).focus(); }, 30);
  }
  function pmError(t) { var e = $('pm-error'); e.textContent = t; e.hidden = false; }

  pinForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var Sec = window.EF && window.EF.Security;
    var rec = getLock(), cur = $('pm-cur').value.replace(/\D/g, ''), nw = $('pm-new').value.replace(/\D/g, ''), rp = $('pm-rep').value.replace(/\D/g, '');
    function finish() {
      if (pmMode === 'remove') {
        try {
          var uid = (Sec && Sec.getActiveUserId) ? Sec.getActiveUserId() : 'guest';
          localStorage.removeItem(lockKey());
          localStorage.removeItem(pinLenKey());
          if (Sec) {
            Sec.lockVault();
            localStorage.removeItem(Sec.scopedKey('trueledger.vault', uid));
            if (EF.Store && EF.Store.state) localStorage.setItem('trueledger.v2.' + uid, JSON.stringify(EF.Store.state));
            if (Sec.updateProfileNameInSupabase) Sec.updateProfileNameInSupabase(null, { pin_configured: false, tl_onboarded: true }).catch(function () {});
          }
        } catch (er) {}
        emit('ef:toast', 'PIN removed. Ledger unencrypted.');
        pinModal.close();
        refreshLockUI();
        return;
      }
      if (nw.length < 4 || nw.length > 6) return pmError('Choose 4 to 6 digits.');
      if (nw !== rp) return pmError('The two PINs don\u2019t match.');
      var pinOp = (Sec && Sec.hasCrypto && Sec.hasCrypto() && EF.Store && EF.Store.state)
        ? Sec.setupVault(nw, EF.Store.state).then(function () {
            try { localStorage.removeItem(lockKey()); } catch (e) {}
          })
        : (function () {
            var salt = randomSalt(), a = bestAlg();
            return hashPin(nw, salt, a).then(function (h) {
              saveLock({ salt: salt, hash: h, len: nw.length, alg: a });
              if (Sec && EF.Store && EF.Store.state) return Sec.setupVault(nw, EF.Store.state);
            });
          })();
      pinOp.then(function () {
        if (Sec && Sec.updateProfileNameInSupabase) Sec.updateProfileNameInSupabase(null, { pin_configured: true, tl_onboarded: true }).catch(function () {});
        if (Sec && Sec.isSupabaseConfigured && Sec.isSupabaseConfigured() && Sec.syncVaultToSupabase) {
          Sec.syncVaultToSupabase().catch(function () {});
        }
        try { sessionStorage.setItem('ef-unlocked', '1'); localStorage.setItem('ef-onboarded', '1'); } catch (er) {}
        emit('ef:toast', 'PIN saved. Vault encrypted with AES-256-GCM 🔐');
        pinModal.close();
        refreshLockUI();
      }).catch(function (err) {
        pmError(err.message || 'Error updating PIN.');
      });
    }
    if (hasAnyLock()) {
      if (cur.length < 4) return pmError('Enter your current PIN.');
      if (Sec && Sec.hasVault()) {
        var rawVault = Sec.getRawVault();
        if (!rawVault) return finish();
        Sec.deriveKey(cur, rawVault.salt)
          .then(function (key) { return Sec.decryptPayload(rawVault, key); })
          .then(function () { finish(); })
          .catch(function () { pmError('Current PIN is incorrect.'); });
      } else if (rec) {
        hashPin(cur, rec.salt, rec.alg || 'sha256').then(function (h) {
          if (h !== rec.hash) pmError('That current PIN is wrong.');
          else finish();
        });
      } else {
        finish();
      }
    } else {
      finish();
    }
  });

  $('lock-set').addEventListener('click', function () { openPinModal('set'); });
  $('lock-remove').addEventListener('click', function () { openPinModal('remove'); });
  $('lock-now').addEventListener('click', function () { if (settingsModal.open) settingsModal.close(); setTimeout(function () { lock(); }, 60); });
  new MutationObserver(function () { if (settingsModal.open) refreshLockUI(); }).observe(settingsModal, { attributes: true, attributeFilter: ['open'] });
  refreshLockUI();

  window.TL.Gate = window.EF.Gate = {
    lock: lock,
    hasPin: function () { return hasAnyLock(); },
    openPinSetup: function () { openPinModal('set'); },
    refreshLockUI: refreshLockUI,
    refreshForUser: function () {
      refreshLockUI();
      var Sec = window.EF && window.EF.Security;
      var auth = Sec && Sec.getAuthSession ? Sec.getAuthSession() : null;
      if (!auth) {
        lock('auth');
      } else if (Sec && Sec.isUserOnboarded && !Sec.isUserOnboarded(auth.id)) {
        lock('name');
      } else if (hasAnyLock() && sessionStorage.getItem('ef-unlocked') !== '1') {
        lock('unlock');
      } else {
        root.classList.remove('gate-lock');
        setInert(false);
        gate.classList.remove('show', 'in', 'leaving', 'err');
        stopLoop();
      }
    },
    unlockWithSession: function () {
      var Sec = window.EF && window.EF.Security;
      if (Sec && Sec.resetFailedAttempts) Sec.resetFailedAttempts();
      tickLockout();
      say('Account verified. Please enter your PIN.', true);
    }
  };

  /* ---------- go ---------- */
  (function bootGate() {
    var Sec = window.EF && window.EF.Security;
    var hasOAuth = /[#&](?:access_token|error_description)=/.test(location.hash) || /[?&](?:code|error_description)=/.test(location.search);
    if (hasOAuth && Sec && Sec.handleOAuthCallback) {
      open('auth');
      say('Completing Google sign-in...', true);
      busy = true; submit.disabled = true;
      Sec.handleOAuthCallback().then(function (res) {
        busy = false; submit.disabled = false;
        if (!res) { setMode('auth'); return; }
        if (res.error) { fail(res.error); return; }
        var u = res.user;
        if (EF.Store && EF.Store.switchUser) EF.Store.switchUser(u.id, { name: u.name });
        if (res.recovery) {
          setMode('reset');
          setTimeout(function () { try { if (resetPassIn) resetPassIn.focus(); } catch (e) {} }, 60);
        } else if (res.needsName) {
          setMode('name');
          setTimeout(function () { try { nameIn.focus(); } catch (e) {} }, 60);
        } else if (res.hasLock) {
          setMode('unlock');
          setTimeout(function () { try { pinIn.focus(); } catch (e) {} }, 60);
        } else {
          success(false);
        }
      }).catch(function (err) {
        busy = false; submit.disabled = false;
        fail((err && err.message) || 'Google sign-in failed.');
      });
      return;
    }

    if (root.classList.contains('gate-lock')) {
      var auth = Sec && Sec.getAuthSession ? Sec.getAuthSession() : null;
      if (!auth) {
        open('auth');
      } else if (Sec && Sec.isUserOnboarded && !Sec.isUserOnboarded(auth.id)) {
        open('name');
      } else if (hasAnyLock()) {
        if (Sec && Sec.pullVaultFromSupabase && Sec.getAuthSession && Sec.getAuthSession()) {
          Sec.pullVaultFromSupabase().catch(function () {});
        }
        try { open('unlock'); }
        catch (e) { root.classList.remove('gate-lock'); setInert(false); }
      } else {
        root.classList.remove('gate-lock');
        setInert(false);
      }
    } else {
      setInert(false);
    }
  })();
})();
