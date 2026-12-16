/* TrueLedger — security.js
   Per-User Identity Isolation, Client-Side Auth & AES-256-GCM Vault Encryption
   - Every user account has its own isolated storage scope (ledger, PIN, vault, lockout)
   - PBKDF2 (100,000 iterations, SHA-256) + AES-256-GCM encryption for local vaults
   - Salted SHA-256 password verification for multi-user local accounts + optional Supabase Auth/Sync
   - Progressive attempt limiter: 5 tries -> 30s delay -> 60s delay -> hard re-login lockout
   - Auto-lock on background (default 3 minutes)
*/
(function () {
  'use strict';

  var root = typeof window !== 'undefined' ? window : (typeof global !== 'undefined' ? global : this);
  root.EF = root.EF || {};

  var USERS_KEY = 'trueledger.users';
  var ACTIVE_USER_KEY = 'trueledger.active_user';
  var AUTH_SESSION_KEY = 'trueledger.auth_session';
  var SUPABASE_CFG_KEY = 'trueledger.supabase.config';

  var BASE_VAULT_KEY = 'trueledger.vault';
  var BASE_LOCK_KEY = 'trueledger.lock';
  var BASE_PINLEN_KEY = 'trueledger.pin_len';
  var BASE_LOCKOUT_KEY = 'trueledger.security.lockout';
  var BASE_AUTOLOCK_KEY = 'trueledger.autolock_mins';
  var BASE_ONBOARDED_KEY = 'trueledger.onboarded';

  var activeKey = null; // Stored in RAM only while unlocked, wiped on lock or user switch
  var backgroundedAt = 0;

  function getCrypto() {
    return (typeof window !== 'undefined' && window.crypto) || (typeof global !== 'undefined' && global.crypto);
  }

  function hasCrypto() {
    var c = getCrypto();
    return !!(c && c.subtle && (typeof TextEncoder !== 'undefined'));
  }

  function randomBytes(n) {
    var c = getCrypto();
    var a = new Uint8Array(n);
    if (c && c.getRandomValues) {
      c.getRandomValues(a);
    } else {
      for (var i = 0; i < n; i++) a[i] = Math.floor(Math.random() * 256);
    }
    return a;
  }

  function toHex(buf) {
    return Array.prototype.map.call(new Uint8Array(buf), function (x) {
      return ('0' + x.toString(16)).slice(-2);
    }).join('');
  }

  function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
  }

  /* ---------- Active User Scope ---------- */
  function getActiveUserId() {
    try {
      var uid = localStorage.getItem(ACTIVE_USER_KEY);
      if (uid && uid.trim()) return uid.trim();
      var s = getAuthSession();
      if (s && s.id) return s.id;
    } catch (e) {}
    return 'guest';
  }

  function setActiveUserId(uid) {
    var clean = (uid && String(uid).trim()) || 'guest';
    try {
      if (clean === 'guest') localStorage.removeItem(ACTIVE_USER_KEY);
      else localStorage.setItem(ACTIVE_USER_KEY, clean);
    } catch (e) {}
    return clean;
  }

  function scopedKey(base, uid) {
    return base + '.' + (uid || getActiveUserId());
  }

  /* ---------- Password & Pin Hashing ---------- */
  async function hashSecret(secret, salt, alg) {
    if (alg === 'sha256' && hasCrypto()) {
      var enc = new TextEncoder().encode(salt + ':' + secret);
      var buf = await getCrypto().subtle.digest('SHA-256', enc);
      return toHex(buf);
    }
    var h = 2166136261, s = salt + ':' + secret;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return 'f' + h.toString(16);
  }

  /* ---------- Web Crypto Vault Encryption ---------- */
  async function deriveKey(pin, salt) {
    var c = getCrypto();
    if (!c || !c.subtle) throw new Error('Web Crypto API not available');
    var enc = new TextEncoder();
    var keyMaterial = await c.subtle.importKey(
      'raw',
      enc.encode(String(pin)),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return await c.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: salt instanceof Uint8Array ? salt : new Uint8Array(salt),
        iterations: 100000,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptPayload(dataObj, cryptoKey, salt) {
    var c = getCrypto();
    var enc = new TextEncoder();
    var iv = randomBytes(12);
    var rawText = JSON.stringify(dataObj);
    var ciphertext = await c.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      cryptoKey,
      enc.encode(rawText)
    );
    return {
      v: 2,
      cipher: 'AES-256-GCM',
      iterations: 100000,
      salt: Array.from(salt),
      iv: Array.from(iv),
      data: Array.from(new Uint8Array(ciphertext)),
      encryptedAt: new Date().toISOString()
    };
  }

  async function decryptPayload(vault, cryptoKey) {
    var c = getCrypto();
    var dec = new TextDecoder();
    var iv = new Uint8Array(vault.iv);
    var ciphertext = new Uint8Array(vault.data);
    var decryptedBuffer = await c.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      cryptoKey,
      ciphertext
    );
    return JSON.parse(dec.decode(decryptedBuffer));
  }

  /* ---------- Lockout & Attempt Limiter (Per User) ---------- */
  function getLockoutState(uid) {
    var key = scopedKey(BASE_LOCKOUT_KEY, uid);
    try {
      var raw = localStorage.getItem(key) || sessionStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return { tries: 0, lockedUntil: 0, isHardLockout: false };
  }

  function saveLockoutState(s, uid) {
    var key = scopedKey(BASE_LOCKOUT_KEY, uid);
    try {
      var json = JSON.stringify(s);
      localStorage.setItem(key, json);
      sessionStorage.setItem(key, json);
    } catch (e) {}
  }

  function getLockoutInfo(uid) {
    var s = getLockoutState(uid);
    var now = Date.now();
    var remaining = Math.max(0, Math.ceil((s.lockedUntil - now) / 1000));
    return {
      isLockedOut: remaining > 0 || !!s.isHardLockout,
      remainingSeconds: remaining,
      isHardLockout: !!s.isHardLockout,
      failedAttempts: s.tries || 0,
      maxAttempts: 8
    };
  }

  function recordFailedAttempt(uid) {
    var s = getLockoutState(uid);
    s.tries = (s.tries || 0) + 1;
    var now = Date.now();
    if (s.tries >= 8) {
      s.isHardLockout = true;
      s.lockedUntil = now + (24 * 60 * 60 * 1000);
    } else if (s.tries >= 6) {
      s.lockedUntil = now + 60000;
    } else if (s.tries >= 5) {
      s.lockedUntil = now + 30000;
    }
    saveLockoutState(s, uid);
    return getLockoutInfo(uid);
  }

  function resetFailedAttempts(uid) {
    saveLockoutState({ tries: 0, lockedUntil: 0, isHardLockout: false }, uid);
  }

  /* ---------- Vault Management (Per User) ---------- */
  function hasVault(uid) {
    try {
      return !!(localStorage.getItem(scopedKey(BASE_VAULT_KEY, uid)) || localStorage.getItem(scopedKey(BASE_LOCK_KEY, uid)));
    } catch (e) {
      return false;
    }
  }

  function getRawVault(uid) {
    try {
      var raw = localStorage.getItem(scopedKey(BASE_VAULT_KEY, uid));
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  async function setupVault(pin, stateObj, uid) {
    var targetUid = uid || getActiveUserId();
    if (!pin || String(pin).length < 4) throw new Error('PIN must be 4 to 6 digits');
    var salt = randomBytes(16);
    var key = await deriveKey(pin, salt);
    var encryptedVault = await encryptPayload(stateObj, key, salt);

    localStorage.setItem(scopedKey(BASE_VAULT_KEY, targetUid), JSON.stringify(encryptedVault));
    try { localStorage.removeItem('trueledger.v2.' + targetUid); } catch (e) {}
    try { localStorage.setItem(scopedKey(BASE_PINLEN_KEY, targetUid), String(pin).length); } catch (e) {}

    activeKey = key;
    resetFailedAttempts(targetUid);
    scheduleCloudSync(120);
    return encryptedVault;
  }

  async function unlockVault(pin, uid) {
    var targetUid = uid || getActiveUserId();
    var info = getLockoutInfo(targetUid);
    if (info.isHardLockout) {
      throw new Error('Hard lockout: Maximum PIN attempts reached. Re-login with your account to verify identity.');
    }
    if (info.isLockedOut) {
      throw new Error('Too many attempts. Locked for ' + info.remainingSeconds + 's.');
    }

    if (activePullPromise) {
      try { await activePullPromise; } catch (e) {}
    }

    var vault = getRawVault(targetUid);
    if (!vault) {
      throw new Error('No encrypted vault found. Please create one.');
    }

    try {
      var key = await deriveKey(pin, vault.salt);
      var decryptedState = await decryptPayload(vault, key);
      activeKey = key;
      resetFailedAttempts(targetUid);
      try {
        var cfg = getSupabaseConfig();
        var auth = getAuthSession();
        if (cfg && auth && auth.accessToken) {
          var lastSync = localStorage.getItem('trueledger.cloud_backup_time.' + targetUid) || '';
          var syncTs = Date.parse(lastSync) || 0;
          var vaultTs = Date.parse(vault.encryptedAt || '') || 0;
          if (!syncTs || vaultTs > syncTs) scheduleCloudSync(400);
        }
      } catch (e) {}
      return decryptedState;
    } catch (err) {
      var updated = recordFailedAttempt(targetUid);
      if (updated.isHardLockout) {
        throw new Error('Maximum attempts exceeded. Vault locked for security. Please sign in to verify.');
      } else if (updated.remainingSeconds > 0) {
        throw new Error('Too many attempts. Locked for ' + updated.remainingSeconds + 's.');
      } else {
        var left = Math.max(0, 5 - updated.failedAttempts);
        throw new Error('Incorrect PIN. ' + (left > 0 ? left + ' attempts left before delay.' : ''));
      }
    }
  }

  var cloudSyncTimer = 0;
  var activePullPromise = null;

  function scheduleCloudSync(delayMs) {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!cfg || !auth || !auth.accessToken) return;
    if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
    cloudSyncTimer = setTimeout(function () {
      cloudSyncTimer = 0;
      syncVaultToSupabase().catch(function () {});
    }, typeof delayMs === 'number' ? delayMs : 1200);
  }

  async function saveEncryptedState(stateObj, uid) {
    if (!activeKey) return false;
    var targetUid = uid || getActiveUserId();
    var vault = getRawVault(targetUid);
    var salt = vault && vault.salt ? new Uint8Array(vault.salt) : randomBytes(16);
    var encryptedVault = await encryptPayload(stateObj, activeKey, salt);
    localStorage.setItem(scopedKey(BASE_VAULT_KEY, targetUid), JSON.stringify(encryptedVault));
    try { localStorage.removeItem('trueledger.v2.' + targetUid); } catch (e) {}
    scheduleCloudSync(1200);
    return true;
  }

  function lockVault() {
    activeKey = null;
    try { sessionStorage.removeItem('ef-unlocked'); } catch (e) {}
    if (typeof document !== 'undefined') {
      document.dispatchEvent(new CustomEvent('ef:vault-locked'));
    }
  }

  function isUnlocked() {
    return activeKey !== null;
  }

  function isUserOnboarded(uid) {
    try {
      return localStorage.getItem(scopedKey(BASE_ONBOARDED_KEY, uid)) === '1';
    } catch (e) {
      return false;
    }
  }

  function setUserOnboarded(uid, name) {
    var targetUid = uid || getActiveUserId();
    try {
      localStorage.setItem(scopedKey(BASE_ONBOARDED_KEY, targetUid), '1');
      if (name) {
        var auth = getAuthSession();
        if (auth && auth.id === targetUid) {
          auth.name = name;
          setAuthSession(auth);
        }
        var map = getUserMap();
        if (auth && auth.email && map[normalizeEmail(auth.email)]) {
          map[normalizeEmail(auth.email)].name = name;
          saveUserMap(map);
        }
      }
    } catch (e) {}
  }

  function clearUserData(uid) {
    var targetUid = uid || getActiveUserId();
    try {
      [
        'trueledger.v2.' + targetUid,
        scopedKey(BASE_VAULT_KEY, targetUid),
        scopedKey(BASE_LOCK_KEY, targetUid),
        scopedKey(BASE_PINLEN_KEY, targetUid),
        scopedKey(BASE_LOCKOUT_KEY, targetUid),
        scopedKey(BASE_AUTOLOCK_KEY, targetUid),
        scopedKey(BASE_ONBOARDED_KEY, targetUid)
      ].forEach(function (k) { localStorage.removeItem(k); });
      if (targetUid === 'guest') {
        ['trueledger.v2', 'expenseflow.v2', 'trueledger.vault', 'trueledger.lock', 'expenseflow.lock', 'trueledger.pin_len', 'trueledger.security.lockout'].forEach(function (k) {
          localStorage.removeItem(k);
        });
      }
    } catch (e) {}
    if (targetUid === getActiveUserId()) {
      activeKey = null;
      try { sessionStorage.removeItem('ef-unlocked'); } catch (e) {}
    }
  }

  /* ---------- Auto-Lock on Background ---------- */
  function getAutoLockMinutes(uid) {
    try {
      var m = localStorage.getItem(scopedKey(BASE_AUTOLOCK_KEY, uid));
      return m !== null ? parseInt(m, 10) : 3;
    } catch (e) {
      return 3;
    }
  }

  function setAutoLockMinutes(mins, uid) {
    try {
      localStorage.setItem(scopedKey(BASE_AUTOLOCK_KEY, uid), String(mins));
    } catch (e) {}
  }

  function recordBackground() {
    backgroundedAt = Date.now();
  }

  function checkAutoLock() {
    var mins = getAutoLockMinutes();
    if (mins <= 0) return false;
    if (backgroundedAt > 0 && isUnlocked()) {
      var elapsed = Date.now() - backgroundedAt;
      if (elapsed >= mins * 60 * 1000) {
        lockVault();
        backgroundedAt = 0;
        return true;
      }
    }
    backgroundedAt = 0;
    return false;
  }

  /* ---------- Multi-User Registry & One-Time Sign-In ---------- */
  function getUserMap() {
    try {
      var raw = localStorage.getItem(USERS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function saveUserMap(map) {
    try {
      localStorage.setItem(USERS_KEY, JSON.stringify(map));
    } catch (e) {}
  }

  function listUsers() {
    var map = getUserMap();
    return Object.keys(map).map(function (em) {
      var u = map[em];
      return {
        id: u.id,
        email: u.email,
        name: u.name || u.email.split('@')[0],
        hasPin: !!(localStorage.getItem(scopedKey(BASE_VAULT_KEY, u.id)) || localStorage.getItem(scopedKey(BASE_LOCK_KEY, u.id)))
      };
    });
  }

  function getAuthSession() {
    try {
      var s = localStorage.getItem(AUTH_SESSION_KEY);
      return s ? JSON.parse(s) : null;
    } catch (e) {
      return null;
    }
  }

  function setAuthSession(session) {
    try {
      if (session) {
        localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(session));
        if (session.id) setActiveUserId(session.id);
      } else {
        localStorage.removeItem(AUTH_SESSION_KEY);
      }
    } catch (e) {}
  }

  function clearAuthSession() {
    activeKey = null;
    try {
      localStorage.removeItem(AUTH_SESSION_KEY);
      localStorage.removeItem(ACTIVE_USER_KEY);
      sessionStorage.removeItem('ef-unlocked');
    } catch (e) {}
  }

  /* ---------- Optional Supabase REST Config & Sync ---------- */
  function getSupabaseConfig() {
    try {
      if (root.TRUELEDGER_SUPABASE && root.TRUELEDGER_SUPABASE.url && root.TRUELEDGER_SUPABASE.anonKey) {
        return root.TRUELEDGER_SUPABASE;
      }
      var raw = localStorage.getItem(SUPABASE_CFG_KEY);
      var cfg = raw ? JSON.parse(raw) : null;
      if (cfg && cfg.url && cfg.anonKey) return cfg;
    } catch (e) {}
    return null;
  }

  function isSafeSupabaseUrl(url) {
    try {
      var u = new URL(String(url || '').trim());
      if (u.protocol === 'https:') return true;
      return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    } catch (e) {
      return false;
    }
  }

  function isSecretKey(key) {
    var k = String(key || '').trim();
    if (!k) return false;
    if (/^sb_secret_/i.test(k)) return true;
    var parts = k.split('.');
    if (parts.length === 3) {
      try {
        var b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        var payload = JSON.parse(atob(b64));
        if (payload && payload.role === 'service_role') return true;
      } catch (e) {}
    }
    return false;
  }

  function setSupabaseConfig(url, anonKey) {
    var cleanUrl = String(url || '').trim().replace(/\/+$/, '');
    var cleanKey = String(anonKey || '').trim();
    if (!cleanUrl || !cleanKey) {
      try { localStorage.removeItem(SUPABASE_CFG_KEY); } catch (e) {}
      return null;
    }
    if (!isSafeSupabaseUrl(cleanUrl)) {
      throw new Error('Supabase URL must use HTTPS (e.g. https://your-project.supabase.co).');
    }
    if (isSecretKey(cleanKey)) {
      throw new Error('Refused service_role / secret key! Use only the public Supabase anon key in browser code.');
    }
    var cfg = { url: cleanUrl, anonKey: cleanKey };
    try { localStorage.setItem(SUPABASE_CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
    return cfg;
  }

  async function supabaseRequest(path, opts) {
    var cfg = getSupabaseConfig();
    if (!cfg) throw new Error('Supabase is not configured');
    opts = opts || {};
    var headers = Object.assign({
      'apikey': cfg.anonKey,
      'Content-Type': 'application/json'
    }, opts.headers || {});
    if (opts.token) headers['Authorization'] = 'Bearer ' + opts.token;
    var res = await fetch(cfg.url + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    var text = await res.text();
    var json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) {}
    if (!res.ok) {
      var msg = (json && (json.error_description || json.msg || json.message || json.error)) || ('HTTP ' + res.status);
      throw new Error(msg);
    }
    return json;
  }

  function base64UrlEncode(buf) {
    var bin = '', bytes = new Uint8Array(buf);
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function isSupabaseConfigured() {
    var cfg = getSupabaseConfig();
    return !!(cfg && isSafeSupabaseUrl(cfg.url) && !isSecretKey(cfg.anonKey));
  }

  async function startGoogleOAuth() {
    var cfg = getSupabaseConfig();
    if (!cfg || !isSafeSupabaseUrl(cfg.url) || isSecretKey(cfg.anonKey)) {
      throw new Error('Valid HTTPS Supabase URL and public anon key are required.');
    }
    var redirectTo = window.location.origin + window.location.pathname;
    var url = cfg.url + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(redirectTo);
    if (hasCrypto()) {
      var verifier = base64UrlEncode(randomBytes(32));
      var digest = await getCrypto().subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      var challenge = base64UrlEncode(digest);
      try { sessionStorage.setItem('trueledger.pkce_verifier', verifier); } catch (e) {}
      url += '&code_challenge=' + encodeURIComponent(challenge) + '&code_challenge_method=s256';
    }
    window.location.href = url;
    return url;
  }

  function getGoogleOAuthUrl() {
    var cfg = getSupabaseConfig();
    if (!cfg) return null;
    var redirectTo = window.location.origin + window.location.pathname;
    return cfg.url + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(redirectTo);
  }

  async function ensureValidSupabaseToken() {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!cfg || !auth || !auth.accessToken) return null;
    if (auth.expiresAt && Date.now() < auth.expiresAt - 60000) return auth.accessToken;
    if (!auth.refreshToken) return auth.accessToken;
    try {
      var data = await supabaseRequest('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        body: { refresh_token: auth.refreshToken }
      });
      if (data && data.access_token) {
        auth.accessToken = data.access_token;
        auth.refreshToken = data.refresh_token || auth.refreshToken;
        auth.expiresAt = Date.now() + ((data.expires_in || 3600) * 1000);
        setAuthSession(auth);
        return auth.accessToken;
      }
    } catch (e) {}
    return auth.accessToken;
  }

  async function fetchSupabaseProfile(userId, accessToken) {
    try {
      var rows = await supabaseRequest('/rest/v1/user_profiles?id=eq.' + encodeURIComponent(userId) + '&select=full_name,currency,monthly_budget,pin_configured,tl_onboarded', {
        method: 'GET',
        token: accessToken
      });
      return (rows && rows.length) ? rows[0] : null;
    } catch (e) {
      return null;
    }
  }

  async function updateProfileNameInSupabase(name, extra) {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!cfg || !auth || !auth.accessToken || !auth.id) return false;
    try {
      var token = await ensureValidSupabaseToken();
      var payload = {
        id: auth.id,
        email: auth.email,
        tl_onboarded: true,
        updated_at: new Date().toISOString()
      };
      if (name !== null && name !== undefined && String(name).trim()) {
        payload.full_name = String(name).trim();
      }
      if (extra && typeof extra.pin_configured === 'boolean') {
        payload.pin_configured = extra.pin_configured;
      }
      if (extra && typeof extra.tl_onboarded === 'boolean') {
        payload.tl_onboarded = extra.tl_onboarded;
      }
      await supabaseRequest('/rest/v1/user_profiles?on_conflict=id', {
        method: 'POST',
        token: token,
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: payload
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  async function handleOAuthCallback() {
    if (typeof window === 'undefined') return null;
    var hash = window.location.hash ? window.location.hash.slice(1) : '';
    var search = window.location.search ? window.location.search.slice(1) : '';
    var hp = new URLSearchParams(hash);
    var sp = new URLSearchParams(search);

    var errDesc = hp.get('error_description') || sp.get('error_description') || hp.get('error') || sp.get('error');
    if (errDesc) {
      try { window.history.replaceState(null, '', window.location.pathname); } catch (e) {}
      return { error: decodeURIComponent(errDesc.replace(/\+/g, ' ')) };
    }

    var cfg = getSupabaseConfig();
    var pkceCode = sp.get('code');
    var accessToken = hp.get('access_token');
    var refreshToken = hp.get('refresh_token');
    var authType = hp.get('type') || sp.get('type') || '';
    var expiresIn = parseInt(hp.get('expires_in') || '3600', 10);

    if (!pkceCode && !accessToken) return null;
    try { window.history.replaceState(null, '', window.location.pathname); } catch (e) {}

    if (!cfg) return { error: 'Supabase configuration is missing.' };

    var user = null;
    if (pkceCode) {
      var verifier = '';
      try {
        verifier = sessionStorage.getItem('trueledger.pkce_verifier') || '';
        sessionStorage.removeItem('trueledger.pkce_verifier');
      } catch (e) {}
      if (!verifier) return { error: 'Missing PKCE verifier for OAuth exchange. Please sign in again.' };
      var tokenData = await supabaseRequest('/auth/v1/token?grant_type=pkce', {
        method: 'POST',
        body: { auth_code: pkceCode, code_verifier: verifier }
      });
      if (!tokenData || !tokenData.access_token) {
        return { error: 'Failed to exchange Google OAuth code.' };
      }
      accessToken = tokenData.access_token;
      refreshToken = tokenData.refresh_token || null;
      expiresIn = tokenData.expires_in || 3600;
      user = tokenData.user || null;
    }

    if (!user) {
      user = await supabaseRequest('/auth/v1/user', {
        method: 'GET',
        token: accessToken
      });
    }
    if (!user || !user.id) return { error: 'Could not load Google user profile from Supabase.' };

    var email = normalizeEmail(user.email);
    var metaName = (user.user_metadata && (user.user_metadata.full_name || user.user_metadata.name)) || '';
    var prof = await fetchSupabaseProfile(user.id, accessToken);
    var savedName = (prof && prof.full_name) || metaName;

    var session = {
      id: user.id,
      email: email,
      name: savedName || '',
      avatarUrl: (user.user_metadata && (user.user_metadata.avatar_url || user.user_metadata.picture)) || '',
      signedInAt: new Date().toISOString(),
      expiresAt: Date.now() + (expiresIn * 1000),
      provider: 'google',
      accessToken: accessToken,
      refreshToken: refreshToken
    };
    setAuthSession(session);
    resetFailedAttempts(user.id);

    try { await pullVaultFromSupabase(); } catch (e) {}

    var hasLock = !!(localStorage.getItem(scopedKey(BASE_VAULT_KEY, user.id)) || localStorage.getItem(scopedKey(BASE_LOCK_KEY, user.id)));
    var alreadyOnboarded = isUserOnboarded(user.id) || hasLock || !!(prof && (prof.tl_onboarded || prof.pin_configured));
    if (alreadyOnboarded) {
      setUserOnboarded(user.id, savedName || '');
    }
    return {
      user: session,
      recovery: authType === 'recovery',
      needsName: !alreadyOnboarded,
      hasLock: hasLock
    };
  }

  async function signUpAccount(opts) {
    var email = normalizeEmail(opts.email);
    var password = String(opts.password || '');
    var name = String(opts.name || '').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Please enter a valid email address.');
    if (password.length < 6) throw new Error('Password must be at least 6 characters.');

    var cfg = getSupabaseConfig();
    var userId = null;
    var accessToken = null;
    var refreshToken = null;

    if (cfg) {
      var body = { email: email, password: password };
      if (name) body.data = { full_name: name };
      var data = await supabaseRequest('/auth/v1/signup', {
        method: 'POST',
        body: body
      });
      if (data && data.user && data.user.id) {
        userId = data.user.id;
        accessToken = data.access_token || (data.session && data.session.access_token) || null;
        refreshToken = data.refresh_token || (data.session && data.session.refresh_token) || null;
        // If email confirmation is enabled in Supabase, accessToken is null
        if (!accessToken) {
          return { user: { id: userId, email: email }, needsEmailConfirmation: true };
        }
      } else {
        throw new Error('Could not create Supabase account.');
      }
    }

    var map = getUserMap();
    if (map[email] && !cfg) {
      throw new Error('An account with this email already exists. Please sign in.');
    }

    if (!userId) userId = 'u_' + toHex(randomBytes(8));
    if (cfg) {
      map[email] = {
        id: userId,
        email: email,
        name: name,
        createdAt: new Date().toISOString()
      };
    } else {
      var salt = toHex(randomBytes(12));
      var alg = hasCrypto() ? 'sha256' : 'fnv';
      var hash = await hashSecret(password, salt, alg);
      map[email] = {
        id: userId,
        email: email,
        name: name,
        salt: salt,
        hash: hash,
        alg: alg,
        createdAt: new Date().toISOString()
      };
    }
    saveUserMap(map);

    activeKey = null;
    var session = {
      id: userId,
      email: email,
      name: name,
      signedInAt: new Date().toISOString(),
      provider: cfg ? 'supabase' : 'local',
      accessToken: accessToken,
      refreshToken: refreshToken
    };
    setAuthSession(session);
    resetFailedAttempts(userId);
    try { sessionStorage.removeItem('ef-unlocked'); } catch (e) {}

    return { user: session, isNew: true, needsName: !name, hasLock: false };
  }

  async function signInAccount(opts) {
    var email = normalizeEmail(opts.email);
    var password = String(opts.password || '');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Please enter a valid email address.');
    if (password.length < 6) throw new Error('Password must be at least 6 characters.');

    var cfg = getSupabaseConfig();
    var map = getUserMap();
    var rec = map[email];
    var userId = null;
    var name = '';
    var accessToken = null;
    var refreshToken = null;

    if (cfg) {
      var data = await supabaseRequest('/auth/v1/token?grant_type=password', {
        method: 'POST',
        body: { email: email, password: password }
      });
      if (!data || !data.user || !data.user.id) {
        throw new Error('Invalid Supabase credentials.');
      }
      userId = data.user.id;
      accessToken = data.access_token || null;
      refreshToken = data.refresh_token || null;
      var prof = await fetchSupabaseProfile(userId, accessToken);
      name = (prof && prof.full_name) || (data.user.user_metadata && (data.user.user_metadata.full_name || data.user.user_metadata.name)) || (rec && rec.name) || '';

      map[email] = {
        id: userId,
        email: email,
        name: name,
        createdAt: (rec && rec.createdAt) || new Date().toISOString()
      };
      saveUserMap(map);
    } else {
      if (!rec) {
        throw new Error('No account found for ' + email + '. Tap Create Account to register.');
      }
      var checkHash = await hashSecret(password, rec.salt, rec.alg || 'sha256');
      if (checkHash !== rec.hash) {
        throw new Error('Incorrect password for ' + email + '.');
      }
      userId = rec.id;
      name = rec.name || '';
    }

    activeKey = null;
    var session = {
      id: userId,
      email: email,
      name: name,
      signedInAt: new Date().toISOString(),
      provider: cfg ? 'supabase' : 'local',
      accessToken: accessToken,
      refreshToken: refreshToken
    };
    setAuthSession(session);
    resetFailedAttempts(userId);
    try { sessionStorage.removeItem('ef-unlocked'); } catch (e) {}

    var prof = null;
    if (cfg && accessToken) {
      try {
        prof = await fetchSupabaseProfile(userId, accessToken);
        await pullVaultFromSupabase();
      } catch (e) {}
    }

    var hasLock = !!(localStorage.getItem(scopedKey(BASE_VAULT_KEY, userId)) || localStorage.getItem(scopedKey(BASE_LOCK_KEY, userId)));
    var alreadyOnboarded = isUserOnboarded(userId) || hasLock || !!(prof && (prof.tl_onboarded || prof.pin_configured));
    if (alreadyOnboarded) {
      setUserOnboarded(userId, name || '');
    }
    return { user: session, isNew: false, needsName: !alreadyOnboarded, hasLock: hasLock };
  }

  function signOutAccount() {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (cfg && auth && auth.accessToken) {
      try {
        fetch(cfg.url + '/auth/v1/logout', {
          method: 'POST',
          keepalive: true,
          headers: { 'apikey': cfg.anonKey, 'Authorization': 'Bearer ' + auth.accessToken }
        }).catch(function () {});
      } catch (e) {}
    }
    try { sessionStorage.removeItem('trueledger.pkce_verifier'); } catch (e) {}
    clearAuthSession();
    setActiveUserId('guest');
  }

  async function syncVaultToSupabase() {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!cfg || !auth || !auth.accessToken) {
      throw new Error('Connect Supabase URL/Key and sign in with Supabase first.');
    }
    var uid = getActiveUserId();
    var vault = getRawVault(uid);
    if (!vault) {
      throw new Error('Set a PIN first so your ledger is AES-256-GCM encrypted before syncing.');
    }
    var nowIso = new Date().toISOString();
    var token = await ensureValidSupabaseToken();
    await supabaseRequest('/rest/v1/user_vaults?on_conflict=user_id', {
      method: 'POST',
      token: token,
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: {
        user_id: auth.id,
        encrypted_data: vault,
        vault_version: 2,
        client_updated_at: nowIso
      }
    });
    try { localStorage.setItem('trueledger.cloud_backup_time.' + auth.id, nowIso); } catch (e) {}
    if (typeof document !== 'undefined') {
      document.dispatchEvent(new CustomEvent('ef:cloud-synced'));
    }
    return true;
  }

  async function pullVaultFromSupabase(force) {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!cfg || !auth || !auth.accessToken) return null;
    var p = (async function () {
      var token = await ensureValidSupabaseToken();
      var rows = await supabaseRequest('/rest/v1/user_vaults?user_id=eq.' + encodeURIComponent(auth.id) + '&select=encrypted_data,client_updated_at', {
        method: 'GET',
        token: token
      });
      if (rows && rows.length && rows[0].encrypted_data && rows[0].encrypted_data.data) {
        var remoteVault = rows[0].encrypted_data;
        var localVault = getRawVault(auth.id);
        var remoteTs = Date.parse(remoteVault.encryptedAt || rows[0].client_updated_at || '') || 0;
        var localTs = Date.parse((localVault && localVault.encryptedAt) || '') || 0;
        if (force || !localVault || remoteTs >= localTs) {
          localStorage.setItem(scopedKey(BASE_VAULT_KEY, auth.id), JSON.stringify(remoteVault));
          if (remoteVault.encryptedAt) {
            try { localStorage.setItem('trueledger.cloud_backup_time.' + auth.id, remoteVault.encryptedAt); } catch (e) {}
          }
          return remoteVault;
        }
        return localVault;
      }
      return null;
    })();
    activePullPromise = p;
    try {
      return await p;
    } finally {
      if (activePullPromise === p) activePullPromise = null;
    }
  }

  async function requestPasswordReset(email) {
    var clean = normalizeEmail(email);
    if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      throw new Error('Please enter a valid email address first.');
    }
    var cfg = getSupabaseConfig();
    if (!cfg || !isSupabaseConfigured()) {
      throw new Error('Password reset requires cloud Supabase auth.');
    }
    var redirectTo = window.location.origin + window.location.pathname;
    await supabaseRequest('/auth/v1/recover?redirect_to=' + encodeURIComponent(redirectTo), {
      method: 'POST',
      body: { email: clean }
    });
    return true;
  }

  async function updateAccountPassword(newPassword) {
    var pw = String(newPassword || '');
    if (pw.length < 6) {
      throw new Error('Password must be at least 6 characters.');
    }
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!auth) throw new Error('Please sign in first.');
    if (cfg && auth.accessToken) {
      var token = await ensureValidSupabaseToken();
      await supabaseRequest('/auth/v1/user', {
        method: 'PUT',
        token: token,
        body: { password: pw }
      });
      return true;
    }
    var map = getUserMap();
    if (auth.email && map[normalizeEmail(auth.email)]) {
      var salt = toHex(randomBytes(12));
      var alg = hasCrypto() ? 'sha256' : 'fnv';
      var hash = await hashSecret(pw, salt, alg);
      map[normalizeEmail(auth.email)].salt = salt;
      map[normalizeEmail(auth.email)].hash = hash;
      map[normalizeEmail(auth.email)].alg = alg;
      saveUserMap(map);
      return true;
    }
    throw new Error('Password change is only supported for Email/Password accounts.');
  }

  async function deleteCloudAccount() {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!auth || !auth.id) throw new Error('No active account signed in.');
    if (cfg && auth.accessToken) {
      var token = await ensureValidSupabaseToken();
      await supabaseRequest('/functions/v1/delete-account', {
        method: 'POST',
        token: token,
        body: {}
      });
    }
    var uid = auth.id;
    var email = auth.email ? normalizeEmail(auth.email) : '';
    clearUserData(uid);
    try { localStorage.removeItem('trueledger.cloud_backup_time.' + uid); } catch (e) {}
    if (email) {
      var map = getUserMap();
      if (map[email]) {
        delete map[email];
        saveUserMap(map);
      }
    }
    try { sessionStorage.removeItem('trueledger.pkce_verifier'); } catch (e) {}
    clearAuthSession();
    setActiveUserId('guest');
    return true;
  }

  var lastFocusSyncAt = 0;
  async function liveSyncOnFocus() {
    var cfg = getSupabaseConfig();
    var auth = getAuthSession();
    if (!cfg || !auth || !auth.accessToken || !isUnlocked() || activePullPromise) return false;
    var now = Date.now();
    if (now - lastFocusSyncAt < 5000) return false;
    lastFocusSyncAt = now;

    var uid = auth.id;
    var localVault = getRawVault(uid);
    var beforeTs = Date.parse((localVault && localVault.encryptedAt) || '') || 0;
    try {
      var remoteVault = await pullVaultFromSupabase(false);
      if (!remoteVault || !remoteVault.data) return false;
      var remoteTs = Date.parse(remoteVault.encryptedAt || '') || 0;
      if (!(remoteTs > beforeTs)) return false;

      try {
        var dec = await decryptPayload(remoteVault, activeKey);
        if (typeof document !== 'undefined') {
          document.dispatchEvent(new CustomEvent('ef:live-sync-data', { detail: { decrypted: dec } }));
        }
        return true;
      } catch (decErr) {
        lockVault();
        if (typeof document !== 'undefined') {
          document.dispatchEvent(new CustomEvent('ef:live-sync-pin-changed'));
        }
        return false;
      }
    } catch (e) {
      return false;
    }
  }

  // Export module
  root.EF.Security = {
    hasCrypto: hasCrypto,
    deriveKey: deriveKey,
    encryptPayload: encryptPayload,
    decryptPayload: decryptPayload,
    getActiveUserId: getActiveUserId,
    setActiveUserId: setActiveUserId,
    scopedKey: scopedKey,
    hasVault: hasVault,
    getRawVault: getRawVault,
    setupVault: setupVault,
    unlockVault: unlockVault,
    saveEncryptedState: saveEncryptedState,
    lockVault: lockVault,
    isUnlocked: isUnlocked,
    clearUserData: clearUserData,
    getLockoutInfo: getLockoutInfo,
    recordFailedAttempt: recordFailedAttempt,
    resetFailedAttempts: resetFailedAttempts,
    getAutoLockMinutes: getAutoLockMinutes,
    setAutoLockMinutes: setAutoLockMinutes,
    recordBackground: recordBackground,
    checkAutoLock: checkAutoLock,
    getAuthSession: getAuthSession,
    setAuthSession: setAuthSession,
    clearAuthSession: clearAuthSession,
    listUsers: listUsers,
    signUpAccount: signUpAccount,
    signInAccount: signInAccount,
    signOutAccount: signOutAccount,
    getSupabaseConfig: getSupabaseConfig,
    setSupabaseConfig: setSupabaseConfig,
    isSupabaseConfigured: isSupabaseConfigured,
    startGoogleOAuth: startGoogleOAuth,
    getGoogleOAuthUrl: getGoogleOAuthUrl,
    handleOAuthCallback: handleOAuthCallback,
    ensureValidSupabaseToken: ensureValidSupabaseToken,
    isUserOnboarded: isUserOnboarded,
    setUserOnboarded: setUserOnboarded,
    updateProfileNameInSupabase: updateProfileNameInSupabase,
    syncVaultToSupabase: syncVaultToSupabase,
    pullVaultFromSupabase: pullVaultFromSupabase,
    requestPasswordReset: requestPasswordReset,
    updateAccountPassword: updateAccountPassword,
    deleteCloudAccount: deleteCloudAccount,
    liveSyncOnFocus: liveSyncOnFocus
  };

  // Wire automatic background listener in browser
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        recordBackground();
      } else {
        if (checkAutoLock() && root.EF.Gate && root.EF.Gate.lock) {
          root.EF.Gate.lock();
        } else {
          liveSyncOnFocus();
        }
      }
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', recordBackground);
      window.addEventListener('focus', function () {
        if (!checkAutoLock()) liveSyncOnFocus();
      });
    }
  }
})();
