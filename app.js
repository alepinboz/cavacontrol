/**
 * CavaControl - App Logic & Business Engine
 * Version 4.4 - Membresías con Precio Fijo, Desplegables de Vinos Ordenados por Bodega y Etiqueta
 */

(function () {
  'use strict';

  const STORAGE_KEY = 'cavacontrol_db_v1';
  const SESSION_USER_KEY = 'cavacontrol_current_user';
  let API_URL = `${window.location.origin}/api`;
  if (window.location.protocol === 'file:' || (window.location.hostname !== 'borra-cavacontrol.onrender.com' && !window.location.hostname.includes('onrender.com') && window.location.port !== '3001')) {
    API_URL = 'https://borra-cavacontrol.onrender.com/api';
  }

  let state = {
    usuarios: [],
    proveedores: [],
    articulos: [],
    membresias: [],
    clientes: [],
    entradas: [],
    salidas: [],
    auditoriaLogs: []
  };

  let currentUser = null;
  let isSqlServerConnected = false;
  let activeTabId = 'dashboard';
  let idCounter = 0;
  let syncTimeout = null;
  let isSyncing = false;
  let pendingSyncAfterCurrent = false;
  let isInitialStateLoaded = false;

  // Tipos de Membresía por defecto
  const DEFAULT_TIPOS_MEMBRESIA = ['Selección', 'Élite'];

  function normalizeMembresias(list) {
    if (!Array.isArray(list)) return [];
    list.forEach(m => {
      if (!m.tipo || m.tipo === 'undefined' || m.tipo === 'null' || !m.tipo.trim()) {
        if (m.codigo && m.codigo.toUpperCase().includes('ELI')) m.tipo = 'Élite';
        else if (m.descripcion && m.descripcion.toUpperCase().includes('ELITE')) m.tipo = 'Élite';
        else m.tipo = 'Selección';
      }
      if (m.precio === undefined || m.precio === null || isNaN(m.precio)) {
        m.precio = 0;
      }
    });
    return list;
  }

  function getAvailableTiposMembresia() {
    normalizeMembresias(state.membresias);
    const customTipos = (state.membresias || []).map(m => m.tipo).filter(Boolean);
    const combined = Array.from(new Set([...DEFAULT_TIPOS_MEMBRESIA, ...customTipos]));
    return combined;
  }

  function normalizeMembresiaTipoKey(tipo) {
    return String(tipo || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
  }

  function extractMembIdTimestamp(idStr) {
    const match = String(idStr || '').match(/-(\d{12,15})(?:-|$)/);
    return match ? Number(match[1]) : 0;
  }

  function getLastPrecioByMembresiaTipo(tipo) {
    const targetKey = normalizeMembresiaTipoKey(tipo);
    if (!targetKey || targetKey === '__new__') return 25000;

    const matching = (state.membresias || [])
      .map((m, idx) => ({ m, idx }))
      .filter(({ m }) => normalizeMembresiaTipoKey(m.tipo || 'Selección') === targetKey);

    if (matching.length === 0) return 25000;

    const withPrice = matching.filter(({ m }) => Number(m.precio) > 0);
    const pool = withPrice.length > 0 ? withPrice : matching;

    pool.sort((a, b) => {
      const tsA = extractMembIdTimestamp(a.m.id);
      const tsB = extractMembIdTimestamp(b.m.id);
      if (tsA !== tsB) return tsB - tsA;
      const fdA = String(a.m.fechaDesde || '');
      const fdB = String(b.m.fechaDesde || '');
      if (fdA !== fdB) return fdB.localeCompare(fdA);
      return b.idx - a.idx;
    });

    return Number(pool[0].m.precio) || 0;
  }

  function getClienteMembresiaTipo(cli) {
    if (!cli || !cli.membresiaId) return '';
    const raw = String(cli.membresiaId).trim();
    if (!raw) return '';

    // Check if raw matches a package ID directly
    const memb = (state.membresias || []).find(m => String(m.id) === raw);
    if (memb) {
      if (memb.tipo) return memb.tipo;
      if (memb.codigo && memb.codigo.toUpperCase().includes('ELI')) return 'Élite';
      if (memb.descripcion && memb.descripcion.toUpperCase().includes('ELITE')) return 'Élite';
      return 'Selección';
    }

    // If raw matches a known type string directly
    const lower = raw.toLowerCase();
    if (lower.includes('elit') || lower.includes('élit')) return 'Élite';
    if (lower.includes('selec')) return 'Selección';

    return raw;
  }

  // Devuelve rango por defecto del mes en curso (del 1er día al último día del mes)
  function getCurrentMonthDateRange() {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);
    const pad = n => String(n).padStart(2, '0');
    const desde = `${firstDay.getFullYear()}-${pad(firstDay.getMonth() + 1)}-${pad(firstDay.getDate())}`;
    const hasta = `${lastDay.getFullYear()}-${pad(lastDay.getMonth() + 1)}-${pad(lastDay.getDate())}`;
    return { desde, hasta };
  }

  // Devuelve el catálogo de artículos ORDENADO ALFABÉTICAMENTE POR BODEGA, ETIQUETA Y CEPA
  function getSortedArticulos() {
    return [...(state.articulos || [])].sort((a, b) => {
      const bodegaCmp = a.bodega.localeCompare(b.bodega, 'es', { sensitivity: 'base' });
      if (bodegaCmp !== 0) return bodegaCmp;
      const etiquetaCmp = a.etiqueta.localeCompare(b.etiqueta, 'es', { sensitivity: 'base' });
      if (etiquetaCmp !== 0) return etiquetaCmp;
      return (a.cepa || '').localeCompare(b.cepa || '', 'es', { sensitivity: 'base' });
    });
  }

  function generateUniqueId(prefix = 'id') {
    idCounter++;
    return `${prefix}-${Date.now()}-${idCounter}-${Math.random().toString(36).substring(2, 7)}`;
  }

  function getFormattedTimestamp() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  // --- LOG DE AUDITORÍA Y MONITOR DE MOVIMIENTOS ---
  function logAuditoria(modulo, accion, detalle) {
    if (!Array.isArray(state.auditoriaLogs)) {
      state.auditoriaLogs = [];
    }
    const userEmail = currentUser ? (currentUser.email || currentUser.nombre) : 'Sistema/Anonimo';
    const logEntry = {
      id: generateUniqueId('log'),
      fechaHora: getFormattedTimestamp(),
      usuario: userEmail,
      modulo: modulo,
      accion: accion,
      detalle: detalle
    };

    state.auditoriaLogs.unshift(logEntry);
    if (state.auditoriaLogs.length > 500) {
      state.auditoriaLogs = state.auditoriaLogs.slice(0, 500);
    }
  }

  // --- AUTHENTICATION & LOGIN ---
  const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días

  function checkSession() {
    try {
      const fromLocal = localStorage.getItem(SESSION_USER_KEY);
      const fromSession = sessionStorage.getItem(SESSION_USER_KEY);
      const storedUser = fromLocal || fromSession;
      if (storedUser) {
        const parsed = JSON.parse(storedUser);
        if (parsed && parsed.email) {
          if (parsed._expiresAt && Date.now() > Number(parsed._expiresAt)) {
            localStorage.removeItem(SESSION_USER_KEY);
            sessionStorage.removeItem(SESSION_USER_KEY);
            currentUser = null;
            showLoginOverlay();
            return;
          }
          currentUser = {
            id: parsed.id,
            nombre: parsed.nombre,
            email: parsed.email,
            rol: parsed.rol || 'Admin'
          };
          // Renovar ventana de 30 días si estaba persistido en localStorage
          if (fromLocal) {
            const refreshed = { ...currentUser, _expiresAt: Date.now() + SESSION_TTL_MS };
            localStorage.setItem(SESSION_USER_KEY, JSON.stringify(refreshed));
          }
          sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(currentUser));
          hideLoginOverlay();
          updateUserBadge();
          return;
        }
      }
      showLoginOverlay();
    } catch (e) {
      showLoginOverlay();
    }
  }

  function showLoginError(msg) {
    const errEl = document.getElementById('login-error-msg');
    if (errEl) {
      errEl.textContent = msg;
      errEl.style.display = 'block';
    }
  }

  function clearLoginError() {
    const errEl = document.getElementById('login-error-msg');
    if (errEl) {
      errEl.textContent = '';
      errEl.style.display = 'none';
    }
  }

  function showLoginOverlay() {
    clearLoginError();
    const overlay = document.getElementById('login-overlay');
    if (overlay) {
      overlay.style.display = 'flex';
      overlay.style.pointerEvents = 'all';
      overlay.classList.add('active');
    }
  }

  function hideLoginOverlay() {
    clearLoginError();
    const overlay = document.getElementById('login-overlay');
    if (overlay) {
      overlay.classList.remove('active');
      overlay.style.display = 'none';
      overlay.style.pointerEvents = 'none';
    }
  }

  function updateUserBadge() {
    const badgeText = document.getElementById('user-name-text');
    if (badgeText && currentUser) {
      badgeText.textContent = `${currentUser.nombre} (${currentUser.email})`;
    }
    const mobileUserEl = document.getElementById('mobile-sidebar-user');
    if (mobileUserEl && currentUser) {
      mobileUserEl.textContent = `👤 ${currentUser.nombre} (${currentUser.email})`;
    }
  }

  function loginUser(userObj) {
    try {
      currentUser = {
        id: userObj.id,
        nombre: userObj.nombre,
        email: userObj.email,
        rol: userObj.rol || 'Admin'
      };
      const rememberEl = document.getElementById('login-remember');
      const shouldRemember = rememberEl ? rememberEl.checked : true;
      sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(currentUser));
      if (shouldRemember) {
        localStorage.setItem(SESSION_USER_KEY, JSON.stringify({
          ...currentUser,
          _expiresAt: Date.now() + SESSION_TTL_MS
        }));
      } else {
        localStorage.removeItem(SESSION_USER_KEY);
      }
      hideLoginOverlay();
      updateUserBadge();
      logAuditoria('Auth', 'Inicio de Sesión', `El usuario ${currentUser.email} ha iniciado sesión en el sistema.`);
      saveState();
      showToast(`Bienvenido a CavaControl, ${currentUser.nombre}!`, 'success');
    } catch (e) {
      console.error('Error en loginUser:', e);
      hideLoginOverlay();
    }
  }

  function logoutUser() {
    if (currentUser) {
      logAuditoria('Auth', 'Cierre de Sesión', `El usuario ${currentUser.email} cerró su sesión.`);
      saveState();
    }
    currentUser = null;
    sessionStorage.removeItem(SESSION_USER_KEY);
    localStorage.removeItem(SESSION_USER_KEY);
    showLoginOverlay();
    showToast('Sesión cerrada correctamente', 'info');
  }

  async function performLogin() {
    const emailEl = document.getElementById('login-email');
    const passwordEl = document.getElementById('login-password');
    const btnSubmit = document.getElementById('btn-login-submit');

    clearLoginError();
    if (!emailEl || !passwordEl) return;

    const email = emailEl.value.trim().toLowerCase();
    const password = passwordEl.value.trim();

    if (!email || !password) {
      showLoginError('Por favor ingrese correo electrónico y contraseña.');
      showToast('Por favor ingrese correo electrónico y contraseña.', 'error');
      return;
    }

    let originalBtnHtml = '';
    if (btnSubmit) {
      originalBtnHtml = btnSubmit.innerHTML;
      btnSubmit.disabled = true;
      btnSubmit.innerHTML = `Verificando...`;
    }

    function restoreBtn() {
      if (btnSubmit) {
        btnSubmit.disabled = false;
        btnSubmit.innerHTML = originalBtnHtml;
        if (window.lucide) window.lucide.createIcons({ scope: btnSubmit });
      }
    }

    // Default admin or local user fallback matching
    const knownAdmin = (state.usuarios || []).find(u => (u.email || '').toLowerCase() === email && u.password === password) ||
                       (email === 'alepinboz@gmail.com' && password === 'Focus2011' ? { id: 'usr-ap', nombre: 'Alejandro Piñeiro', email: 'alepinboz@gmail.com', rol: 'Admin' } : null);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 4000) : null;

    try {
      const fetchOpts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      };
      if (controller) fetchOpts.signal = controller.signal;

      const res = await fetch(`${API_URL}/auth/login`, fetchOpts);
      if (timeoutId) clearTimeout(timeoutId);

      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success && data.user) {
        restoreBtn();
        loginUser(data.user);
        return;
      } else if (res.status === 401 || res.status === 404) {
        restoreBtn();
        const errMsg = data.message || (res.status === 404 ? 'USUARIO INEXISTENTE: El correo no existe.' : 'CONTRASEÑA ERRÓNEA: La contraseña es incorrecta.');
        showLoginError(errMsg);
        showToast(errMsg, 'error');
        return;
      }
    } catch (err) {
      if (timeoutId) clearTimeout(timeoutId);
      console.warn('API login call error or timeout, trying local fallback:', err);
    }

    restoreBtn();
    if (knownAdmin) {
      loginUser(knownAdmin);
      return;
    }

    const errMsg = 'CONTRASEÑA ERRÓNEA O USUARIO INEXISTENTE.';
    showLoginError(errMsg);
    showToast(errMsg, 'error');
  }

  async function performRegister() {
    const nombreEl = document.getElementById('reg-nombre');
    const emailEl = document.getElementById('reg-email');
    const passwordEl = document.getElementById('reg-password');

    if (!nombreEl || !emailEl || !passwordEl) return;

    const nombre = nombreEl.value.trim();
    const email = emailEl.value.trim().toLowerCase();
    const password = passwordEl.value.trim();

    if (!nombre || !email || !password) {
      showToast('Por favor complete todos los campos de registro.', 'error');
      return;
    }

    try {
      const res = await fetch(`${API_URL}/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nombre, email, password })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.user) {
          loginUser(data.user);
          return;
        }
      }
    } catch (err) {
      console.warn('Register API offline, registrando en local:', err);
    }

    const newUser = {
      id: generateUniqueId('usr'),
      nombre,
      email,
      password,
      rol: 'Usuario',
      fechaCreacion: getFormattedTimestamp()
    };

    if (!Array.isArray(state.usuarios)) state.usuarios = [];
    state.usuarios.push(newUser);
    loginUser({ id: newUser.id, nombre: newUser.nombre, email: newUser.email, rol: newUser.rol });
  }

  // --- SQL SERVER 2019 & LOCALSTORAGE PERSISTENCE ---

  let lastDbErrorMessage = '';

  function getSalidaTransKey(s) {
    if (!s) return '';
    const sid = String(s.id || '');
    if (sid && sid.startsWith('sal-')) {
      const parts = sid.split('-');
      if (parts.length >= 3) {
        return `${parts[0]}-${parts[1]}`;
      }
    }
    const fecha = String(s.fecha || '').trim();
    if (fecha) {
      return `${fecha}_${s.clienteId}_${s.membresiaId || ''}`;
    }
    return sid ? sid : `${s.clienteId}_${s.articuloId}`;
  }

  function prorateHistoricalMembershipPrices() {
    if (!state.salidas || state.salidas.length === 0) return false;

    const groupTotalBottles = new Map();
    const groupMembresias = new Map();

    state.salidas.forEach(s => {
      if (s.tipoVenta === 'MEMBRESIA') {
        const transKey = getSalidaTransKey(s);
        const cant = Number(s.cantidadBotellas) || 0;
        groupTotalBottles.set(transKey, (groupTotalBottles.get(transKey) || 0) + cant);
        if (s.membresiaId) {
          groupMembresias.set(transKey, s.membresiaId);
        }
      }
    });

    let modified = false;

    state.salidas.forEach(s => {
      if (s.tipoVenta === 'MEMBRESIA' && (s.precioUnitario === undefined || s.precioUnitario === null || Number(s.precioUnitario) === 0)) {
        const transKey = getSalidaTransKey(s);
        const membId = s.membresiaId || groupMembresias.get(transKey);
        const memb = (state.membresias || []).find(m => String(m.id) === String(membId));

        if (memb) {
          const precioMemb = Number(memb.precio) || 0;
          let totBotellas = groupTotalBottles.get(transKey) || 0;
          if (totBotellas <= 0) {
            const calc = getMembresiaCalculations(memb);
            totBotellas = calc.totalBotellas || 1;
          }
          if (precioMemb > 0 && totBotellas > 0) {
            s.precioUnitario = precioMemb / totBotellas;
            modified = true;
          }
        }
      }
    });

    return modified;
  }

  function backfillFifoSalidasHistorical() {
    if (!state.salidas || state.salidas.length === 0) return false;

    let modified = prorateHistoricalMembershipPrices();

    const sortedSalidas = [...state.salidas].sort((a, b) => {
      return parseFechaSortMs(a.fecha) - parseFechaSortMs(b.fecha);
    });

    sortedSalidas.forEach(s => {
      const needsBackfill = s.gananciaNominal === undefined ||
                            s.gananciaNominal === null ||
                            s.costoTotalFifo === undefined ||
                            s.costoTotalFifo === null ||
                            !s.lotesDetalle ||
                            (Array.isArray(s.lotesDetalle) && s.lotesDetalle.length === 0) ||
                            s.lotesDetalle === '[]' || s.lotesDetalle === '' ||
                            (s.tipoVenta === 'MEMBRESIA' && (s.precioUnitario === undefined || Number(s.precioUnitario) === 0));

      if (needsBackfill) {
        const pu = Number(s.precioUnitario) || 0;
        const cant = Number(s.cantidadBotellas) || 0;
        const fifo = calculateFifoConsumption(s.articuloId, cant, pu, s.id);
        s.costoTotalFifo = fifo.costoTotalFifo;
        s.gananciaNominal = fifo.gananciaNominal;
        s.lotesDetalle = fifo.lotesDetalle;
        modified = true;
      }
    });

    return modified;
  }

  function setInitialSyncBanner(visible, message = 'Sincronizando datos con la base de datos...') {
    let banner = document.getElementById('initial-cloud-sync-overlay');
    if (visible) {
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'initial-cloud-sync-overlay';
        banner.style.cssText = 'position:fixed; inset:0; z-index:1400; background:rgba(12,14,20,0.82); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; padding:1.5rem;';
        banner.innerHTML = `
          <div style="background:var(--bg-card); border:1px solid var(--gold-accent); border-radius:14px; padding:1.25rem 1.5rem; text-align:center; max-width:340px; width:100%; box-shadow:0 12px 40px rgba(0,0,0,0.7);">
            <div style="color:var(--gold-accent); font-weight:700; font-size:1rem; margin-bottom:0.4rem;">🍷 BORRA CavaControl</div>
            <div id="initial-cloud-sync-msg" style="color:var(--text-main); font-size:0.88rem;">${message}</div>
            <div style="color:var(--text-muted); font-size:0.76rem; margin-top:0.45rem;">Esperá un segundo para asegurar datos actualizados.</div>
          </div>
        `;
        document.body.appendChild(banner);
      } else {
        const msgEl = document.getElementById('initial-cloud-sync-msg');
        if (msgEl) msgEl.textContent = message;
        banner.style.display = 'flex';
      }
    } else if (banner) {
      banner.style.display = 'none';
    }
  }

  async function loadState(force = false) {
    if (!force && (isSyncing || syncTimeout)) {
      return;
    }
    if (!isInitialStateLoaded && currentUser) {
      setInitialSyncBanner(true);
    }
    try {
      const res = await fetch(`${API_URL}/db?t=${Date.now()}`);
      if (res.ok) {
        const data = await res.json();
        if (!force && (isSyncing || syncTimeout || (typeof modalOverlay !== 'undefined' && modalOverlay && modalOverlay.classList.contains('active')))) {
          return;
        }
        if (data.articulos && Array.isArray(data.articulos) && data.articulos.length > 0) {
          state = data;
          if (!Array.isArray(state.usuarios)) state.usuarios = [];
          if (!Array.isArray(state.auditoriaLogs)) state.auditoriaLogs = [];
          normalizeMembresias(state.membresias);
          const hadBackfill = backfillFifoSalidasHistorical();
          isSqlServerConnected = true;
          isInitialStateLoaded = true;
          lastDbErrorMessage = '';
          updateSqlBadge(true);
          localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          setInitialSyncBanner(false);
          if (hadBackfill) {
            saveState();
          }
          renderAllViews();
          checkSession();
          return;
        }
      } else {
        const errJson = await res.json().catch(() => ({}));
        lastDbErrorMessage = errJson.error || errJson.message || `Error HTTP ${res.status}`;
      }
    } catch (e) {
      console.warn('Backend API no disponible:', e);
      lastDbErrorMessage = e.message || 'Error de conexión a la API';
    }

    isSqlServerConnected = false;
    updateSqlBadge(false, lastDbErrorMessage);
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const parsedState = JSON.parse(stored);
        if (parsedState && Array.isArray(parsedState.articulos) && parsedState.articulos.length > 0) {
          state = parsedState;
          if (!Array.isArray(state.usuarios)) state.usuarios = [];
          if (!Array.isArray(state.auditoriaLogs)) state.auditoriaLogs = [];
          normalizeMembresias(state.membresias);
          if (backfillFifoSalidasHistorical()) {
            saveState();
          }
        }
      }
    } catch (e) {
      console.error('Error cargando state local:', e);
    }
    isInitialStateLoaded = true;
    setInitialSyncBanner(false);
    renderAllViews();
    checkSession();
  }

  function hasAnyStateData() {
    if (!state) return false;
    return (
      (Array.isArray(state.articulos) && state.articulos.length > 0) ||
      (Array.isArray(state.clientes) && state.clientes.length > 0) ||
      (Array.isArray(state.proveedores) && state.proveedores.length > 0) ||
      (Array.isArray(state.membresias) && state.membresias.length > 0)
    );
  }

  function saveState(immediate = false) {
    if (!isInitialStateLoaded) {
      console.warn('Guardado omitido hasta finalizar carga inicial de BD.');
      return;
    }
    try {
      if (state && hasAnyStateData()) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (e) {
      console.error('Error guardando en localStorage:', e);
    }

    if (!state || !hasAnyStateData()) {
      return;
    }

    if (syncTimeout) {
      clearTimeout(syncTimeout);
      syncTimeout = null;
    }
    if (immediate) {
      triggerBackgroundSqlServerSync();
    } else {
      syncTimeout = setTimeout(() => {
        syncTimeout = null;
        triggerBackgroundSqlServerSync();
      }, 200);
    }
  }

  async function triggerBackgroundSqlServerSync() {
    if (!state || !hasAnyStateData() || !isInitialStateLoaded) {
      return;
    }
    if (isSyncing) {
      pendingSyncAfterCurrent = true;
      return;
    }
    isSyncing = true;
    pendingSyncAfterCurrent = false;
    try {
      const res = await fetch(`${API_URL}/db/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state)
      });
      if (res.ok) {
        isSqlServerConnected = true;
        lastDbErrorMessage = '';
        updateSqlBadge(true);
      } else {
        const errJson = await res.json().catch(() => ({}));
        lastDbErrorMessage = errJson.error || errJson.message || `Error HTTP ${res.status} al grabar en la Base de Datos`;
        isSqlServerConnected = false;
        updateSqlBadge(false, lastDbErrorMessage);
        showToast(`❌ ERROR EN BASE DE DATOS: No se grabaron los cambios. Motivo: ${lastDbErrorMessage}`, 'error');
      }
    } catch (e) {
      isSqlServerConnected = false;
      lastDbErrorMessage = e.message || 'Sin conexión con el servidor API/Base de Datos';
      updateSqlBadge(false, lastDbErrorMessage);
      showToast(`❌ ERROR DE CONEXIÓN: No se pudo guardar en la Base de Datos. ${lastDbErrorMessage}`, 'error');
    } finally {
      isSyncing = false;
      if (pendingSyncAfterCurrent) {
        pendingSyncAfterCurrent = false;
        triggerBackgroundSqlServerSync();
      }
    }
  }

  window.addEventListener('beforeunload', (e) => {
    if (isSyncing || syncTimeout) {
      e.preventDefault();
      e.returnValue = 'Hay cambios guardándose en la base de datos.';
    }
  });

  function updateSqlBadge(connected, errMsg = '') {
    const badge = document.getElementById('sql-status-badge');
    const text = document.getElementById('sql-status-text');
    if (!badge || !text) return;

    const isCloud = window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1';

    badge.style.cursor = 'pointer';
    badge.onclick = async () => {
      try {
        const res = await fetch(`${API_URL}/health?t=${Date.now()}`);
        const data = await res.json();
        const hostInfo = data.host ? ` (${data.host})` : '';
        showToast(`API: ${API_URL} | BD: ${data.db || 'Desconocida'}${hostInfo}`, 'info');
      } catch (e) {
        showToast(`API: ${API_URL} | Error: ${e.message}`, 'error');
      }
    };

    if (connected) {
      badge.style.backgroundColor = 'rgba(16, 185, 129, 0.15)';
      badge.style.color = '#10b981';
      badge.style.borderColor = 'rgba(16, 185, 129, 0.3)';
      badge.title = 'Hacé clic para ver el endpoint API y diagnóstico de BD';
      text.textContent = isCloud ? 'Base de Datos Nube: Conectado' : 'SQL Server 2019: Conectado';
    } else {
      badge.style.backgroundColor = 'rgba(245, 158, 11, 0.15)';
      badge.style.color = '#f59e0b';
      badge.style.borderColor = 'rgba(245, 158, 11, 0.3)';
      badge.title = errMsg || 'Hacé clic para diagnóstico de conexión';
      text.textContent = isCloud ? `Base de Datos Nube: Offline (${errMsg ? errMsg.substring(0, 25) : 'Cache'})` : 'SQL Server 2019: Offline (Cache)';
    }
  }

  // --- CLEAR ALL DATA ---
  async function clearAllData() {
    if (!confirm('¿ESTÁS SEGURO de eliminar TODOS los datos (proveedores, artículos, clientes, entradas, salidas y membresías)? Esta acción no se puede deshacer.')) {
      return;
    }

    logAuditoria('Sistema', 'Borrado de Base de Datos', 'El usuario eliminó por completo los datos de negocio.');

    state.proveedores = [];
    state.articulos = [];
    state.membresias = [];
    state.clientes = [];
    state.entradas = [];
    state.salidas = [];

    saveState();
    renderAllViews();
    showToast('Base de datos limpiada por completo.', 'success');
  }

  // --- COMPUTED DATA HELPERS ---

  function getProveedorComprasCount(proveedorId) {
    return (state.entradas || []).filter(e => String(e.proveedorId) === String(proveedorId)).length;
  }

  function parseFechaSortMs(fechaStr) {
    if (!fechaStr) return 0;
    let s = String(fechaStr).trim().replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      s += 'T00:00:00';
    }
    const t = new Date(s).getTime();
    return isNaN(t) ? 0 : t;
  }

  function getSortedEntradasForArticulo(articuloId) {
    return [...(state.entradas || [])]
      .filter(e => String(e.articuloId) === String(articuloId))
      .sort((a, b) => {
        const dA = a.fecha ? parseFechaSortMs(String(a.fecha).substring(0, 10)) : 0;
        const dB = b.fecha ? parseFechaSortMs(String(b.fecha).substring(0, 10)) : 0;
        if (dA > 0 && dB > 0 && dA !== dB) return dA - dB;
        return (Number(a.numeroCompra) || 0) - (Number(b.numeroCompra) || 0);
      });
  }

  function getEntradaUnitCost(e, uxbDefault = 6) {
    if (!e) return 0;
    const isBotella = e.unidadEntrada === 'BOTELLA';
    const pCaja = Number(e.precioCaja) || 0;
    const cAdic = Number(e.costoAdicionalCaja) || 0;
    const uxb = Number(uxbDefault) || 6;
    return isBotella ? (pCaja + cAdic) : ((pCaja + cAdic) / uxb);
  }

  function getArticuloFifoBatches(articuloId, excludeSalidaId = null, targetFechaOverride = null) {
    const articulo = (state.articulos || []).find(a => String(a.id) === String(articuloId));
    const uxb = articulo ? (Number(articulo.uxb) || 6) : 6;

    const allArtSalidas = (state.salidas || [])
      .map((s, idx) => ({ s, idx }))
      .filter(({ s }) => String(s.articuloId) === String(articuloId))
      .sort((a, b) => {
        const dA = parseFechaSortMs(a.s.fecha);
        const dB = parseFechaSortMs(b.s.fecha);
        if (dA !== dB) return dA - dB;
        return a.idx - b.idx;
      });

    let targetPos = -1;
    let targetSalida = null;
    if (excludeSalidaId !== null && excludeSalidaId !== undefined) {
      targetPos = allArtSalidas.findIndex(({ s }) => String(s.id) === String(excludeSalidaId));
      if (targetPos >= 0) targetSalida = allArtSalidas[targetPos].s;
    }

    const refFechaRaw = targetFechaOverride || (targetSalida ? targetSalida.fecha : null);
    const refDateStr = refFechaRaw ? String(refFechaRaw).trim().substring(0, 10) : '';
    const isHistoricalEvaluation = targetPos >= 0 || !!targetFechaOverride;

    const allSortedEntradas = getSortedEntradasForArticulo(articuloId);
    let eligibleEntradas = allSortedEntradas;

    // Para evaluar una venta en fecha T, solo considerar compras hechas hasta esa fecha (<= T).
    // Así compras futuras (ej. diciembre a mayor costo) jamás alteran ventas pasadas (ej. septiembre).
    if (isHistoricalEvaluation && /^\d{4}-\d{2}-\d{2}$/.test(refDateStr)) {
      const upToDate = allSortedEntradas.filter(e => {
        const eDate = String(e.fecha || '').trim().substring(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(eDate)) return true;
        return eDate <= refDateStr;
      });
      eligibleEntradas = upToDate.length > 0 ? upToDate : (allSortedEntradas.length > 0 ? [allSortedEntradas[0]] : []);
    }

    const batches = eligibleEntradas.map(e => {
      const isBotella = e.unidadEntrada === 'BOTELLA';
      const uComp = Number(e.unidadesSumadas) || (isBotella ? (Number(e.cantidadCajas) || 1) : ((Number(e.cantidadCajas) || 0) * uxb));
      return {
        id: e.id,
        numeroCompra: Number(e.numeroCompra) || 1,
        fecha: e.fecha || '',
        costoUnitarioBotella: getEntradaUnitCost(e, uxb),
        compradas: uComp,
        disponible: uComp
      };
    });

    // Si estamos costeando una salida puntual (targetPos >= 0),
    // SOLO descontar las salidas cronológicamente anteriores (nunca ventas futuras).
    let priorSalidas;
    if (targetPos >= 0) {
      priorSalidas = allArtSalidas.slice(0, targetPos).map(({ s }) => s);
    } else if (targetFechaOverride && /^\d{4}-\d{2}-\d{2}$/.test(refDateStr)) {
      const refMs = parseFechaSortMs(targetFechaOverride);
      priorSalidas = allArtSalidas
        .filter(({ s }) => String(s.id) !== String(excludeSalidaId) && parseFechaSortMs(s.fecha) <= refMs)
        .map(({ s }) => s);
    } else {
      priorSalidas = allArtSalidas
        .filter(({ s }) => String(s.id) !== String(excludeSalidaId))
        .map(({ s }) => s);
    }

    priorSalidas.forEach(s => {
      let cantPedida = Number(s.cantidadBotellas) || 0;
      for (const batch of batches) {
        if (cantPedida <= 0) break;
        if (batch.disponible > 0) {
          const deduct = Math.min(batch.disponible, cantPedida);
          batch.disponible -= deduct;
          cantPedida -= deduct;
        }
      }
    });

    batches._eligibleEntradas = eligibleEntradas;
    batches._uxb = uxb;
    return batches;
  }

  function calculateFifoConsumption(articuloId, cantidadRequerida, precioUnitarioVenta, excludeSalidaId = null, targetFechaOverride = null) {
    const batches = getArticuloFifoBatches(articuloId, excludeSalidaId, targetFechaOverride);
    const eligibleEntradas = batches._eligibleEntradas || getSortedEntradasForArticulo(articuloId);
    const uxb = batches._uxb || 6;

    const validEligibleCosts = eligibleEntradas
      .map(e => getEntradaUnitCost(e, uxb))
      .filter(c => c > 0);
    const nonZeroFallbackCost = validEligibleCosts.length > 0 ? validEligibleCosts[validEligibleCosts.length - 1] : 0;

    let restante = Math.max(0, Number(cantidadRequerida) || 0);
    let costoTotalFifo = 0;
    const lotesDetalle = [];

    for (const batch of batches) {
      if (restante <= 0) break;
      if (batch.disponible > 0) {
        const cantTomada = Math.min(batch.disponible, restante);
        let unitCost = batch.costoUnitarioBotella;
        if (unitCost === 0 && nonZeroFallbackCost > 0) {
          unitCost = nonZeroFallbackCost;
        }
        const costoSubtotal = cantTomada * unitCost;
        costoTotalFifo += costoSubtotal;
        restante -= cantTomada;

        lotesDetalle.push({
          numeroCompra: batch.numeroCompra,
          cantidad: cantTomada,
          costoUnitario: unitCost,
          fecha: batch.fecha
        });
      }
    }

    if (restante > 0) {
      const lastEligibleEntrada = eligibleEntradas.length > 0 ? eligibleEntradas[eligibleEntradas.length - 1] : null;
      let fallbackCost = lastEligibleEntrada ? getEntradaUnitCost(lastEligibleEntrada, uxb) : 0;
      if (fallbackCost === 0 && nonZeroFallbackCost > 0) {
        fallbackCost = nonZeroFallbackCost;
      }

      costoTotalFifo += (restante * fallbackCost);
      lotesDetalle.push({
        numeroCompra: lastEligibleEntrada ? Number(lastEligibleEntrada.numeroCompra) : 0,
        cantidad: restante,
        costoUnitario: fallbackCost,
        fecha: lastEligibleEntrada ? lastEligibleEntrada.fecha : 'N/A'
      });
    }

    const totalVenta = (Number(precioUnitarioVenta) || 0) * (Number(cantidadRequerida) || 0);
    const gananciaNominal = totalVenta - costoTotalFifo;

    return {
      costoTotalFifo,
      gananciaNominal,
      lotesDetalle
    };
  }

  window.recalculateAllSalidasFifo = function (notify = false, shouldSave = true) {
    if (!state.salidas || state.salidas.length === 0) {
      if (notify) showToast('No hay ventas para recalcular', 'info');
      return;
    }

    prorateHistoricalMembershipPrices();

    const sortedSalidas = [...state.salidas].sort((a, b) => {
      return parseFechaSortMs(a.fecha) - parseFechaSortMs(b.fecha);
    });

    let updatedCount = 0;
    sortedSalidas.forEach(s => {
      const pu = Number(s.precioUnitario) || 0;
      const cant = Number(s.cantidadBotellas) || 0;
      const fifo = calculateFifoConsumption(s.articuloId, cant, pu, s.id);
      s.costoTotalFifo = fifo.costoTotalFifo;
      s.gananciaNominal = fifo.gananciaNominal;
      s.lotesDetalle = fifo.lotesDetalle;
      updatedCount++;
    });

    if (shouldSave) {
      if (notify) {
        logAuditoria('Salidas', 'Recálculo PEPS', `Se recalcularon las ganancias PEPS cronológicas en ${updatedCount} registros de ventas`);
      }
      saveState(true);
      renderAllViews();
    }
    if (notify) {
      showToast(`Ganancias PEPS recalculadas exitosamente en ${updatedCount} ventas`, 'success');
    }
  };

  function getArticuloMembresiasHistory(articuloId) {
    const idStr = String(articuloId);
    const seenCodes = new Map();

    (state.membresias || []).forEach(m => {
      const items = (m.items && m.items.length > 0)
        ? m.items
        : (m.articuloId ? [{ articuloId: m.articuloId, cantidad: m.cantidad || 1 }] : []);
      const includesArt = items.some(it => String(it.articuloId) === idStr);
      if (includesArt) {
        const codigo = String(m.codigo || '').trim() || String(m.id);
        const key = codigo.toUpperCase();
        if (!seenCodes.has(key)) {
          seenCodes.set(key, {
            codigo,
            tipo: m.tipo || 'Selección',
            vigente: isMembresiaVigente(m)
          });
        }
      }
    });

    // También revisar ventas históricas por si alguna membresía fue eliminada luego de venderse
    (state.salidas || []).forEach(s => {
      if (s.tipoVenta === 'MEMBRESIA' && String(s.articuloId) === idStr) {
        const memb = s.membresiaId ? (state.membresias || []).find(m => String(m.id) === String(s.membresiaId)) : null;
        if (memb) {
          const codigo = String(memb.codigo || '').trim() || String(memb.id);
          const key = codigo.toUpperCase();
          if (!seenCodes.has(key)) {
            seenCodes.set(key, {
              codigo,
              tipo: memb.tipo || 'Selección',
              vigente: isMembresiaVigente(memb)
            });
          }
        } else if (s.detalle) {
          const detStr = String(s.detalle);
          const openIdx = detStr.indexOf('[');
          const closeIdx = detStr.indexOf(']', openIdx + 1);
          if (openIdx !== -1 && closeIdx > openIdx) {
            const inside = detStr.slice(openIdx + 1, closeIdx);
            const dashIdx = inside.indexOf('-');
            const codigo = (dashIdx !== -1 ? inside.slice(dashIdx + 1) : inside).trim();
            if (codigo) {
              const key = codigo.toUpperCase();
              if (!seenCodes.has(key)) {
                seenCodes.set(key, {
                  codigo,
                  tipo: detStr.toUpperCase().includes('ELITE') ? 'Élite' : 'Selección',
                  vigente: false
                });
              }
            }
          }
        }
      }
    });

    const codigos = Array.from(seenCodes.values());
    return {
      enMembresia: codigos.length > 0,
      codigos,
      codigosTexto: codigos.map(c => c.codigo).join(', '),
      exportTexto: codigos.length > 0 ? `Sí (${codigos.map(c => c.codigo).join(', ')})` : 'No'
    };
  }

  function getArticuloMetrics(articuloId) {
    const articulo = (state.articulos || []).find(a => String(a.id) === String(articuloId));
    if (!articulo) {
      return {
        stock: 0,
        ultimoPrecioCaja: 0,
        ultimoCostoAdicCaja: 0,
        ultimoCostoUnitario: 0,
        valorInventarioFifo: 0,
        ultimoPrecioVentaPublico: 0,
        ultimoPrecioVentaClub: 0
      };
    }

    const totalEntradasUnits = (state.entradas || [])
      .filter(e => String(e.articuloId) === String(articuloId))
      .reduce((sum, e) => sum + (Number(e.unidadesSumadas) || 0), 0);

    const totalSalidasUnits = (state.salidas || [])
      .filter(s => String(s.articuloId) === String(articuloId))
      .reduce((sum, s) => sum + (Number(s.cantidadBotellas) || 0), 0);

    const stock = Math.max(0, totalEntradasUnits - totalSalidasUnits);

    const sortedEntradasDesc = [...(state.entradas || [])]
      .filter(e => String(e.articuloId) === String(articuloId))
      .sort((a, b) => (Number(b.numeroCompra) || 0) - (Number(a.numeroCompra) || 0));

    const lastEntrada = sortedEntradasDesc[0];

    const ultimoPrecioCaja = lastEntrada ? Number(lastEntrada.precioCaja) || 0 : 0;
    const ultimoCostoAdicCaja = lastEntrada ? Number(lastEntrada.costoAdicionalCaja) || 0 : 0;
    const uxb = Number(articulo.uxb) || 1;
    const isBotella = lastEntrada ? lastEntrada.unidadEntrada === 'BOTELLA' : false;

    const ultimoCostoUnitario = isBotella ? (ultimoPrecioCaja + ultimoCostoAdicCaja) : ((ultimoPrecioCaja + ultimoCostoAdicCaja) / uxb);

    const entWithPub = sortedEntradasDesc.find(e => Number(e.precioVentaPublico) > 0);
    const entWithClub = sortedEntradasDesc.find(e => Number(e.precioVentaClub) > 0);
    const ultimoPrecioVentaPublico = lastEntrada && Number(lastEntrada.precioVentaPublico) > 0
      ? Number(lastEntrada.precioVentaPublico)
      : (entWithPub ? Number(entWithPub.precioVentaPublico) : 0);
    const ultimoPrecioVentaClub = lastEntrada && Number(lastEntrada.precioVentaClub) > 0
      ? Number(lastEntrada.precioVentaClub)
      : (entWithClub ? Number(entWithClub.precioVentaClub) : 0);

    const batches = getArticuloFifoBatches(articuloId);
    const valorInventarioFifo = batches.reduce((sum, b) => sum + (b.disponible * b.costoUnitarioBotella), 0);

    return {
      stock,
      ultimoPrecioCaja,
      ultimoCostoAdicCaja,
      ultimoCostoUnitario,
      valorInventarioFifo,
      ultimoPrecioVentaPublico,
      ultimoPrecioVentaClub
    };
  }

  function getMembresiaCalculations(membresia) {
    const items = membresia.items && membresia.items.length > 0
      ? membresia.items
      : (membresia.articuloId ? [{ articuloId: membresia.articuloId, cantidad: Number(membresia.cantidad) || 1 }] : []);

    const totalBotellas = items.reduce((s, i) => s + (Number(i.cantidad) || 0), 0);
    const precio = Number(membresia.precio) || 0;

    return { precio, totalBotellas, items };
  }

  function getClienteEntregasCount(clienteId) {
    return (state.salidas || [])
      .filter(s => String(s.clienteId) === String(clienteId))
      .reduce((sum, s) => sum + (Number(s.cantidadBotellas) || 0), 0);
  }

  function isMembresiaVigente(membresia, targetDateStr = null) {
    const today = targetDateStr ? new Date(targetDateStr) : new Date();
    today.setHours(0, 0, 0, 0);

    if (!membresia.fechaDesde || !membresia.fechaHasta) return true;

    const desde = new Date(membresia.fechaDesde + 'T00:00:00');
    const hasta = new Date(membresia.fechaHasta + 'T23:59:59');

    return today >= desde && today <= hasta;
  }

  // --- UI CONTROLLERS & TABS ---
  const tabButtons = document.querySelectorAll('.nav-btn');
  const viewSections = document.querySelectorAll('.view-section');
  const pageTitle = document.getElementById('page-title');
  const pageSubtitle = document.getElementById('page-subtitle');

  const TAB_TITLES = {
    dashboard: { title: 'Dashboard', subtitle: 'Resumen general del emprendimiento de vinos' },
    membresias: { title: 'Membresías', subtitle: 'Configuración de paquetes multivino por Tipo y Precio Fijo' },
    proveedores: { title: 'Proveedores', subtitle: 'Gestión de distribuidores e historial de compras' },
    clientes: { title: 'Clientes', subtitle: 'Base de clientes, membresías asignadas y entregas históricas' },
    articulos: { title: 'Maestro de Artículos', subtitle: 'Catálogo de vinos por Bodega, Etiqueta, Cepa y Proveedores' },
    entradas: { title: 'Entradas de Stock', subtitle: 'Ingreso de compras por caja (Precio + Costo Adicional) e inventario' },
    stock: { title: 'Control de Stock', subtitle: 'Monitoreo de cava en unidades y costo total valorizado' },
    salidas: { title: 'Salidas y Ventas', subtitle: 'Registro de entregas por botella o por membresía' },
    auditoria: { title: 'Monitor de Auditoría', subtitle: 'Histórico de movimientos registrado por usuario, fecha y hora' }
  };

  function closeMobileSidebar() {
    const container = document.querySelector('.app-container');
    if (container) container.classList.remove('mobile-sidebar-open');
  }

  function applyMobileTableCards(scopeEl = document) {
    if (!scopeEl) return;
    const tables = scopeEl.querySelectorAll('table.table');
    tables.forEach(table => {
      table.classList.add('mobile-cards');
      const parentCard = table.closest('.card');
      if (parentCard && parentCard.id !== 'card-salidas-pendientes' && !parentCard.closest('#view-dashboard')) {
        parentCard.classList.add('mobile-table-card-wrapper');
      }

      const headers = Array.from(table.querySelectorAll('thead th')).map(th => {
        const clone = th.cloneNode(true);
        clone.querySelectorAll('.badge, .badge-info').forEach(b => b.remove());
        return (clone.textContent || '').replace(/\s+/g, ' ').trim();
      });

      const rows = table.querySelectorAll('tbody tr');
      rows.forEach(tr => {
        const cells = tr.querySelectorAll('td');
        cells.forEach((td, idx) => {
          if (td.hasAttribute('colspan')) return;
          const label = headers[idx] || '';
          if (label) td.setAttribute('data-label', label);
          if (label.toLowerCase().includes('acci')) {
            td.classList.add('mobile-actions-cell');
          }
        });
      });
    });
  }

  function switchTab(tabId) {
    activeTabId = tabId;
    tabButtons.forEach(btn => {
      if (btn.dataset.tab === tabId) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    // Sincronizar barra de navegación inferior móvil
    const mobileNavBtns = document.querySelectorAll('#mobile-bottom-nav .mobile-nav-btn[data-tab]');
    const btnMobileMore = document.getElementById('btn-mobile-more');
    let matchedBottomTab = false;
    mobileNavBtns.forEach(btn => {
      if (btn.dataset.tab === tabId) {
        btn.classList.add('active');
        matchedBottomTab = true;
      } else {
        btn.classList.remove('active');
      }
    });
    if (btnMobileMore) {
      btnMobileMore.classList.toggle('active', !matchedBottomTab);
    }

    viewSections.forEach(sec => {
      if (sec.id === `view-${tabId}`) {
        sec.classList.add('active');
      } else {
        sec.classList.remove('active');
      }
    });

    if (TAB_TITLES[tabId]) {
      pageTitle.textContent = TAB_TITLES[tabId].title;
      pageSubtitle.textContent = TAB_TITLES[tabId].subtitle;
    }

    closeMobileSidebar();
    const contentBody = document.querySelector('.content-body');
    if (contentBody) contentBody.scrollTop = 0;

    renderView(tabId);
  }

  // --- FAST TARGETED RENDER ENGINE ---

  function renderView(tabId) {
    switch (tabId) {
      case 'dashboard': renderDashboard(); break;
      case 'membresias': renderMembresias(); break;
      case 'proveedores': renderProveedores(); break;
      case 'clientes': renderClientes(); break;
      case 'articulos': renderArticulos(); break;
      case 'entradas': renderEntradas(); break;
      case 'stock': renderStock(); break;
      case 'salidas': renderSalidas(); break;
      case 'auditoria': renderAuditoria(); break;
      default: renderDashboard(); break;
    }
    const activeViewEl = document.getElementById(`view-${tabId}`);
    if (activeViewEl) {
      applyMobileTableCards(activeViewEl);
    }
    requestAnimationFrame(() => {
      if (window.lucide && activeViewEl) {
        window.lucide.createIcons({ scope: activeViewEl });
      }
    });
  }

  function getNowDateTimeLocal() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function populateFilterSelects() {
    // 1. Proveedores en Entradas y en Artículos (Ordenados A-Z)
    const sortedProvs = [...(state.proveedores || [])].sort((a, b) =>
      (a.nombre || '').localeCompare(b.nombre || '', 'es', { sensitivity: 'base' })
    );

    const provSelect = document.getElementById('filter-entradas-proveedor');
    if (provSelect) {
      const currentVal = provSelect.value;
      const options = `<option value="">Todos los Proveedores</option>` +
        sortedProvs.map(p => `<option value="${p.id}" ${String(p.id) === String(currentVal) ? 'selected' : ''}>${p.nombre}</option>`).join('');
      provSelect.innerHTML = options;
    }

    const artProvSelect = document.getElementById('filter-articulos-proveedor');
    if (artProvSelect) {
      const currentVal = artProvSelect.value;
      const options = `<option value="">-- Todos los Proveedores --</option>` +
        sortedProvs.map(p => `<option value="${p.id}" ${String(p.id) === String(currentVal) ? 'selected' : ''}>${p.nombre}</option>`).join('');
      artProvSelect.innerHTML = options;
    }

    // 2. Provincias en Clientes (Ordenadas A-Z)
    const proviSelect = document.getElementById('filter-clientes-provincia');
    if (proviSelect) {
      const currentVal = proviSelect.value;
      const distProvs = Array.from(new Set((state.clientes || []).map(c => (c.provincia || '').trim()).filter(Boolean)))
        .sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
      const options = `<option value="">-- Todas las Provincias --</option>` +
        distProvs.map(p => `<option value="${p}" ${p.toLowerCase() === currentVal.toLowerCase() ? 'selected' : ''}>${p}</option>`).join('');
      proviSelect.innerHTML = options;
    }

    // 3. Clientes en Salidas (Ordenados A-Z por Nombre Apellido)
    const cliSelect = document.getElementById('filter-salidas-cliente');
    if (cliSelect) {
      const currentVal = cliSelect.value;
      const sortedClientes = [...(state.clientes || [])].sort((a, b) => {
        const nameA = `${a.nombre || ''} ${a.apellido || ''}`.trim();
        const nameB = `${b.nombre || ''} ${b.apellido || ''}`.trim();
        return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
      });
      const options = `<option value="">Todos los Clientes</option>` +
        sortedClientes.map(c => `<option value="${c.id}" ${String(c.id) === String(currentVal) ? 'selected' : ''}>${c.nombre} ${c.apellido}</option>`).join('');
      cliSelect.innerHTML = options;
    }

    // 4. Membresías en Salidas y Clientes (Ordenadas A-Z)
    const sortedMembs = [...(state.membresias || [])].sort((a, b) => {
      const labelA = `[${a.tipo || 'Selección'}] ${a.codigo || ''} - ${a.descripcion || ''}`;
      const labelB = `[${b.tipo || 'Selección'}] ${b.codigo || ''} - ${b.descripcion || ''}`;
      return labelA.localeCompare(labelB, 'es', { sensitivity: 'base' });
    });

    const membSelect = document.getElementById('filter-salidas-membresia');
    if (membSelect) {
      const currentVal = membSelect.value;
      const options = `<option value="">Todas las Membresías</option>` +
        sortedMembs.map(m => `<option value="${m.id}" ${String(m.id) === String(currentVal) ? 'selected' : ''}>[${m.tipo || 'Selección'}] ${m.codigo} - ${m.descripcion}</option>`).join('');
      membSelect.innerHTML = options;
    }

    const cliMembSelect = document.getElementById('filter-clientes-membresia');
    if (cliMembSelect) {
      const currentVal = cliMembSelect.value;
      let options = `<option value="">-- Todas las Membresías --</option>
        <option value="sin" ${currentVal === 'sin' ? 'selected' : ''}>Sin Membresía</option>
        <option value="elite" ${currentVal === 'elite' ? 'selected' : ''}>Membresía Élite</option>
        <option value="seleccion" ${currentVal === 'seleccion' ? 'selected' : ''}>Membresía Selección</option>`;
      cliMembSelect.innerHTML = options;
    }
  }

  function renderAllViews() {
    populateFilterSelects();
    renderView(activeTabId);
  }

  window.activeDashTab = 'operacion';

  window.switchDashTab = function (tabId) {
    window.activeDashTab = tabId;
    const btnOp = document.getElementById('btn-dash-tab-operacion');
    const btnEv = document.getElementById('btn-dash-tab-evolucion');
    const subOp = document.getElementById('dash-subtab-operacion');
    const subEv = document.getElementById('dash-subtab-evolucion');

    if (tabId === 'evolucion') {
      if (btnOp) {
        btnOp.style.borderBottom = 'none';
        btnOp.style.color = 'var(--text-muted)';
        btnOp.style.fontWeight = 'normal';
      }
      if (btnEv) {
        btnEv.style.borderBottom = '2px solid var(--gold-accent)';
        btnEv.style.color = 'var(--gold-accent)';
        btnEv.style.fontWeight = '600';
      }
      if (subOp) subOp.style.display = 'none';
      if (subEv) subEv.style.display = 'block';
      renderMonthlyEvolutionChart();
    } else {
      if (btnEv) {
        btnEv.style.borderBottom = 'none';
        btnEv.style.color = 'var(--text-muted)';
        btnEv.style.fontWeight = 'normal';
      }
      if (btnOp) {
        btnOp.style.borderBottom = '2px solid var(--gold-accent)';
        btnOp.style.color = 'var(--gold-accent)';
        btnOp.style.fontWeight = '600';
      }
      if (subEv) subEv.style.display = 'none';
      if (subOp) subOp.style.display = 'block';
    }
    if (window.lucide) window.lucide.createIcons();
  };

  function getMonthlyEvolutionData() {
    const monthsMap = new Map();
    const pad = n => String(n).padStart(2, '0');
    const now = new Date();

    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
      const monthName = d.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
      const formattedName = monthName.charAt(0).toUpperCase() + monthName.slice(1);
      monthsMap.set(key, {
        key,
        name: formattedName,
        isCurrent: i === 0,
        membElite: 0,
        membSeleccion: 0,
        ventasBotella: 0,
        gananciaNominal: 0,
        botellasTotal: 0,
        transKeys: new Set()
      });
    }

    (state.salidas || []).forEach(s => {
      if (!s.fecha) return;
      const dateStr = String(s.fecha).split('T')[0].split(' ')[0];
      const key = dateStr.substring(0, 7);

      if (!monthsMap.has(key)) {
        const parts = key.split('-');
        if (parts.length === 2) {
          const y = parseInt(parts[0], 10);
          const m = parseInt(parts[1], 10) - 1;
          if (!isNaN(y) && !isNaN(m)) {
            const d = new Date(y, m, 1);
            const monthName = d.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
            const formattedName = monthName.charAt(0).toUpperCase() + monthName.slice(1);
            monthsMap.set(key, {
              key,
              name: formattedName,
              isCurrent: key === `${now.getFullYear()}-${pad(now.getMonth() + 1)}`,
              membElite: 0,
              membSeleccion: 0,
              ventasBotella: 0,
              gananciaNominal: 0,
              botellasTotal: 0,
              transKeys: new Set()
            });
          }
        }
      }

      const mData = monthsMap.get(key);
      if (!mData) return;

      const cantBot = Number(s.cantidadBotellas) || 0;
      const pu = Number(s.precioUnitario) || 0;
      mData.botellasTotal += cantBot;

      let g = Number(s.gananciaNominal);
      if (s.gananciaNominal === undefined || s.gananciaNominal === null || isNaN(g)) {
        const fifo = calculateFifoConsumption(s.articuloId, cantBot, pu, s.id);
        g = fifo.gananciaNominal;
      }
      mData.gananciaNominal += (g || 0);

      if (s.tipoVenta === 'BOTELLA') {
        mData.ventasBotella += (pu * cantBot);
      } else if (s.tipoVenta === 'MEMBRESIA') {
        const memb = (state.membresias || []).find(m => String(m.id) === String(s.membresiaId));
        let tipo = 'Selección';
        if (memb && memb.tipo) {
          tipo = memb.tipo;
        } else if (s.detalle && s.detalle.toUpperCase().includes('ELITE')) {
          tipo = 'Élite';
        }

        const transKey = getSalidaTransKey(s);
        if (!mData.transKeys.has(transKey)) {
          mData.transKeys.add(transKey);
          let precioMemb = 0;
          if (pu > 0) {
            const siblings = (state.salidas || []).filter(item => getSalidaTransKey(item) === transKey);
            precioMemb = siblings.reduce((sum, item) => sum + (Number(item.precioUnitario) || 0) * (Number(item.cantidadBotellas) || 0), 0);
          } else {
            precioMemb = memb ? (Number(memb.precio) || 0) : 0;
          }

          const isElite = tipo.toLowerCase().includes('élite') || tipo.toLowerCase().includes('elite');
          if (isElite) {
            mData.membElite += precioMemb;
          } else {
            mData.membSeleccion += precioMemb;
          }
        }
      }
    });

    return Array.from(monthsMap.values()).sort((a, b) => a.key.localeCompare(b.key));
  }

  function renderMonthlyEvolutionChart() {
    const chartContainer = document.getElementById('dash-monthly-chart-container');
    const tbodyDetail = document.getElementById('tbody-dash-monthly-detail');

    const monthlyData = getMonthlyEvolutionData();
    if (monthlyData.length === 0) return;

    let maxVal = 0;
    monthlyData.forEach(m => {
      const total = m.membElite + m.membSeleccion + m.ventasBotella;
      if (total > maxVal) maxVal = total;
      if (m.gananciaNominal > maxVal) maxVal = m.gananciaNominal;
    });
    if (maxVal === 0) maxVal = 1;

    let chartHtml = `
      <div style="min-width:650px; height:240px; display:flex; align-items:flex-end; justify-content:space-between; gap:1.2rem; padding:1.5rem 1rem 0.5rem 1rem; border-bottom:1px solid var(--border-color);">
    `;

    monthlyData.forEach(m => {
      const totalMemb = m.membElite + m.membSeleccion;
      const hMemb = Math.max(8, Math.round((totalMemb / maxVal) * 160));
      const hBot = Math.max(8, Math.round((m.ventasBotella / maxVal) * 160));
      const hGan = Math.max(8, Math.round((m.gananciaNominal / maxVal) * 160));
      const totalFact = totalMemb + m.ventasBotella;

      chartHtml += `
        <div style="flex:1; display:flex; flex-direction:column; align-items:center; gap:0.5rem; ${m.isCurrent ? 'background:rgba(212,175,55,0.06); padding:0.4rem; border-radius:var(--radius-md) var(--radius-md) 0 0; border-top:2px solid var(--gold-accent);' : ''}">
          <div style="width:100%; height:170px; display:flex; align-items:flex-end; justify-content:center; gap:0.35rem;" title="${m.name}: Facturado ${formatCurrency(totalFact)} | Ganancia PEPS ${formatCurrency(m.gananciaNominal)} | ${m.botellasTotal} bot.">
            <div style="height:${hMemb}px; width:16px; background:var(--gold-accent); border-radius:3px 3px 0 0;" title="Membresías: ${formatCurrency(totalMemb)}"></div>
            <div style="height:${hBot}px; width:16px; background:#38bdf8; border-radius:3px 3px 0 0;" title="Ventas Botella: ${formatCurrency(m.ventasBotella)}"></div>
            <div style="height:${hGan}px; width:16px; background:var(--emerald); border-radius:3px 3px 0 0;" title="Ganancia PEPS: ${formatCurrency(m.gananciaNominal)}"></div>
          </div>
          <span style="font-size:0.75rem; font-weight:${m.isCurrent ? '700' : '500'}; color:${m.isCurrent ? 'var(--gold-accent)' : 'var(--text-muted)'}">${m.name}</span>
        </div>
      `;
    });

    chartHtml += `</div>`;
    if (chartContainer) chartContainer.innerHTML = chartHtml;

    if (tbodyDetail) {
      let tableHtml = '';
      [...monthlyData].reverse().forEach(m => {
        const totalFact = m.membElite + m.membSeleccion + m.ventasBotella;
        tableHtml += `
          <tr style="${m.isCurrent ? 'background:rgba(212,175,55,0.08); font-weight:600;' : ''}">
            <td style="color:${m.isCurrent ? 'var(--gold-accent)' : 'inherit'}"><strong>${m.name}</strong> ${m.isCurrent ? '<span class="badge badge-warning" style="font-size:0.7rem; margin-left:0.3rem">Actual</span>' : ''}</td>
            <td>${formatCurrency(m.membElite)}</td>
            <td>${formatCurrency(m.membSeleccion)}</td>
            <td>${formatCurrency(m.ventasBotella)}</td>
            <td><strong style="color:var(--gold-accent)">${formatCurrency(totalFact)}</strong></td>
            <td><strong style="color:var(--emerald)">${formatCurrency(m.gananciaNominal)}</strong></td>
            <td><span class="badge badge-info">${m.botellasTotal} bot.</span></td>
          </tr>
        `;
      });
      tbodyDetail.innerHTML = tableHtml;
      applyMobileTableCards(document.getElementById('dash-subtab-evolucion'));
    }
  }

  // 1. DASHBOARD REDESIGNED FOR BORRA
  function renderDashboard() {
    let totalStockVal = 0;
    let totalBotellasStock = 0;
    (state.articulos || []).forEach(art => {
      const m = getArticuloMetrics(art.id);
      totalStockVal += (m.valorInventarioFifo !== undefined ? m.valorInventarioFifo : (m.stock * m.ultimoCostoUnitario));
      totalBotellasStock += m.stock;
    });

    const elStockVal = document.getElementById('dash-val-stock');
    if (elStockVal) elStockVal.textContent = formatCurrency(totalStockVal);
    const elStockSub = document.getElementById('dash-sub-stock');
    if (elStockSub) elStockSub.textContent = `${totalBotellasStock} botellas en cava`;

    // Sales Breakdown Metrics
    let cantMembElite = 0;
    let subtotalMembElite = 0;
    let botellasMembElite = 0;

    let cantMembSeleccion = 0;
    let subtotalMembSeleccion = 0;
    let botellasMembSeleccion = 0;

    let cantVentasBotella = 0;
    let subtotalVentasBotella = 0;
    let botellasVentasBotella = 0;

    const processedMembresiaSales = new Map();

    (state.salidas || []).forEach(s => {
      const cantBot = Number(s.cantidadBotellas) || 0;
      const pu = Number(s.precioUnitario) || 0;

      if (s.tipoVenta === 'BOTELLA') {
        cantVentasBotella++;
        botellasVentasBotella += cantBot;
        subtotalVentasBotella += (pu * cantBot);
      } else if (s.tipoVenta === 'MEMBRESIA') {
        const memb = (state.membresias || []).find(m => String(m.id) === String(s.membresiaId));
        let tipo = 'Selección';
        if (memb && memb.tipo) {
          tipo = memb.tipo;
        } else if (s.detalle && s.detalle.toUpperCase().includes('ELITE')) {
          tipo = 'Élite';
        }

        const transKey = getSalidaTransKey(s);

        if (!processedMembresiaSales.has(transKey)) {
          let precioMemb = 0;
          if (pu > 0) {
            const siblings = (state.salidas || []).filter(item => getSalidaTransKey(item) === transKey);
            precioMemb = siblings.reduce((sum, item) => sum + (Number(item.precioUnitario) || 0) * (Number(item.cantidadBotellas) || 0), 0);
            const totalBot = siblings.reduce((sum, item) => sum + (Number(item.cantidadBotellas) || 0), 0);
            processedMembresiaSales.set(transKey, { tipo, precio: precioMemb, botellas: totalBot });
          } else {
            precioMemb = memb ? (Number(memb.precio) || 0) : 0;
            const calc = memb ? getMembresiaCalculations(memb) : { totalBotellas: cantBot };
            processedMembresiaSales.set(transKey, { tipo, precio: precioMemb, botellas: calc.totalBotellas || cantBot });
          }
        }
      }
    });

    processedMembresiaSales.forEach((sale) => {
      const isElite = sale.tipo && (sale.tipo.toLowerCase().includes('élite') || sale.tipo.toLowerCase().includes('elite'));
      if (isElite) {
        cantMembElite++;
        subtotalMembElite += sale.precio;
        botellasMembElite += sale.botellas;
      } else {
        cantMembSeleccion++;
        subtotalMembSeleccion += sale.precio;
        botellasMembSeleccion += sale.botellas;
      }
    });

    const totalBotellasVendidas = botellasMembElite + botellasMembSeleccion + botellasVentasBotella;
    const totalDineroVendido = subtotalMembElite + subtotalMembSeleccion + subtotalVentasBotella;
    const totalTransaccionesVentas = cantMembElite + cantMembSeleccion + cantVentasBotella;

    const pctElite = totalDineroVendido > 0 ? ((subtotalMembElite / totalDineroVendido) * 100).toFixed(1) : '0.0';
    const pctSeleccion = totalDineroVendido > 0 ? ((subtotalMembSeleccion / totalDineroVendido) * 100).toFixed(1) : '0.0';
    const pctBotella = totalDineroVendido > 0 ? ((subtotalVentasBotella / totalDineroVendido) * 100).toFixed(1) : '0.0';

    // Update Stat Cards & Badges (% Share)
    const elPctElite = document.getElementById('dash-pct-elite');
    if (elPctElite) elPctElite.textContent = `${pctElite}%`;
    const elEliteCount = document.getElementById('dash-elite-count');
    if (elEliteCount) elEliteCount.textContent = cantMembElite;
    const elEliteSubtotal = document.getElementById('dash-elite-subtotal');
    if (elEliteSubtotal) elEliteSubtotal.textContent = formatCurrency(subtotalMembElite);

    const elPctSeleccion = document.getElementById('dash-pct-seleccion');
    if (elPctSeleccion) elPctSeleccion.textContent = `${pctSeleccion}%`;
    const elSeleccionCount = document.getElementById('dash-seleccion-count');
    if (elSeleccionCount) elSeleccionCount.textContent = cantMembSeleccion;
    const elSeleccionSubtotal = document.getElementById('dash-seleccion-subtotal');
    if (elSeleccionSubtotal) elSeleccionSubtotal.textContent = formatCurrency(subtotalMembSeleccion);

    const elPctBotella = document.getElementById('dash-pct-botella');
    if (elPctBotella) elPctBotella.textContent = `${pctBotella}%`;
    const elBotellaCount = document.getElementById('dash-botella-count');
    if (elBotellaCount) elBotellaCount.textContent = `${botellasVentasBotella} bot.`;
    const elBotellaSubtotal = document.getElementById('dash-botella-subtotal');
    if (elBotellaSubtotal) elBotellaSubtotal.textContent = formatCurrency(subtotalVentasBotella);

    const elTotalDinero = document.getElementById('dash-total-dinero');
    if (elTotalDinero) elTotalDinero.textContent = formatCurrency(totalDineroVendido);
    const elTotalBotellas = document.getElementById('dash-total-botellas');
    if (elTotalBotellas) elTotalBotellas.textContent = `${totalBotellasVendidas} botellas vendidas en total`;

    // Ganancia Nominal Neta (PEPS)
    let totalGananciaNominal = 0;
    let salesSinCosto = 0;
    (state.salidas || []).forEach(s => {
      let g = Number(s.gananciaNominal);
      if (s.gananciaNominal === undefined || s.gananciaNominal === null || isNaN(g)) {
        const pu = Number(s.precioUnitario) || 0;
        const cant = Number(s.cantidadBotellas) || 0;
        const fifo = calculateFifoConsumption(s.articuloId, cant, pu, s.id);
        g = fifo.gananciaNominal;
        s.costoTotalFifo = fifo.costoTotalFifo;
        s.gananciaNominal = fifo.gananciaNominal;
        s.lotesDetalle = fifo.lotesDetalle;
      }
      totalGananciaNominal += g;

      const totalVentaVal = (Number(s.precioUnitario) || 0) * (Number(s.cantidadBotellas) || 0);
      if ((s.costoTotalFifo === 0 || s.costoTotalFifo === null) && totalVentaVal > 0) {
        salesSinCosto++;
      }
    });

    const pctGanancia = totalDineroVendido > 0 ? ((totalGananciaNominal / totalDineroVendido) * 100).toFixed(1) : '0.0';
    const elGananciaTotal = document.getElementById('dash-ganancia-total');
    if (elGananciaTotal) elGananciaTotal.textContent = formatCurrency(totalGananciaNominal);
    const elPctGanancia = document.getElementById('dash-pct-ganancia');
    if (elPctGanancia) elPctGanancia.textContent = `${pctGanancia}%`;
    const elGananciaSubtext = document.getElementById('dash-ganancia-subtext');
    if (elGananciaSubtext) {
      if (salesSinCosto > 0) {
        elGananciaSubtext.innerHTML = `<span style="color:var(--gold-accent); font-weight:600;">⚠️ ${salesSinCosto} venta${salesSinCosto > 1 ? 's' : ''} sin costo en Entradas</span>`;
      } else {
        elGananciaSubtext.textContent = `Margen nominal sobre ventas`;
      }
    }

    // Render Top 10 Clientes Table (Ranking por Facturación)
    const tableTopClientsBody = document.getElementById('tbody-dash-top-clients') || document.getElementById('tbody-dash-client-memberships');
    if (tableTopClientsBody) {
      const clientSalesMap = new Map();

      (state.clientes || []).forEach(c => {
        const memb = (state.membresias || []).find(m => String(m.id) === String(c.membresiaId));
        let membTipoDisplay = 'Sin Membresía';
        if (memb && memb.tipo) {
          membTipoDisplay = memb.tipo;
        } else if (c.membresiaId) {
          membTipoDisplay = 'Selección';
        }

        clientSalesMap.set(String(c.id), {
          clienteId: String(c.id),
          nombreCompleto: `${c.nombre} ${c.apellido}`.trim(),
          membTipo: membTipoDisplay,
          botellasCount: 0,
          totalDinero: 0,
          transKeys: new Set()
        });
      });

      (state.salidas || []).forEach(s => {
        const cId = String(s.clienteId);
        let cData = clientSalesMap.get(cId);
        if (!cData) {
          const cli = (state.clientes || []).find(c => String(c.id) === cId);
          const memb = cli ? (state.membresias || []).find(m => String(m.id) === String(cli.membresiaId)) : null;
          cData = {
            clienteId: cId,
            nombreCompleto: cli ? `${cli.nombre} ${cli.apellido}`.trim() : 'Cliente Desconocido',
            membTipo: memb ? (memb.tipo || 'Selección') : 'Sin Membresía',
            botellasCount: 0,
            totalDinero: 0,
            transKeys: new Set()
          };
          clientSalesMap.set(cId, cData);
        }

        const cantBot = Number(s.cantidadBotellas) || 0;
        const pu = Number(s.precioUnitario) || 0;
        cData.botellasCount += cantBot;

        if (s.tipoVenta === 'BOTELLA') {
          cData.totalDinero += (pu * cantBot);
        } else if (s.tipoVenta === 'MEMBRESIA') {
          const transKey = getSalidaTransKey(s);
          if (!cData.transKeys.has(transKey)) {
            cData.transKeys.add(transKey);
            if (pu > 0) {
              const siblings = (state.salidas || []).filter(item => getSalidaTransKey(item) === transKey);
              const deliveryTotal = siblings.reduce((sum, item) => sum + (Number(item.precioUnitario) || 0) * (Number(item.cantidadBotellas) || 0), 0);
              cData.totalDinero += deliveryTotal;
            } else {
              const memb = (state.membresias || []).find(m => String(m.id) === String(s.membresiaId));
              cData.totalDinero += memb ? (Number(memb.precio) || 0) : 0;
            }
          }
        }
      });

      const activeClientsList = Array.from(clientSalesMap.values())
        .filter(c => c.totalDinero > 0 || c.botellasCount > 0)
        .sort((a, b) => {
          if (b.totalDinero !== a.totalDinero) return b.totalDinero - a.totalDinero;
          return b.botellasCount - a.botellasCount;
        })
        .slice(0, 10);

      if (activeClientsList.length === 0) {
        tableTopClientsBody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">No se han registrado compras de clientes aún</td></tr>`;
      } else {
        let html = '';
        activeClientsList.forEach((c, index) => {
          const rank = index + 1;
          let rankBadge = `<span class="badge badge-info" style="font-weight:700;">#${rank}</span>`;
          if (rank === 1) rankBadge = `<span class="badge badge-warning" style="font-weight:700; background:gold; color:#000;">🏆 #1</span>`;
          else if (rank === 2) rankBadge = `<span class="badge badge-secondary" style="font-weight:700; background:#c0c0c0; color:#000;">🥈 #2</span>`;
          else if (rank === 3) rankBadge = `<span class="badge badge-secondary" style="font-weight:700; background:#cd7f32; color:#fff;">🥉 #3</span>`;

          const isElite = c.membTipo.toLowerCase().includes('élite') || c.membTipo.toLowerCase().includes('elite');
          const isSeleccion = c.membTipo.toLowerCase().includes('selección') || c.membTipo.toLowerCase().includes('seleccion');
          
          let membBadge = `<span class="badge badge-secondary">Sin Membresía</span>`;
          if (isElite) membBadge = `<span class="badge badge-warning">👑 Élite</span>`;
          else if (isSeleccion) membBadge = `<span class="badge badge-info">🍷 Selección</span>`;
          else if (c.membTipo !== 'Sin Membresía') membBadge = `<span class="badge badge-info">🍷 ${c.membTipo}</span>`;

          html += `
            <tr>
              <td>${rankBadge}</td>
              <td><strong>${c.nombreCompleto}</strong></td>
              <td>${membBadge}</td>
              <td><strong>${c.botellasCount}</strong> bot.</td>
              <td><strong class="text-gold" style="font-size:1.05rem;">${formatCurrency(c.totalDinero)}</strong></td>
            </tr>
          `;
        });
        tableTopClientsBody.innerHTML = html;
      }
    }

    // Render Stock Alerts (<= 3 unidades, omitiendo noReponer === true)
    const alertsTbody = document.getElementById('tbody-dash-alerts');
    if (alertsTbody) {
      alertsTbody.innerHTML = '';
      const lowStockArts = (state.articulos || [])
        .filter(a => !a.noReponer)
        .map(a => ({
          ...a,
          stock: getArticuloMetrics(a.id).stock
        }))
        .filter(a => a.stock <= 3)
        .sort((a, b) => {
          if (a.stock !== b.stock) return a.stock - b.stock;
          const nameA = `${a.bodega} ${a.etiqueta}`.toLowerCase();
          const nameB = `${b.bodega} ${b.etiqueta}`.toLowerCase();
          return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
        });

      if (lowStockArts.length === 0) {
        alertsTbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">No hay productos con stock crítico (&le; 3 unidades)</td></tr>`;
      } else {
        let html = '';
        lowStockArts.forEach(a => {
          const badgeClass = a.stock === 0 ? 'badge-danger' : 'badge-warning';
          const estadoText = a.stock === 0 ? 'Sin Stock' : 'Stock Bajo';
          html += `
            <tr>
              <td><strong>${a.bodega}</strong> ${a.etiqueta}</td>
              <td>${a.cepa}</td>
              <td><strong class="text-gold">${a.stock}</strong> bot.</td>
              <td><span class="badge ${badgeClass}">${estadoText}</span></td>
              <td>
                <button class="btn btn-ghost btn-sm btn-icon" onclick="window.editArticulo('${a.id}')" title="Editar artículo"><i data-lucide="edit-2"></i></button>
                <button class="btn btn-ghost btn-sm text-muted" onclick="window.toggleNoReponer('${a.id}')" title="Marcar como No Reponer (Descontinuado)" style="font-size:0.75rem; padding:0.2rem 0.4rem;"><i data-lucide="bell-off"></i> No Reponer</button>
              </td>
            </tr>
          `;
        });
        alertsTbody.innerHTML = html;
      }
    }

    // Render Cumpleaños del Mes Widget
    const birthdaysTbody = document.getElementById('tbody-dash-birthdays');
    const elMesNombre = document.getElementById('dash-cumple-mes-nombre');
    const elCountBadge = document.getElementById('dash-cumple-count-badge');

    if (birthdaysTbody) {
      const monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
      const today = new Date();
      const currentMonth = today.getMonth();
      const currentDay = today.getDate();
      const currentYear = today.getFullYear();

      if (elMesNombre) elMesNombre.textContent = monthNames[currentMonth];

      const birthdayList = [];

      (state.clientes || []).forEach(c => {
        if (!c.fechaNacimiento) return;
        const bDate = parseBirthDate(c.fechaNacimiento);
        if (bDate && bDate.month === currentMonth) {
          birthdayList.push({
            cliente: c,
            bDate: bDate
          });
        }
      });

      birthdayList.sort((a, b) => a.bDate.day - b.bDate.day);

      if (elCountBadge) {
        elCountBadge.textContent = `${birthdayList.length} cumpleañero${birthdayList.length !== 1 ? 's' : ''} en ${monthNames[currentMonth]}`;
      }

      if (birthdayList.length === 0) {
        birthdaysTbody.innerHTML = `<tr><td colspan="4" class="text-center text-muted" style="padding:1.2rem;">🎈 No hay cumpleaños registrados para el mes de ${monthNames[currentMonth]}</td></tr>`;
      } else {
        let html = '';
        birthdayList.forEach(item => {
          const c = item.cliente;
          const b = item.bDate;
          const isToday = b.day === currentDay;

          let age = null;
          if (b.year) {
            age = currentYear - b.year;
          }

          let estadoBadge = '';
          if (isToday) {
            estadoBadge = `<span class="badge badge-warning" style="font-weight:bold; background:gold; color:#000; font-size:0.8rem;">🎉 ¡HOY! ${age ? '(' + age + 'a)' : ''}</span>`;
          } else if (b.day > currentDay) {
            const daysLeft = b.day - currentDay;
            estadoBadge = `<span class="badge badge-info">Faltan ${daysLeft}d ${age ? '(' + age + 'a)' : ''}</span>`;
          } else {
            estadoBadge = `<span class="text-muted" style="font-size:0.8rem;">Cumplió ${age ? '(' + age + 'a)' : ''}</span>`;
          }

          const contactoDisp = c.contacto || c.telefono || '-';

          html += `
            <tr style="${isToday ? 'background: rgba(255, 215, 0, 0.08);' : ''}">
              <td><strong>${c.nombre} ${c.apellido}</strong></td>
              <td><small>${contactoDisp}</small></td>
              <td><strong class="text-gold">${b.day} de ${monthNames[currentMonth]}</strong></td>
              <td>${estadoBadge}</td>
            </tr>
          `;
        });
        birthdaysTbody.innerHTML = html;
      }
    }

    if (window.activeDashTab === 'evolucion') {
      renderMonthlyEvolutionChart();
    }
  }

  function parseBirthDate(dateStr) {
    if (!dateStr) return null;
    const str = dateStr.trim();
    if (!str) return null;

    if (str.includes('-')) {
      const parts = str.split('-');
      if (parts.length === 3) {
        const y = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10) - 1;
        const d = parseInt(parts[2], 10);
        if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
          return { year: y, month: m, day: d };
        }
      }
    }

    if (str.includes('/')) {
      const parts = str.split('/');
      if (parts.length >= 2) {
        const d = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10) - 1;
        const y = parts[2] ? parseInt(parts[2], 10) : null;
        if (!isNaN(d) && !isNaN(m)) {
          return { year: y, month: m, day: d };
        }
      }
    }
    return null;
  }

  function formatBirthDateDisplay(dateStr) {
    if (!dateStr) return '-';
    const parsed = parseBirthDate(dateStr);
    if (!parsed) return dateStr;
    const dStr = String(parsed.day).padStart(2, '0');
    const mStr = String(parsed.month + 1).padStart(2, '0');
    if (parsed.year) {
      return `${dStr}/${mStr}/${parsed.year}`;
    }
    return `${dStr}/${mStr}`;
  }

  // 2. MEMBRESÍAS (PRECIO FIJO)
  function renderMembresias() {
    const tbody = document.getElementById('tbody-membresias');
    const searchVal = (document.getElementById('search-membresias').value || '').toLowerCase();
    const tipoFilter = document.getElementById('filter-membresias-tipo') ? document.getElementById('filter-membresias-tipo').value : '';
    const estadoFilter = document.getElementById('filter-membresias-estado') ? document.getElementById('filter-membresias-estado').value : 'vigente';

    const list = (state.membresias || []).filter(m => {
      const matchSearch = (m.tipo && m.tipo.toLowerCase().includes(searchVal)) ||
        m.codigo.toLowerCase().includes(searchVal) ||
        m.descripcion.toLowerCase().includes(searchVal);
      const matchTipo = !tipoFilter || (m.tipo && m.tipo.toLowerCase().includes(tipoFilter.toLowerCase()));
      
      const isVigente = isMembresiaVigente(m);
      let matchEstado = true;
      if (estadoFilter === 'vigente') {
        matchEstado = isVigente;
      } else if (estadoFilter === 'vencida') {
        matchEstado = !isVigente;
      } else if (estadoFilter === 'todas') {
        matchEstado = true;
      }

      return matchSearch && matchTipo && matchEstado;
    });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted">No hay membresías registradas que coincidan con los filtros</td></tr>`;
      return;
    }

    let html = '';
    list.forEach(m => {
      const calc = getMembresiaCalculations(m);
      const isVigente = isMembresiaVigente(m);

      const itemsDisplay = calc.items.map(item => {
        const art = state.articulos.find(a => String(a.id) === String(item.articuloId));
        const artName = art ? `${art.bodega} - ${art.etiqueta}` : 'Vino N/A';
        return `<span class="badge badge-info" style="margin:2px 2px 2px 0; display:inline-block">${item.cantidad}x ${artName}</span>`;
      }).join(' ');

      const tipoBadgeClass = m.tipo === 'Élite' ? 'badge-warning' : 'badge-info';

      html += `
        <tr>
          <td><span class="badge ${tipoBadgeClass}">${m.tipo || 'Selección'}</span></td>
          <td><span class="badge badge-secondary">${m.codigo}</span></td>
          <td><strong>${m.descripcion}</strong></td>
          <td>${itemsDisplay}</td>
          <td><strong>${calc.totalBotellas}</strong> bot.</td>
          <td>
            <small class="text-muted">${m.fechaDesde} a ${m.fechaHasta}</small>
            <br>
            <span class="badge ${isVigente ? 'badge-success' : 'badge-danger'}">${isVigente ? 'Vigente' : 'Vencida'}</span>
          </td>
          <td><strong class="text-gold" style="font-size:1.05rem">${formatCurrency(m.precio || 0)}</strong></td>
          <td>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.editMembresia('${m.id}')" title="Editar"><i data-lucide="edit-2"></i></button>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.deleteMembresia('${m.id}')" title="Eliminar"><i data-lucide="trash-2"></i></button>
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = html;
  }

  // 3. PROVEEDORES
  function renderProveedores() {
    const tbody = document.getElementById('tbody-proveedores');
    const searchVal = (document.getElementById('search-proveedores').value || '').toLowerCase();

    const list = (state.proveedores || []).filter(p =>
      p.nombre.toLowerCase().includes(searchVal) ||
      (p.email && p.email.toLowerCase().includes(searchVal))
    );

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">No hay proveedores registrados</td></tr>`;
      return;
    }

    let html = '';
    list.forEach(p => {
      const comprasCount = getProveedorComprasCount(p.id);
      html += `
        <tr>
          <td><strong>${p.nombre}</strong></td>
          <td>${p.telefono || '-'}</td>
          <td>${p.email || '-'}</td>
          <td>
            <span class="badge badge-info" style="font-size:0.9rem">${comprasCount} compras</span>
          </td>
          <td>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.editProveedor('${p.id}')" title="Editar"><i data-lucide="edit-2"></i></button>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.deleteProveedor('${p.id}')" title="Eliminar"><i data-lucide="trash-2"></i></button>
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = html;
  }

  // 4. CLIENTES
  function renderClientes() {
    const tbody = document.getElementById('tbody-clientes');
    const searchVal = (document.getElementById('search-clientes').value || '').toLowerCase();
    const provinciaFilter = document.getElementById('filter-clientes-provincia') ? document.getElementById('filter-clientes-provincia').value : '';
    const membresiaFilter = document.getElementById('filter-clientes-membresia') ? document.getElementById('filter-clientes-membresia').value : '';

    const list = (state.clientes || []).filter(c => {
      const matchSearch = `${c.nombre} ${c.apellido}`.toLowerCase().includes(searchVal) ||
        (c.telefono && c.telefono.includes(searchVal)) ||
        (c.contacto && c.contacto.toLowerCase().includes(searchVal)) ||
        (c.fechaNacimiento && c.fechaNacimiento.includes(searchVal)) ||
        (c.localidad && c.localidad.toLowerCase().includes(searchVal)) ||
        (c.provincia && c.provincia.toLowerCase().includes(searchVal));

      const matchProvincia = !provinciaFilter || (c.provincia && c.provincia.toLowerCase() === provinciaFilter.toLowerCase());

      const tipo = getClienteMembresiaTipo(c);
      let matchMembresia = true;
      if (membresiaFilter === 'sin') {
        matchMembresia = !tipo;
      } else if (membresiaFilter === 'elite') {
        matchMembresia = (tipo === 'Élite');
      } else if (membresiaFilter === 'seleccion') {
        matchMembresia = (tipo === 'Selección');
      } else if (membresiaFilter) {
        matchMembresia = tipo.toLowerCase() === membresiaFilter.toLowerCase();
      }

      return matchSearch && matchProvincia && matchMembresia;
    }).sort((a, b) => {
      const nameA = `${a.nombre || ''} ${a.apellido || ''}`.trim();
      const nameB = `${b.nombre || ''} ${b.apellido || ''}`.trim();
      return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
    });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="text-center text-muted">No hay clientes registrados que coincidan con los filtros</td></tr>`;
      return;
    }

    let html = '';
    list.forEach(c => {
      const tipo = getClienteMembresiaTipo(c);
      let membName = '<span class="text-muted">Sin membresía</span>';
      if (tipo === 'Élite') {
        membName = `<span class="badge badge-warning">👑 Membresía Élite</span>`;
      } else if (tipo === 'Selección') {
        membName = `<span class="badge badge-info">🍷 Membresía Selección</span>`;
      } else if (tipo) {
        membName = `<span class="badge badge-secondary">Membresía ${tipo}</span>`;
      }
      const entregasCount = getClienteEntregasCount(c.id);
      const bDayStr = c.fechaNacimiento ? formatBirthDateDisplay(c.fechaNacimiento) : '-';

      html += `
        <tr>
          <td><strong>${c.nombre} ${c.apellido}</strong></td>
          <td>${c.telefono || '-'}</td>
          <td>${c.contacto || '-'}</td>
          <td><small>${bDayStr}</small></td>
          <td>${c.localidad || '-'}, ${c.provincia || '-'}</td>
          <td>${c.direccion || '-'}</td>
          <td>${membName}</td>
          <td><span class="badge badge-info" style="font-size:0.9rem">${entregasCount} botellas</span></td>
          <td>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.editCliente('${c.id}')" title="Editar"><i data-lucide="edit-2"></i></button>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.deleteCliente('${c.id}')" title="Eliminar"><i data-lucide="trash-2"></i></button>
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = html;
  }

  // 5. ARTÍCULOS
  function renderArticulos() {
    const tbody = document.getElementById('tbody-articulos');
    const searchVal = (document.getElementById('search-articulos').value || '').toLowerCase();
    const provFilter = document.getElementById('filter-articulos-proveedor') ? document.getElementById('filter-articulos-proveedor').value : '';
    const minCosto = document.getElementById('filter-articulos-costo-min') && document.getElementById('filter-articulos-costo-min').value !== '' ? parseFloat(document.getElementById('filter-articulos-costo-min').value) : null;
    const maxCosto = document.getElementById('filter-articulos-costo-max') && document.getElementById('filter-articulos-costo-max').value !== '' ? parseFloat(document.getElementById('filter-articulos-costo-max').value) : null;

    const list = getSortedArticulos().filter(a => {
      const matchSearch = a.bodega.toLowerCase().includes(searchVal) ||
        a.etiqueta.toLowerCase().includes(searchVal) ||
        a.cepa.toLowerCase().includes(searchVal);

      const matchProv = !provFilter || (a.proveedoresIds && a.proveedoresIds.some(pid => String(pid) === String(provFilter)));

      const metrics = getArticuloMetrics(a.id);
      const costo = metrics.ultimoCostoUnitario || 0;
      const matchMin = minCosto === null || isNaN(minCosto) || costo >= minCosto;
      const matchMax = maxCosto === null || isNaN(maxCosto) || costo <= maxCosto;

      return matchSearch && matchProv && matchMin && matchMax;
    });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted">No hay artículos registrados que coincidan con los filtros</td></tr>`;
      return;
    }

    let html = '';
    list.forEach(a => {
      const metrics = getArticuloMetrics(a.id);
      
      const provs = (a.proveedoresIds || []).map(pid => {
        const p = state.proveedores.find(pr => String(pr.id) === String(pid));
        return p ? p.nombre : null;
      }).filter(Boolean);

      const provsDisplay = provs.length > 0 
        ? provs.map(name => `<span class="badge badge-info">${name}</span>`).join(' ')
        : '<span class="text-muted">Ninguno asignado</span>';

      const noReponerBadge = a.noReponer ? ' <span class="badge badge-danger" title="Artículo descontinuado (omitido en Alertas de Stock Bajo)" style="font-size:0.7rem; padding:0.1rem 0.35rem; margin-left:0.3rem;">🚫 No Reponer</span>' : '';

      html += `
        <tr>
          <td><strong>${a.bodega}</strong></td>
          <td>${a.etiqueta}${noReponerBadge}</td>
          <td>${a.cepa}</td>
          <td>${a.uxb} un.</td>
          <td>${provsDisplay}</td>
          <td><strong class="text-gold">${formatCurrency(metrics.ultimoCostoUnitario)}</strong></td>
          <td><strong>${metrics.stock}</strong> bot.</td>
          <td>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.editArticulo('${a.id}')" title="Editar"><i data-lucide="edit-2"></i></button>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.deleteArticulo('${a.id}')" title="Eliminar"><i data-lucide="trash-2"></i></button>
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = html;
  }

  // 6. ENTRADAS
  function renderEntradas() {
    const tbody = document.getElementById('tbody-entradas');
    if (!tbody) return;

    const searchVal = (document.getElementById('search-entradas').value || '').toLowerCase();
    const provFilter = document.getElementById('filter-entradas-proveedor') ? document.getElementById('filter-entradas-proveedor').value : '';
    const desdeFilter = document.getElementById('filter-entradas-desde') ? document.getElementById('filter-entradas-desde').value : '';
    const hastaFilter = document.getElementById('filter-entradas-hasta') ? document.getElementById('filter-entradas-hasta').value : '';
    const sortBy = document.getElementById('sort-entradas-by') ? document.getElementById('sort-entradas-by').value : 'num_desc';

    const list = (state.entradas || []).filter(e => {
      const art = state.articulos.find(a => String(a.id) === String(e.articuloId));
      const prov = state.proveedores.find(p => String(p.id) === String(e.proveedorId));
      const artName = art ? `${art.bodega} ${art.etiqueta}`.toLowerCase() : '';
      const provName = prov ? prov.nombre.toLowerCase() : '';
      const numStr = String(e.numeroCompra);

      const matchSearch = !searchVal || numStr.includes(searchVal) || artName.includes(searchVal) || provName.includes(searchVal);
      const matchProv = !provFilter || String(e.proveedorId) === String(provFilter);

      const eDateStr = (e.fecha || '').substring(0, 10);
      const matchDesde = !desdeFilter || (eDateStr && eDateStr >= desdeFilter);
      const matchHasta = !hastaFilter || (eDateStr && eDateStr <= hastaFilter);

      return matchSearch && matchProv && matchDesde && matchHasta;
    });

    list.sort((a, b) => {
      if (sortBy === 'num_desc') return Number(b.numeroCompra) - Number(a.numeroCompra);
      if (sortBy === 'num_asc') return Number(a.numeroCompra) - Number(b.numeroCompra);
      if (sortBy === 'fecha_desc') return new Date(b.fecha || 0) - new Date(a.fecha || 0);
      if (sortBy === 'fecha_asc') return new Date(a.fecha || 0) - new Date(b.fecha || 0);
      if (sortBy === 'monto_desc' || sortBy === 'monto_asc') {
        const totA = Number(a.cantidadCajas) * ((Number(a.precioCaja) || 0) + (Number(a.costoAdicionalCaja) || 0));
        const totB = Number(b.cantidadCajas) * ((Number(b.precioCaja) || 0) + (Number(b.costoAdicionalCaja) || 0));
        return sortBy === 'monto_desc' ? totB - totA : totA - totB;
      }
      return Number(b.numeroCompra) - Number(a.numeroCompra);
    });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="14" class="text-center text-muted">No hay compras (entradas) registradas que coincidan con los filtros</td></tr>`;
      return;
    }

    let html = '';
    list.forEach(e => {
      const art = state.articulos.find(a => String(a.id) === String(e.articuloId));
      const prov = state.proveedores.find(p => String(p.id) === String(e.proveedorId));
      
      const isBotella = e.unidadEntrada === 'BOTELLA';
      const precioCaja = Number(e.precioCaja) || 0;
      const costoAdicCaja = Number(e.costoAdicionalCaja) || 0;
      const uxb = art ? (Number(art.uxb) || 1) : 1;

      const costoUnitarioBotella = isBotella ? (precioCaja + costoAdicCaja) : ((precioCaja + costoAdicCaja) / uxb);
      const totalCompra = isBotella ? (Number(e.unidadesSumadas) * (precioCaja + costoAdicCaja)) : (Number(e.cantidadCajas) * (precioCaja + costoAdicCaja));

      const precioPublico = Number(e.precioVentaPublico) || 0;
      const precioClub = Number(e.precioVentaClub) || 0;

      const cajasDisplay = isBotella ? `<span class="badge badge-warning" title="Entrada realizada por botellas sueltas">${e.unidadesSumadas} bot. sueltas</span>` : `${e.cantidadCajas} cj.`;
      const precioCajaDisplay = isBotella ? `${formatCurrency(precioCaja)} <small class="text-muted">/bot.</small>` : `${formatCurrency(precioCaja)} <small class="text-muted">/cj.</small>`;
      const costoAdicDisplay = isBotella ? `+${formatCurrency(costoAdicCaja)} <small class="text-muted">/bot.</small>` : `+${formatCurrency(costoAdicCaja)} <small class="text-muted">/cj.</small>`;

      html += `
        <tr>
          <td><span class="badge badge-info">#${e.numeroCompra}</span></td>
          <td><strong>${art ? art.bodega + ' - ' + art.etiqueta : 'N/A'}</strong></td>
          <td>${e.cepa || (art ? art.cepa : '-')}</td>
          <td>${prov ? prov.nombre : 'N/A'}</td>
          <td>${cajasDisplay}</td>
          <td><strong>+${e.unidadesSumadas}</strong> bot.</td>
          <td>${precioCajaDisplay}</td>
          <td class="text-gold">${costoAdicDisplay}</td>
          <td><strong class="text-gold">${formatCurrency(costoUnitarioBotella)}</strong></td>
          <td><strong class="text-gold">${formatCurrency(totalCompra)}</strong></td>
          <td>${formatCurrency(precioPublico)}</td>
          <td><strong class="text-gold">${formatCurrency(precioClub)}</strong></td>
          <td class="text-muted">${e.fecha}</td>
          <td>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.openEntradaModal('${e.id}')" title="Editar Compra / Costo"><i data-lucide="edit"></i></button>
            <button class="btn btn-ghost btn-sm btn-icon text-rose" onclick="window.deleteEntrada('${e.id}')" title="Eliminar Compra"><i data-lucide="trash-2"></i></button>
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = html;
  }

  // 7. STOCK
  function renderStock() {
    const tbody = document.getElementById('tbody-stock');
    const searchVal = (document.getElementById('search-stock').value || '').toLowerCase();
    const estadoFilter = document.getElementById('filter-stock-estado') ? document.getElementById('filter-stock-estado').value : '';
    const membFilter = document.getElementById('filter-stock-membresia') ? document.getElementById('filter-stock-membresia').value : '';
    const minCosto = document.getElementById('filter-stock-costo-min') && document.getElementById('filter-stock-costo-min').value !== '' ? parseFloat(document.getElementById('filter-stock-costo-min').value) : null;
    const maxCosto = document.getElementById('filter-stock-costo-max') && document.getElementById('filter-stock-costo-max').value !== '' ? parseFloat(document.getElementById('filter-stock-costo-max').value) : null;

    let totalValuation = 0;

    const list = getSortedArticulos().filter(a => {
      const membHist = getArticuloMembresiasHistory(a.id);
      const matchSearch = a.bodega.toLowerCase().includes(searchVal) ||
        a.etiqueta.toLowerCase().includes(searchVal) ||
        a.cepa.toLowerCase().includes(searchVal) ||
        membHist.codigosTexto.toLowerCase().includes(searchVal);

      const metrics = getArticuloMetrics(a.id);

      let matchEstado = true;
      if (estadoFilter === 'en_stock') {
        matchEstado = metrics.stock > 3;
      } else if (estadoFilter === 'stock_bajo') {
        matchEstado = metrics.stock > 0 && metrics.stock <= 3;
      } else if (estadoFilter === 'sin_stock') {
        matchEstado = metrics.stock === 0;
      }

      let matchMemb = true;
      if (membFilter === 'si') matchMemb = membHist.enMembresia;
      else if (membFilter === 'no') matchMemb = !membHist.enMembresia;

      const costo = metrics.ultimoCostoUnitario || 0;
      const matchMin = minCosto === null || isNaN(minCosto) || costo >= minCosto;
      const matchMax = maxCosto === null || isNaN(maxCosto) || costo <= maxCosto;

      return matchSearch && matchEstado && matchMemb && matchMin && matchMax;
    });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="12" class="text-center text-muted">No hay productos en inventario que coincidan con los filtros</td></tr>`;
      document.getElementById('stock-total-val').textContent = formatCurrency(0);
      return;
    }

    let html = '';
    list.forEach(a => {
      const metrics = getArticuloMetrics(a.id);
      const membHist = getArticuloMembresiasHistory(a.id);
      const uxb = Number(a.uxb) || 1;
      const cajasEquiv = Math.floor(metrics.stock / uxb);
      const botellasSueltas = metrics.stock % uxb;

      const totalVal = metrics.valorInventarioFifo !== undefined ? metrics.valorInventarioFifo : (metrics.stock * metrics.ultimoCostoUnitario);
      totalValuation += totalVal;

      let badgeClass = 'badge-success';
      let estadoText = 'En Stock';

      if (metrics.stock === 0) {
        badgeClass = 'badge-danger';
        estadoText = 'Sin Stock';
      } else if (metrics.stock <= 3) {
        badgeClass = 'badge-warning';
        estadoText = 'Stock Bajo';
      }

      const membBadgesHtml = membHist.enMembresia
        ? `<span class="badge badge-success" style="margin-right:3px;">Sí</span> ` +
          membHist.codigos.map(c => {
            const cClass = c.tipo && c.tipo.toLowerCase().includes('lit') ? 'badge-warning' : 'badge-info';
            return `<span class="badge ${cClass}" style="margin:2px 2px 2px 0;" title="Membresía ${c.tipo} (${c.vigente ? 'Vigente' : 'Histórica'})">${c.codigo}</span>`;
          }).join('')
        : `<span class="text-muted">No</span>`;

      html += `
        <tr>
          <td><strong>${a.bodega}</strong></td>
          <td>${a.etiqueta}</td>
          <td>${a.cepa}</td>
          <td><strong style="font-size:1.05rem">${metrics.stock}</strong> bot.</td>
          <td>${uxb} un.</td>
          <td>${cajasEquiv} cj. ${botellasSueltas > 0 ? `+ ${botellasSueltas} bot.` : ''}</td>
          <td>${formatCurrency(metrics.ultimoPrecioCaja)}</td>
          <td class="text-gold">+${formatCurrency(metrics.ultimoCostoAdicCaja)}</td>
          <td><strong class="text-gold">${formatCurrency(metrics.ultimoCostoUnitario)}</strong></td>
          <td><strong class="text-gold">${formatCurrency(totalVal)}</strong></td>
          <td><span class="badge ${badgeClass}">${estadoText}</span></td>
          <td>${membBadgesHtml}</td>
        </tr>
      `;
    });

    tbody.innerHTML = html;
    document.getElementById('stock-total-val').textContent = formatCurrency(totalValuation);
  }

  function renderSalidasPendientes() {
    const tbody = document.getElementById('tbody-salidas-pendientes');
    const badgeCount = document.getElementById('badge-pendientes-count');
    if (!tbody) return;

    const pendingSalidas = (state.salidas || []).filter(s => s.pagado === false || s.entregado === false);

    const groupsMap = new Map();
    pendingSalidas.forEach(s => {
      const transKey = getSalidaTransKey(s);
      if (!groupsMap.has(transKey)) {
        groupsMap.set(transKey, []);
      }
      groupsMap.get(transKey).push(s);
    });

    if (badgeCount) {
      badgeCount.textContent = groupsMap.size;
    }

    if (groupsMap.size === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted" style="padding:1.2rem;">✨ No hay salidas pendientes de pago ni entrega. Todas las ventas están completadas.</td></tr>`;
      return;
    }

    let html = '';
    const sortedGroups = Array.from(groupsMap.entries()).sort((a, b) => {
      const itemsA = a[1];
      const itemsB = b[1];
      const cliA = state.clientes.find(c => String(c.id) === String(itemsA[0] ? itemsA[0].clienteId : ''));
      const cliB = state.clientes.find(c => String(c.id) === String(itemsB[0] ? itemsB[0].clienteId : ''));
      const nameA = cliA ? `${cliA.nombre || ''} ${cliA.apellido || ''}`.trim() : '';
      const nameB = cliB ? `${cliB.nombre || ''} ${cliB.apellido || ''}`.trim() : '';
      return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
    });

    sortedGroups.forEach(([transKey, items]) => {
      const first = items[0];
      const cli = state.clientes.find(c => String(c.id) === String(first.clienteId));
      const cliName = cli ? `${cli.nombre} ${cli.apellido}` : 'Cliente N/A';

      let membName = first.detalle || 'Venta de Vino';
      if (first.membresiaId) {
        const memb = state.membresias.find(m => String(m.id) === String(first.membresiaId));
        if (memb) {
          membName = `[${memb.tipo || 'Selección'} - ${memb.codigo}] ${memb.descripcion}`;
        }
      } else if (first.tipoVenta === 'BOTELLA') {
        membName = 'Venta por Botella';
      }

      const isPagado = items.every(i => i.pagado !== false);
      const isEntregado = items.every(i => i.entregado !== false);

      const itemsDetail = items.map(i => {
        const art = state.articulos.find(a => String(a.id) === String(i.articuloId));
        const cepaStr = i.cepa || (art ? art.cepa : '');
        const artLabel = art ? `${art.bodega} ${art.etiqueta}${cepaStr ? ' (' + cepaStr + ')' : ''}` : 'Vino';
        return `${i.cantidadBotellas}x ${artLabel}`;
      }).join(', ');

      const totalBot = items.reduce((sum, i) => sum + (Number(i.cantidadBotellas) || 0), 0);

      const pagoBadge = isPagado
        ? `<span class="badge badge-success">💰 PAGADO</span>`
        : `<span class="badge badge-warning">⏳ PENDIENTE PAGO</span>`;

      const entregaBadge = isEntregado
        ? `<span class="badge badge-success">📦 ENTREGADO</span>`
        : `<span class="badge badge-danger">🚚 PENDIENTE ENTREGA</span>`;

      let actionButtons = '';
      if (!isPagado && !isEntregado) {
        actionButtons = `
          <button class="btn btn-sm btn-success" onclick="window.marcarSalidaTransAccion('${transKey}', 'pago')" title="Marcar como Pagado"><i data-lucide="dollar-sign"></i> Pagado</button>
          <button class="btn btn-sm btn-info" onclick="window.marcarSalidaTransAccion('${transKey}', 'entrega')" title="Marcar como Entregado"><i data-lucide="package-check"></i> Entregado</button>
          <button class="btn btn-sm btn-primary" onclick="window.marcarSalidaTransAccion('${transKey}', 'ambos')" title="Marcar Pagado y Entregado"><i data-lucide="check-check"></i> Ambos</button>
        `;
      } else if (!isPagado) {
        actionButtons = `
          <button class="btn btn-sm btn-success" onclick="window.marcarSalidaTransAccion('${transKey}', 'pago')" title="Marcar como Pagado"><i data-lucide="dollar-sign"></i> Marcar Pagado</button>
        `;
      } else if (!isEntregado) {
        actionButtons = `
          <button class="btn btn-sm btn-info" onclick="window.marcarSalidaTransAccion('${transKey}', 'entrega')" title="Marcar como Entregado"><i data-lucide="package-check"></i> Marcar Entregado</button>
        `;
      }

      actionButtons += `
        <button class="btn btn-ghost btn-sm text-danger btn-icon" onclick="window.deleteSalidaTrans('${transKey}')" title="Eliminar Venta Pendiente"><i data-lucide="trash-2"></i></button>
      `;

      html += `
        <tr>
          <td><strong>${cliName}</strong></td>
          <td><span class="badge badge-info">${membName}</span></td>
          <td class="text-muted"><small>${first.fecha}</small></td>
          <td><small style="color:var(--text-muted)">${itemsDetail} (${totalBot} bot.)</small></td>
          <td>${pagoBadge}</td>
          <td>${entregaBadge}</td>
          <td><div style="display:flex; gap:0.3rem; flex-wrap:wrap;">${actionButtons}</div></td>
        </tr>
      `;
    });

    tbody.innerHTML = html;
  }

  window.marcarSalidaTransAccion = function (transKey, action) {
    const items = (state.salidas || []).filter(s => getSalidaTransKey(s) === transKey);
    if (items.length === 0) return;

    const first = items[0];
    const cli = state.clientes.find(c => String(c.id) === String(first.clienteId));
    const cliName = cli ? `${cli.nombre} ${cli.apellido}` : 'Cliente';

    if (action === 'pago') {
      items.forEach(i => { i.pagado = true; });
      logAuditoria('Salidas', 'Marcado de Pago', `Se registró el pago de la venta para ${cliName}`);
      showToast(`Pago registrado para la venta de ${cliName}.`, 'success');
    } else if (action === 'entrega') {
      items.forEach(i => { i.entregado = true; });
      logAuditoria('Salidas', 'Marcado de Entrega', `Se registró la entrega de la venta para ${cliName}`);
      showToast(`Entrega registrada para la venta de ${cliName}.`, 'success');
    } else if (action === 'ambos') {
      items.forEach(i => { i.pagado = true; i.entregado = true; });
      logAuditoria('Salidas', 'Marcado de Pago y Entrega', `Se completó la venta (Pagado y Entregado) para ${cliName}`);
      showToast(`Venta completada (Pagada y Entregada) para ${cliName}.`, 'success');
    }

    saveState(true);
    renderAllViews();
  };

  window.deleteSalidaTrans = function (transKey) {
    const items = (state.salidas || []).filter(s => getSalidaTransKey(s) === transKey);
    if (items.length === 0) return;

    const first = items[0];
    const cli = state.clientes.find(c => String(c.id) === String(first.clienteId));
    const cliName = cli ? `${cli.nombre} ${cli.apellido}` : 'Cliente';

    if (confirm(`¿Desea eliminar esta venta de ${cliName}? El stock correspondiente se restaurará a la cava.`)) {
      state.salidas = (state.salidas || []).filter(s => getSalidaTransKey(s) !== transKey);
      logAuditoria('Salidas', 'Eliminación de Venta', `Se anuló la venta de ${cliName} y se restauró el stock`);
      saveState();
      renderAllViews();
      showToast('Venta eliminada. Stock restaurado.', 'success');
    }
  };

  // 8. SALIDAS
  function renderSalidas() {
    renderSalidasPendientes();

    const tbody = document.getElementById('tbody-salidas');
    if (!tbody) return;

    const searchVal = (document.getElementById('search-salidas').value || '').toLowerCase();
    const clienteFilter = document.getElementById('filter-salidas-cliente') ? document.getElementById('filter-salidas-cliente').value : '';
    const tipoFilter = document.getElementById('filter-salidas-tipo') ? document.getElementById('filter-salidas-tipo').value : '';
    const estadoFilter = document.getElementById('filter-salidas-estado') ? document.getElementById('filter-salidas-estado').value : 'completadas';
    const membresiaFilter = document.getElementById('filter-salidas-membresia') ? document.getElementById('filter-salidas-membresia').value : '';
    const desdeFilter = document.getElementById('filter-salidas-desde') ? document.getElementById('filter-salidas-desde').value : '';
    const hastaFilter = document.getElementById('filter-salidas-hasta') ? document.getElementById('filter-salidas-hasta').value : '';
    const sortBy = document.getElementById('sort-salidas-by') ? document.getElementById('sort-salidas-by').value : 'fecha_desc';

    const list = (state.salidas || []).filter(s => {
      const isCompleted = s.pagado !== false && s.entregado !== false;
      let matchEstado = true;
      if (estadoFilter === 'completadas') {
        matchEstado = isCompleted;
      } else if (estadoFilter === 'pendientes') {
        matchEstado = !isCompleted;
      } else if (estadoFilter === 'todas') {
        matchEstado = true;
      }

      const cli = state.clientes.find(c => String(c.id) === String(s.clienteId));
      const art = state.articulos.find(a => String(a.id) === String(s.articuloId));
      const cliName = cli ? `${cli.nombre} ${cli.apellido}`.toLowerCase() : '';
      const cepaText = (s.cepa || (art ? art.cepa : '')).toLowerCase();
      const artName = art ? `${art.bodega} ${art.etiqueta} ${art.cepa}`.toLowerCase() : '';
      const detText = (s.detalle || '').toLowerCase();

      const matchSearch = !searchVal || cliName.includes(searchVal) || artName.includes(searchVal) || cepaText.includes(searchVal) || detText.includes(searchVal) || (s.tipoVenta && s.tipoVenta.toLowerCase().includes(searchVal));
      const matchCliente = !clienteFilter || String(s.clienteId) === String(clienteFilter);
      const matchTipo = !tipoFilter || s.tipoVenta === tipoFilter;
      const matchMembresia = !membresiaFilter || String(s.membresiaId) === String(membresiaFilter);

      const sDateStr = (s.fecha || '').substring(0, 10);
      const matchDesde = !desdeFilter || (sDateStr && sDateStr >= desdeFilter);
      const matchHasta = !hastaFilter || (sDateStr && sDateStr <= hastaFilter);

      return matchEstado && matchSearch && matchCliente && matchTipo && matchMembresia && matchDesde && matchHasta;
    });

    list.sort((a, b) => {
      if (sortBy === 'fecha_desc') return new Date(b.fecha || 0) - new Date(a.fecha || 0);
      if (sortBy === 'fecha_asc') return new Date(a.fecha || 0) - new Date(b.fecha || 0);
      if (sortBy === 'cliente_asc') {
        const cliA = state.clientes.find(c => String(c.id) === String(a.clienteId));
        const cliB = state.clientes.find(c => String(c.id) === String(b.clienteId));
        const nameA = cliA ? `${cliA.nombre} ${cliA.apellido}` : '';
        const nameB = cliB ? `${cliB.nombre} ${cliB.apellido}` : '';
        return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
      }
      if (sortBy === 'total_desc' || sortBy === 'total_asc') {
        const totA = (Number(a.precioUnitario) || 0) * (Number(a.cantidadBotellas) || 0);
        const totB = (Number(b.precioUnitario) || 0) * (Number(b.cantidadBotellas) || 0);
        return sortBy === 'total_desc' ? totB - totA : totA - totB;
      }
      return new Date(b.fecha || 0) - new Date(a.fecha || 0);
    });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="10" class="text-center text-muted">No hay salidas/ventas registradas que coincidan con los filtros</td></tr>`;
      return;
    }

    let html = '';
    list.forEach(s => {
      const cli = state.clientes.find(c => String(c.id) === String(s.clienteId));
      const art = state.articulos.find(a => String(a.id) === String(s.articuloId));
      const isMembresia = s.tipoVenta === 'MEMBRESIA';
      const badgeClass = isMembresia ? 'badge-info' : 'badge-success';

      let detalleDisplay = art ? `${art.bodega} - ${art.etiqueta}` : (s.detalle || 'Vino N/A');
      if (isMembresia && s.membresiaId) {
        const memb = state.membresias.find(m => String(m.id) === String(s.membresiaId));
        if (memb) detalleDisplay = `[${memb.tipo || 'Selección'} - ${memb.codigo}] ${memb.descripcion} (${detalleDisplay})`;
      }
      const cepaDisplay = s.cepa || (art ? art.cepa : '-');

      const unitPrice = Number(s.precioUnitario) || 0;
      const totalVenta = unitPrice * (Number(s.cantidadBotellas) || 0);

      // FIFO Profit Calculation / Details
      let fifoInfo = null;
      if (s.gananciaNominal !== undefined && s.gananciaNominal !== null && !isNaN(Number(s.gananciaNominal))) {
        fifoInfo = {
          costoTotalFifo: Number(s.costoTotalFifo) || 0,
          gananciaNominal: Number(s.gananciaNominal) || 0,
          lotesDetalle: s.lotesDetalle
        };
      } else {
        fifoInfo = calculateFifoConsumption(s.articuloId, s.cantidadBotellas, unitPrice, s.id);
        s.costoTotalFifo = fifoInfo.costoTotalFifo;
        s.gananciaNominal = fifoInfo.gananciaNominal;
        s.lotesDetalle = fifoInfo.lotesDetalle;
      }

      let lotesStr = '';
      if (fifoInfo.lotesDetalle) {
        let lotesArr = fifoInfo.lotesDetalle;
        if (typeof lotesArr === 'string') {
          try { lotesArr = JSON.parse(lotesArr); } catch (e) { lotesArr = []; }
        }
        if (Array.isArray(lotesArr)) {
          lotesStr = lotesArr.map(l => `Lote #${l.numeroCompra} (${l.cantidad} bot. @ ${formatCurrency(l.costoUnitario)})`).join(' + ');
        }
      }

      const gananciaVal = fifoInfo.gananciaNominal;
      const gananciaColor = gananciaVal >= 0 ? 'var(--emerald)' : 'var(--rose)';
      const gananciaSign = gananciaVal >= 0 ? '+' : '';

      const isMissingCost = fifoInfo.costoTotalFifo === 0 && totalVenta > 0;
      let gananciaTdContent = '';

      if (isMissingCost) {
        gananciaTdContent = `
          <span class="badge badge-warning" style="font-size:0.75rem;" title="El costo de compra en Entradas no fue cargado o es $0. Editá la compra en ENTRADAS para corregir el costo.">
            ⚠️ Sin costo de compra
          </span>
          <br><small class="text-muted" style="font-size:0.7rem;">(Calculado al 100% ganancia)</small>
        `;
      } else {
        gananciaTdContent = `
          <strong style="color:${gananciaColor}" title="${lotesStr || 'Costeo PEPS por lote'}">
            ${gananciaSign}${formatCurrency(gananciaVal)}
          </strong>
          ${lotesStr ? `<br><small class="text-muted" style="font-size:0.7rem;">${lotesStr}</small>` : ''}
        `;
      }

      html += `
        <tr>
          <td class="text-muted"><strong>${s.fecha}</strong></td>
          <td><strong>${cli ? `${cli.nombre} ${cli.apellido}` : 'Cliente N/A'}</strong></td>
          <td><span class="badge ${badgeClass}">${isMembresia ? 'Membresía' : 'Botella'}</span></td>
          <td>${detalleDisplay}</td>
          <td>${cepaDisplay}</td>
          <td><strong>${s.cantidadBotellas}</strong> bot.</td>
          <td>${unitPrice > 0 ? formatCurrency(unitPrice) : '-'}</td>
          <td><strong>${totalVenta > 0 ? formatCurrency(totalVenta) : '-'}</strong></td>
          <td>${gananciaTdContent}</td>
          <td>
            <button class="btn btn-ghost btn-sm btn-icon" onclick="window.deleteSalida('${s.id}')" title="Eliminar Venta"><i data-lucide="trash-2"></i></button>
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = html;
  }

  // 9. MONITOR DE AUDITORÍA (LOGS DE MOVIMIENTOS)
  function renderAuditoria() {
    const tbody = document.getElementById('tbody-auditoria');
    if (!tbody) return;

    const searchVal = (document.getElementById('search-auditoria').value || '').toLowerCase();
    const moduloFilter = (document.getElementById('filter-auditoria-modulo').value || '').toLowerCase();

    const list = (state.auditoriaLogs || []).filter(log => {
      const matchSearch = log.usuario.toLowerCase().includes(searchVal) ||
                          log.accion.toLowerCase().includes(searchVal) ||
                          log.detalle.toLowerCase().includes(searchVal);
      const matchModulo = !moduloFilter || log.modulo.toLowerCase() === moduloFilter;
      return matchSearch && matchModulo;
    });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">No hay registros de auditoría</td></tr>`;
      return;
    }

    let html = '';
    list.forEach(log => {
      let badgeClass = 'badge-info';
      if (log.accion.toLowerCase().includes('alta') || log.accion.toLowerCase().includes('crear') || log.accion.toLowerCase().includes('compra')) {
        badgeClass = 'badge-success';
      } else if (log.accion.toLowerCase().includes('eliminar') || log.accion.toLowerCase().includes('borrad')) {
        badgeClass = 'badge-danger';
      } else if (log.accion.toLowerCase().includes('edici') || log.accion.toLowerCase().includes('actualiz')) {
        badgeClass = 'badge-warning';
      }

      html += `
        <tr>
          <td class="text-muted"><small>${log.fechaHora}</small></td>
          <td><strong>${log.usuario}</strong></td>
          <td><span class="badge badge-info">${log.modulo}</span></td>
          <td><span class="badge ${badgeClass}">${log.accion}</span></td>
          <td>${log.detalle}</td>
        </tr>
      `;
    });
    tbody.innerHTML = html;
  }

  // --- MODAL CONTROLLER ---
  const modalOverlay = document.getElementById('modal-overlay');
  const modalTitle = document.getElementById('modal-title');
  const modalBody = document.getElementById('modal-body');
  const btnModalClose = document.getElementById('btn-modal-close');

  function openModal(title, contentHtml) {
    modalTitle.textContent = title;
    modalBody.innerHTML = contentHtml;
    modalOverlay.classList.add('active');
    requestAnimationFrame(() => {
      if (window.lucide) window.lucide.createIcons({ scope: modalBody });
    });
  }

  function closeModal() {
    modalOverlay.classList.remove('active');
  }

  btnModalClose.addEventListener('click', closeModal);
  modalOverlay.addEventListener('click', (e) => {
    if (e.target === modalOverlay) closeModal();
  });

  // --- FORM HANDLERS & MODAL FORMS ---

  // 1. PROVEEDORES FORM
  window.openProveedorForm = function (proveedorId = null) {
    const prov = proveedorId ? state.proveedores.find(p => String(p.id) === String(proveedorId)) : null;
    const isEdit = !!prov;
    const comprasCount = isEdit ? getProveedorComprasCount(prov.id) : 0;

    const html = `
      <form id="form-proveedor">
        <div class="form-group">
          <label>Nombre del Proveedor *</label>
          <input type="text" id="prov-nombre" class="form-control" value="${isEdit ? prov.nombre : ''}" required placeholder="Ej: Distribuidora Cavas del Sur">
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Teléfono</label>
            <input type="text" id="prov-telefono" class="form-control" value="${isEdit ? prov.telefono || '' : ''}" placeholder="+54 9 11 ...">
          </div>
          <div class="form-group">
            <label>Email</label>
            <input type="email" id="prov-email" class="form-control" value="${isEdit ? prov.email || '' : ''}" placeholder="ventas@proveedor.com">
          </div>
        </div>
        <div class="form-group">
          <label>Cantidad de veces comprado <span class="badge-info">NO EDITABLE</span></label>
          <input type="text" class="form-control" value="${comprasCount} compras realizadas" readonly>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Guardar Cambios' : 'Crear Proveedor'}</button>
        </div>
      </form>
    `;

    openModal(isEdit ? 'Editar Proveedor' : 'Nuevo Proveedor', html);

    document.getElementById('form-proveedor').addEventListener('submit', (e) => {
      e.preventDefault();
      const nombre = document.getElementById('prov-nombre').value.trim();
      const telefono = document.getElementById('prov-telefono').value.trim();
      const email = document.getElementById('prov-email').value.trim();

      if (isEdit) {
        const targetProv = (state.proveedores || []).find(p => String(p.id) === String(proveedorId)) || prov;
        targetProv.nombre = nombre;
        targetProv.telefono = telefono;
        targetProv.email = email;
        logAuditoria('Proveedores', 'Edición de Proveedor', `Se actualizó el proveedor ${nombre}`);
        showToast('Proveedor actualizado exitosamente', 'success');
      } else {
        state.proveedores.push({
          id: generateUniqueId('prov'),
          nombre,
          telefono,
          email
        });
        logAuditoria('Proveedores', 'Alta de Proveedor', `Se creó el proveedor ${nombre}`);
        showToast('Proveedor creado exitosamente', 'success');
      }

      saveState(true);
      closeModal();
      renderAllViews();
    });
  };

  window.editProveedor = function (id) { window.openProveedorForm(id); };
  window.deleteProveedor = function (id) {
    const prov = state.proveedores.find(p => String(p.id) === String(id));
    const provName = prov ? prov.nombre : id;

    const hasEntradas = (state.entradas || []).some(e => String(e.proveedorId) === String(id));
    const hasArticulos = (state.articulos || []).some(a => (a.proveedoresIds || []).some(pid => String(pid) === String(id)));

    if (hasEntradas || hasArticulos) {
      let motivo = hasEntradas ? 'tiene compras (entradas) registradas' : 'está asociado a uno o más artículos';
      if (hasEntradas && hasArticulos) motivo = 'tiene compras registradas y está asociado a artículos del catálogo';
      showToast(`No se puede eliminar el proveedor "${provName}" porque ${motivo}.`, 'error');
      alert(`⚠️ NO SE PUEDE ELIMINAR PROVEEDOR\n\nEl proveedor "${provName}" no se puede eliminar porque ${motivo}.`);
      return;
    }

    if (confirm(`¿Desea eliminar el proveedor "${provName}"?`)) {
      state.proveedores = state.proveedores.filter(p => String(p.id) !== String(id));
      logAuditoria('Proveedores', 'Eliminación de Proveedor', `Se eliminó el proveedor ${provName}`);
      saveState();
      renderAllViews();
      showToast('Proveedor eliminado', 'success');
    }
  };

  // 2. ARTÍCULOS FORM
  window.openArticuloForm = function (articuloId = null) {
    const art = articuloId ? state.articulos.find(a => String(a.id) === String(articuloId)) : null;
    const isEdit = !!art;

    if (state.proveedores.length === 0) {
      showToast('Primero debe dar de alta al menos un proveedor en PROVEEDORES', 'error');
      return;
    }

    const selectedProvs = isEdit ? (art.proveedoresIds || []) : [];

    const sortedProvs = [...(state.proveedores || [])].sort((a, b) =>
      (a.nombre || '').localeCompare(b.nombre || '', 'es', { sensitivity: 'base' })
    );

    const provsCheckboxes = sortedProvs.map(p => {
      const isChecked = selectedProvs.includes(String(p.id)) ? 'checked' : '';
      return `
        <label class="checkbox-label">
          <input type="checkbox" name="articulo-provs" value="${p.id}" ${isChecked}>
          <span>${p.nombre}</span>
        </label>
      `;
    }).join('');

    const html = `
      <form id="form-articulo">
        <div class="form-row">
          <div class="form-group">
            <label>Bodega *</label>
            <input type="text" id="art-bodega" class="form-control" value="${isEdit ? art.bodega : ''}" required placeholder="Ej: Catena Zapata">
          </div>
          <div class="form-group">
            <label>Etiqueta / Marca *</label>
            <input type="text" id="art-etiqueta" class="form-control" value="${isEdit ? art.etiqueta : ''}" required placeholder="Ej: D.V. Catena">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Cepa *</label>
            <input type="text" id="art-cepa" class="form-control" value="${isEdit ? art.cepa : ''}" required placeholder="Ej: Malbec - Cabernet Sauvignon">
          </div>
          <div class="form-group">
            <label>UxB (Unidades por Bulto/Caja) *</label>
            <input type="number" id="art-uxb" class="form-control" min="1" value="${isEdit ? art.uxb : 6}" required>
          </div>
        </div>

        <div class="form-group">
          <label>Proveedores Autorizados que lo venden *</label>
          <div class="suppliers-checkbox-grid">
            ${provsCheckboxes}
          </div>
        </div>

        <div class="form-group" style="margin-top:0.75rem; padding:0.6rem; background:rgba(255,255,255,0.03); border-radius:var(--radius-sm); border:1px solid var(--border-color);">
          <label class="checkbox-label" style="display:flex; align-items:center; gap:0.5rem; font-weight:600; cursor:pointer;">
            <input type="checkbox" id="art-no-reponer" ${isEdit && art.noReponer ? 'checked' : ''}>
            <span>🚫 No reponer este artículo (Descontinuado / Omitir en Alertas de Stock Bajo)</span>
          </label>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Guardar Cambios' : 'Crear Artículo'}</button>
        </div>
      </form>
    `;

    openModal(isEdit ? 'Editar Artículo' : 'Nuevo Artículo', html);

    document.getElementById('form-articulo').addEventListener('submit', (e) => {
      e.preventDefault();
      const bodega = document.getElementById('art-bodega').value.trim();
      const etiqueta = document.getElementById('art-etiqueta').value.trim();
      const cepa = document.getElementById('art-cepa').value.trim();
      const uxb = parseInt(document.getElementById('art-uxb').value, 10) || 6;
      const checkedProvs = Array.from(document.querySelectorAll('input[name="articulo-provs"]:checked')).map(cb => cb.value);
      const noReponer = document.getElementById('art-no-reponer').checked;

      if (checkedProvs.length === 0) {
        showToast('Debe seleccionar al menos un proveedor autorizado', 'error');
        return;
      }

      if (isEdit) {
        const targetArt = (state.articulos || []).find(a => String(a.id) === String(articuloId)) || art;
        targetArt.bodega = bodega;
        targetArt.etiqueta = etiqueta;
        targetArt.cepa = cepa;
        targetArt.uxb = uxb;
        targetArt.noReponer = noReponer;
        targetArt.proveedoresIds = checkedProvs;
        logAuditoria('Artículos', 'Edición de Artículo', `Se actualizó el artículo ${bodega} - ${etiqueta}${noReponer ? ' (No Reponer)' : ''}`);
        showToast('Artículo actualizado', 'success');
      } else {
        state.articulos.push({
          id: generateUniqueId('art'),
          bodega,
          etiqueta,
          cepa,
          uxb,
          noReponer,
          proveedoresIds: checkedProvs
        });
        logAuditoria('Artículos', 'Alta de Artículo', `Se creó el vino ${bodega} - ${etiqueta} (${cepa})${noReponer ? ' (No Reponer)' : ''}`);
        showToast('Artículo creado exitosamente', 'success');
      }

      saveState(true);
      closeModal();
      renderAllViews();
    });
  };

  window.editArticulo = function (id) { window.openArticuloForm(id); };
  window.toggleNoReponer = function (id) {
    const art = state.articulos.find(a => String(a.id) === String(id));
    if (!art) return;
    art.noReponer = !art.noReponer;
    const statusStr = art.noReponer ? 'marcado como NO REPONER (descontinuado)' : 'reactivado para reposición';
    logAuditoria('Artículos', 'Cambio de Estado Reposición', `El vino ${art.bodega} - ${art.etiqueta} fue ${statusStr}`);
    saveState();
    renderAllViews();
    showToast(`Artículo ${art.bodega} ${art.etiqueta}: ${statusStr}`, 'info');
  };
  window.deleteArticulo = function (id) {
    const art = state.articulos.find(a => String(a.id) === String(id));
    const artName = art ? `${art.bodega} - ${art.etiqueta}` : id;

    const hasEntradas = (state.entradas || []).some(e => String(e.articuloId) === String(id));
    const hasSalidas = (state.salidas || []).some(s => String(s.articuloId) === String(id));
    const metrics = typeof getArticuloMetrics === 'function' ? getArticuloMetrics(id) : { stock: 0 };
    const hasStock = metrics.stock > 0;
    const hasMembresias = (state.membresias || []).some(m => (m.items || []).some(item => String(item.articuloId) === String(id)));

    if (hasEntradas || hasSalidas || hasStock || hasMembresias) {
      let motivos = [];
      if (hasEntradas) motivos.push('compras (entradas)');
      if (hasSalidas) motivos.push('ventas (salidas)');
      if (hasStock) motivos.push(`stock activo (${metrics.stock} bot.)`);
      if (hasMembresias) motivos.push('pertenece a planes de membresía');

      const motivoText = motivos.join(', ');
      showToast(`No se puede eliminar el artículo "${artName}" porque tiene movimientos: ${motivoText}.`, 'error');
      alert(`⚠️ NO SE PUEDE ELIMINAR ARTÍCULO\n\nEl vino "${artName}" no se puede eliminar porque tiene movimientos asociados: ${motivoText}.`);
      return;
    }

    if (confirm(`¿Desea eliminar el artículo "${artName}"?`)) {
      state.articulos = state.articulos.filter(a => String(a.id) !== String(id));
      logAuditoria('Artículos', 'Eliminación de Artículo', `Se eliminó el vino ${artName}`);
      saveState();
      renderAllViews();
      showToast('Artículo eliminado', 'success');
    }
  };

  // 3. MEMBRESÍAS FORM (PRECIO FIJO + VINOS ORDENADOS POR BODEGA Y ETIQUETA)
  window.openMembresiaForm = function (membresiaId = null) {
    const memb = membresiaId ? state.membresias.find(m => String(m.id) === String(membresiaId)) : null;
    const isEdit = !!memb;

    if (state.articulos.length === 0) {
      showToast('Primero debe cargar al menos un artículo en ARTÍCULOS', 'error');
      return;
    }

    const availableTipos = getAvailableTiposMembresia();
    const currentTipo = isEdit ? (memb.tipo || 'Selección') : 'Selección';
    const initialDefaultPrecio = isEdit ? (memb.precio || 0) : getLastPrecioByMembresiaTipo(currentTipo);

    const tipoOptionsHtml = availableTipos.map(t => `
      <option value="${t}" ${t === currentTipo ? 'selected' : ''}>${t}</option>
    `).join('') + `<option value="__NEW__">+ Crear nuevo tipo de membresía...</option>`;

    const monthRange = getCurrentMonthDateRange();
    const defaultDesde = isEdit ? memb.fechaDesde : monthRange.desde;
    const defaultHasta = isEdit ? memb.fechaHasta : monthRange.hasta;

    const sortedArts = getSortedArticulos();

    let initialItems = [];
    if (isEdit && memb.items && memb.items.length > 0) {
      initialItems = memb.items;
    } else if (isEdit && memb.articuloId) {
      initialItems = [{ articuloId: memb.articuloId, cantidad: memb.cantidad || 1 }];
    } else {
      initialItems = [{ articuloId: sortedArts[0].id, cantidad: 1 }];
    }

    const html = `
      <form id="form-membresia">
        <div class="form-row">
          <div class="form-group">
            <label>Tipo de Membresía *</label>
            <select id="memb-tipo" class="form-control" required>
              ${tipoOptionsHtml}
            </select>
          </div>
          <div class="form-group" id="group-nuevo-tipo" style="display:none">
            <label>Nombre del Nuevo Tipo *</label>
            <input type="text" id="memb-nuevo-tipo-input" class="form-control" placeholder="Ej: Platinum / Reserva">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label>Código de Membresía *</label>
            <input type="text" id="memb-codigo" class="form-control" value="${isEdit ? memb.codigo : 'MEM-' + Math.floor(100 + Math.random()*900)}" required placeholder="Ej: MEM-001">
          </div>
          <div class="form-group">
            <label>Descripción *</label>
            <input type="text" id="memb-descripcion" class="form-control" value="${isEdit ? memb.descripcion : ''}" required placeholder="Ej: Selección 4 Vinos Premium">
          </div>
        </div>

        <div class="form-group">
          <div class="memb-items-header">
            <label><strong>Vinos Incluidos en la Membresía *</strong> <small class="text-muted">(Ordenados por Bodega y Etiqueta)</small></label>
            <button type="button" class="btn btn-outline btn-sm" id="btn-add-wine-row">
              <i data-lucide="plus"></i> Agregar Vino
            </button>
          </div>
          <div id="memb-items-container"></div>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label>Fecha Desde *</label>
            <input type="date" id="memb-desde" class="form-control" value="${defaultDesde}" required>
          </div>
          <div class="form-group">
            <label>Fecha Hasta *</label>
            <input type="date" id="memb-hasta" class="form-control" value="${defaultHasta}" required>
          </div>
        </div>

        <div class="form-group">
          <label>Precio Fijo de la Membresía ($) *</label>
          <input type="number" id="memb-precio" class="form-control" min="0" step="any" value="${initialDefaultPrecio}" required placeholder="Ej: 25000" style="font-weight:bold; font-size:1.1rem; color:var(--gold-accent);">
        </div>

        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Guardar Cambios' : 'Crear Membresía'}</button>
        </div>
      </form>
    `;

    openModal(isEdit ? 'Editar Membresía' : 'Nueva Membresía', html);

    const tipoSelect = document.getElementById('memb-tipo');
    const groupNuevoTipo = document.getElementById('group-nuevo-tipo');
    const inputNuevoTipo = document.getElementById('memb-nuevo-tipo-input');
    const precioInput = document.getElementById('memb-precio');
    let precioManuallyEdited = isEdit;

    if (precioInput) {
      precioInput.addEventListener('input', () => {
        precioManuallyEdited = precioInput.value.trim() !== '';
      });
    }

    tipoSelect.addEventListener('change', () => {
      if (tipoSelect.value === '__NEW__') {
        groupNuevoTipo.style.display = 'block';
        inputNuevoTipo.focus();
      } else {
        groupNuevoTipo.style.display = 'none';
        if (!isEdit && !precioManuallyEdited && precioInput) {
          precioInput.value = getLastPrecioByMembresiaTipo(tipoSelect.value);
        }
      }
    });

    const itemsContainer = document.getElementById('memb-items-container');

    function renderWineRow(itemData = { articuloId: sortedArts[0].id, cantidad: 1 }) {
      const rowId = 'item-row-' + Math.random().toString(36).substring(2, 9);
      const artOptions = sortedArts.map(a => `
        <option value="${a.id}" ${String(itemData.articuloId) === String(a.id) ? 'selected' : ''}>
          ${a.bodega} - ${a.etiqueta} (${a.cepa})
        </option>
      `).join('');

      const rowDiv = document.createElement('div');
      rowDiv.className = 'memb-item-row';
      rowDiv.id = rowId;
      rowDiv.innerHTML = `
        <select class="form-control item-articulo-select" required>
          ${artOptions}
        </select>
        <input type="number" class="form-control item-cantidad-input" min="1" value="${itemData.cantidad || 1}" required placeholder="Cant.">
        <button type="button" class="btn btn-ghost btn-sm btn-icon text-rose btn-remove-item" title="Quitar vino">
          <i data-lucide="trash-2"></i>
        </button>
      `;

      itemsContainer.appendChild(rowDiv);
      requestAnimationFrame(() => { if (window.lucide) window.lucide.createIcons({ scope: rowDiv }); });

      rowDiv.querySelector('.btn-remove-item').addEventListener('click', () => {
        if (itemsContainer.children.length > 1) {
          rowDiv.remove();
        } else {
          showToast('La membresía debe incluir al menos un vino', 'error');
        }
      });
    }

    initialItems.forEach(item => renderWineRow(item));

    document.getElementById('btn-add-wine-row').addEventListener('click', () => {
      renderWineRow();
    });

    function getFormItems() {
      const rows = Array.from(itemsContainer.querySelectorAll('.memb-item-row'));
      return rows.map(r => ({
        articuloId: r.querySelector('.item-articulo-select').value,
        cantidad: parseInt(r.querySelector('.item-cantidad-input').value, 10) || 1
      }));
    }

    document.getElementById('form-membresia').addEventListener('submit', (e) => {
      e.preventDefault();
      let tipo = tipoSelect.value;
      if (tipo === '__NEW__') {
        tipo = inputNuevoTipo.value.trim();
        if (!tipo) {
          showToast('Por favor ingrese el nombre del nuevo tipo de membresía', 'error');
          return;
        }
      }

      const codigo = document.getElementById('memb-codigo').value.trim();
      const descripcion = document.getElementById('memb-descripcion').value.trim();
      const fechaDesde = document.getElementById('memb-desde').value;
      const fechaHasta = document.getElementById('memb-hasta').value;
      const precio = parseFloat(document.getElementById('memb-precio').value) || 0;
      const items = getFormItems();

      if (items.length === 0) {
        showToast('Debe incluir al menos un vino en la membresía', 'error');
        return;
      }

      if (isEdit) {
        const targetMemb = (state.membresias || []).find(m => String(m.id) === String(membresiaId)) || memb;
        targetMemb.tipo = tipo;
        targetMemb.codigo = codigo;
        targetMemb.descripcion = descripcion;
        targetMemb.items = items;
        targetMemb.fechaDesde = fechaDesde;
        targetMemb.fechaHasta = fechaHasta;
        targetMemb.precio = precio;
        delete targetMemb.articuloId;
        delete targetMemb.cantidad;
        logAuditoria('Membresías', 'Edición de Membresía', `Se actualizó la membresía [${tipo}] ${codigo} - ${descripcion} (Precio: $${precio})`);
        showToast('Membresía actualizada', 'success');
      } else {
        state.membresias.push({
          id: generateUniqueId('memb'),
          tipo,
          codigo,
          descripcion,
          items,
          fechaDesde,
          fechaHasta,
          precio
        });
        logAuditoria('Membresías', 'Alta de Membresía', `Se creó la membresía [${tipo}] ${codigo} - ${descripcion} (Precio: $${precio})`);
        showToast('Membresía creada exitosamente', 'success');
      }

      saveState(true);
      closeModal();
      renderAllViews();
    });
  };

  window.editMembresia = function (id) { window.openMembresiaForm(id); };
  window.deleteMembresia = function (id) {
    const memb = state.membresias.find(m => String(m.id) === String(id));
    if (confirm('¿Desea eliminar esta membresía?')) {
      state.membresias = state.membresias.filter(m => String(m.id) !== String(id));
      logAuditoria('Membresías', 'Eliminación de Membresía', `Se eliminó la membresía ${memb ? memb.codigo : id}`);
      saveState();
      renderAllViews();
      showToast('Membresía eliminada', 'success');
    }
  };

  // 4. CLIENTES FORM (CON SELECCIÓN POR TIPO / CÓDIGO DE MEMBRESÍA)
  window.openClienteForm = function (clienteId = null) {
    const cli = clienteId ? state.clientes.find(c => String(c.id) === String(clienteId)) : null;
    const isEdit = !!cli;

    const currentTipo = isEdit ? getClienteMembresiaTipo(cli) : '';
    const availableTipos = getAvailableTiposMembresia();
    const tipoOptions = availableTipos.map(tipo => `
      <option value="${tipo}" ${currentTipo.toLowerCase() === tipo.toLowerCase() ? 'selected' : ''}>
        Membresía ${tipo}
      </option>
    `).join('');

    const entregasCount = isEdit ? getClienteEntregasCount(cli.id) : 0;

    const html = `
      <form id="form-cliente">
        <div class="form-row">
          <div class="form-group">
            <label>Nombre *</label>
            <input type="text" id="cli-nombre" class="form-control" value="${isEdit ? cli.nombre : ''}" required placeholder="Ej: Sebastián">
          </div>
          <div class="form-group">
            <label>Apellido *</label>
            <input type="text" id="cli-apellido" class="form-control" value="${isEdit ? cli.apellido : ''}" required placeholder="Ej: Gómez">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Persona o Nota de Contacto</label>
            <input type="text" id="cli-contacto" class="form-control" value="${isEdit ? cli.contacto || '' : ''}" placeholder="Ej: Juan Pérez / WhatsApp / Secretaria">
          </div>
          <div class="form-group">
            <label>Fecha de Nacimiento</label>
            <input type="date" id="cli-fecha-nacimiento" class="form-control" value="${isEdit ? cli.fechaNacimiento || '' : ''}">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label>Número de Teléfono</label>
            <input type="text" id="cli-telefono" class="form-control" value="${isEdit ? cli.telefono || '' : ''}" placeholder="Ej: +54 9 261 ...">
          </div>
          <div class="form-group">
            <label>Provincia</label>
            <input type="text" id="cli-provincia" class="form-control" value="${isEdit ? cli.provincia || '' : ''}" placeholder="Ej: Mendoza">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Localidad</label>
            <input type="text" id="cli-localidad" class="form-control" value="${isEdit ? cli.localidad || '' : ''}" placeholder="Ej: Luján de Cuyo">
          </div>
          <div class="form-group">
            <label>Dirección</label>
            <input type="text" id="cli-direccion" class="form-control" value="${isEdit ? cli.direccion || '' : ''}" placeholder="Ej: Av. San Martín 1420">
          </div>
        </div>

        <div class="form-group">
          <label>Membresía Asignada (Tipo)</label>
          <select id="cli-membresia" class="form-control">
            <option value="" ${!currentTipo ? 'selected' : ''}>Sin Membresía / Público General</option>
            ${tipoOptions}
          </select>
        </div>

        <div class="form-group">
          <label>Cantidad de Entregas Históricas <span class="badge-info">NO EDITABLE</span></label>
          <input type="text" class="form-control" value="${entregasCount} botellas entregadas históricamente" readonly>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Guardar Cambios' : 'Crear Cliente'}</button>
        </div>
      </form>
    `;

    openModal(isEdit ? 'Editar Cliente' : 'Nuevo Cliente', html);

    document.getElementById('form-cliente').addEventListener('submit', (e) => {
      e.preventDefault();
      const nombre = document.getElementById('cli-nombre').value.trim();
      const apellido = document.getElementById('cli-apellido').value.trim();
      const contacto = document.getElementById('cli-contacto').value.trim();
      const fechaNacimiento = document.getElementById('cli-fecha-nacimiento').value.trim();
      const telefono = document.getElementById('cli-telefono').value.trim();
      const provincia = document.getElementById('cli-provincia').value.trim();
      const localidad = document.getElementById('cli-localidad').value.trim();
      const direccion = document.getElementById('cli-direccion').value.trim();
      const membresiaId = document.getElementById('cli-membresia').value;

      if (isEdit) {
        const targetCli = (state.clientes || []).find(c => String(c.id) === String(clienteId)) || cli;
        targetCli.nombre = nombre;
        targetCli.apellido = apellido;
        targetCli.contacto = contacto;
        targetCli.fechaNacimiento = fechaNacimiento;
        targetCli.telefono = telefono;
        targetCli.provincia = provincia;
        targetCli.localidad = localidad;
        targetCli.direccion = direccion;
        targetCli.membresiaId = membresiaId;
        logAuditoria('Clientes', 'Edición de Cliente', `Se actualizó el cliente ${nombre} ${apellido}`);
        showToast('Cliente actualizado', 'success');
      } else {
        state.clientes.push({
          id: generateUniqueId('cli'),
          nombre,
          apellido,
          contacto,
          fechaNacimiento,
          telefono,
          provincia,
          localidad,
          direccion,
          membresiaId
        });
        logAuditoria('Clientes', 'Alta de Cliente', `Se registró al cliente ${nombre} ${apellido}`);
        showToast('Cliente registrado exitosamente', 'success');
      }

      saveState(true);
      closeModal();
      renderAllViews();
    });
  };

  window.editCliente = function (id) { window.openClienteForm(id); };
  window.deleteCliente = function (id) {
    const cli = state.clientes.find(c => String(c.id) === String(id));
    if (confirm('¿Desea eliminar este cliente?')) {
      state.clientes = state.clientes.filter(c => String(c.id) !== String(id));
      logAuditoria('Clientes', 'Eliminación de Cliente', `Se eliminó al cliente ${cli ? cli.nombre + ' ' + cli.apellido : id}`);
      saveState();
      renderAllViews();
      showToast('Cliente eliminado', 'success');
    }
  };

  // 5. ENTRADAS FORM (CON DESPLEGABLE ORDENADO ALFABÉTICAMENTE Y BOTELLAS SUELTAS)
  window.openEntradaForm = function () {
    if (state.articulos.length === 0) {
      showToast('Primero debe crear al menos un artículo', 'error');
      return;
    }

    const lastNum = state.entradas.reduce((max, e) => Math.max(max, Number(e.numeroCompra) || 0), 0);
    const nextNumeroCompra = lastNum + 1;

    const sortedArts = getSortedArticulos();
    const artOptions = sortedArts.map(a => `
      <option value="${a.id}">${a.bodega} - ${a.etiqueta}</option>
    `).join('');

    const todayStr = new Date().toISOString().split('T')[0];

    const html = `
      <form id="form-entrada">
        <div class="form-row">
          <div class="form-group">
            <label>Número de Compra <span class="badge-info">AUTO</span></label>
            <input type="number" id="ent-num-compra" class="form-control" value="${nextNumeroCompra}" readonly>
          </div>
          <div class="form-group">
            <label>Fecha de Compra *</label>
            <input type="date" id="ent-fecha" class="form-control" value="${todayStr}" required>
          </div>
        </div>
        <div class="form-group">
          <label>Unidad de Entrada (Formato de Compra) *</label>
          <select id="ent-unidad-entrada" class="form-control" style="font-weight:600; color:var(--purple);">
            <option value="CAJA" selected>📦 Cajas (Entrada por bulto/caja)</option>
            <option value="BOTELLA">🍷 Botellas sueltas</option>
          </select>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Artículo (Vino) * <small class="text-muted">(Ordenados por Bodega y Etiqueta)</small></label>
            <select id="ent-articulo" class="form-control" required>
              <option value="">-- Seleccionar Vino --</option>
              ${artOptions}
            </select>
          </div>
          <div class="form-group">
            <label>Cepa</label>
            <input type="text" id="ent-cepa" class="form-control" readonly placeholder="Se autocompleta con el artículo">
          </div>
        </div>
        <div class="form-group">
          <label>Proveedor Autorizado * <small class="text-muted">(Se valida que venda el producto)</small></label>
          <select id="ent-proveedor" class="form-control" required disabled>
            <option value="">-- Seleccione primero un artículo --</option>
          </select>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label id="lbl-ent-cajas">Cantidad de Cajas *</label>
            <input type="number" id="ent-cajas" class="form-control" min="1" value="1" required placeholder="Ej: 1">
          </div>
          <div class="form-group">
            <label>Unidades Sumadas (al Stock)</label>
            <input type="text" id="ent-unidades-calc" class="form-control" readonly value="0 botellas">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label id="lbl-ent-precio-caja">Precio por Caja ($) *</label>
            <input type="number" id="ent-precio-caja" class="form-control" min="0" step="any" value="12000" required placeholder="Ej: 12000">
          </div>
          <div class="form-group">
            <label id="lbl-ent-costo-adic">Costo Adicional por Caja ($) <small class="text-muted">(Flete/Envío)</small></label>
            <input type="number" id="ent-costo-adic" class="form-control" min="0" step="any" value="0" placeholder="Ej: 600">
          </div>
        </div>
        <div class="form-group">
          <label id="lbl-ent-costo-botella">Costo Resultante por Botella [(Precio Caja + Costo Adic.) / UxB]</label>
          <input type="text" id="ent-costo-botella-calc" class="form-control" readonly value="$0.00" style="font-weight:bold; font-size:1.05rem; color:var(--emerald);">
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Precio Venta Público General ($ / botella) *</label>
            <input type="number" id="ent-precio-publico" class="form-control" min="0" step="any" value="0" placeholder="Ej: 8500">
          </div>
          <div class="form-group">
            <label>Precio Venta BORRA CLUB ($ / botella) *</label>
            <input type="number" id="ent-precio-club" class="form-control" min="0" step="any" value="0" placeholder="Ej: 6500">
          </div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">Registrar Compra e Incrementar Stock</button>
        </div>
      </form>
    `;

    openModal('Nueva Entrada / Compra de Vino', html);

    const unidadSelect = document.getElementById('ent-unidad-entrada');
    const artSelect = document.getElementById('ent-articulo');
    const cepaInput = document.getElementById('ent-cepa');
    const provSelect = document.getElementById('ent-proveedor');
    const cajasInput = document.getElementById('ent-cajas');
    const precioInput = document.getElementById('ent-precio-caja');
    const adicInput = document.getElementById('ent-costo-adic');
    const unCalcInput = document.getElementById('ent-unidades-calc');
    const unitCalcInput = document.getElementById('ent-costo-botella-calc');
    const precioPublicoInput = document.getElementById('ent-precio-publico');
    const precioClubInput = document.getElementById('ent-precio-club');

    const lblCajas = document.getElementById('lbl-ent-cajas');
    const lblPrecioCaja = document.getElementById('lbl-ent-precio-caja');
    const lblCostoAdic = document.getElementById('lbl-ent-costo-adic');
    const lblCostoBotella = document.getElementById('lbl-ent-costo-botella');

    function updateArtInfo() {
      const isBotella = unidadSelect.value === 'BOTELLA';
      lblCajas.textContent = isBotella ? 'Cantidad de Botellas *' : 'Cantidad de Cajas *';
      lblPrecioCaja.textContent = isBotella ? 'Precio por Botella ($) *' : 'Precio por Caja ($) *';
      lblCostoAdic.innerHTML = isBotella ? 'Costo Adicional por Botella ($) <small class="text-muted">(Flete/Envío por botella)</small>' : 'Costo Adicional por Caja ($) <small class="text-muted">(Flete/Envío por caja)</small>';
      lblCostoBotella.textContent = isBotella ? 'Costo Resultante por Botella (Precio + Costo Adic.)' : 'Costo Resultante por Botella [(Precio Caja + Costo Adic.) / UxB]';

      const artId = artSelect.value;
      const art = state.articulos.find(a => String(a.id) === String(artId));

      if (art) {
        cepaInput.value = art.cepa;
        const allowedProvs = state.proveedores.filter(p => (art.proveedoresIds || []).includes(String(p.id)));

        if (allowedProvs.length > 0) {
          provSelect.innerHTML = allowedProvs.map(p => `<option value="${p.id}">${p.nombre}</option>`).join('');
          provSelect.disabled = false;
        } else {
          provSelect.innerHTML = `<option value="">Sin proveedores asignados a este artículo</option>`;
          provSelect.disabled = true;
        }

        const cantVal = Number(cajasInput.value) || 0;
        const uxb = Number(art.uxb) || 1;
        const unidadesSumadas = isBotella ? cantVal : (cantVal * uxb);
        unCalcInput.value = isBotella ? `${unidadesSumadas} botellas sueltas` : `${unidadesSumadas} botellas (${cantVal} cj. de ${uxb} uxb)`;

        const precioVal = Number(precioInput.value) || 0;
        const adicVal = Number(adicInput.value) || 0;
        const unitCost = isBotella ? (precioVal + adicVal) : ((precioVal + adicVal) / uxb);
        const totalCompra = isBotella ? (unidadesSumadas * unitCost) : (cantVal * (precioVal + adicVal));

        unitCalcInput.value = `${formatCurrency(unitCost)} / botella (Total compra: ${formatCurrency(totalCompra)})`;

      } else {
        cepaInput.value = '';
        provSelect.innerHTML = `<option value="">-- Seleccione primero un artículo --</option>`;
        provSelect.disabled = true;
        unCalcInput.value = '0 botellas';
        unitCalcInput.value = '$0.00 / botella';
      }
    }

    unidadSelect.addEventListener('change', updateArtInfo);
    artSelect.addEventListener('change', updateArtInfo);
    cajasInput.addEventListener('input', updateArtInfo);
    precioInput.addEventListener('input', updateArtInfo);
    adicInput.addEventListener('input', updateArtInfo);

    document.getElementById('form-entrada').addEventListener('submit', (e) => {
      e.preventDefault();
      const unidadEntrada = unidadSelect.value;
      const isBotella = unidadEntrada === 'BOTELLA';
      const articuloId = artSelect.value;
      const proveedorId = provSelect.value;
      const cantVal = parseInt(cajasInput.value, 10) || 0;
      const precioCaja = parseFloat(precioInput.value) || 0;
      const costoAdicionalCaja = parseFloat(adicInput.value) || 0;
      const precioVentaPublico = parseFloat(precioPublicoInput.value) || 0;
      const precioVentaClub = parseFloat(precioClubInput.value) || 0;
      const fecha = document.getElementById('ent-fecha').value;

      const art = state.articulos.find(a => String(a.id) === String(articuloId));
      const prov = state.proveedores.find(p => String(p.id) === String(proveedorId));

      if (!art) {
        showToast('Seleccione un artículo válido', 'error');
        return;
      }

      if (!proveedorId || provSelect.disabled) {
        showToast('Debe seleccionar un proveedor autorizado para el artículo', 'error');
        return;
      }

      const uxb = Number(art.uxb) || 1;
      const cantidadCajas = isBotella ? Math.floor(cantVal / uxb) : cantVal;
      const unidadesSumadas = isBotella ? cantVal : (cantVal * uxb);

      state.entradas.push({
        id: generateUniqueId('ent'),
        numeroCompra: nextNumeroCompra,
        articuloId,
        cepa: art.cepa,
        proveedorId,
        unidadEntrada,
        cantidadCajas,
        unidadesSumadas,
        precioCaja,
        costoAdicionalCaja,
        precioVentaPublico,
        precioVentaClub,
        fecha
      });

      const formatoStr = isBotella ? `${unidadesSumadas} botellas sueltas` : `${cantidadCajas} cajas (${unidadesSumadas} botellas)`;
      logAuditoria('Entradas', 'Registro de Compra', `Compra #${nextNumeroCompra}: ${formatoStr} de ${art.bodega} ${art.etiqueta} a ${prov ? prov.nombre : 'Proveedor'}`);

      recalculateAllSalidasFifo(false, false);
      saveState(true);
      closeModal();
      renderAllViews();
      showToast(`Entrada registrada (#${nextNumeroCompra}). +${unidadesSumadas} botellas agregadas al stock y ganancias PEPS actualizadas!`, 'success');
    });
  };

  window.openEntradaModal = function (entradaId) {
    const eObj = (state.entradas || []).find(e => String(e.id) === String(entradaId));
    if (!eObj) return;

    const sortedArts = getSortedArticulos();
    const artOptions = sortedArts.map(a => `
      <option value="${a.id}" ${String(a.id) === String(eObj.articuloId) ? 'selected' : ''}>
        ${a.bodega} - ${a.etiqueta} (${a.cepa})
      </option>
    `).join('');

    const isBot = eObj.unidadEntrada === 'BOTELLA';
    const initCant = isBot ? (Number(eObj.unidadesSumadas) || 1) : (Number(eObj.cantidadCajas) || 1);

    const html = `
      <form id="form-edit-entrada">
        <div class="form-row">
          <div class="form-group" style="flex:2;">
            <label>Artículo / Vino *</label>
            <select id="edit-ent-articulo" class="form-control" required>
              ${artOptions}
            </select>
          </div>
          <div class="form-group" style="flex:1;">
            <label>N° Compra</label>
            <input type="number" class="form-control" value="${eObj.numeroCompra}" readonly style="opacity:0.8;">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label>Proveedor *</label>
            <select id="edit-ent-proveedor" class="form-control" required>
            </select>
          </div>
          <div class="form-group">
            <label>Fecha de Compra *</label>
            <input type="date" id="edit-ent-fecha" class="form-control" value="${(eObj.fecha || '').substring(0,10)}" required>
          </div>
        </div>

        <div class="form-group">
          <label>Unidad de Entrada *</label>
          <select id="edit-ent-unidad" class="form-control" style="font-weight:600;">
            <option value="CAJA" ${!isBot ? 'selected' : ''}>📦 Cajas (Entrada por bulto/caja)</option>
            <option value="BOTELLA" ${isBot ? 'selected' : ''}>🍷 Botellas sueltas</option>
          </select>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label id="lbl-edit-cajas">${isBot ? 'Cantidad de Botellas *' : 'Cantidad de Cajas *'}</label>
            <input type="number" id="edit-ent-cajas" class="form-control" min="1" value="${initCant}" required>
          </div>
          <div class="form-group">
            <label>Unidades Sumadas (al Stock)</label>
            <input type="text" id="edit-ent-unidades-calc" class="form-control" readonly value="0 botellas" style="opacity:0.9;">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label id="lbl-edit-precio">${isBot ? 'Precio por Botella ($) *' : 'Precio por Caja ($) *'}</label>
            <input type="number" id="edit-ent-precio-caja" class="form-control" min="0" step="any" value="${eObj.precioCaja}" required>
          </div>
          <div class="form-group">
            <label id="lbl-edit-adic">${isBot ? 'Costo Adicional por Botella ($)' : 'Costo Adicional por Caja ($)'}</label>
            <input type="number" id="edit-ent-costo-adic" class="form-control" min="0" step="any" value="${eObj.costoAdicionalCaja || 0}">
          </div>
        </div>

        <div class="form-group">
          <label id="lbl-edit-costo-botella">Costo Resultante por Botella</label>
          <input type="text" id="edit-ent-costo-botella-calc" class="form-control" readonly value="$0" style="font-weight:bold; font-size:1.02rem; color:var(--emerald);">
        </div>

        <div class="form-row">
          <div class="form-group">
            <label>Precio Venta Sugerido - Público ($ / bot.)</label>
            <input type="number" id="edit-ent-pv-publico" class="form-control" min="0" step="any" value="${eObj.precioVentaPublico || 0}">
          </div>
          <div class="form-group">
            <label>Precio Venta Sugerido - BORRA CLUB ($ / bot.)</label>
            <input type="number" id="edit-ent-pv-club" class="form-control" min="0" step="any" value="${eObj.precioVentaClub || 0}">
          </div>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">Guardar Cambios y Recalcular PEPS</button>
        </div>
      </form>
    `;

    openModal(`Editar Compra / Costo #${eObj.numeroCompra}`, html);

    const selEditArticulo = document.getElementById('edit-ent-articulo');
    const selEditProveedor = document.getElementById('edit-ent-proveedor');
    const selEditUnidad = document.getElementById('edit-ent-unidad');
    const inpEditCajas = document.getElementById('edit-ent-cajas');
    const inpEditPrecio = document.getElementById('edit-ent-precio-caja');
    const inpEditAdic = document.getElementById('edit-ent-costo-adic');
    const inpUnidadesCalc = document.getElementById('edit-ent-unidades-calc');
    const inpCostoBotCalc = document.getElementById('edit-ent-costo-botella-calc');

    const lblEditCajas = document.getElementById('lbl-edit-cajas');
    const lblEditPrecio = document.getElementById('lbl-edit-precio');
    const lblEditAdic = document.getElementById('lbl-edit-adic');
    const lblEditCostoBotella = document.getElementById('lbl-edit-costo-botella');

    function updateEditProvs(selectedProvId) {
      const artId = selEditArticulo.value;
      const currentArt = (state.articulos || []).find(a => String(a.id) === String(artId));
      const allProvs = state.proveedores || [];
      let allowedProvs = currentArt
        ? allProvs.filter(p => (currentArt.proveedoresIds || []).some(pid => String(pid) === String(p.id)))
        : allProvs;
      if (allowedProvs.length === 0) allowedProvs = allProvs;

      // Ensure current provider is always in the list
      if (selectedProvId && !allowedProvs.some(p => String(p.id) === String(selectedProvId))) {
        const existingProv = allProvs.find(p => String(p.id) === String(selectedProvId));
        if (existingProv) allowedProvs = [existingProv, ...allowedProvs];
      }

      selEditProveedor.innerHTML = allowedProvs.map(p => `
        <option value="${p.id}" ${String(p.id) === String(selectedProvId) ? 'selected' : ''}>${p.nombre}</option>
      `).join('');
    }

    function updateEditCalcPreview() {
      const isB = selEditUnidad.value === 'BOTELLA';
      lblEditCajas.textContent = isB ? 'Cantidad de Botellas *' : 'Cantidad de Cajas *';
      lblEditPrecio.textContent = isB ? 'Precio por Botella ($) *' : 'Precio por Caja ($) *';
      lblEditAdic.textContent = isB ? 'Costo Adicional por Botella ($)' : 'Costo Adicional por Caja ($)';
      lblEditCostoBotella.textContent = isB ? 'Costo Resultante por Botella (Precio + Costo Adic.)' : 'Costo Resultante por Botella [(Precio Caja + Costo Adic.) / UxB]';

      const artId = selEditArticulo.value;
      const currentArt = (state.articulos || []).find(a => String(a.id) === String(artId));
      const uxb = currentArt ? (Number(currentArt.uxb) || 6) : 6;
      const cantVal = parseInt(inpEditCajas.value, 10) || 0;
      const unidadesSumadas = isB ? cantVal : (cantVal * uxb);

      inpUnidadesCalc.value = isB ? `${unidadesSumadas} botellas sueltas` : `${unidadesSumadas} botellas (${cantVal} cj. de ${uxb} uxb)`;

      const precioVal = parseFloat(inpEditPrecio.value) || 0;
      const adicVal = parseFloat(inpEditAdic.value) || 0;
      const unitCost = isB ? (precioVal + adicVal) : ((precioVal + adicVal) / uxb);
      const totalCompra = isB ? (unidadesSumadas * unitCost) : (cantVal * (precioVal + adicVal));

      inpCostoBotCalc.value = `${formatCurrency(unitCost)} / botella (Total compra: ${formatCurrency(totalCompra)})`;
    }

    updateEditProvs(eObj.proveedorId);
    updateEditCalcPreview();

    selEditArticulo.addEventListener('change', () => {
      updateEditProvs(selEditProveedor.value);
      updateEditCalcPreview();
    });
    selEditUnidad.addEventListener('change', updateEditCalcPreview);
    inpEditCajas.addEventListener('input', updateEditCalcPreview);
    inpEditPrecio.addEventListener('input', updateEditCalcPreview);
    inpEditAdic.addEventListener('input', updateEditCalcPreview);

    document.getElementById('form-edit-entrada').addEventListener('submit', (e) => {
      e.preventDefault();
      const targetEnt = (state.entradas || []).find(item => String(item.id) === String(entradaId)) || eObj;
      const newArticuloId = selEditArticulo.value || targetEnt.articuloId;
      const newProveedorId = selEditProveedor.value || targetEnt.proveedorId;
      const selectedArt = (state.articulos || []).find(a => String(a.id) === String(newArticuloId));

      const unidadEntrada = selEditUnidad.value;
      const isB = unidadEntrada === 'BOTELLA';
      const cantVal = parseInt(inpEditCajas.value, 10) || 1;
      const precioCaja = parseFloat(inpEditPrecio.value) || 0;
      const costoAdic = parseFloat(inpEditAdic.value) || 0;
      const fecha = document.getElementById('edit-ent-fecha').value || targetEnt.fecha;
      const pvPublico = parseFloat(document.getElementById('edit-ent-pv-publico').value) || 0;
      const pvClub = parseFloat(document.getElementById('edit-ent-pv-club').value) || 0;

      const uxb = selectedArt ? (Number(selectedArt.uxb) || 6) : 6;
      targetEnt.articuloId = newArticuloId;
      if (selectedArt) targetEnt.cepa = selectedArt.cepa;
      targetEnt.proveedorId = newProveedorId;
      targetEnt.unidadEntrada = unidadEntrada;
      targetEnt.cantidadCajas = isB ? Math.floor(cantVal / uxb) : cantVal;
      targetEnt.unidadesSumadas = isB ? cantVal : (cantVal * uxb);
      targetEnt.precioCaja = precioCaja;
      targetEnt.costoAdicionalCaja = costoAdic;
      targetEnt.fecha = fecha;
      targetEnt.precioVentaPublico = pvPublico;
      targetEnt.precioVentaClub = pvClub;

      logAuditoria('Entradas', 'Edición de Compra', `Se actualizaron los costos y precios de Compra #${targetEnt.numeroCompra}`);

      recalculateAllSalidasFifo(false, false);
      saveState(true);
      closeModal();
      renderAllViews();
      showToast(`Compra #${targetEnt.numeroCompra} actualizada. Costos y ganancias PEPS recalculados!`, 'success');
    });
  };

  window.deleteEntrada = function (entradaId) {
    const eObj = (state.entradas || []).find(e => String(e.id) === String(entradaId));
    if (!eObj) return;

    if (confirm(`¿Desea eliminar la Compra #${eObj.numeroCompra}? Esto recalculará las ganancias PEPS de las ventas.`)) {
      state.entradas = state.entradas.filter(e => String(e.id) !== String(entradaId));
      logAuditoria('Entradas', 'Eliminación de Compra', `Se eliminó la Compra #${eObj.numeroCompra}`);
      recalculateAllSalidasFifo(false, false);
      saveState(true);
      renderAllViews();
      showToast(`Compra #${eObj.numeroCompra} eliminada. Ganancias PEPS recalculadas.`, 'success');
    }
  };

  // 6. SALIDAS FORM (CON DESPLEGABLE ORDENADO ALFABÉTICAMENTE POR BODEGA Y ETIQUETA)
  window.openSalidaForm = function () {
    if (state.clientes.length === 0) {
      showToast('Primero debe registrar al menos un cliente en CLIENTES', 'error');
      return;
    }

    if (state.articulos.length === 0) {
      showToast('No hay artículos disponibles para venta', 'error');
      return;
    }

    const sortedClientes = [...(state.clientes || [])].sort((a, b) => {
      const nameA = `${a.nombre || ''} ${a.apellido || ''}`.trim();
      const nameB = `${b.nombre || ''} ${b.apellido || ''}`.trim();
      return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
    });

    const cliOptions = sortedClientes.map(c => `
      <option value="${c.id}">${c.nombre} ${c.apellido}</option>
    `).join('');

    const todayStr = new Date().toISOString().split('T')[0];

    const html = `
      <form id="form-salida">
        <div class="form-row">
          <div class="form-group">
            <label>Cliente *</label>
            <select id="sal-cliente" class="form-control" required>
              <option value="">-- Seleccionar Cliente --</option>
              ${cliOptions}
            </select>
          </div>
          <div class="form-group">
            <label>Fecha y Hora de Venta *</label>
            <input type="datetime-local" id="sal-fecha" class="form-control" value="${getNowDateTimeLocal()}" required>
          </div>
        </div>

        <div class="form-group">
          <label>Tipo de Venta *</label>
          <div style="display:flex; gap:1.5rem; margin-top:0.3rem">
            <label class="checkbox-label">
              <input type="radio" name="tipoVenta" value="BOTELLA" checked>
              <span>Venta por Botella</span>
            </label>
            <label class="checkbox-label">
              <input type="radio" name="tipoVenta" value="MEMBRESIA">
              <span>Venta por Membresía</span>
            </label>
          </div>
        </div>

        <div id="sec-salida-botella">
          <div class="form-row">
            <div class="form-group">
              <label>Artículo / Vino en Stock * <small class="text-muted">(Ordenados por Bodega y Etiqueta)</small></label>
              <select id="sal-articulo" class="form-control">
                <option value="">-- Seleccionar Vino --</option>
              </select>
            </div>
            <div class="form-group">
              <label>Cantidad (botellas) *</label>
              <input type="number" id="sal-cantidad" class="form-control" min="1" value="1">
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <label>Precio Unitario de Venta ($ / botella) * <span id="sal-price-tag" class="badge badge-info" style="font-size:0.75rem; margin-left:0.3rem">Sugerido</span></label>
              <input type="number" id="sal-precio-unitario" class="form-control" min="0" step="any" value="0">
              <div id="sal-price-options" style="display:flex; gap:0.5rem; margin-top:0.4rem; font-size:0.8rem"></div>
            </div>
            <div class="form-group">
              <label>Total de la Venta ($)</label>
              <input type="text" id="sal-total-calc" class="form-control" readonly value="$0" style="font-weight:bold; font-size:1.1rem; color:var(--gold-accent)">
            </div>
          </div>
        </div>

        <div id="sec-salida-membresia" style="display:none">
          <div class="form-row">
            <div class="form-group" style="flex:1">
              <label>Membresía Vigente a Entregar *</label>
              <select id="sal-membresia" class="form-control"></select>
            </div>
            <div class="form-group" style="flex:1; display:flex; flex-direction:column; justify-content:flex-end">
              <label style="font-weight:600; font-size:0.85rem; color:var(--gold-accent); margin-bottom:0.3rem">Membresía Asignada al Cliente</label>
              <div id="sal-cliente-membresia-assigned" style="padding:0.5rem 0.75rem; background:rgba(0,0,0,0.25); border-radius:var(--radius-md); border:1px solid var(--border-color); min-height:38px; display:flex; align-items:center">
                <span class="text-muted" style="font-size:0.85rem">Seleccione un cliente</span>
              </div>
            </div>
          </div>
          <div class="form-group">
            <label>Detalle de Vinos y Botellas de la Membresía</label>
            <div id="sal-membresia-info" style="padding:0.75rem; background:rgba(0,0,0,0.3); border-radius:var(--radius-md); font-size:0.85rem; border:1px solid var(--border-color)">
              Seleccione una membresía
            </div>
          </div>
        </div>

        <div style="margin-top: 1rem; margin-bottom: 1rem; padding: 0.8rem 1rem; background: rgba(0,0,0,0.25); border-radius: var(--radius-md); border: 1px solid var(--border-color);">
          <label style="font-weight: 600; font-size: 0.85rem; color: var(--gold-accent); display: block; margin-bottom: 0.5rem;">
            <i data-lucide="check-square"></i> Estado de Pago y Entrega:
          </label>
          <div style="display: flex; gap: 1.5rem; flex-wrap: wrap;">
            <label class="checkbox-label" style="font-weight: 500; cursor: pointer;">
              <input type="checkbox" id="sal-pagado" checked>
              <span>💰 <strong>PAGADO</strong> (Abonó la venta)</span>
            </label>
            <label class="checkbox-label" style="font-weight: 500; cursor: pointer;">
              <input type="checkbox" id="sal-entregado" checked>
              <span>📦 <strong>ENTREGADO</strong> (Retiró/recibió botellas)</span>
            </label>
          </div>
          <small class="text-muted" style="display:block; margin-top:0.4rem; font-size:0.75rem;">
            * Si desmarcás alguno, el stock se descontará inmediatamente y la venta quedará guardada en <strong>Salidas Pendientes</strong>.
          </small>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">Registrar Venta / Descontar Stock</button>
        </div>
      </form>
    `;

    openModal('Nueva Salida / Entrega de Vino', html);

    const cliSelect = document.getElementById('sal-cliente');
    const radiosTipo = document.getElementsByName('tipoVenta');
    const secBotella = document.getElementById('sec-salida-botella');
    const secMembresia = document.getElementById('sec-salida-membresia');

    const artSelect = document.getElementById('sal-articulo');
    const membSelect = document.getElementById('sal-membresia');
    const membInfoDiv = document.getElementById('sal-membresia-info');

    const precioUnitInput = document.getElementById('sal-precio-unitario');
    const cantidadInput = document.getElementById('sal-cantidad');
    const totalCalcInput = document.getElementById('sal-total-calc');
    const priceTagSpan = document.getElementById('sal-price-tag');
    const priceOptionsDiv = document.getElementById('sal-price-options');

    const sortedArts = getSortedArticulos();

    artSelect.innerHTML = sortedArts.map(a => {
      const stock = getArticuloMetrics(a.id).stock;
      return `<option value="${a.id}">${a.bodega} - ${a.etiqueta} (${a.cepa}) [Stock: ${stock} bot.]</option>`;
    }).join('');

    function calculatePriceSuggestion() {
      const cliId = cliSelect.value;
      const artId = artSelect.value;
      const today = document.getElementById('sal-fecha').value;

      const cli = state.clientes.find(c => String(c.id) === String(cliId));
      const assignedTipo = getClienteMembresiaTipo(cli);
      const hasActiveMemb = !!assignedTipo;

      const latestEntrada = (state.entradas || []).filter(e => String(e.articuloId) === String(artId)).sort((a, b) => Number(b.numeroCompra) - Number(a.numeroCompra))[0];

      const pPublico = latestEntrada ? (Number(latestEntrada.precioVentaPublico) || 0) : 0;
      const pClub = latestEntrada ? (Number(latestEntrada.precioVentaClub) || 0) : 0;

      let sugerido = 0;
      if (hasActiveMemb) {
        sugerido = pClub > 0 ? pClub : pPublico;
        if (priceTagSpan) {
          priceTagSpan.className = 'badge badge-warning';
          priceTagSpan.textContent = '⭐ Sugerido BORRA CLUB';
        }
      } else {
        sugerido = pPublico > 0 ? pPublico : pClub;
        if (priceTagSpan) {
          priceTagSpan.className = 'badge badge-info';
          priceTagSpan.textContent = '👥 Sugerido Público General';
        }
      }

      precioUnitInput.value = sugerido;
      updateTotal();

      if (priceOptionsDiv) {
        priceOptionsDiv.innerHTML = `
          <button type="button" class="btn btn-ghost btn-sm" id="btn-price-club" style="padding:0.2rem 0.5rem; font-size:0.75rem; border:1px solid ${hasActiveMemb ? 'var(--gold-accent)' : 'var(--border-color)'}; color:${hasActiveMemb ? 'var(--gold-accent)' : 'inherit'}">
            🍷 Borra Club: ${formatCurrency(pClub)}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-price-public" style="padding:0.2rem 0.5rem; font-size:0.75rem; border:1px solid ${!hasActiveMemb ? 'var(--gold-accent)' : 'var(--border-color)'}; color:${!hasActiveMemb ? 'var(--gold-accent)' : 'inherit'}">
            👥 Público: ${formatCurrency(pPublico)}
          </button>
        `;

        document.getElementById('btn-price-club').addEventListener('click', () => {
          precioUnitInput.value = pClub;
          updateTotal();
        });
        document.getElementById('btn-price-public').addEventListener('click', () => {
          precioUnitInput.value = pPublico;
          updateTotal();
        });
      }
    }

    function updateTotal() {
      const cant = parseInt(cantidadInput.value, 10) || 0;
      const pu = parseFloat(precioUnitInput.value) || 0;
      totalCalcInput.value = formatCurrency(cant * pu);
    }

    cliSelect.addEventListener('change', () => {
      updateMembresiaOptions();
      calculatePriceSuggestion();
    });
    artSelect.addEventListener('change', calculatePriceSuggestion);
    cantidadInput.addEventListener('input', updateTotal);
    precioUnitInput.addEventListener('input', updateTotal);

    calculatePriceSuggestion();

    function updateMembresiaOptions() {
      const cliId = cliSelect.value;
      const cli = state.clientes.find(c => String(c.id) === String(cliId));
      const today = document.getElementById('sal-fecha').value;
      const assignedContainer = document.getElementById('sal-cliente-membresia-assigned');

      const assignedTipo = getClienteMembresiaTipo(cli);
      if (assignedContainer) {
        if (assignedTipo === 'Élite') {
          assignedContainer.innerHTML = `<span class="badge badge-warning" style="font-size:0.85rem; padding:0.4rem 0.7rem">👑 Membresía Asignada: ÉLITE</span>`;
        } else if (assignedTipo === 'Selección') {
          assignedContainer.innerHTML = `<span class="badge badge-info" style="font-size:0.85rem; padding:0.4rem 0.7rem">🍷 Membresía Asignada: SELECCIÓN</span>`;
        } else if (assignedTipo) {
          assignedContainer.innerHTML = `<span class="badge badge-secondary" style="font-size:0.85rem; padding:0.4rem 0.7rem">Membresía Asignada: ${assignedTipo.toUpperCase()}</span>`;
        } else {
          assignedContainer.innerHTML = `<span class="badge badge-secondary" style="font-size:0.85rem; padding:0.4rem 0.7rem; opacity:0.85">⚠️ Sin Membresía Asignada</span>`;
        }
      }

      const vigentes = state.membresias.filter(m => isMembresiaVigente(m, today));

      if (vigentes.length === 0) {
        membSelect.innerHTML = `<option value="">No hay membresías vigentes a la fecha</option>`;
        membInfoDiv.innerHTML = '<span class="text-rose">Sin membresías activas en el rango de fechas</span>';
        return;
      }

      let defaultMembId = '';
      if (cli) {
        const exactMatch = vigentes.find(m => String(m.id) === String(cli.membresiaId));
        if (exactMatch) {
          defaultMembId = exactMatch.id;
        } else if (assignedTipo) {
          const typeMatch = vigentes.find(m => (m.tipo || 'Selección').toLowerCase() === assignedTipo.toLowerCase());
          if (typeMatch) defaultMembId = typeMatch.id;
        }
      }

      membSelect.innerHTML = vigentes.map(m => {
        const isSelected = defaultMembId ? String(m.id) === String(defaultMembId) : false;
        return `
          <option value="${m.id}" ${isSelected ? 'selected' : ''}>
            [${m.tipo || 'Selección'}] ${m.codigo} - ${m.descripcion} (${formatCurrency(m.precio || 0)}) ${isSelected ? '(Coincide con cliente)' : ''}
          </option>
        `;
      }).join('');

      onMembresiaChange();
    }

    function onMembresiaChange() {
      const membId = membSelect.value;
      const memb = state.membresias.find(m => String(m.id) === String(membId));
      if (memb) {
        const calc = getMembresiaCalculations(memb);
        const wineList = calc.items.map(i => {
          const art = state.articulos.find(a => String(a.id) === String(i.articuloId));
          const artStock = art ? getArticuloMetrics(art.id).stock : 0;
          const artName = art ? `${art.bodega} ${art.etiqueta}${art.cepa ? ' (' + art.cepa + ')' : ''}` : 'Vino';
          const stockColor = artStock >= i.cantidad ? 'var(--emerald)' : 'var(--rose)';
          return `<li><strong>${i.cantidad}x ${artName}</strong> (Stock disponible: <span style="color:${stockColor}">${artStock} bot.</span>)</li>`;
        }).join('');

        membInfoDiv.innerHTML = `
          <div style="margin-bottom:0.4rem"><strong>Tipo: ${memb.tipo || 'Selección'} | Precio: ${formatCurrency(memb.precio || 0)} | Total botellas: ${calc.totalBotellas}</strong></div>
          <ul style="padding-left:1.2rem; margin:0">${wineList}</ul>
        `;
      } else {
        membInfoDiv.innerHTML = 'Seleccione una membresía';
      }
    }

    membSelect.addEventListener('change', onMembresiaChange);
    document.getElementById('sal-fecha').addEventListener('change', () => {
      updateMembresiaOptions();
      calculatePriceSuggestion();
    });

    Array.from(radiosTipo).forEach(radio => {
      radio.addEventListener('change', () => {
        if (radio.value === 'MEMBRESIA') {
          secBotella.style.display = 'none';
          secMembresia.style.display = 'block';
          updateMembresiaOptions();
        } else {
          secBotella.style.display = 'block';
          secMembresia.style.display = 'none';
        }
      });
    });

    document.getElementById('form-salida').addEventListener('submit', (e) => {
      e.preventDefault();
      const clienteId = cliSelect.value;
      const rawFecha = document.getElementById('sal-fecha').value;
      let fecha = rawFecha ? rawFecha.replace('T', ' ') : getFormattedTimestamp();
      if (fecha.length === 16) fecha += ':00';
      const tipoVenta = document.querySelector('input[name="tipoVenta"]:checked').value;
      const cli = state.clientes.find(c => String(c.id) === String(clienteId));

      if (!clienteId) {
        showToast('Seleccione un cliente', 'error');
        return;
      }

      const isPagado = document.getElementById('sal-pagado') ? document.getElementById('sal-pagado').checked : true;
      const isEntregado = document.getElementById('sal-entregado') ? document.getElementById('sal-entregado').checked : true;

      if (tipoVenta === 'BOTELLA') {
        const articuloId = artSelect.value;
        const cantidadBotellas = parseInt(document.getElementById('sal-cantidad').value, 10) || 0;
        const precioUnitario = parseFloat(precioUnitInput.value) || 0;
        const art = state.articulos.find(a => String(a.id) === String(articuloId));

        if (!articuloId) {
          showToast('Seleccione un vino', 'error');
          return;
        }
        if (cantidadBotellas <= 0) {
          showToast('La cantidad debe ser mayor a 0', 'error');
          return;
        }

        const metrics = getArticuloMetrics(articuloId);
        if (metrics.stock < cantidadBotellas) {
          showToast(`Stock insuficiente. Disponible: ${metrics.stock} bot. Requerido: ${cantidadBotellas} bot.`, 'error');
          return;
        }

        const latestEntrada = (state.entradas || []).filter(e => String(e.articuloId) === String(articuloId)).sort((a, b) => Number(b.numeroCompra) - Number(a.numeroCompra))[0];
        const pPublico = latestEntrada ? (Number(latestEntrada.precioVentaPublico) || 0) : 0;
        const pClub = latestEntrada ? (Number(latestEntrada.precioVentaClub) || 0) : 0;

        const fifo = calculateFifoConsumption(articuloId, cantidadBotellas, precioUnitario, null, fecha);

        state.salidas.push({
          id: generateUniqueId('sal'),
          fecha,
          clienteId,
          tipoVenta: 'BOTELLA',
          articuloId,
          cepa: art ? art.cepa : '',
          cantidadBotellas,
          precioUnitario,
          precioVentaPublico: pPublico,
          precioVentaClub: pClub,
          costoTotalFifo: fifo.costoTotalFifo,
          gananciaNominal: fifo.gananciaNominal,
          lotesDetalle: fifo.lotesDetalle,
          pagado: isPagado,
          entregado: isEntregado
        });

        logAuditoria('Salidas', 'Venta por Botella', `Venta de ${cantidadBotellas} botellas a cliente ${cli ? cli.nombre + ' ' + cli.apellido : 'Cliente'}`);

        if (!isPagado || !isEntregado) {
          showToast(`Venta registrada. ${cantidadBotellas} botellas descontadas del stock (En Salidas Pendientes).`, 'info');
        } else {
          showToast(`Venta por botella registrada. ${cantidadBotellas} botellas descontadas del stock.`, 'success');
        }

      } else {
        const membresiaId = membSelect.value;
        const memb = state.membresias.find(m => String(m.id) === String(membresiaId));

        if (!memb) {
          showToast('Seleccione una membresía vigente válida', 'error');
          return;
        }

        const calc = getMembresiaCalculations(memb);

        for (const item of calc.items) {
          const metrics = getArticuloMetrics(item.articuloId);
          if (metrics.stock < item.cantidad) {
            const art = state.articulos.find(a => String(a.id) === String(item.articuloId));
            const artName = art ? `${art.bodega} ${art.etiqueta}` : 'Vino';
            showToast(`Stock insuficiente para ${artName}. Requerido: ${item.cantidad} bot., Disponible: ${metrics.stock} bot.`, 'error');
            return;
          }
        }

        const unitPricePerBottle = calc.totalBotellas > 0 ? (calc.precio / calc.totalBotellas) : 0;
        const transactionGroupId = Date.now().toString();
        calc.items.forEach((item, idx) => {
          const fifo = calculateFifoConsumption(item.articuloId, item.cantidad, unitPricePerBottle, null, fecha);
          const itemArt = state.articulos.find(a => String(a.id) === String(item.articuloId));

          state.salidas.push({
            id: generateUniqueId(`sal-${transactionGroupId}`),
            fecha,
            clienteId,
            tipoVenta: 'MEMBRESIA',
            articuloId: item.articuloId,
            cepa: itemArt ? itemArt.cepa : '',
            membresiaId: memb.id,
            cantidadBotellas: item.cantidad,
            precioUnitario: unitPricePerBottle,
            detalle: `[${memb.tipo || 'Selección'} - ${memb.codigo}] ${memb.descripcion}`,
            costoTotalFifo: fifo.costoTotalFifo,
            gananciaNominal: fifo.gananciaNominal,
            lotesDetalle: fifo.lotesDetalle,
            pagado: isPagado,
            entregado: isEntregado
          });
        });

        logAuditoria('Salidas', 'Venta por Membresía', `Venta de Membresía ${memb.tipo} ${memb.codigo} (${calc.totalBotellas} botellas) a cliente ${cli ? cli.nombre + ' ' + cli.apellido : 'Cliente'}`);

        if (!isPagado || !isEntregado) {
          showToast(`Venta por Membresía registrada. ${calc.totalBotellas} botellas descontadas del stock (En Salidas Pendientes).`, 'info');
        } else {
          showToast(`Venta por Membresía registrada. ${calc.totalBotellas} botellas descontadas del stock!`, 'success');
        }
      }

      saveState();
      closeModal();
      renderAllViews();
    });
  };

  window.deleteSalida = function (id) {
    const s = state.salidas.find(sal => String(sal.id) === String(id));
    if (confirm('¿Desea eliminar esta venta? El stock correspondiente se devolverá a la cava.')) {
      state.salidas = state.salidas.filter(sal => String(sal.id) !== String(id));
      logAuditoria('Salidas', 'Eliminación de Venta', `Se anuló la venta de ${s ? s.cantidadBotellas + ' botellas' : id} y se restauró el stock`);
      saveState();
      renderAllViews();
      showToast('Venta eliminada. Stock actualizado.', 'success');
    }
  };

  // --- SMART CSV PARSER ENGINE ---

  function smartParseCSV(text) {
    text = text.replace(/^\uFEFF/, '').trim();
    if (!text) return [];

    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
    if (lines.length === 0) return [];

    const firstLine = lines[0];
    let delimiter = ',';
    const semiCount = (firstLine.match(/;/g) || []).length;
    const commaCount = (firstLine.match(/,/g) || []).length;
    const tabCount = (firstLine.match(/\t/g) || []).length;

    if (semiCount > commaCount && semiCount >= tabCount) {
      delimiter = ';';
    } else if (tabCount > commaCount && tabCount > semiCount) {
      delimiter = '\t';
    }

    function splitLine(line) {
      const values = [];
      let currentVal = '';
      let insideQuotes = false;

      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (char === '"') {
          insideQuotes = !insideQuotes;
        } else if (char === delimiter && !insideQuotes) {
          values.push(currentVal.trim().replace(/^"|"$/g, ''));
          currentVal = '';
        } else {
          currentVal += char;
        }
      }
      values.push(currentVal.trim().replace(/^"|"$/g, ''));
      return values;
    }

    const rawHeaders = splitLine(lines[0]);
    const normalizedHeaders = rawHeaders.map(h => 
      h.toLowerCase()
       .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
       .replace(/[^a-z0-9]/g, '')
    );

    const knownKeys = ['nombre', 'proveedor', 'bodega', 'etiqueta', 'cepa', 'telefono', 'email', 'cliente', 'apellido', 'uxb', 'precio', 'cajas', 'tipo', 'membresia'];
    const hasHeader = normalizedHeaders.some(h => knownKeys.includes(h));

    const rows = [];
    const startIndex = hasHeader ? 1 : 0;

    for (let i = startIndex; i < lines.length; i++) {
      const vals = splitLine(lines[i]);
      if (vals.length === 0 || (vals.length === 1 && !vals[0])) continue;

      const rowObj = {};
      if (hasHeader) {
        normalizedHeaders.forEach((h, idx) => {
          rowObj[h] = vals[idx] || '';
        });
      }
      rowObj._raw = vals;
      rows.push(rowObj);
    }

    return rows;
  }

  function getOrCreateSupplierByName(provName) {
    if (!provName || !provName.trim()) return null;
    const cleanName = provName.trim();
    
    let match = state.proveedores.find(p => p.nombre.toLowerCase().trim() === cleanName.toLowerCase());
    if (!match) {
      match = state.proveedores.find(p => p.nombre.toLowerCase().includes(cleanName.toLowerCase()) || cleanName.toLowerCase().includes(p.nombre.toLowerCase()));
    }

    if (!match) {
      const newProv = {
        id: generateUniqueId('prov'),
        nombre: cleanName,
        telefono: '',
        email: ''
      };
      state.proveedores.push(newProv);
      logAuditoria('Proveedores', 'Alta Automática por CSV', `Se registró al proveedor ${cleanName} al procesar artículos`);
      return newProv;
    }

    return match;
  }

  // 1. CSV Import Proveedores
  function readCsvFileSmart(file, callback) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (evt) {
      let text = evt.target.result || '';
      if (text.includes('\ufffd')) {
        const readerIso = new FileReader();
        readerIso.onload = function (evtIso) {
          callback(evtIso.target.result || '');
        };
        readerIso.readAsText(file, 'ISO-8859-1');
      } else {
        callback(text);
      }
    };
    reader.readAsText(file, 'UTF-8');
  }

  // 1. CSV Import Proveedores
  document.getElementById('csv-proveedores-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    readCsvFileSmart(file, (content) => {
      try {
        const rows = smartParseCSV(content);
        let count = 0;

        rows.forEach(r => {
          const nombre = r.nombre || r.proveedor || r.razonsocial || r.empresa || (r._raw ? r._raw[0] : '');
          const telefono = r.telefono || r.tel || r.celular || (r._raw ? r._raw[1] : '');
          const email = r.email || r.mail || r.correo || (r._raw ? r._raw[2] : '');

          if (nombre && nombre.trim().length > 0) {
            getOrCreateSupplierByName(nombre.trim());
            const prov = state.proveedores.find(p => p.nombre.toLowerCase().trim() === nombre.trim().toLowerCase());
            if (prov) {
              if (telefono) prov.telefono = telefono.trim();
              if (email) prov.email = email.trim();
            }
            count++;
          }
        });

        if (count > 0) {
          logAuditoria('Proveedores', 'Importación Masiva CSV', `Se cargaron ${count} proveedores desde archivo CSV`);
          saveState();
          renderAllViews();
          showToast(`Importación exitosa: ${count} proveedores cargados/actualizados`, 'success');
        } else {
          showToast('No se pudieron encontrar filas válidas de proveedores', 'error');
        }
      } catch (err) {
        showToast('Error procesando el archivo CSV de proveedores', 'error');
      }
    });
    e.target.value = '';
  });

  // 2. CSV Import Artículos (Multi-Supplier Association)
  document.getElementById('csv-articulos-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    readCsvFileSmart(file, (content) => {
      try {
        const rows = smartParseCSV(content);
        let rowsProcessedCount = 0;

        rows.forEach(r => {
          const bodega = r.bodega || (r._raw ? r._raw[0] : '');
          const etiqueta = r.etiqueta || r.marca || (r._raw ? r._raw[1] : '');
          const cepa = r.cepa || r.varietal || (r._raw ? r._raw[2] : 'Varietal');
          const uxb = parseInt(r.uxb || r.bulto || (r._raw ? r._raw[3] : 6), 10) || 6;
          const provsRaw = r.proveedores || r.proveedor || (r._raw ? r._raw[4] : '');

          if (bodega && etiqueta) {
            rowsProcessedCount++;

            const provNames = provsRaw ? provsRaw.split(/[|;]/).map(n => n.trim()).filter(Boolean) : [];
            const provIds = [];

            provNames.forEach(name => {
              const prov = getOrCreateSupplierByName(name);
              if (prov && !provIds.includes(prov.id)) {
                provIds.push(prov.id);
              }
            });

            let existingArt = state.articulos.find(a => 
              a.bodega.toLowerCase().trim() === bodega.toLowerCase().trim() &&
              a.etiqueta.toLowerCase().trim() === etiqueta.toLowerCase().trim() &&
              a.cepa.toLowerCase().trim() === cepa.toLowerCase().trim()
            );

            if (existingArt) {
              provIds.forEach(pid => {
                if (!(existingArt.proveedoresIds || []).includes(pid)) {
                  existingArt.proveedoresIds.push(pid);
                }
              });
              if (uxb) existingArt.uxb = uxb;
              if (cepa && cepa !== 'Varietal') existingArt.cepa = cepa;
            } else {
              const newArt = {
                id: generateUniqueId('art'),
                bodega: bodega.trim(),
                etiqueta: etiqueta.trim(),
                cepa: cepa.trim(),
                uxb: uxb,
                proveedoresIds: provIds
              };
              state.articulos.push(newArt);
            }
          }
        });

        if (rowsProcessedCount > 0) {
          logAuditoria('Artículos', 'Importación Masiva CSV', `Procesadas ${rowsProcessedCount} filas de artículos con asociación a ArticuloProveedores`);
          saveState();
          renderAllViews();
          showToast(`Importación exitosa: ${rowsProcessedCount} filas procesadas (${state.articulos.length} artículos en catálogo)`, 'success');
        } else {
          showToast('No se encontraron artículos válidos en el archivo', 'error');
        }
      } catch (err) {
        showToast('Error procesando el archivo CSV de artículos', 'error');
      }
    });
    e.target.value = '';
  });

  // 3. CSV Import Clientes (Soporta matching por Tipo de Membresía: Selección / Élite)
  document.getElementById('csv-clientes-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    readCsvFileSmart(file, (content) => {
      try {
        const rows = smartParseCSV(content);
        let count = 0;

        rows.forEach(r => {
          const nombre = r.nombre || (r._raw ? r._raw[0] : '');
          const apellido = r.apellido || (r._raw ? r._raw[1] : '');
          const telefono = r.telefono || r.tel || (r._raw ? r._raw[2] : '');
          const contacto = r.contacto || r.personacontacto || r.nota || (r._raw ? r._raw[3] : '');
          const fechaNacimiento = r.fechanacimiento || r.cumpleanos || r.fechanac || (r._raw ? r._raw[4] : '');
          const provincia = r.provincia || (r._raw ? r._raw[5] : '');
          const localidad = r.localidad || (r._raw ? r._raw[6] : '');
          const direccion = r.direccion || (r._raw ? r._raw[7] : '');
          const membVal = (r.tipomembresia || r.membresia || r.tipo || (r._raw ? r._raw[8] : '')).trim();

          if (nombre && apellido) {
            let memb = null;

            if (membVal) {
              const cleanVal = membVal.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

              // 1. Coincidencia por Tipo de Membresía (Élite / Selección / etc.)
              memb = state.membresias.find(m => {
                const normTipo = (m.tipo || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                return normTipo === cleanVal;
              });

              // 2. Coincidencia por Código de membresía
              if (!memb) {
                memb = state.membresias.find(m => m.codigo.toLowerCase().trim() === membVal.toLowerCase());
              }

              // 3. Coincidencia por Descripción
              if (!memb) {
                memb = state.membresias.find(m => {
                  const normDesc = (m.descripcion || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                  return normDesc.includes(cleanVal);
                });
              }
            }

            state.clientes.push({
              id: generateUniqueId('cli'),
              nombre: nombre.trim(),
              apellido: apellido.trim(),
              telefono: telefono.trim(),
              contacto: contacto.trim(),
              fechaNacimiento: fechaNacimiento.trim(),
              provincia: provincia.trim(),
              localidad: localidad.trim(),
              direccion: direccion.trim(),
              membresiaId: memb ? memb.id : ''
            });
            count++;
          }
        });

        if (count > 0) {
          logAuditoria('Clientes', 'Importación Masiva CSV', `Se importaron ${count} clientes asignando tipo/código de membresía`);
          saveState();
          renderAllViews();
          showToast(`Importación exitosa: ${count} clientes cargados desde CSV`, 'success');
        } else {
          showToast('No se encontraron clientes válidos en el archivo', 'error');
        }
      } catch (err) {
        showToast('Error procesando el archivo CSV de clientes', 'error');
      }
    });
    e.target.value = '';
  });

  // 4. CSV Import Entradas / Compras (Transaccional con Validación Estricta)
  document.getElementById('csv-entradas-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    readCsvFileSmart(file, (content) => {
      try {
        const rows = smartParseCSV(content);
        if (rows.length === 0) {
          showToast('El archivo CSV está vacío o no tiene registros válidos.', 'error');
          return;
        }

        const pendingEntries = [];
        let lastNum = state.entradas.reduce((max, ent) => Math.max(max, Number(ent.numeroCompra) || 0), 0);

        // FASE 1: VALIDACIÓN TRANSACCIONAL DE TODAS LAS FILAS
        for (let idx = 0; idx < rows.length; idx++) {
          const r = rows[idx];
          const lineNum = idx + 2; // Considerando fila de encabezado
          const raw = r._raw || [];

          let bodega = r.bodega || '';
          let etiqueta = r.etiqueta || '';
          let cepaCsv = r.cepa || '';
          let provNombre = r.nombreproveedor || r.proveedor || '';
          let cajas = 1;
          let precioCaja = 0;
          let costoAdicCaja = 0;
          let fecha = r.fecha || '';
          let precioVentaPublico = parseFloat(r.precioventapublico || r.preciopublico || '0') || 0;
          let precioVentaClub = parseFloat(r.precioventaclub || r.precioclub || r.precioborraclub || '0') || 0;

          if (raw.length >= 10) {
            bodega = bodega || raw[0] || '';
            etiqueta = etiqueta || raw[1] || '';
            cepaCsv = cepaCsv || raw[2] || '';
            provNombre = provNombre || raw[3] || '';
            cajas = parseInt(r.cantidadcajas || r.cajas || raw[4] || '1', 10) || 1;
            precioCaja = parseFloat(r.preciocaja || r.precio || raw[5] || '0') || 0;
            costoAdicCaja = parseFloat(r.costoadicionalcaja || r.costoadicional || raw[6] || '0') || 0;
            fecha = fecha || raw[7] || new Date().toISOString().split('T')[0];
            precioVentaPublico = parseFloat(r.precioventapublico || r.preciopublico || raw[8] || '0') || 0;
            precioVentaClub = parseFloat(r.precioventaclub || r.precioclub || r.precioborraclub || raw[9] || '0') || 0;
          } else if (raw.length === 8 || raw.length === 9) {
            bodega = bodega || raw[0] || '';
            etiqueta = etiqueta || raw[1] || '';
            cepaCsv = cepaCsv || raw[2] || '';
            provNombre = provNombre || raw[3] || '';
            cajas = parseInt(r.cantidadcajas || r.cajas || raw[4] || '1', 10) || 1;
            precioCaja = parseFloat(r.preciocaja || r.precio || raw[5] || '0') || 0;
            costoAdicCaja = parseFloat(r.costoadicionalcaja || r.costoadicional || raw[6] || '0') || 0;
            fecha = fecha || raw[7] || new Date().toISOString().split('T')[0];
            if (raw.length === 9) {
              precioVentaPublico = parseFloat(r.precioventapublico || r.preciopublico || raw[8] || '0') || 0;
            }
          } else if (raw.length === 7) {
            bodega = bodega || raw[0] || '';
            etiqueta = etiqueta || raw[1] || '';
            provNombre = provNombre || raw[2] || '';
            cajas = parseInt(r.cantidadcajas || r.cajas || raw[3] || '1', 10) || 1;
            precioCaja = parseFloat(r.preciocaja || r.precio || raw[4] || '0') || 0;
            costoAdicCaja = parseFloat(r.costoadicionalcaja || r.costoadicional || raw[5] || '0') || 0;
            fecha = fecha || raw[6] || new Date().toISOString().split('T')[0];
          } else {
            bodega = bodega || raw[0] || '';
            etiqueta = etiqueta || raw[1] || '';
            provNombre = provNombre || raw[3] || raw[2] || '';
            cajas = parseInt(r.cantidadcajas || r.cajas || raw[4] || raw[3] || '1', 10) || 1;
            precioCaja = parseFloat(r.preciocaja || r.precio || raw[5] || raw[4] || '0') || 0;
            costoAdicCaja = parseFloat(r.costoadicionalcaja || r.costoadicional || raw[6] || raw[5] || '0') || 0;
            fecha = fecha || raw[7] || raw[6] || new Date().toISOString().split('T')[0];
            precioVentaPublico = parseFloat(r.precioventapublico || r.preciopublico || raw[8] || '0') || 0;
            precioVentaClub = parseFloat(r.precioventaclub || r.precioclub || r.precioborraclub || raw[9] || '0') || 0;
          }

          bodega = (bodega || '').trim();
          etiqueta = (etiqueta || '').trim();
          provNombre = (provNombre || '').trim();

          if (!bodega || !etiqueta) {
            showToast(`Error en la fila ${lineNum}: Faltan datos de Bodega o Etiqueta. Importación cancelada.`, 'error');
            return;
          }

          // 1) VALIDACIÓN DE ARTÍCULO (Coincidencia exacta de Bodega + Etiqueta)
          const art = state.articulos.find(a => 
            a.bodega.toLowerCase().trim() === bodega.toLowerCase() &&
            a.etiqueta.toLowerCase().trim() === etiqueta.toLowerCase()
          );

          if (!art) {
            showToast(`Error en la fila ${lineNum}: El artículo "${bodega} - ${etiqueta}" no existe en el catálogo. Importación cancelada.`, 'error');
            return;
          }

          // 2) VALIDACIÓN DE PROVEEDOR (Debe existir previamente en el sistema)
          if (!provNombre) {
            showToast(`Error en la fila ${lineNum}: No se especificó el proveedor para "${bodega} - ${etiqueta}". Importación cancelada.`, 'error');
            return;
          }

          const prov = state.proveedores.find(p => p.nombre.toLowerCase().trim() === provNombre.toLowerCase());
          if (!prov) {
            showToast(`Error en la fila ${lineNum}: El proveedor "${provNombre}" no existe en el sistema. Importación cancelada.`, 'error');
            return;
          }

          // 3) VALIDACIÓN DE AUTORIZACIÓN (El proveedor debe estar asociado al artículo)
          const isAutorizado = (art.proveedoresIds || []).some(pid => String(pid) === String(prov.id));
          if (!isAutorizado) {
            showToast(`Error en la fila ${lineNum}: El proveedor "${prov.nombre}" no está autorizado para el artículo "${art.bodega} - ${art.etiqueta}". Importación cancelada.`, 'error');
            return;
          }

          // Si pasa todas las validaciones de esta fila, se prepara el objeto
          lastNum++;
          const uxb = Number(art.uxb) || 1;
          pendingEntries.push({
            id: generateUniqueId('ent'),
            numeroCompra: lastNum,
            articuloId: art.id,
            cepa: cepaCsv || art.cepa,
            proveedorId: prov.id,
            cantidadCajas: cajas,
            unidadesSumadas: cajas * uxb,
            precioCaja: precioCaja,
            costoAdicionalCaja: costoAdicCaja,
            precioVentaPublico: precioVentaPublico,
            precioVentaClub: precioVentaClub,
            fecha: fecha || new Date().toISOString().split('T')[0],
            unidadEntrada: 'CAJA'
          });
        }

        // FASE 2: INSERCIÓN TRANSACCIONAL SÓLO SI TODAS LAS FILAS SON VÁLIDAS
        state.entradas.push(...pendingEntries);
        logAuditoria('Entradas', 'Importación Masiva CSV', `Se cargaron ${pendingEntries.length} compras de stock válidas desde CSV`);
        saveState();
        renderAllViews();
        showToast(`Importación exitosa: ${pendingEntries.length} compras registradas desde CSV.`, 'success');

      } catch (err) {
        showToast('Error procesando el archivo CSV de compras', 'error');
      }
    });
    e.target.value = '';
  });

  // 5. CSV Import Salidas / Ventas
  document.getElementById('csv-salidas-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    readCsvFileSmart(file, (content) => {
      try {
        const rows = smartParseCSV(content);
        if (rows.length === 0) {
          showToast('El archivo CSV de ventas está vacío o no es válido', 'error');
          return;
        }

        let count = 0;
        rows.forEach(r => {
          const cliNameStr = r.cliente || r.clientenombre || r.cliente_nombre || r.nombrecliente || r.nombre || '';
          const bodegaCsv = r.bodega || '';
          const etiquetaCsv = r.etiqueta || '';
          const cantBotellas = parseInt(r.cantidadbotellas || r.cantidad || r.botellas || r.cant || '1', 10) || 1;
          const precioUnit = parseFloat(r.preciounitario || r.precio_unitario || r.precioventa || r.precio || '0') || 0;
          const precioPublico = parseFloat(r.precioventapublico || r.precio_venta_publico || r.preciopublico || '0') || 0;
          const precioClub = parseFloat(r.precioventaclub || r.precio_venta_club || r.precioclub || '0') || 0;
          const rawFecha = r.fecha || r.fechaventa || r.fecha_venta || getFormattedTimestamp();

          let cli = state.clientes.find(c => {
            const fullName = `${c.nombre} ${c.apellido}`.toLowerCase().trim();
            const revName = `${c.apellido} ${c.nombre}`.toLowerCase().trim();
            const target = cliNameStr.toLowerCase().trim();
            return target && (fullName.includes(target) || revName.includes(target) || target.includes(c.nombre.toLowerCase()));
          });

          if (!cli && cliNameStr.trim()) {
            const parts = cliNameStr.trim().split(/\s+/);
            const nombre = parts[0] || 'Cliente';
            const apellido = parts.slice(1).join(' ') || 'General';
            cli = {
              id: generateUniqueId('cli'),
              nombre,
              apellido,
              telefono: '',
              provincia: '',
              localidad: '',
              direccion: '',
              membresiaId: ''
            };
            state.clientes.push(cli);
          }

          let art = state.articulos.find(a => {
            const matchBod = !bodegaCsv || a.bodega.toLowerCase().trim() === bodegaCsv.toLowerCase().trim();
            const matchEtiq = !etiquetaCsv || a.etiqueta.toLowerCase().trim() === etiquetaCsv.toLowerCase().trim();
            return matchBod && matchEtiq;
          });

          if (!art && state.articulos.length > 0) {
            art = state.articulos[0];
          }

          if (cli && art) {
            let fecha = rawFecha.replace('T', ' ');
            if (fecha.length === 10) fecha += ' 12:00:00';

            const latestEntrada = (state.entradas || []).filter(ent => String(ent.articuloId) === String(art.id)).sort((a, b) => Number(b.numeroCompra) - Number(a.numeroCompra))[0];
            const pPub = precioPublico > 0 ? precioPublico : (latestEntrada ? (Number(latestEntrada.precioVentaPublico) || 0) : 0);
            const pClub = precioClub > 0 ? precioClub : (latestEntrada ? (Number(latestEntrada.precioVentaClub) || 0) : 0);
            const pUnit = precioUnit > 0 ? precioUnit : (cli.membresiaId ? (pClub > 0 ? pClub : pPub) : (pPub > 0 ? pPub : pClub));

            state.salidas.push({
              id: generateUniqueId('sal'),
              fecha,
              clienteId: cli.id,
              tipoVenta: 'BOTELLA',
              articuloId: art.id,
              cantidadBotellas: cantBotellas,
              precioUnitario: pUnit,
              precioVentaPublico: pPub,
              precioVentaClub: pClub,
              detalle: `${art.bodega} - ${art.etiqueta}`
            });
            count++;
          }
        });

        if (count > 0) {
          logAuditoria('Salidas', 'Importación Masiva CSV', `Se registraron ${count} ventas desde CSV`);
          saveState();
          renderAllViews();
          showToast(`Importación exitosa: ${count} ventas/salidas registradas desde CSV`, 'success');
        } else {
          showToast('No se pudieron emparejar las ventas con clientes y vinos existentes', 'error');
        }
      } catch (err) {
        showToast('Error procesando el archivo CSV de ventas', 'error');
      }
    });
    e.target.value = '';
  });

  // 6. JSON Backup Export & Import
  const btnExportJson = document.getElementById('btn-export-json');
  if (btnExportJson) {
    btnExportJson.addEventListener('click', () => {
      try {
        const jsonStr = JSON.stringify(state, null, 2);
        const blob = new Blob([jsonStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `BORRA_CavaControl_Backup_${new Date().toISOString().split('T')[0]}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast('Backup JSON generado y descargado con éxito', 'success');
      } catch (err) {
        showToast('Error al exportar el backup JSON', 'error');
      }
    });
  }

  const importJsonFile = document.getElementById('import-json-file');
  if (importJsonFile) {
    importJsonFile.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = function (evt) {
        try {
          const importedData = JSON.parse(evt.target.result);
          if (!importedData || typeof importedData !== 'object' || !Array.isArray(importedData.articulos) || !Array.isArray(importedData.proveedores)) {
            showToast('El archivo seleccionado no es un backup JSON válido de BORRA CavaControl', 'error');
            return;
          }

          if (!confirm('⚠️ ¿ESTÁS SEGURO de restaurar la base de datos desde este backup?\n\nEsta acción reemplazará TODOS los datos actuales (Artículos, Stock, Ventas, Clientes, Membresías) con la información del respaldo.')) {
            return;
          }

          state = importedData;
          if (!Array.isArray(state.usuarios)) state.usuarios = [];
          if (!Array.isArray(state.auditoriaLogs)) state.auditoriaLogs = [];
          normalizeMembresias(state.membresias);
          logAuditoria('Sistema', 'Restauración de Backup JSON', 'Se restauró la base de datos completa desde un archivo de respaldo JSON');
          saveState();
          renderAllViews();
          showToast('¡Base de datos restaurada exitosamente desde el backup!', 'success');
        } catch (err) {
          showToast('Error al leer o procesar el archivo JSON de backup', 'error');
        }
      };
      reader.readAsText(file, 'UTF-8');
      e.target.value = '';
    });
  }

  // --- LOGIN EVENT LISTENERS ---
  const formLogin = document.getElementById('form-login');
  if (formLogin) {
    formLogin.addEventListener('submit', (e) => {
      e.preventDefault();
      performLogin();
    });
  }

  const btnLoginSubmit = document.getElementById('btn-login-submit');
  if (btnLoginSubmit) {
    btnLoginSubmit.addEventListener('click', (e) => {
      e.preventDefault();
      performLogin();
    });
  }

  ['login-email', 'login-password'].forEach(id => {
    const input = document.getElementById(id);
    if (input) {
      input.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          performLogin();
        }
      });
    }
  });

  document.getElementById('btn-logout').addEventListener('click', logoutUser);

  // --- UTILS & LISTENERS ---

  function formatCurrency(val) {
    return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(val || 0);
  }

  function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `
      <i data-lucide="${type === 'success' ? 'check-circle' : 'alert-circle'}"></i>
      <span>${message}</span>
    `;
    container.appendChild(toast);
    requestAnimationFrame(() => {
      if (window.lucide) window.lucide.createIcons({ scope: toast });
    });

    setTimeout(() => {
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      const isModalOpen = modalOverlay && modalOverlay.classList.contains('active');
      if (!isModalOpen && !syncTimeout && !isSyncing) {
        loadState();
      }
    }
  });

  document.getElementById('btn-add-proveedor').addEventListener('click', () => window.openProveedorForm());
  document.getElementById('btn-add-articulo').addEventListener('click', () => window.openArticuloForm());
  document.getElementById('btn-add-membresia').addEventListener('click', () => window.openMembresiaForm());
  document.getElementById('btn-add-cliente').addEventListener('click', () => window.openClienteForm());
  document.getElementById('btn-add-entrada').addEventListener('click', () => window.openEntradaForm());
  document.getElementById('btn-add-salida').addEventListener('click', () => window.openSalidaForm());

  // Debounced search input filters (150ms delay)
  let searchDebounceTimeout = null;
  [
    'search-membresias', 'filter-membresias-tipo', 'filter-membresias-estado',
    'search-proveedores',
    'search-clientes', 'filter-clientes-provincia', 'filter-clientes-membresia',
    'search-articulos', 'filter-articulos-proveedor', 'filter-articulos-costo-min', 'filter-articulos-costo-max',
    'search-entradas', 'filter-entradas-proveedor', 'filter-entradas-desde', 'filter-entradas-hasta', 'sort-entradas-by',
    'search-stock', 'filter-stock-estado', 'filter-stock-membresia', 'filter-stock-costo-min', 'filter-stock-costo-max',
    'search-salidas', 'filter-salidas-cliente', 'filter-salidas-tipo', 'filter-salidas-estado', 'filter-salidas-membresia', 'filter-salidas-desde', 'filter-salidas-hasta', 'sort-salidas-by',
    'search-auditoria', 'filter-auditoria-modulo'
  ].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', () => {
        if (searchDebounceTimeout) clearTimeout(searchDebounceTimeout);
        searchDebounceTimeout = setTimeout(() => {
          renderAllViews();
        }, 150);
      });
      el.addEventListener('change', () => {
        renderAllViews();
      });
    }
  });

  const btnClearEntradas = document.getElementById('btn-clear-filter-entradas');
  if (btnClearEntradas) {
    btnClearEntradas.addEventListener('click', () => {
      document.getElementById('search-entradas').value = '';
      const p = document.getElementById('filter-entradas-proveedor'); if (p) p.value = '';
      const d = document.getElementById('filter-entradas-desde'); if (d) d.value = '';
      const h = document.getElementById('filter-entradas-hasta'); if (h) h.value = '';
      const s = document.getElementById('sort-entradas-by'); if (s) s.value = 'num_desc';
      renderEntradas();
    });
  }

  const btnClearSalidas = document.getElementById('btn-clear-filter-salidas');
  if (btnClearSalidas) {
    btnClearSalidas.addEventListener('click', () => {
      document.getElementById('search-salidas').value = '';
      const c = document.getElementById('filter-salidas-cliente'); if (c) c.value = '';
      const t = document.getElementById('filter-salidas-tipo'); if (t) t.value = '';
      const e = document.getElementById('filter-salidas-estado'); if (e) e.value = 'completadas';
      const m = document.getElementById('filter-salidas-membresia'); if (m) m.value = '';
      const d = document.getElementById('filter-salidas-desde'); if (d) d.value = '';
      const h = document.getElementById('filter-salidas-hasta'); if (h) h.value = '';
      const s = document.getElementById('sort-salidas-by'); if (s) s.value = 'fecha_desc';
      renderSalidas();
    });
  }

  // --- EXPORT TO EXCEL (CSV UTF-8 BOM) & PDF ---
  window.exportModuleData = function (moduleName, format) {
    let title = '';
    let headers = [];
    let rows = [];

    const now = new Date();
    const dateStr = now.toLocaleDateString('es-AR') + ' ' + now.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });

    if (moduleName === 'membresias') {
      title = 'Reporte de Membresías';
      headers = ['Tipo', 'Código', 'Descripción', 'Botellas Incluidas', 'Vigencia', 'Estado', 'Precio ($)'];
      const searchVal = (document.getElementById('search-membresias').value || '').toLowerCase();
      const tipoFilter = document.getElementById('filter-membresias-tipo') ? document.getElementById('filter-membresias-tipo').value : '';
      const estadoFilter = document.getElementById('filter-membresias-estado') ? document.getElementById('filter-membresias-estado').value : 'vigente';
      const list = (state.membresias || []).filter(m => {
        const matchSearch = (m.tipo && m.tipo.toLowerCase().includes(searchVal)) || m.codigo.toLowerCase().includes(searchVal) || m.descripcion.toLowerCase().includes(searchVal);
        const matchTipo = !tipoFilter || (m.tipo && m.tipo.toLowerCase().includes(tipoFilter.toLowerCase()));
        const isVig = isMembresiaVigente(m);
        let matchEstado = true;
        if (estadoFilter === 'vigente') matchEstado = isVig;
        else if (estadoFilter === 'vencida') matchEstado = !isVig;
        return matchSearch && matchTipo && matchEstado;
      });
      rows = list.map(m => {
        const calc = getMembresiaCalculations(m);
        const isVig = isMembresiaVigente(m);
        return [
          m.tipo || 'Selección',
          m.codigo,
          m.descripcion,
          `${calc.totalBotellas} bot.`,
          `${m.fechaDesde} a ${m.fechaHasta}`,
          isVig ? 'Vigente' : 'Vencida',
          formatCurrency(m.precio || 0)
        ];
      });
    } else if (moduleName === 'proveedores') {
      title = 'Reporte de Proveedores';
      headers = ['Nombre', 'Teléfono', 'Email', 'Compras Realizadas'];
      const searchVal = (document.getElementById('search-proveedores').value || '').toLowerCase();
      const list = (state.proveedores || []).filter(p => p.nombre.toLowerCase().includes(searchVal) || (p.email && p.email.toLowerCase().includes(searchVal)));
      rows = list.map(p => [
        p.nombre,
        p.telefono || '-',
        p.email || '-',
        `${getProveedorComprasCount(p.id)} compras`
      ]);
    } else if (moduleName === 'clientes') {
      title = 'Reporte de Clientes';
      headers = ['Nombre y Apellido', 'Teléfono', 'Contacto', 'Fecha de Nacimiento', 'Provincia', 'Localidad', 'Dirección', 'Membresía Asignada', 'Entregas (Botellas)'];
      const searchVal = (document.getElementById('search-clientes').value || '').toLowerCase();
      const provinciaFilter = document.getElementById('filter-clientes-provincia') ? document.getElementById('filter-clientes-provincia').value : '';
      const membresiaFilter = document.getElementById('filter-clientes-membresia') ? document.getElementById('filter-clientes-membresia').value : '';
      const list = (state.clientes || []).filter(c => {
        const matchSearch = `${c.nombre} ${c.apellido}`.toLowerCase().includes(searchVal) || (c.telefono && c.telefono.includes(searchVal)) || (c.contacto && c.contacto.toLowerCase().includes(searchVal)) || (c.fechaNacimiento && c.fechaNacimiento.includes(searchVal));
        const matchProvincia = !provinciaFilter || (c.provincia && c.provincia.toLowerCase() === provinciaFilter.toLowerCase());
        const tipo = getClienteMembresiaTipo(c);
        let matchMembresia = true;
        if (membresiaFilter === 'sin') {
          matchMembresia = !tipo;
        } else if (membresiaFilter === 'elite') {
          matchMembresia = (tipo === 'Élite');
        } else if (membresiaFilter === 'seleccion') {
          matchMembresia = (tipo === 'Selección');
        } else if (membresiaFilter) {
          matchMembresia = tipo.toLowerCase() === membresiaFilter.toLowerCase();
        }
        return matchSearch && matchProvincia && matchMembresia;
      }).sort((a, b) => {
        const nameA = `${a.nombre || ''} ${a.apellido || ''}`.trim();
        const nameB = `${b.nombre || ''} ${b.apellido || ''}`.trim();
        return nameA.localeCompare(nameB, 'es', { sensitivity: 'base' });
      });
      rows = list.map(c => {
        const tipo = getClienteMembresiaTipo(c);
        const membStr = tipo ? `Membresía ${tipo}` : 'Sin membresía';
        const bStr = c.fechaNacimiento ? formatBirthDateDisplay(c.fechaNacimiento) : '-';
        return [
          `${c.nombre} ${c.apellido}`,
          c.telefono || '-',
          c.contacto || '-',
          bStr,
          c.provincia || '-',
          c.localidad || '-',
          c.direccion || '-',
          membStr,
          `${getClienteEntregasCount(c.id)} bot.`
        ];
      });
    } else if (moduleName === 'articulos') {
      title = 'Catálogo de Artículos y Vinos';
      headers = ['Bodega', 'Etiqueta', 'Cepa', 'UxB', 'Proveedores', 'Último Costo Unit. ($)', 'Stock Actual (Bot.)'];
      const searchVal = (document.getElementById('search-articulos').value || '').toLowerCase();
      const provFilter = document.getElementById('filter-articulos-proveedor') ? document.getElementById('filter-articulos-proveedor').value : '';
      const minCosto = document.getElementById('filter-articulos-costo-min') && document.getElementById('filter-articulos-costo-min').value !== '' ? parseFloat(document.getElementById('filter-articulos-costo-min').value) : null;
      const maxCosto = document.getElementById('filter-articulos-costo-max') && document.getElementById('filter-articulos-costo-max').value !== '' ? parseFloat(document.getElementById('filter-articulos-costo-max').value) : null;
      const list = getSortedArticulos().filter(a => {
        const matchSearch = a.bodega.toLowerCase().includes(searchVal) || a.etiqueta.toLowerCase().includes(searchVal) || a.cepa.toLowerCase().includes(searchVal);
        const matchProv = !provFilter || (a.proveedoresIds && a.proveedoresIds.some(pid => String(pid) === String(provFilter)));
        const metrics = getArticuloMetrics(a.id);
        const costo = metrics.ultimoCostoUnitario || 0;
        const matchMin = minCosto === null || isNaN(minCosto) || costo >= minCosto;
        const matchMax = maxCosto === null || isNaN(maxCosto) || costo <= maxCosto;
        return matchSearch && matchProv && matchMin && matchMax;
      });
      rows = list.map(a => {
        const metrics = getArticuloMetrics(a.id);
        const provs = (a.proveedoresIds || []).map(pid => {
          const p = state.proveedores.find(pr => String(pr.id) === String(pid));
          return p ? p.nombre : null;
        }).filter(Boolean).join(', ') || 'Ninguno';
        return [
          a.bodega,
          a.etiqueta,
          a.cepa,
          `${a.uxb} un.`,
          provs,
          formatCurrency(metrics.ultimoCostoUnitario),
          `${metrics.stock} bot.`
        ];
      });
    } else if (moduleName === 'entradas') {
      title = 'Reporte de Compras (Entradas de Stock)';
      headers = ['N° Compra', 'Artículo / Vino', 'Cepa', 'Proveedor', 'Formato / Cajas', 'Unidades', 'Precio Caja/Bot. ($)', 'Costo Adic. ($)', 'Costo Unit. Botella ($)', 'Total Compra ($)', 'Precio Público ($)', 'Precio BORRA CLUB ($)', 'Fecha'];
      const searchVal = (document.getElementById('search-entradas').value || '').toLowerCase();
      const provFilter = document.getElementById('filter-entradas-proveedor') ? document.getElementById('filter-entradas-proveedor').value : '';
      const desdeFilter = document.getElementById('filter-entradas-desde') ? document.getElementById('filter-entradas-desde').value : '';
      const hastaFilter = document.getElementById('filter-entradas-hasta') ? document.getElementById('filter-entradas-hasta').value : '';
      const sortBy = document.getElementById('sort-entradas-by') ? document.getElementById('sort-entradas-by').value : 'num_desc';
      const list = (state.entradas || []).filter(e => {
        const art = state.articulos.find(a => String(a.id) === String(e.articuloId));
        const prov = state.proveedores.find(p => String(p.id) === String(e.proveedorId));
        const artName = art ? `${art.bodega} ${art.etiqueta}`.toLowerCase() : '';
        const provName = prov ? prov.nombre.toLowerCase() : '';
        const numStr = String(e.numeroCompra);
        const matchSearch = !searchVal || numStr.includes(searchVal) || artName.includes(searchVal) || provName.includes(searchVal);
        const matchProv = !provFilter || String(e.proveedorId) === String(provFilter);
        const eDateStr = (e.fecha || '').substring(0, 10);
        const matchDesde = !desdeFilter || (eDateStr && eDateStr >= desdeFilter);
        const matchHasta = !hastaFilter || (eDateStr && eDateStr <= hastaFilter);
        return matchSearch && matchProv && matchDesde && matchHasta;
      });
      list.sort((a, b) => {
        if (sortBy === 'num_desc') return Number(b.numeroCompra) - Number(a.numeroCompra);
        if (sortBy === 'num_asc') return Number(a.numeroCompra) - Number(b.numeroCompra);
        if (sortBy === 'fecha_desc') return new Date(b.fecha || 0) - new Date(a.fecha || 0);
        if (sortBy === 'fecha_asc') return new Date(a.fecha || 0) - new Date(b.fecha || 0);
        return Number(b.numeroCompra) - Number(a.numeroCompra);
      });
      rows = list.map(e => {
        const art = state.articulos.find(a => String(a.id) === String(e.articuloId));
        const prov = state.proveedores.find(p => String(p.id) === String(e.proveedorId));
        const isBotella = e.unidadEntrada === 'BOTELLA';
        const precioCaja = Number(e.precioCaja) || 0;
        const costoAdicCaja = Number(e.costoAdicionalCaja) || 0;
        const uxb = art ? (Number(art.uxb) || 1) : 1;
        const costoUnitarioBotella = isBotella ? (precioCaja + costoAdicCaja) : ((precioCaja + costoAdicCaja) / uxb);
        const totalCompra = isBotella ? (Number(e.unidadesSumadas) * (precioCaja + costoAdicCaja)) : (Number(e.cantidadCajas) * (precioCaja + costoAdicCaja));
        return [
          `#${e.numeroCompra}`,
          art ? `${art.bodega} - ${art.etiqueta}` : 'N/A',
          e.cepa || (art ? art.cepa : '-'),
          prov ? prov.nombre : 'N/A',
          isBotella ? `${e.unidadesSumadas} bot. sueltas` : `${e.cantidadCajas} cj.`,
          `+${e.unidadesSumadas} bot.`,
          `${formatCurrency(precioCaja)} ${isBotella ? '/bot.' : '/cj.'}`,
          `${formatCurrency(costoAdicCaja)} ${isBotella ? '/bot.' : '/cj.'}`,
          formatCurrency(costoUnitarioBotella),
          formatCurrency(totalCompra),
          formatCurrency(e.precioVentaPublico || 0),
          formatCurrency(e.precioVentaClub || 0),
          e.fecha || '-'
        ];
      });
    } else if (moduleName === 'stock') {
      title = 'Reporte de Inventario y Valorización de Stock';
      headers = ['Bodega', 'Etiqueta', 'Cepa', 'Botellas Físicas', 'UxB', 'Cajas Equiv.', 'Último Costo Unit. ($)', 'Valor Total Inventario ($)', 'Precio Venta Público ($)', 'Precio Venta BORRA CLUB ($)', 'Estado', 'En Membresía (Código)'];
      const searchVal = (document.getElementById('search-stock').value || '').toLowerCase();
      const estadoFilter = document.getElementById('filter-stock-estado') ? document.getElementById('filter-stock-estado').value : '';
      const membFilter = document.getElementById('filter-stock-membresia') ? document.getElementById('filter-stock-membresia').value : '';
      const minCosto = document.getElementById('filter-stock-costo-min') && document.getElementById('filter-stock-costo-min').value !== '' ? parseFloat(document.getElementById('filter-stock-costo-min').value) : null;
      const maxCosto = document.getElementById('filter-stock-costo-max') && document.getElementById('filter-stock-costo-max').value !== '' ? parseFloat(document.getElementById('filter-stock-costo-max').value) : null;
      const list = getSortedArticulos().filter(a => {
        const membHist = getArticuloMembresiasHistory(a.id);
        const matchSearch = a.bodega.toLowerCase().includes(searchVal) ||
          a.etiqueta.toLowerCase().includes(searchVal) ||
          a.cepa.toLowerCase().includes(searchVal) ||
          membHist.codigosTexto.toLowerCase().includes(searchVal);
        const metrics = getArticuloMetrics(a.id);
        let matchEstado = true;
        if (estadoFilter === 'en_stock') matchEstado = metrics.stock > 3;
        else if (estadoFilter === 'stock_bajo') matchEstado = metrics.stock > 0 && metrics.stock <= 3;
        else if (estadoFilter === 'sin_stock') matchEstado = metrics.stock === 0;
        let matchMemb = true;
        if (membFilter === 'si') matchMemb = membHist.enMembresia;
        else if (membFilter === 'no') matchMemb = !membHist.enMembresia;
        const costo = metrics.ultimoCostoUnitario || 0;
        const matchMin = minCosto === null || isNaN(minCosto) || costo >= minCosto;
        const matchMax = maxCosto === null || isNaN(maxCosto) || costo <= maxCosto;
        return matchSearch && matchEstado && matchMemb && matchMin && matchMax;
      });
      rows = list.map(a => {
        const metrics = getArticuloMetrics(a.id);
        const membHist = getArticuloMembresiasHistory(a.id);
        const uxb = Number(a.uxb) || 1;
        const cajasEquiv = Math.floor(metrics.stock / uxb);
        const botellasSueltas = metrics.stock % uxb;
        const totalVal = metrics.valorInventarioFifo !== undefined ? metrics.valorInventarioFifo : (metrics.stock * metrics.ultimoCostoUnitario);
        const estadoText = metrics.stock === 0 ? 'Sin Stock' : (metrics.stock <= 3 ? 'Stock Bajo' : 'En Stock');
        return [
          a.bodega,
          a.etiqueta,
          a.cepa,
          `${metrics.stock} bot.`,
          `${uxb} un.`,
          `${cajasEquiv} cj.${botellasSueltas > 0 ? ` + ${botellasSueltas} bot.` : ''}`,
          formatCurrency(metrics.ultimoCostoUnitario),
          formatCurrency(totalVal),
          metrics.ultimoPrecioVentaPublico > 0 ? formatCurrency(metrics.ultimoPrecioVentaPublico) : '-',
          metrics.ultimoPrecioVentaClub > 0 ? formatCurrency(metrics.ultimoPrecioVentaClub) : '-',
          estadoText,
          membHist.exportTexto
        ];
      });
    } else if (moduleName === 'salidas') {
      title = 'Reporte de Ventas y Entregas (Salidas)';
      headers = ['Fecha', 'Cliente', 'Tipo Venta', 'Detalle / Vino', 'Cepa', 'Botellas', 'Precio Unit. ($)', 'Total Venta ($)', 'Ganancia Nominal (PEPS) ($)'];
      const searchVal = (document.getElementById('search-salidas').value || '').toLowerCase();
      const clienteFilter = document.getElementById('filter-salidas-cliente') ? document.getElementById('filter-salidas-cliente').value : '';
      const tipoFilter = document.getElementById('filter-salidas-tipo') ? document.getElementById('filter-salidas-tipo').value : '';
      const membresiaFilter = document.getElementById('filter-salidas-membresia') ? document.getElementById('filter-salidas-membresia').value : '';
      const desdeFilter = document.getElementById('filter-salidas-desde') ? document.getElementById('filter-salidas-desde').value : '';
      const hastaFilter = document.getElementById('filter-salidas-hasta') ? document.getElementById('filter-salidas-hasta').value : '';
      const sortBy = document.getElementById('sort-salidas-by') ? document.getElementById('sort-salidas-by').value : 'fecha_desc';
      const list = (state.salidas || []).filter(s => {
        const cli = state.clientes.find(c => String(c.id) === String(s.clienteId));
        const art = state.articulos.find(a => String(a.id) === String(s.articuloId));
        const cliName = cli ? `${cli.nombre} ${cli.apellido}`.toLowerCase() : '';
        const cepaText = (s.cepa || (art ? art.cepa : '')).toLowerCase();
        const artName = art ? `${art.bodega} ${art.etiqueta} ${art.cepa}`.toLowerCase() : '';
        const detText = (s.detalle || '').toLowerCase();
        const matchSearch = !searchVal || cliName.includes(searchVal) || artName.includes(searchVal) || cepaText.includes(searchVal) || detText.includes(searchVal) || (s.tipoVenta && s.tipoVenta.toLowerCase().includes(searchVal));
        const matchCliente = !clienteFilter || String(s.clienteId) === String(clienteFilter);
        const matchTipo = !tipoFilter || s.tipoVenta === tipoFilter;
        const matchMembresia = !membresiaFilter || String(s.membresiaId) === String(membresiaFilter);
        const sDateStr = (s.fecha || '').substring(0, 10);
        const matchDesde = !desdeFilter || (sDateStr && sDateStr >= desdeFilter);
        const matchHasta = !hastaFilter || (sDateStr && sDateStr <= hastaFilter);
        return matchSearch && matchCliente && matchTipo && matchMembresia && matchDesde && matchHasta;
      });
      list.sort((a, b) => {
        if (sortBy === 'fecha_desc') return new Date(b.fecha || 0) - new Date(a.fecha || 0);
        if (sortBy === 'fecha_asc') return new Date(a.fecha || 0) - new Date(b.fecha || 0);
        return new Date(b.fecha || 0) - new Date(a.fecha || 0);
      });
      rows = list.map(s => {
        const cli = state.clientes.find(c => String(c.id) === String(s.clienteId));
        const art = state.articulos.find(a => String(a.id) === String(s.articuloId));
        const isMembresia = s.tipoVenta === 'MEMBRESIA';
        let detalleDisplay = art ? `${art.bodega} - ${art.etiqueta}` : (s.detalle || 'Vino N/A');
        if (isMembresia && s.membresiaId) {
          const memb = state.membresias.find(m => String(m.id) === String(s.membresiaId));
          if (memb) detalleDisplay = `[${memb.tipo || 'Selección'} - ${memb.codigo}] ${memb.descripcion} (${detalleDisplay})`;
        }
        const cepaDisplay = s.cepa || (art ? art.cepa : '-');
        const unitPrice = Number(s.precioUnitario) || 0;
        const totalVenta = unitPrice * (Number(s.cantidadBotellas) || 0);
        const ganancia = s.gananciaNominal !== undefined ? Number(s.gananciaNominal) : 0;
        return [
          s.fecha || '-',
          cli ? `${cli.nombre} ${cli.apellido}` : 'Cliente N/A',
          isMembresia ? 'Membresía' : 'Venta Botella',
          detalleDisplay,
          cepaDisplay,
          `${s.cantidadBotellas} bot.`,
          formatCurrency(unitPrice),
          formatCurrency(totalVenta),
          formatCurrency(ganancia)
        ];
      });
    } else if (moduleName === 'auditoria') {
      title = 'Reporte de Auditoría y Logs de Movimiento';
      headers = ['Fecha y Hora', 'Usuario', 'Módulo', 'Acción Ejecutada', 'Detalle'];
      const searchVal = (document.getElementById('search-auditoria').value || '').toLowerCase();
      const moduloFilter = (document.getElementById('filter-auditoria-modulo').value || '').toLowerCase();
      const list = (state.auditoriaLogs || []).filter(log => {
        const matchSearch = log.usuario.toLowerCase().includes(searchVal) || log.accion.toLowerCase().includes(searchVal) || log.detalle.toLowerCase().includes(searchVal);
        const matchModulo = !moduloFilter || log.modulo.toLowerCase() === moduloFilter;
        return matchSearch && matchModulo;
      });
      rows = list.map(log => [
        log.fechaHora,
        log.usuario,
        log.modulo,
        log.accion,
        log.detalle
      ]);
    }

    if (format === 'excel') {
      // Export UTF-8 BOM CSV for Excel
      const csvLines = [
        `"BORRA - CavaControl - ${title}"`,
        `"Fecha de generación: ${dateStr}"`,
        '""',
        headers.map(h => `"${h.replace(/"/g, '""')}"`).join(';')
      ];
      rows.forEach(r => {
        const line = r.map(val => `"${String(val).replace(/"/g, '""')}"`).join(';');
        csvLines.push(line);
      });

      const csvContent = '\uFEFF' + csvLines.join('\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `BORRA_${moduleName}_${new Date().toISOString().split('T')[0]}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast(`Archivo Excel (${moduleName}) descargado exitosamente`, 'success');
    } else if (format === 'pdf') {
      // PDF Printable Window
      const printWin = window.open('', '_blank', 'width=1000,height=750');
      if (!printWin) {
        showToast('El navegador bloqueó la ventana emergente de impresión', 'error');
        return;
      }

      let tableHtml = `<table style="width:100%; border-collapse:collapse; font-size:12px; margin-top:15px;">`;
      tableHtml += `<thead style="background:#48293d; color:#ffffff;"><tr>`;
      headers.forEach(h => {
        tableHtml += `<th style="border:1px solid #ddd; padding:8px; text-align:left;">${h}</th>`;
      });
      tableHtml += `</tr></thead><tbody>`;

      rows.forEach((r, idx) => {
        const bg = idx % 2 === 0 ? '#ffffff' : '#f9f8f6';
        tableHtml += `<tr style="background:${bg};">`;
        r.forEach(val => {
          tableHtml += `<td style="border:1px solid #ddd; padding:8px;">${val}</td>`;
        });
        tableHtml += `</tr>`;
      });
      tableHtml += `</tbody></table>`;

      printWin.document.write(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="UTF-8">
          <title>BORRA CavaControl - ${title}</title>
          <style>
            body { font-family: Arial, sans-serif; margin: 20px; color: #222; }
            .header { display: flex; align-items: center; justify-content: space-between; border-bottom: 2px solid #48293d; padding-bottom: 10px; }
            .header h1 { margin: 0; color: #48293d; font-size: 20px; }
            .header p { margin: 2px 0 0 0; font-size: 11px; color: #666; }
            .badge { background: #48293d; color: #d4af37; padding: 4px 8px; border-radius: 4px; font-weight: bold; font-size: 11px; }
            @media print {
              @page { size: landscape; margin: 10mm; }
              body { margin: 0; }
            }
          </style>
        </head>
        <body>
          <div class="header">
            <div>
              <h1>BORRA - Vinos de Selección</h1>
              <p>CavaControl | ${title}</p>
            </div>
            <div style="text-align:right;">
              <span class="badge">Generado: ${dateStr}</span>
              <p style="font-size:11px; color:#666; margin-top:4px;">Total Registros: ${rows.length}</p>
            </div>
          </div>
          ${tableHtml}
          <script>
            setTimeout(function() { window.print(); }, 500);
          </script>
        </body>
        </html>
      `);
      printWin.document.close();
    }
  };

  window.closeModal = closeModal;
  window.performLogin = performLogin;

  // --- SIDEBAR TOGGLE & MOBILE NAVIGATION ---
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');
  const btnCloseSidebarMobile = document.getElementById('btn-close-sidebar-mobile');
  const btnMobileMore = document.getElementById('btn-mobile-more');

  function toggleMobileOrDesktopSidebar() {
    const container = document.querySelector('.app-container');
    if (!container) return;
    if (window.innerWidth <= 768) {
      container.classList.toggle('mobile-sidebar-open');
    } else {
      const isCollapsed = container.classList.toggle('sidebar-collapsed');
      localStorage.setItem('cavacontrol_sidebar_collapsed', isCollapsed ? 'true' : 'false');
    }
  }

  if (btnToggleSidebar) {
    if (window.innerWidth > 768 && localStorage.getItem('cavacontrol_sidebar_collapsed') === 'true') {
      const container = document.querySelector('.app-container');
      if (container) container.classList.add('sidebar-collapsed');
    }
    btnToggleSidebar.addEventListener('click', toggleMobileOrDesktopSidebar);
  }

  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener('click', closeMobileSidebar);
  }
  if (btnCloseSidebarMobile) {
    btnCloseSidebarMobile.addEventListener('click', closeMobileSidebar);
  }
  if (btnMobileMore) {
    btnMobileMore.addEventListener('click', () => {
      const container = document.querySelector('.app-container');
      if (container) container.classList.toggle('mobile-sidebar-open');
    });
  }

  document.querySelectorAll('#mobile-bottom-nav .mobile-nav-btn[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  function initMobileFilterToggles() {
    document.querySelectorAll('.filter-bar').forEach(bar => {
      if (bar.previousElementSibling && bar.previousElementSibling.classList.contains('mobile-filter-toggle')) {
        return;
      }
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'mobile-filter-toggle';
      toggleBtn.innerHTML = `
        <span style="display:inline-flex; align-items:center; gap:0.45rem;">
          <i data-lucide="sliders-horizontal"></i> Filtros y Orden
        </span>
        <span class="mobile-filter-toggle-state" style="font-size:0.78rem; color:var(--gold-accent);">Mostrar ▾</span>
      `;
      toggleBtn.addEventListener('click', () => {
        const isOpen = bar.classList.toggle('mobile-filters-open');
        const st = toggleBtn.querySelector('.mobile-filter-toggle-state');
        if (st) st.textContent = isOpen ? 'Ocultar ▴' : 'Mostrar ▾';
      });
      bar.parentNode.insertBefore(toggleBtn, bar);
      if (window.lucide) window.lucide.createIcons({ scope: toggleBtn });
    });
  }

  // ==========================================================================
  // CAVABOT - ASISTENTE INTELIGENTE CON IA GEMINI 2.5 + CONTEXTO LIVE COMPLETO
  // ==========================================================================
  let cavabotHistory = [];

  function applyCavaBotVisibility() {
    const isHidden = localStorage.getItem('cavabot_hidden') === 'true';
    const trigger = document.getElementById('cavabot-trigger');
    const panel = document.getElementById('cavabot-panel');
    const restoreBtn = document.getElementById('btn-restore-cavabot');
    if (trigger) trigger.style.display = isHidden ? 'none' : '';
    if (panel && isHidden) panel.classList.remove('active');
    if (restoreBtn) restoreBtn.style.display = isHidden ? 'inline-flex' : 'none';
  }

  window.setCavaBotHidden = function (hidden) {
    localStorage.setItem('cavabot_hidden', hidden ? 'true' : 'false');
    applyCavaBotVisibility();
    showToast(hidden ? 'CavaBot ocultado. Podés reactivarlo desde el menú lateral.' : 'CavaBot activado nuevamente.', 'info');
  };

  window.toggleCavaBot = function () {
    const panel = document.getElementById('cavabot-panel');
    if (!panel) return;
    const isActive = panel.classList.toggle('active');
    if (isActive) {
      const msgs = document.getElementById('cavabot-messages');
      if (msgs && msgs.children.length === 0) {
        renderCavaBotWelcome();
      }
      setTimeout(() => {
        const input = document.getElementById('cavabot-input');
        if (input && window.innerWidth > 768) input.focus();
      }, 280);
    }
  };

  window.clearCavaBotChat = function () {
    cavabotHistory = [];
    const msgs = document.getElementById('cavabot-messages');
    if (msgs) msgs.innerHTML = '';
    renderCavaBotWelcome();
  };

  function renderCavaBotWelcome() {
    const msgs = document.getElementById('cavabot-messages');
    if (!msgs) return;
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const hasKey = !!(localStorage.getItem('cavabot_gemini_api_key') || '').trim();
    const statusBadge = hasKey
      ? `<span class="badge badge-success" style="margin-bottom:0.5rem;">✨ IA Real Activa (Gemini 3.5 Flash)</span>`
      : `<span class="badge badge-warning" style="margin-bottom:0.5rem;">⚠️ Sin clave Gemini — Modo Básico Local</span>`;

    const welcomeHtml = `
      <div class="cavabot-msg cavabot-msg-bot">
        <div class="cavabot-bubble">
          <div>${statusBadge}</div>
          👋 ¡Hola! Soy <strong>CavaBot</strong>, tu analista IA de <strong>BORRA CavaControl</strong>.
          <br><br>
          Ahora analizo tu base completa en tiempo real: stock exacto por vino, costos PEPS, evolución mes a mes, márgenes, membresías, pendientes de pago/entrega y clientes. Además recuerdo el hilo de la conversación para que me hagas preguntas de seguimiento.
          ${!hasKey ? `<br><br><button class="btn btn-sm btn-primary" onclick="window.openCavaBotSettings()"><i data-lucide="key"></i> Configurar clave Gemini (Gratis)</button>` : ''}
        </div>
        <div class="cavabot-msg-time">${timeStr}</div>
      </div>
    `;
    msgs.innerHTML = welcomeHtml;
    if (window.lucide) window.lucide.createIcons({ scope: msgs });
  }

  window.openCavaBotSettings = function () {
    const currentKey = localStorage.getItem('cavabot_gemini_api_key') || '';
    const isHidden = localStorage.getItem('cavabot_hidden') === 'true';
    const html = `
      <form id="form-cavabot-settings">
        <div class="form-group">
          <label><i data-lucide="key"></i> Clave de API de Google Gemini (Gemini 3.5 Flash)</label>
          <input type="password" id="cavabot-key-input" class="form-control" value="${currentKey}" placeholder="Ej: AIzaSy...">
          <small class="text-muted" style="display:block; margin-top:0.4rem;">
            💡 Obtené o verificá tu clave gratuita en <a href="https://aistudio.google.com/app/apikey" target="_blank" style="color:var(--gold-accent); text-decoration:underline;">Google AI Studio</a>. Se usa el motor <strong>Gemini 3.5 Flash</strong> (con detección automática de modelos disponibles) y todos los datos en vivo.
          </small>
        </div>
        <div class="form-group" style="padding:0.75rem; background:rgba(255,255,255,0.03); border:1px solid var(--border-color); border-radius:var(--radius-md);">
          <label class="checkbox-label" style="font-weight:500;">
            <input type="checkbox" id="cavabot-hide-toggle" ${isHidden ? 'checked' : ''}>
            <span>Ocultar el botón flotante de CavaBot (podés volver a activarlo desde el menú)</span>
          </label>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" onclick="window.closeModal()">Cancelar</button>
          <button type="submit" class="btn btn-primary">Guardar Configuración</button>
        </div>
      </form>
    `;
    openModal('🤖 Configuración de CavaBot IA', html);

    document.getElementById('form-cavabot-settings').addEventListener('submit', (e) => {
      e.preventDefault();
      const val = document.getElementById('cavabot-key-input').value.trim();
      const hideChecked = document.getElementById('cavabot-hide-toggle').checked;
      localStorage.setItem('cavabot_gemini_api_key', val);
      localStorage.setItem('cavabot_hidden', hideChecked ? 'true' : 'false');
      applyCavaBotVisibility();
      closeModal();
      if (!hideChecked) {
        const msgs = document.getElementById('cavabot-messages');
        if (msgs && msgs.children.length <= 1) renderCavaBotWelcome();
      }
      showToast(val ? 'Configuración guardada. CavaBot IA (Gemini 3.5) listo.' : 'Configuración guardada.', 'success');
    });
  };

  function normalizeSearchText(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
  }

  function getSalidaMembresiaTipoNormalized(s, membMap) {
    if (!s || s.tipoVenta !== 'MEMBRESIA') return '';
    const memb = membMap ? membMap.get(String(s.membresiaId)) : (state.membresias || []).find(m => String(m.id) === String(s.membresiaId));
    const raw = (memb && memb.tipo) ? memb.tipo : (s.detalle || '');
    const norm = normalizeSearchText(raw);
    if (norm.includes('elite')) return 'Élite';
    if (norm.includes('selec')) return 'Selección';
    return (memb && memb.tipo) ? memb.tipo : 'Selección';
  }

  function runCavaBotTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const artMap = new Map((state.articulos || []).map(a => [String(a.id), a]));
    const cliMap = new Map((state.clientes || []).map(c => [String(c.id), c]));
    const membMap = new Map((state.membresias || []).map(m => [String(m.id), m]));
    const provMap = new Map((state.proveedores || []).map(p => [String(p.id), p]));

    if (name === 'consultar_ventas') {
      const fDesde = String(args.fecha_desde || '').trim().substring(0, 10);
      const fHasta = String(args.fecha_hasta || '').trim().substring(0, 10);
      const tipoFiltro = normalizeSearchText(args.tipo_venta || 'todas');
      const estadoFiltro = normalizeSearchText(args.estado || 'todos');
      const cliQuery = normalizeSearchText(args.cliente_buscar || '');
      const vinoQuery = normalizeSearchText(args.vino_buscar || '');

      const filtered = (state.salidas || []).filter(s => {
        const dateOnly = String(s.fecha || '').trim().substring(0, 10);
        if (fDesde && (!dateOnly || dateOnly < fDesde)) return false;
        if (fHasta && (!dateOnly || dateOnly > fHasta)) return false;

        const isCompleted = s.pagado !== false && s.entregado !== false;
        if (estadoFiltro === 'completadas' && !isCompleted) return false;
        if (estadoFiltro === 'pendientes' && isCompleted) return false;

        if (tipoFiltro && tipoFiltro !== 'todas' && tipoFiltro !== 'todos') {
          if (tipoFiltro === 'botella' && s.tipoVenta !== 'BOTELLA') return false;
          if (tipoFiltro === 'membresia' && s.tipoVenta !== 'MEMBRESIA') return false;
          if (tipoFiltro === 'elite') {
            if (s.tipoVenta !== 'MEMBRESIA' || normalizeSearchText(getSalidaMembresiaTipoNormalized(s, membMap)) !== 'elite') return false;
          }
          if (tipoFiltro === 'seleccion') {
            if (s.tipoVenta !== 'MEMBRESIA' || normalizeSearchText(getSalidaMembresiaTipoNormalized(s, membMap)) !== 'seleccion') return false;
          }
        }

        if (cliQuery) {
          const cli = cliMap.get(String(s.clienteId));
          const cName = normalizeSearchText(cli ? `${cli.nombre} ${cli.apellido}` : '');
          if (!cName.includes(cliQuery)) return false;
        }

        if (vinoQuery) {
          const art = artMap.get(String(s.articuloId));
          const aName = normalizeSearchText(art ? `${art.bodega} ${art.etiqueta} ${art.cepa}` : (s.detalle || ''));
          if (!aName.includes(vinoQuery)) return false;
        }

        return true;
      });

      const txGroups = new Map();
      let totalBotellas = 0;
      let totalFacturado = 0;
      let gananciaTotal = 0;
      let factElite = 0;
      let factSeleccion = 0;
      let factBotella = 0;
      let botElite = 0;
      let botSeleccion = 0;
      let botBotella = 0;

      const wineAgg = new Map();
      const cliAgg = new Map();

      filtered.forEach(s => {
        const cant = Number(s.cantidadBotellas) || 0;
        const pu = Number(s.precioUnitario) || 0;
        const rev = pu * cant;
        let gan = Number(s.gananciaNominal);
        if (s.gananciaNominal === undefined || s.gananciaNominal === null || isNaN(gan)) {
          gan = calculateFifoConsumption(s.articuloId, cant, pu, s.id).gananciaNominal || 0;
        }

        totalBotellas += cant;
        totalFacturado += rev;
        gananciaTotal += gan;

        if (s.tipoVenta === 'MEMBRESIA') {
          const mTipo = getSalidaMembresiaTipoNormalized(s, membMap);
          if (normalizeSearchText(mTipo) === 'elite') {
            factElite += rev;
            botElite += cant;
          } else {
            factSeleccion += rev;
            botSeleccion += cant;
          }
        } else {
          factBotella += rev;
          botBotella += cant;
        }

        const tKey = getSalidaTransKey(s);
        if (!txGroups.has(tKey)) {
          txGroups.set(tKey, {
            transKey: tKey,
            fecha: String(s.fecha || '').trim(),
            clienteId: String(s.clienteId || ''),
            tipoVenta: s.tipoVenta,
            membTipo: getSalidaMembresiaTipoNormalized(s, membMap),
            membresiaId: s.membresiaId,
            detalle: s.detalle || '',
            botellas: 0,
            total: 0,
            ganancia: 0,
            pagado: true,
            entregado: true,
            items: []
          });
        }
        const tx = txGroups.get(tKey);
        tx.botellas += cant;
        tx.total += rev;
        tx.ganancia += gan;
        if (s.pagado === false) tx.pagado = false;
        if (s.entregado === false) tx.entregado = false;
        const art = artMap.get(String(s.articuloId));
        tx.items.push(`${cant}x ${art ? `${art.bodega} ${art.etiqueta}` : 'Vino'}`);

        const artKey = String(s.articuloId);
        const wCurr = wineAgg.get(artKey) || { vino: art ? `${art.bodega} - ${art.etiqueta}` : 'N/A', cepa: art ? art.cepa : '', botellas: 0, facturado: 0, ganancia: 0 };
        wCurr.botellas += cant;
        wCurr.facturado += rev;
        wCurr.ganancia += gan;
        wineAgg.set(artKey, wCurr);

        const cliKey = String(s.clienteId);
        const cli = cliMap.get(cliKey);
        const cCurr = cliAgg.get(cliKey) || { cliente: cli ? `${cli.nombre} ${cli.apellido}` : 'Cliente N/A', txKeys: new Set(), botellas: 0, facturado: 0 };
        cCurr.txKeys.add(tKey);
        cCurr.botellas += cant;
        cCurr.facturado += rev;
        cliAgg.set(cliKey, cCurr);
      });

      let opsElite = 0;
      let opsSeleccion = 0;
      let opsBotella = 0;
      let pendPago = 0;
      let pendEntrega = 0;

      const txList = Array.from(txGroups.values()).sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
      txList.forEach(tx => {
        if (tx.tipoVenta === 'MEMBRESIA') {
          if (normalizeSearchText(tx.membTipo) === 'elite') opsElite++;
          else opsSeleccion++;
        } else {
          opsBotella++;
        }
        if (!tx.pagado) pendPago++;
        if (!tx.entregado) pendEntrega++;
      });

      const topVinos = Array.from(wineAgg.values())
        .sort((a, b) => b.botellas - a.botellas)
        .slice(0, 10)
        .map(w => ({ ...w, facturado: Math.round(w.facturado), ganancia: Math.round(w.ganancia) }));

      const topClientes = Array.from(cliAgg.values())
        .sort((a, b) => b.facturado - a.facturado)
        .slice(0, 10)
        .map(c => ({ cliente: c.cliente, cantidadVentas: c.txKeys.size, botellas: c.botellas, facturado: Math.round(c.facturado) }));

      return {
        filtroAplicado: {
          fecha_desde: fDesde || 'inicio',
          fecha_hasta: fHasta || 'hoy',
          tipo_venta: args.tipo_venta || 'TODAS',
          estado: args.estado || 'TODOS',
          cliente_buscar: args.cliente_buscar || '',
          vino_buscar: args.vino_buscar || ''
        },
        cantidadVentasOperaciones: txList.length,
        desgloseCantidadVentas: {
          membresiaElite: opsElite,
          membresiaSeleccion: opsSeleccion,
          ventaPorBotella: opsBotella
        },
        cantidadLineasRegistro: filtered.length,
        totalBotellasVendidas: totalBotellas,
        totalFacturadoARS: Math.round(totalFacturado),
        gananciaNominalPEPS_ARS: Math.round(gananciaTotal),
        margenPorcentaje: totalFacturado > 0 ? Number(((gananciaTotal / totalFacturado) * 100).toFixed(1)) : 0,
        ticketPromedioPorVentaARS: txList.length > 0 ? Math.round(totalFacturado / txList.length) : 0,
        facturacionPorTipoARS: {
          membresiaElite: Math.round(factElite),
          membresiaSeleccion: Math.round(factSeleccion),
          ventaPorBotella: Math.round(factBotella)
        },
        botellasPorTipo: {
          membresiaElite: botElite,
          membresiaSeleccion: botSeleccion,
          ventaPorBotella: botBotella
        },
        pendientesEnPeriodo: {
          sinPagar: pendPago,
          sinEntregar: pendEntrega
        },
        topVinos,
        topClientes,
        detalleOperaciones: txList.slice(0, 35).map(tx => {
          const cli = cliMap.get(tx.clienteId);
          return {
            fecha: tx.fecha,
            cliente: cli ? `${cli.nombre} ${cli.apellido}` : 'Cliente N/A',
            tipo: tx.tipoVenta === 'MEMBRESIA' ? `Membresía ${tx.membTipo}` : 'Botella',
            vinos: tx.items.join(', '),
            botellas: tx.botellas,
            totalARS: Math.round(tx.total),
            gananciaPEPS_ARS: Math.round(tx.ganancia),
            pagado: tx.pagado,
            entregado: tx.entregado
          };
        }),
        notaDetalleTruncado: txList.length > 35 ? `Se muestran las 35 operaciones más recientes de ${txList.length}, pero todos los totales y conteos están calculados sobre el 100% (${txList.length} ventas).` : undefined
      };
    }

    if (name === 'consultar_evolucion_mensual') {
      const limit = Math.max(1, Math.min(36, parseInt(args.meses_atras, 10) || 12));
      const monthly = getMonthlyEvolutionData();

      // Contar operaciones distintas por mes también
      const monthOpsMap = new Map();
      (state.salidas || []).forEach(s => {
        if (!s.fecha) return;
        const key = String(s.fecha).trim().substring(0, 7);
        if (!monthOpsMap.has(key)) {
          monthOpsMap.set(key, { all: new Set(), elite: new Set(), seleccion: new Set(), botella: new Set() });
        }
        const entry = monthOpsMap.get(key);
        const tk = getSalidaTransKey(s);
        entry.all.add(tk);
        if (s.tipoVenta === 'MEMBRESIA') {
          const mTipo = normalizeSearchText(getSalidaMembresiaTipoNormalized(s, membMap));
          if (mTipo === 'elite') entry.elite.add(tk);
          else entry.seleccion.add(tk);
        } else {
          entry.botella.add(tk);
        }
      });

      const slice = monthly.slice(-limit).map(m => {
        const ops = monthOpsMap.get(m.key) || { all: new Set(), elite: new Set(), seleccion: new Set(), botella: new Set() };
        const totalFact = m.membElite + m.membSeleccion + m.ventasBotella;
        return {
          mes: m.name,
          claveMes: m.key,
          esMesActual: m.isCurrent,
          cantidadVentasTotales: ops.all.size,
          ventasElite: ops.elite.size,
          ventasSeleccion: ops.seleccion.size,
          ventasBotella: ops.botella.size,
          membresiasEliteARS: Math.round(m.membElite),
          membresiasSeleccionARS: Math.round(m.membSeleccion),
          ventasBotellaARS: Math.round(m.ventasBotella),
          totalFacturadoARS: Math.round(totalFact),
          gananciaNominalPEPS_ARS: Math.round(m.gananciaNominal),
          margenPorcentaje: totalFact > 0 ? Number(((m.gananciaNominal / totalFact) * 100).toFixed(1)) : 0,
          botellasEntregadas: m.botellasTotal
        };
      });

      return { meses: slice };
    }

    if (name === 'consultar_stock') {
      const buscar = normalizeSearchText(args.buscar || '');
      const estado = normalizeSearchText(args.estado || 'todos');
      const incluirNoReponer = args.incluir_no_reponer !== false;

      let totalBotellas = 0;
      let valorTotalFifo = 0;
      let countBajo = 0;
      let countSin = 0;

      const allItems = getSortedArticulos().map(a => {
        const m = getArticuloMetrics(a.id);
        const uxb = Number(a.uxb) || 6;
        const valFifo = m.valorInventarioFifo !== undefined ? m.valorInventarioFifo : (m.stock * m.ultimoCostoUnitario);
        totalBotellas += m.stock;
        valorTotalFifo += valFifo;
        if (!a.noReponer && m.stock > 0 && m.stock <= 3) countBajo++;
        if (!a.noReponer && m.stock === 0) countSin++;

        const lastEnt = [...(state.entradas || [])]
          .filter(e => String(e.articuloId) === String(a.id))
          .sort((x, y) => (Number(y.numeroCompra) || 0) - (Number(x.numeroCompra) || 0))[0];

        return {
          bodega: a.bodega,
          etiqueta: a.etiqueta,
          cepa: a.cepa,
          stockBotellas: m.stock,
          uxb,
          cajasEquiv: Math.floor(m.stock / uxb),
          botellasSueltas: m.stock % uxb,
          ultimoCostoUnitarioARS: Math.round(m.ultimoCostoUnitario || 0),
          valorStockFIFO_ARS: Math.round(valFifo),
          precioPublicoARS: lastEnt ? Math.round(Number(lastEnt.precioVentaPublico) || 0) : 0,
          precioBorraClubARS: lastEnt ? Math.round(Number(lastEnt.precioVentaClub) || 0) : 0,
          noReponer: !!a.noReponer,
          estado: m.stock === 0 ? 'Sin Stock' : (m.stock <= 3 ? 'Stock Bajo' : 'En Stock')
        };
      });

      const filtered = allItems.filter(it => {
        if (!incluirNoReponer && it.noReponer) return false;
        if (buscar && !normalizeSearchText(`${it.bodega} ${it.etiqueta} ${it.cepa}`).includes(buscar)) return false;
        if (estado === 'stock_bajo') return !it.noReponer && it.stockBotellas <= 3;
        if (estado === 'sin_stock') return !it.noReponer && it.stockBotellas === 0;
        if (estado === 'en_stock') return it.stockBotellas > 3;
        return true;
      });

      return {
        resumenCava: {
          totalArticulosCatalogo: allItems.length,
          totalBotellasEnCava: totalBotellas,
          valoracionTotalFIFO_ARS: Math.round(valorTotalFifo),
          vinosStockBajoHasta3Bot: countBajo,
          vinosSinStock: countSin
        },
        cantidadCoincidencias: filtered.length,
        vinos: filtered.slice(0, 60)
      };
    }

    if (name === 'consultar_clientes') {
      const buscar = normalizeSearchText(args.buscar || '');
      const tipoFiltro = normalizeSearchText(args.tipo_membresia || 'todos');
      const cumpleMes = args.solo_cumpleanos_mes ? (parseInt(args.solo_cumpleanos_mes, 10) || (new Date().getMonth() + 1)) : null;
      const ordenarPor = normalizeSearchText(args.ordenar_por || 'facturacion');

      const cliStats = new Map();
      (state.salidas || []).forEach(s => {
        const cid = String(s.clienteId);
        if (!cliStats.has(cid)) {
          cliStats.set(cid, { total: 0, botellas: 0, txKeys: new Set(), lastDate: '' });
        }
        const st = cliStats.get(cid);
        st.total += (Number(s.precioUnitario) || 0) * (Number(s.cantidadBotellas) || 0);
        st.botellas += (Number(s.cantidadBotellas) || 0);
        st.txKeys.add(getSalidaTransKey(s));
        const d = String(s.fecha || '').substring(0, 10);
        if (d > st.lastDate) st.lastDate = d;
      });

      let countElite = 0;
      let countSeleccion = 0;
      let countSin = 0;

      const allClientes = (state.clientes || []).map(c => {
        const tipo = getClienteMembresiaTipo(c) || 'Sin Membresía';
        const normTipo = normalizeSearchText(tipo);
        if (normTipo === 'elite') countElite++;
        else if (normTipo === 'seleccion') countSeleccion++;
        else countSin++;

        const st = cliStats.get(String(c.id)) || { total: 0, botellas: 0, txKeys: new Set(), lastDate: '' };
        const bParsed = parseBirthDate(c.fechaNacimiento);
        return {
          nombreCompleto: `${c.nombre || ''} ${c.apellido || ''}`.trim(),
          membresia: tipo,
          cantidadVentas: st.txKeys.size,
          botellasHistoricas: st.botellas,
          totalCompradoARS: Math.round(st.total),
          ultimaCompra: st.lastDate || '-',
          fechaNacimiento: c.fechaNacimiento || '-',
          mesNacimiento: bParsed ? (bParsed.month + 1) : null,
          diaNacimiento: bParsed ? bParsed.day : null,
          telefono: c.telefono || '-',
          ubicacion: `${c.localidad || '-'}, ${c.provincia || '-'}`
        };
      });

      let filtered = allClientes.filter(c => {
        if (buscar && !normalizeSearchText(`${c.nombreCompleto} ${c.ubicacion} ${c.telefono}`).includes(buscar)) return false;
        if (tipoFiltro === 'elite' && normalizeSearchText(c.membresia) !== 'elite') return false;
        if (tipoFiltro === 'seleccion' && normalizeSearchText(c.membresia) !== 'seleccion') return false;
        if (tipoFiltro === 'sin_membresia' && normalizeSearchText(c.membresia) !== 'sin membresia') return false;
        if (cumpleMes && c.mesNacimiento !== cumpleMes) return false;
        return true;
      });

      filtered.sort((a, b) => {
        if (ordenarPor === 'botellas') return b.botellasHistoricas - a.botellasHistoricas;
        if (ordenarPor === 'nombre') return a.nombreCompleto.localeCompare(b.nombreCompleto, 'es', { sensitivity: 'base' });
        if (cumpleMes) return (a.diaNacimiento || 99) - (b.diaNacimiento || 99);
        return b.totalCompradoARS - a.totalCompradoARS;
      });

      return {
        resumenClientes: {
          totalRegistrados: allClientes.length,
          membresiaElite: countElite,
          membresiaSeleccion: countSeleccion,
          sinMembresia: countSin
        },
        cantidadCoincidencias: filtered.length,
        clientes: filtered.slice(0, 60)
      };
    }

    if (name === 'consultar_compras') {
      const fDesde = String(args.fecha_desde || '').trim().substring(0, 10);
      const fHasta = String(args.fecha_hasta || '').trim().substring(0, 10);
      const provQuery = normalizeSearchText(args.proveedor_buscar || '');
      const vinoQuery = normalizeSearchText(args.vino_buscar || '');

      const filtered = (state.entradas || []).filter(e => {
        const d = String(e.fecha || '').trim().substring(0, 10);
        if (fDesde && (!d || d < fDesde)) return false;
        if (fHasta && (!d || d > fHasta)) return false;
        if (provQuery) {
          const p = provMap.get(String(e.proveedorId));
          if (!normalizeSearchText(p ? p.nombre : '').includes(provQuery)) return false;
        }
        if (vinoQuery) {
          const a = artMap.get(String(e.articuloId));
          if (!normalizeSearchText(a ? `${a.bodega} ${a.etiqueta} ${a.cepa}` : '').includes(vinoQuery)) return false;
        }
        return true;
      });

      let totalBot = 0;
      let totalInv = 0;
      const provAgg = new Map();

      const mapped = filtered
        .sort((a, b) => (Number(b.numeroCompra) || 0) - (Number(a.numeroCompra) || 0))
        .map(e => {
          const a = artMap.get(String(e.articuloId));
          const p = provMap.get(String(e.proveedorId));
          const isBot = e.unidadEntrada === 'BOTELLA';
          const pc = Number(e.precioCaja) || 0;
          const ad = Number(e.costoAdicionalCaja) || 0;
          const un = Number(e.unidadesSumadas) || 0;
          const cj = Number(e.cantidadCajas) || 0;
          const tot = isBot ? (un * (pc + ad)) : (cj * (pc + ad));
          totalBot += un;
          totalInv += tot;

          const pName = p ? p.nombre : 'N/A';
          const pCurr = provAgg.get(pName) || { proveedor: pName, compras: 0, botellas: 0, inversionARS: 0 };
          pCurr.compras++;
          pCurr.botellas += un;
          pCurr.inversionARS += tot;
          provAgg.set(pName, pCurr);

          return {
            numeroCompra: e.numeroCompra,
            fecha: e.fecha,
            vino: a ? `${a.bodega} - ${a.etiqueta}` : 'N/A',
            proveedor: pName,
            botellasIngresadas: un,
            totalCompraARS: Math.round(tot)
          };
        });

      return {
        cantidadCompras: mapped.length,
        totalBotellasIngresadas: totalBot,
        inversionTotalARS: Math.round(totalInv),
        porProveedor: Array.from(provAgg.values()).map(x => ({ ...x, inversionARS: Math.round(x.inversionARS) })),
        compras: mapped.slice(0, 40)
      };
    }

    return { error: `Herramienta desconocida: ${name}` };
  }

  const CAVABOT_TOOL_DECLARATIONS = [
    {
      name: 'consultar_ventas',
      description: 'Calcula con precisión matemática sobre el 100% del historial de ventas/salidas: cantidad exacta de operaciones de venta (agrupando las líneas de una membresía como 1 venta), desglose entre Membresía Élite, Membresía Selección y Venta por Botella, botellas vendidas, facturación en ARS, ganancia PEPS, margen %, pendientes de cobro/entrega, top vinos y top clientes para cualquier rango de fechas o filtros.',
      parameters: {
        type: 'OBJECT',
        properties: {
          fecha_desde: { type: 'STRING', description: 'Fecha inicial inclusive en formato YYYY-MM-DD (opcional).' },
          fecha_hasta: { type: 'STRING', description: 'Fecha final inclusive en formato YYYY-MM-DD (opcional).' },
          tipo_venta: { type: 'STRING', description: 'Filtrar por TODAS, BOTELLA, MEMBRESIA, ELITE o SELECCION (opcional).' },
          estado: { type: 'STRING', description: 'Filtrar por TODOS, COMPLETADAS o PENDIENTES (opcional).' },
          cliente_buscar: { type: 'STRING', description: 'Nombre o apellido parcial del cliente (opcional).' },
          vino_buscar: { type: 'STRING', description: 'Bodega, etiqueta o cepa parcial del vino (opcional).' }
        }
      }
    },
    {
      name: 'consultar_evolucion_mensual',
      description: 'Obtiene la serie histórica exacta mes a mes con cantidad de ventas por tipo, facturación de Membresías Élite, Membresías Selección, Ventas por Botella, Total Facturado, Ganancia PEPS, margen % y botellas entregadas.',
      parameters: {
        type: 'OBJECT',
        properties: {
          meses_atras: { type: 'INTEGER', description: 'Cantidad de meses hacia atrás a devolver (por defecto 12).' }
        }
      }
    },
    {
      name: 'consultar_stock',
      description: 'Consulta el inventario real en vivo de toda la cava: total de botellas, valoración FIFO en ARS, vinos con stock bajo (<= 3 botellas), sin stock y detalle por vino.',
      parameters: {
        type: 'OBJECT',
        properties: {
          buscar: { type: 'STRING', description: 'Texto para filtrar por bodega, etiqueta o cepa (opcional).' },
          estado: { type: 'STRING', description: 'TODOS, STOCK_BAJO (<=3 bot.), SIN_STOCK (0 bot.) o EN_STOCK (>3 bot.).' },
          incluir_no_reponer: { type: 'BOOLEAN', description: 'Si false, omite vinos marcados como No Reponer (útil para alertas de reposición).' }
        }
      }
    },
    {
      name: 'consultar_clientes',
      description: 'Consulta el maestro de clientes completo con membresía asignada (Élite, Selección o Sin Membresía), total comprado, cantidad de ventas, botellas históricas, fecha de última compra y cumpleaños.',
      parameters: {
        type: 'OBJECT',
        properties: {
          buscar: { type: 'STRING', description: 'Nombre, apellido, localidad o teléfono parcial (opcional).' },
          tipo_membresia: { type: 'STRING', description: 'TODOS, ELITE, SELECCION o SIN_MEMBRESIA.' },
          solo_cumpleanos_mes: { type: 'INTEGER', description: 'Número de mes 1..12 para listar cumpleañeros de ese mes (opcional).' },
          ordenar_por: { type: 'STRING', description: 'FACTURACION, BOTELLAS o NOMBRE.' }
        }
      }
    },
    {
      name: 'consultar_compras',
      description: 'Consulta compras/entradas de stock a proveedores con fechas, botellas ingresadas e inversión total en ARS.',
      parameters: {
        type: 'OBJECT',
        properties: {
          fecha_desde: { type: 'STRING', description: 'YYYY-MM-DD (opcional).' },
          fecha_hasta: { type: 'STRING', description: 'YYYY-MM-DD (opcional).' },
          proveedor_buscar: { type: 'STRING', description: 'Nombre parcial del proveedor (opcional).' },
          vino_buscar: { type: 'STRING', description: 'Bodega, etiqueta o cepa parcial (opcional).' }
        }
      }
    }
  ];

  function buildCavaBotCompactPromptHeader() {
    const pad = n => String(n).padStart(2, '0');
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const firstOfMonth = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    return (
      `Eres CavaBot, el analista de negocios IA de BORRA - Vinos de Selección (CavaControl).\n` +
      `Fecha actual: ${todayStr} (mes actual comenzó el ${firstOfMonth}).\n` +
      `Tienes acceso a herramientas de cálculo exacto sobre el 100% de la base de datos:\n` +
      `- consultar_ventas\n- consultar_evolucion_mensual\n- consultar_stock\n- consultar_clientes\n- consultar_compras\n\n` +
      `REGLAS OBLIGATORIAS:\n` +
      `1. SIEMPRE llamá a la herramienta correspondiente ANTES de responder cualquier cifra, conteo de ventas, monto, stock o listado. NUNCA calcules de memoria ni inventes números.\n` +
      `2. En este sistema, una venta por membresía incluye varias botellas/vinos pero cuenta como UNA sola operación de venta (cantidadVentasOperaciones). Cuando te pidan "cantidad de ventas", informá cantidadVentasOperaciones (y podés aclarar cuántas fueron Élite, Selección y Botellas, además del total de botellas vendidas).\n` +
      `3. Si el usuario pide un período relativo (ej: "este mes", "mes pasado", "última semana", "segunda quincena de noviembre"), convertilo al rango YYYY-MM-DD exacto usando la fecha actual (${todayStr}) y llamá a consultar_ventas.\n` +
      `4. Respondé en español argentino, claro, directo y con cifras formateadas en Pesos Argentinos ($ con punto de miles, ej: $125.400). Usá negritas (**texto**), viñetas o <table class='cavabot-table'> cuando ayude.`
    );
  }

  function formatCavaBotMarkdownToHtml(text) {
    if (!text) return '';
    let s = String(text).trim();
    s = s.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/, '');
    if (/<table|<ul|<div/i.test(s)) {
      return s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    }
    const lines = s.split('\n');
    const out = [];
    let inUl = false;
    lines.forEach(line => {
      const t = line.trim();
      if (t.startsWith('- ') || t.startsWith('* ')) {
        if (!inUl) {
          out.push('<ul style="padding-left:1.2rem; margin:0.4rem 0;">');
          inUl = true;
        }
        const item = t.slice(2)
          .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
          .replace(/\*(.+?)\*/g, '<em>$1</em>');
        out.push(`<li>${item}</li>`);
      } else {
        if (inUl) {
          out.push('</ul>');
          inUl = false;
        }
        if (t.startsWith('### ')) {
          out.push(`<div style="font-weight:700; color:var(--gold-accent); margin-top:0.5rem;">${t.slice(4).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</div>`);
        } else if (t.startsWith('## ')) {
          out.push(`<div style="font-weight:700; color:var(--gold-accent); font-size:0.95rem; margin-top:0.5rem;">${t.slice(3).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</div>`);
        } else if (t === '') {
          out.push('<br>');
        } else {
          const p = t
            .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
            .replace(/\*(.+?)\*/g, '<em>$1</em>');
          out.push(`${p}<br>`);
        }
      }
    });
    if (inUl) out.push('</ul>');
    return out.join('');
  }

  async function discoverGeminiModelsBrowser(apiKey) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
      if (!res.ok) return [];
      const body = await res.json().catch(() => ({}));
      const excluded = ['embedding', 'imagen', 'veo', 'tts', 'audio', 'robotics', 'computer-use', 'aqa', 'bison', 'gecko'];
      const candidates = (body.models || [])
        .filter(m => {
          const methods = m.supportedGenerationMethods || [];
          const low = String(m.name || '').toLowerCase();
          return methods.includes('generateContent') && low.includes('gemini') && !excluded.some(ex => low.includes(ex));
        })
        .map(m => {
          const raw = String(m.name || '').trim();
          return raw.startsWith('models/') ? raw.slice(7) : raw;
        })
        .filter(Boolean);

      const scoreModel = (name) => {
        const low = name.toLowerCase();
        let score = 0;
        if (low.includes('flash')) score += 100;
        if (low.includes('3.5')) score += 50;
        else if (low.includes('3.') || low.includes('gemini-3')) score += 40;
        else if (low.includes('2.5')) score += 30;
        if (low.includes('lite')) score -= 5;
        if (low.includes('preview') || low.includes('exp')) score -= 2;
        return score;
      };

      return candidates.sort((a, b) => scoreModel(b) - scoreModel(a));
    } catch (e) {
      return [];
    }
  }

  async function callGeminiWithToolsBrowser(promptText, apiKey, history) {
    const systemInstruction = buildCavaBotCompactPromptHeader();

    const baseContents = [];
    (history || []).slice(-8).forEach(h => {
      if (h && h.text) {
        baseContents.push({ role: h.role === 'model' ? 'model' : 'user', parts: [{ text: h.text }] });
      }
    });
    baseContents.push({ role: 'user', parts: [{ text: promptText }] });

    const isInvalidKeyErr = (status, msg) => {
      if (status === 401 || status === 403) return true;
      return /api key not valid|api_key_invalid|invalid api key|permission denied/i.test(msg || '');
    };

    const runConversationOnModel = async (modelName, useTools = true) => {
      const contents = baseContents.map(c => ({ ...c, parts: [...c.parts] }));
      const toolsUsed = [];

      for (let round = 0; round < 5; round++) {
        const payload = {
          system_instruction: { parts: [{ text: systemInstruction }] },
          contents,
          generationConfig: { temperature: 0.15, maxOutputTokens: 2048 }
        };
        if (useTools) {
          payload.tools = [{ functionDeclarations: CAVABOT_TOOL_DECLARATIONS }];
        }

        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          }
        );
        const body = await res.json().catch(() => ({}));

        if (!res.ok) {
          const errMsg = (body && body.error && body.error.message) ? body.error.message : `HTTP ${res.status}`;
          return { ok: false, status: res.status, errMsg };
        }

        const cand = body.candidates && body.candidates[0];
        const candContent = cand && cand.content ? cand.content : null;
        const parts = candContent && Array.isArray(candContent.parts) ? candContent.parts : [];

        const fnCallParts = parts.filter(p => p && p.functionCall);
        if (fnCallParts.length > 0) {
          // Preservar el turno del modelo exactamente (incluyendo thoughtSignature si viene)
          contents.push({
            role: candContent.role || 'model',
            parts: parts
          });

          const fnResponses = fnCallParts.map(p => {
            const fc = p.functionCall;
            toolsUsed.push(fc.name);
            const toolResult = runCavaBotTool(fc.name, fc.args || {});
            return {
              functionResponse: {
                name: fc.name,
                response: { result: toolResult }
              }
            };
          });

          contents.push({
            role: 'user',
            parts: fnResponses
          });
          continue;
        }

        const replyText = parts
          .filter(p => p && p.text && !p.thought)
          .map(p => p.text)
          .join('\n')
          .trim();

        if (replyText) {
          return {
            ok: true,
            result: {
              success: true,
              model: modelName,
              toolsUsed: Array.from(new Set(toolsUsed)),
              rawText: replyText,
              reply: formatCavaBotMarkdownToHtml(replyText)
            }
          };
        }

        return { ok: false, status: 500, errMsg: `Respuesta vacía de ${modelName}.` };
      }

      return { ok: false, status: 500, errMsg: `Se superó el límite de iteraciones de herramientas en ${modelName}.` };
    };

    const modelsToTry = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
    const tried = new Set();
    let lastError = 'No se pudo conectar con Google Gemini.';
    let authFailed = false;

    const tryCandidate = async (modelName) => {
      let attempt = await runConversationOnModel(modelName, true);
      if (!attempt.ok && attempt.status === 400 && /tool|function_declarations|function calling/i.test(attempt.errMsg || '')) {
        attempt = await runConversationOnModel(modelName, false);
      }
      return attempt;
    };

    for (const modelName of modelsToTry) {
      tried.add(modelName);
      try {
        const attempt = await tryCandidate(modelName);
        if (attempt.ok) return attempt.result;
        lastError = `${modelName}: ${attempt.errMsg}`;
        if (isInvalidKeyErr(attempt.status, attempt.errMsg)) {
          authFailed = true;
          break;
        }
      } catch (err) {
        lastError = `${modelName}: ${err.message}`;
      }
    }

    if (!authFailed) {
      const discovered = await discoverGeminiModelsBrowser(apiKey);
      for (const modelName of discovered) {
        if (tried.has(modelName)) continue;
        tried.add(modelName);
        try {
          const attempt = await tryCandidate(modelName);
          if (attempt.ok) return attempt.result;
          lastError = `${modelName}: ${attempt.errMsg}`;
          if (isInvalidKeyErr(attempt.status, attempt.errMsg)) break;
        } catch (err) {
          lastError = `${modelName}: ${err.message}`;
        }
        if (tried.size >= 8) break;
      }
    }

    return { success: false, error: lastError };
  }

  window.askCavaBot = async function (promptText) {
    if (!promptText || !promptText.trim()) return;
    const cleanPrompt = promptText.trim();
    const input = document.getElementById('cavabot-input');
    if (input) input.value = '';

    appendCavaBotMessage(cleanPrompt, 'user');

    const apiKey = (localStorage.getItem('cavabot_gemini_api_key') || '').trim();

    if (apiKey) {
      const typingDiv = appendCavaBotMessage('✨ <em>CavaBot está consultando y calculando tus datos en vivo...</em>', 'bot');
      let result = null;
      try {
        result = await callGeminiWithToolsBrowser(cleanPrompt, apiKey, cavabotHistory.slice(-8));
      } catch (e) {
        result = { success: false, error: e.message };
      }

      if (typingDiv) typingDiv.remove();

      if (result && result.success) {
        cavabotHistory.push({ role: 'user', text: cleanPrompt });
        cavabotHistory.push({ role: 'model', text: result.rawText || result.reply });
        if (cavabotHistory.length > 16) cavabotHistory = cavabotHistory.slice(-16);

        const toolsLabel = (result.toolsUsed && result.toolsUsed.length > 0)
          ? ` &bull; cálculo en vivo`
          : '';
        const modelTag = result.model
          ? `<div style="margin-top:0.5rem; font-size:0.68rem; color:var(--text-subtle);">✨ ${result.model}${toolsLabel}</div>`
          : '';
        appendCavaBotMessage(`${result.reply}${modelTag}`, 'bot');
      } else {
        appendCavaBotMessage(`
          ❌ <strong>No se pudo obtener respuesta de Gemini IA</strong>
          <div style="margin-top:0.4rem; font-size:0.8rem; color:var(--rose);">${(result && result.error) ? result.error : 'Error desconocido al conectar con Google Gemini.'}</div>
          <div style="margin-top:0.65rem;">
            <button class="btn btn-sm btn-primary" onclick="window.openCavaBotSettings()"><i data-lucide="key"></i> Revisar Clave de Gemini</button>
          </div>
        `, 'bot');
      }
    } else {
      setTimeout(() => {
        const responseHtml = processCavaBotQuery(cleanPrompt);
        appendCavaBotMessage(`
          ${responseHtml}
          <div style="margin-top:0.75rem; padding-top:0.5rem; border-top:1px dashed var(--border-color); font-size:0.78rem; color:var(--text-muted);">
            ⚠️ <em>Respuesta local automática (sin IA). Para preguntas libres más complejas:</em>
            <br>
            <a href="javascript:void(0)" onclick="window.openCavaBotSettings()" style="color:var(--gold-accent); font-weight:bold; text-decoration:underline;">
              🔑 Configurá tu clave gratuita de Google Gemini
            </a>
          </div>
        `, 'bot');
      }, 180);
    }
  };

  window.handleCavaBotSubmit = function (e) {
    if (e && e.preventDefault) e.preventDefault();
    const input = document.getElementById('cavabot-input');
    if (input && input.value.trim()) {
      window.askCavaBot(input.value.trim());
    }
  };

  function appendCavaBotMessage(contentHtml, sender = 'bot') {
    const msgs = document.getElementById('cavabot-messages');
    if (!msgs) return null;

    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const msgDiv = document.createElement('div');
    msgDiv.className = `cavabot-msg cavabot-msg-${sender}`;
    msgDiv.innerHTML = `
      <div class="cavabot-bubble">${contentHtml}</div>
      <div class="cavabot-msg-time">${timeStr}</div>
    `;

    msgs.appendChild(msgDiv);
    msgs.scrollTop = msgs.scrollHeight;
    if (window.lucide) window.lucide.createIcons({ scope: msgDiv });
    return msgDiv;
  }

  function processCavaBotQuery(rawPrompt) {
    const prompt = (rawPrompt || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

    // 1. CONSULTAS DE VENTAS / FACTURACIÓN (Quincenas / Meses / Rangos)
    if (prompt.includes('vendi') || prompt.includes('factur') || prompt.includes('venta') || prompt.includes('recaud') || prompt.includes('operacion') || prompt.includes('ganancia') || prompt.includes('resumen')) {
      return answerVentasQuery(prompt, rawPrompt);
    }

    // 2. CONSULTAS DE STOCK / TOP VINOS / REPOSICIÓN / VALORACIÓN
    if (prompt.includes('stock') || prompt.includes('vino') || prompt.includes('botella') || prompt.includes('reponer') || prompt.includes('valor')) {
      return answerStockQuery(prompt, rawPrompt);
    }

    // 3. CONSULTAS DE CLIENTES / MEMBRESÍAS
    if (prompt.includes('cliente') || prompt.includes('membresia') || prompt.includes('elite') || prompt.includes('seleccion')) {
      return answerClientesQuery(prompt, rawPrompt);
    }

    // 4. CONSULTAS DE PROVEEDORES / COMPRAS
    if (prompt.includes('proveedor') || prompt.includes('compra') || prompt.includes('entrada')) {
      return answerProveedoresQuery(prompt, rawPrompt);
    }

    // 5. RESUMEN GENERAL / SALUDOS / AYUDA
    return answerGeneralQuery(prompt, rawPrompt);
  }

  function answerVentasQuery(prompt, rawPrompt) {
    const pad = n => String(n).padStart(2, '0');
    const fmtDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const now = new Date();
    const monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    const monthMap = [
      ['enero', 0], ['febrero', 1], ['marzo', 2], ['abril', 3], ['mayo', 4], ['junio', 5],
      ['julio', 6], ['agosto', 7], ['septiembre', 8], ['setiembre', 8], ['octubre', 9], ['noviembre', 10], ['diciembre', 11]
    ];

    let fromStr = '';
    let toStr = '';
    let periodTitle = '';

    const yearMatch = prompt.match(/\b(20\d{2})\b/);
    let targetYear = yearMatch ? parseInt(yearMatch[1], 10) : now.getFullYear();

    // 1. Rango explícito YYYY-MM-DD
    const isoRange = prompt.match(/(\d{4}-\d{2}-\d{2}).{1,15}(\d{4}-\d{2}-\d{2})/);
    // 2. Rango explícito DD/MM(/YYYY) al DD/MM(/YYYY)
    const slashRange = prompt.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*(?:al|a|hasta|-)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
    // 3. Rango "del D al D de <mes>"
    const delAlMes = prompt.match(/(?:del?\s+)?(\d{1,2})\s*(?:al|a|hasta|-)\s*(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)/);
    // 4. "ultimos N dias"
    const lastDaysMatch = prompt.match(/ultim[oa]s?\s+(\d+)\s+dias?/);

    if (isoRange) {
      fromStr = isoRange[1];
      toStr = isoRange[2];
      periodTitle = `${fromStr} al ${toStr}`;
    } else if (slashRange) {
      const y1 = slashRange[3] ? (slashRange[3].length === 2 ? 2000 + parseInt(slashRange[3], 10) : parseInt(slashRange[3], 10)) : targetYear;
      const y2 = slashRange[6] ? (slashRange[6].length === 2 ? 2000 + parseInt(slashRange[6], 10) : parseInt(slashRange[6], 10)) : y1;
      fromStr = `${y1}-${pad(parseInt(slashRange[2], 10))}-${pad(parseInt(slashRange[1], 10))}`;
      toStr = `${y2}-${pad(parseInt(slashRange[5], 10))}-${pad(parseInt(slashRange[4], 10))}`;
      periodTitle = `${slashRange[1]}/${slashRange[2]}/${y1} al ${slashRange[4]}/${slashRange[5]}/${y2}`;
    } else if (delAlMes) {
      const d1 = parseInt(delAlMes[1], 10);
      const d2 = parseInt(delAlMes[2], 10);
      const foundM = monthMap.find(([mName]) => mName === delAlMes[3]);
      const mIdx = foundM ? foundM[1] : now.getMonth();
      fromStr = `${targetYear}-${pad(mIdx + 1)}-${pad(d1)}`;
      toStr = `${targetYear}-${pad(mIdx + 1)}-${pad(d2)}`;
      periodTitle = `${d1} al ${d2} de ${monthNames[mIdx]} ${targetYear}`;
    } else if (lastDaysMatch) {
      const days = Math.max(1, parseInt(lastDaysMatch[1], 10));
      const dFrom = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
      fromStr = fmtDate(dFrom);
      toStr = fmtDate(now);
      periodTitle = `Últimos ${days} días (${fromStr} al ${toStr})`;
    } else if (prompt.includes('hoy')) {
      fromStr = fmtDate(now);
      toStr = fromStr;
      periodTitle = `Hoy (${fromStr})`;
    } else if (prompt.includes('ayer')) {
      const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      fromStr = fmtDate(yest);
      toStr = fromStr;
      periodTitle = `Ayer (${fromStr})`;
    } else if (prompt.includes('esta semana') || prompt.includes('ultima semana')) {
      const dFrom = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
      fromStr = fmtDate(dFrom);
      toStr = fmtDate(now);
      periodTitle = `Últimos 7 días (${fromStr} al ${toStr})`;
    } else if (prompt.includes('este ano')) {
      fromStr = `${now.getFullYear()}-01-01`;
      toStr = `${now.getFullYear()}-12-31`;
      periodTitle = `Todo el año ${now.getFullYear()}`;
    } else if (prompt.includes('ano pasado')) {
      const py = now.getFullYear() - 1;
      fromStr = `${py}-01-01`;
      toStr = `${py}-12-31`;
      periodTitle = `Todo el año ${py}`;
    } else {
      let month = now.getMonth();
      const foundMonth = monthMap.find(([mName]) => prompt.includes(mName));
      if (foundMonth) {
        month = foundMonth[1];
      } else if (prompt.includes('mes pasado')) {
        month = now.getMonth() - 1;
        if (month < 0) { month = 11; targetYear -= 1; }
      }

      const is2ndQuincena = prompt.includes('2da') || prompt.includes('segunda');
      const is1stQuincena = prompt.includes('1ra') || prompt.includes('primera');
      const lastDayOfMonth = new Date(targetYear, month + 1, 0).getDate();

      let dayFrom = 1;
      let dayTo = lastDayOfMonth;
      periodTitle = `${monthNames[month]} ${targetYear}`;

      if (is2ndQuincena) {
        dayFrom = 16;
        periodTitle = `2da Quincena de ${monthNames[month]} ${targetYear}`;
      } else if (is1stQuincena) {
        dayTo = 15;
        periodTitle = `1ra Quincena de ${monthNames[month]} ${targetYear}`;
      }

      fromStr = `${targetYear}-${pad(month + 1)}-${pad(dayFrom)}`;
      toStr = `${targetYear}-${pad(month + 1)}-${pad(dayTo)}`;
    }

    const res = runCavaBotTool('consultar_ventas', { fecha_desde: fromStr, fecha_hasta: toStr });
    if (!res || res.cantidadVentasOperaciones === 0) {
      return `
        📊 <strong>Ventas - ${periodTitle}</strong>
        <br><br>
        No se registraron ventas en el período <strong>${fromStr}</strong> al <strong>${toStr}</strong>.
      `;
    }

    const des = res.desgloseCantidadVentas;
    const bt = res.botellasPorTipo;
    return `
      📊 <strong>Ventas & Facturación - ${periodTitle}</strong>
      <div class="cavabot-card-stat">
        <div style="margin-bottom:0.35rem;">📦 <strong>Cantidad de Ventas:</strong> <strong class="text-gold" style="font-size:1.05rem;">${res.cantidadVentasOperaciones}</strong> operaciones <small class="text-muted">(${des.membresiaElite} Élite · ${des.membresiaSeleccion} Selección · ${des.ventaPorBotella} por Botella)</small></div>
        <div style="margin-bottom:0.35rem;">💵 <strong>Facturación Total:</strong> <span class="text-gold" style="font-size:1.05rem; font-weight:bold;">${formatCurrency(res.totalFacturadoARS)}</span></div>
        <div style="margin-bottom:0.35rem;">🍷 <strong>Botellas Vendidas:</strong> <strong>${res.totalBotellasVendidas}</strong> un. <small class="text-muted">(${bt.membresiaElite + bt.membresiaSeleccion} Membresía · ${bt.ventaPorBotella} Botella)</small></div>
        <div>📈 <strong>Ganancia PEPS:</strong> <span style="color:var(--emerald); font-weight:bold;">${formatCurrency(res.gananciaNominalPEPS_ARS)}</span> (${res.margenPorcentaje}%)</div>
      </div>
    `;
  }

  function answerStockQuery(prompt, rawPrompt) {
    if (prompt.includes('valor') || prompt.includes('cava')) {
      let valuation = 0;
      let totalBottles = 0;
      (state.articulos || []).forEach(a => {
        const m = getArticuloMetrics(a.id);
        totalBottles += m.stock;
        valuation += (m.stock * (m.ultimoCostoUnitario || 0));
      });
      return `
        💰 <strong>Valoración de la Cava en Stock</strong>
        <div class="cavabot-card-stat">
          <div style="margin-bottom:0.3rem;">🍷 <strong>Total Botellas en Cava:</strong> <strong>${totalBottles}</strong> unidades</div>
          <div>💵 <strong>Valoración Total de Costo:</strong> <span class="text-gold" style="font-size:1.05rem; font-weight:bold;">${formatCurrency(valuation)}</span></div>
        </div>
      `;
    }

    const isLowStock = prompt.includes('bajo') || prompt.includes('reponer') || prompt.includes('menos') || prompt.includes('alerta');
    const sortedArts = getSortedArticulos();

    if (isLowStock) {
      const lowStockList = sortedArts.filter(a => {
        if (a.noReponer) return false;
        const m = getArticuloMetrics(a.id);
        return m.stock <= 3;
      }).sort((a, b) => getArticuloMetrics(a.id).stock - getArticuloMetrics(b.id).stock);

      if (lowStockList.length === 0) {
        return `✅ <strong>Estado de Stock Excelente:</strong> No hay vinos con stock bajo (&le; 3 botellas) pendientes de reposición.`;
      }

      let tableRows = lowStockList.slice(0, 7).map(a => {
        const m = getArticuloMetrics(a.id);
        return `<tr><td><strong>${a.bodega}</strong> - ${a.etiqueta}</td><td>${a.cepa}</td><td><strong class="text-rose">${m.stock} bot.</strong></td></tr>`;
      }).join('');

      return `
        ⚠️ <strong>Vinos con Stock Bajo / Pendientes de Reposición:</strong>
        <table class="cavabot-table">
          <thead><tr><th>Vino</th><th>Cepa</th><th>Stock Actual</th></tr></thead>
          <tbody>${tableRows}</tbody>
        </table>
      `;
    }

    // Default: Top 5 Highest Stock
    const topStockList = [...sortedArts].sort((a, b) => getArticuloMetrics(b.id).stock - getArticuloMetrics(a.id).stock).slice(0, 5);

    let tableRows = topStockList.map((a, idx) => {
      const m = getArticuloMetrics(a.id);
      return `<tr><td><strong>#${idx + 1} ${a.bodega}</strong> - ${a.etiqueta}</td><td>${a.cepa}</td><td><strong class="text-gold">${m.stock} bot.</strong> (${m.cajasCompletas} cj + ${m.botellasSueltas} un)</td></tr>`;
    }).join('');

    return `
      🍷 <strong>Top 5 Vinos con Mayor Stock en Cava:</strong>
      <table class="cavabot-table">
        <thead><tr><th>Vino / Etiqueta</th><th>Cepa</th><th>Stock en Cava</th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    `;
  }

  function answerClientesQuery(prompt, rawPrompt) {
    const totalClientes = (state.clientes || []).length;
    let eliteCount = 0;
    let seleccionCount = 0;
    let sinMembCount = 0;

    (state.clientes || []).forEach(c => {
      const tipo = getClienteMembresiaTipo(c);
      if (tipo === 'Élite') eliteCount++;
      else if (tipo === 'Selección') seleccionCount++;
      else sinMembCount++;
    });

    if (prompt.includes('mejor') || prompt.includes('top') || prompt.includes('comprador')) {
      const clientStats = new Map();
      (state.salidas || []).forEach(s => {
        const cId = s.clienteId;
        const total = (Number(s.precioUnitario) || 0) * (Number(s.cantidadBotellas) || 0);
        const bot = Number(s.cantidadBotellas) || 0;
        if (!clientStats.has(cId)) {
          clientStats.set(cId, { totalDinero: 0, totalBotellas: 0 });
        }
        const curr = clientStats.get(cId);
        curr.totalDinero += total;
        curr.totalBotellas += bot;
      });

      const topClients = Array.from(clientStats.entries())
        .sort((a, b) => b[1].totalDinero - a[1].totalDinero)
        .slice(0, 5);

      let rows = topClients.map(([cId, stats], idx) => {
        const c = state.clientes.find(cli => String(cli.id) === String(cId));
        const cName = c ? `${c.nombre} ${c.apellido}` : 'Cliente N/A';
        const mTipo = c ? getClienteMembresiaTipo(c) : '';
        return `<tr><td><strong>#${idx + 1} ${cName}</strong> ${mTipo ? `<span class="badge badge-info">${mTipo}</span>` : ''}</td><td>${stats.totalBotellas} bot.</td><td><strong class="text-gold">${formatCurrency(stats.totalDinero)}</strong></td></tr>`;
      }).join('');

      return `
        👑 <strong>Top 5 Clientes con Mayor Facturación Histórica:</strong>
        <table class="cavabot-table">
          <thead><tr><th>Cliente</th><th>Botellas</th><th>Total Compras</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      `;
    }

    return `
      👥 <strong>Resumen de Clientes y Membresías BORRA:</strong>
      <div class="cavabot-card-stat">
        <div style="margin-bottom:0.3rem;">📋 <strong>Total Clientes Registrados:</strong> <strong>${totalClientes}</strong> clientes</div>
        <div style="margin-bottom:0.3rem;">👑 <strong>Membresía Élite:</strong> <span class="badge badge-warning">${eliteCount} miembros</span></div>
        <div style="margin-bottom:0.3rem;">🍷 <strong>Membresía Selección:</strong> <span class="badge badge-info">${seleccionCount} miembros</span></div>
        <div>👤 <strong>Sin Membresía / Público General:</strong> ${sinMembCount} clientes</div>
      </div>
    `;
  }

  function answerProveedoresQuery(prompt, rawPrompt) {
    const totalProvs = (state.proveedores || []).length;
    const totalEntradas = (state.entradas || []).length;
    const totalInversion = (state.entradas || []).reduce((sum, e) => sum + ((Number(e.precioCaja) || 0) * (Number(e.cantidadCajas) || 0)), 0);

    return `
      📦 <strong>Gestión de Proveedores y Compras:</strong>
      <div class="cavabot-card-stat">
        <div style="margin-bottom:0.3rem;">🏢 <strong>Proveedores Registrados:</strong> <strong>${totalProvs}</strong> distribuidores</div>
        <div style="margin-bottom:0.3rem;">🧾 <strong>Compras Registradas:</strong> <strong>${totalEntradas}</strong> operaciones</div>
        <div>💵 <strong>Inversión Total Acumulada:</strong> <span class="text-gold" style="font-size:1.05rem; font-weight:bold;">${formatCurrency(totalInversion)}</span></div>
      </div>
    `;
  }

  function answerGeneralQuery(prompt, rawPrompt) {
    return `
      🤖 <strong>CavaBot a tu servicio:</strong>
      <br>
      Puedo responder datos en tiempo real sobre tu emprendimiento de vinos.
      <br><br>
      💡 <strong>Ejemplos de preguntas que podés hacerme:</strong>
      <ul>
        <li><em>"¿Cuánto vendí en la segunda quincena de septiembre?"</em></li>
        <li><em>"¿Cuáles son los 5 vinos que más stock tienen?"</em></li>
        <li><em>"¿Qué vinos tienen stock bajo o hay que reponer?"</em></li>
        <li><em>"¿Quiénes son mis mejores clientes?"</em></li>
        <li><em>"¿Cuál es el valor total de la cava?"</em></li>
      </ul>
    `;
  }

  // Initialize
  checkSession();
  initMobileFilterToggles();
  applyCavaBotVisibility();
  loadState();

})();
