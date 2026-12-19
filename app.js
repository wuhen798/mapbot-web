/* 深圳门店 Mini App：高德地图 + 定位 + 最近门店列表 */
// 页面被托管到 GitHub Pages 等外部静态站时，由 config.js 指定 API 域名；同域部署留空
const API_BASE = (window.MAPBOT_API_BASE || '').replace(/\/+$/, '');
const CROSS_ORIGIN = Boolean(API_BASE) && !API_BASE.startsWith(location.origin);
const API = `${API_BASE}/api`;
const CENTER = [114.0579, 22.5431]; // 深圳市民中心（GCJ-02）
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const LIMIT_KEY = 'nearest_limit';

const tg = window.Telegram ? window.Telegram.WebApp : null;

const el = {
  map: document.getElementById('map'),
  status: document.getElementById('status'),
  list: document.getElementById('list'),
  limits: document.getElementById('limits'),
  hint: document.getElementById('hint'),
  manualToggle: document.getElementById('manual-toggle'),
  picker: document.getElementById('picker'),
  placeInput: document.getElementById('place-input'),
  placeSearchBtn: document.getElementById('place-search'),
  placeMapBtn: document.getElementById('place-map'),
  placeRelocateBtn: document.getElementById('place-relocate'),
  placeResults: document.getElementById('place-results'),
};

const state = {
  map: null,
  limit: DEFAULT_LIMIT,
  markers: new Map(),
  storeById: new Map(),
  activeId: null,
  me: null,
  meGcj: null,
  userDot: null,
  userCircle: null,
  pendingPick: false,
  suppressMapClick: false,
  manualLabel: null,
};

/* ---------- 基础工具 ---------- */

function setStatus(text) {
  el.status.textContent = text;
}

function showHint(text) {
  el.hint.textContent = text;
  el.hint.hidden = !text;
}

function formatDistance(meters) {
  return meters < 1000 ? `${meters} m` : `${(meters / 1000).toFixed(1)} km`;
}

async function getJSON(url, options) {
  const opts = { ...options };
  // ngrok 免费版会给带浏览器 UA 的请求塞“防滥用”HTML，带这个头才拿到真实 JSON
  opts.headers = { 'ngrok-skip-browser-warning': '1', ...(options && options.headers) };
  const res = await fetch(url, opts);
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText}`);
  }
  return res.json();
}

// 跨域时改用查询参数传 initData：任何自定义头都会触发预检，而隧道可能拦截 OPTIONS
function apiUrl(path, params) {
  const query = new URLSearchParams();
  if (CROSS_ORIGIN && tg && tg.initData) {
    query.set('initData', tg.initData);
  }
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null) query.set(key, value);
  });
  const qs = query.toString();
  return `${API}${path}${qs ? `?${qs}` : ''}`;
}

function authHeaders(extra) {
  const headers = { ...extra };
  if (!CROSS_ORIGIN && tg && tg.initData) {
    headers['X-Telegram-Init-Data'] = tg.initData;
  }
  return headers;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('地图脚本加载失败（检查高德 Key 域名白名单或网络）'));
    document.head.appendChild(script);
  });
}

/* ---------- 高德导航 ---------- */

const NAV_BASE = 'https://uri.amap.com/navigation';

function amapNavUrl(store) {
  const coordinate = store.crs === 'wgs84' ? 'wgs84' : 'gaode';
  const to = `${store.lon},${store.lat},${encodeURIComponent(store.name || '门店')}`;
  const parts = [`to=${to}`, `coordinate=${coordinate}`, 'mode=car', 'callnative=1', 'src=mapbot'];
  const me = state.meGcj;
  if (me) {
    const label = encodeURIComponent(state.manualLabel || '我的位置');
    parts.unshift(`from=${me.lng},${me.lat},${label}`);
  }
  return `${NAV_BASE}?${parts.join('&')}`;
}

// t.me 之类的链接必须用 openTelegramLink，否则会先跳系统浏览器再绕回 Telegram
function isTelegramLink(url) {
  try {
    const host = new URL(url, location.href).hostname.toLowerCase();
    return host === 't.me' || host === 'telegram.me' || host === 'telegram.dog';
  } catch (error) {
    return false;
  }
}

function openExternal(url) {
  if (tg) {
    if (isTelegramLink(url) && typeof tg.openTelegramLink === 'function') {
      tg.openTelegramLink(url);
      return;
    }
    if (typeof tg.openLink === 'function') {
      tg.openLink(url);
      return;
    }
  }
  window.open(url, '_blank', 'noopener');
}

// 简介里的网页链接和 @用户名转成可点链接；Telegram 内必须走 openLink，否则会被拦
const INTRO_LINK_RE = /(https?:\/\/[^\s<>"'()（）【】。，；！？、]+|@[A-Za-z0-9_]{5,32})/g;

function introNodes(text) {
  const nodes = [];
  let last = 0;
  // 带 /g 的正则会被上次 test/matchAll 改动 lastIndex，这里必须归零，否则第一个链接会被跳过
  INTRO_LINK_RE.lastIndex = 0;
  for (const match of text.matchAll(INTRO_LINK_RE)) {
    const raw = match[0];
    const start = match.index;
    if (start > last) nodes.push(document.createTextNode(text.slice(last, start)));
    const href = raw.startsWith('@') ? `https://t.me/${raw.slice(1)}` : raw;
    const link = document.createElement('a');
    link.className = 'popup__link';
    link.href = href;
    link.textContent = raw;
    link.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openExternal(href);
    });
    nodes.push(link);
    last = start + raw.length;
  }
  if (last < text.length) nodes.push(document.createTextNode(text.slice(last)));
  return nodes;
}

// 富文本清洗后的片段里，逐个文本节点做链接转换（保留外层加粗/颜色等格式）
function linkifyFragment(fragment) {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (walker.nextNode()) texts.push(walker.currentNode);
  for (const node of texts) {
    const value = node.nodeValue || '';
    INTRO_LINK_RE.lastIndex = 0;
    if (!INTRO_LINK_RE.test(value)) continue;
    node.replaceWith(...introNodes(value));
  }
}

/* ---------- 数量设置 ---------- */

function applyLimit(value) {
  const limit = Math.max(1, Math.min(Number(value) || DEFAULT_LIMIT, MAX_LIMIT));
  state.limit = limit;
  for (const chip of el.limits.querySelectorAll('.chip')) {
    chip.classList.toggle('is-active', Number(chip.dataset.limit) === limit);
  }
}

function readLimit(fallback) {
  return new Promise((resolve) => {
    const cached = Number(localStorage.getItem(LIMIT_KEY));
    if (cached > 0) {
      resolve(cached);
      return;
    }
    const storage = tg && tg.CloudStorage;
    if (!storage || typeof storage.getItem !== 'function') {
      resolve(fallback);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(Number(value) > 0 ? Number(value) : fallback);
    };
    try {
      storage.getItem(LIMIT_KEY, (error, value) => finish(error ? fallback : value));
    } catch (error) {
      // 旧版 Telegram 客户端不支持 CloudStorage，直接回退默认值
      finish(fallback);
    }
    setTimeout(() => finish(fallback), 1500);
  });
}

function writeLimit(value) {
  localStorage.setItem(LIMIT_KEY, String(value));
  if (tg && tg.CloudStorage && typeof tg.CloudStorage.setItem === 'function') {
    try {
      tg.CloudStorage.setItem(LIMIT_KEY, String(value));
    } catch (error) {
      // 忽略不支持 CloudStorage 的客户端
    }
  }
}

/* ---------- 地图 ---------- */

async function initMap(config) {
  window._AMapSecurityConfig = { securityJsCode: config.amapSecurityCode || '' };
  const src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(config.amapKey)}&plugin=AMap.Scale,AMap.PlaceSearch`;
  await loadScript(src);

  state.map = new AMap.Map(el.map, {
    zoom: 12,
    center: CENTER,
    viewMode: '2D',
    resizeEnable: true,
    mapStyle: tg && tg.colorScheme === 'dark' ? 'amap://styles/dark' : 'amap://styles/whitesmoke',
  });
  state.map.addControl(new AMap.Scale());
  state.infoWindow = new AMap.InfoWindow({ offset: new AMap.Pixel(0, -32), autoMove: false });
  state.map.on('click', (event) => {
    if (!state.pendingPick || state.suppressMapClick) return;
    state.pendingPick = false;
    usePosition(
      { lat: event.lnglat.getLat(), lon: event.lnglat.getLng(), crs: 'gcj02' },
      '地图选点',
    );
  });
  // 缩放/平移后屏幕间距变化，需要重新避让店名
  state.map.on('zoomend', scheduleLayout);
  state.map.on('moveend', scheduleLayout);
}

function createMarkerContent(store) {
  const wrap = document.createElement('div');
  wrap.className = 'marker';

  const label = document.createElement('span');
  label.className = 'marker__label';
  label.textContent = store.name;

  const pin = document.createElement('span');
  pin.className = 'marker__pin';

  wrap.append(label, pin);
  return wrap;
}

function setActiveMarker(storeId) {
  state.activeId = storeId;
  for (const [id, marker] of state.markers) {
    const element = marker.__el;
    if (element) {
      element.classList.toggle('marker--active', id === storeId);
    }
    marker.setzIndex(id === storeId ? 160 : 120);
  }
  scheduleLayout();
}

/* ---------- 店名避让：距离太近时把店名错开方位，仍冲突就只留圆点 ---------- */

const LABEL_VARIANTS = ['', 'down', 'left', 'right'];
const PIN_OVERLAP_PX = 14; // 圆点屏幕距离小于该值即视为重叠，点击时轮换

let layoutPending = false;

function scheduleLayout() {
  if (layoutPending) return;
  layoutPending = true;
  requestAnimationFrame(() => {
    layoutPending = false;
    layoutMarkers();
  });
}

function markerPoint(store) {
  if (!state.map || !store) return null;
  const pixel = state.map.lngLatToContainer([store.lon, store.lat]);
  if (!pixel) return null;
  return { x: pixel.getX(), y: pixel.getY() };
}

function labelRect(x, y, w, h, variant) {
  if (variant === 'down') return { l: x - w / 2, r: x + w / 2, t: y + 6, b: y + 6 + h };
  if (variant === 'left') return { l: x - 14 - w, r: x - 14, t: y - 8 - h / 2, b: y - 8 + h / 2 };
  if (variant === 'right') return { l: x + 14, r: x + 14 + w, t: y - 8 - h / 2, b: y - 8 + h / 2 };
  return { l: x - w / 2, r: x + w / 2, t: y - 18 - h, b: y - 18 };
}

function rectsHit(a, b) {
  return a.l < b.r + 2 && a.r > b.l - 2 && a.t < b.b + 2 && a.b > b.t - 2;
}

function applyLabelVariant(element, variant) {
  element.classList.remove('marker--down', 'marker--left', 'marker--right', 'marker--hide-label');
  if (variant === 'hide-label') element.classList.add('marker--hide-label');
  else if (variant) element.classList.add(`marker--${variant}`);
}

function layoutMarkers() {
  if (!state.map) return;
  const items = [];
  for (const [id, marker] of state.markers) {
    const point = markerPoint(state.storeById.get(id));
    if (!point || !marker.__el) continue;
    const el = marker.__el;
    const label = el.querySelector('.marker__label');
    // 店名宽度只量一次，隐藏后 offsetWidth 会变成 0
    if (!el.__labelW && label && label.offsetWidth) {
      el.__labelW = label.offsetWidth;
      el.__labelH = label.offsetHeight || 17;
    }
    items.push({ id, marker, x: point.x, y: point.y });
  }
  // 选中店优先占默认位置，其余按屏幕位置自上而下排
  items.sort((a, b) => {
    if (a.id === state.activeId) return -1;
    if (b.id === state.activeId) return 1;
    return a.y - b.y || a.x - b.x;
  });

  const placed = [];
  for (const item of items) {
    const el = item.marker.__el;
    const w = el.__labelW || 64;
    const h = el.__labelH || 17;
    let chosen = 'hide-label';
    for (const variant of LABEL_VARIANTS) {
      const rect = labelRect(item.x, item.y, w, h, variant);
      if (!placed.some((other) => rectsHit(rect, other))) {
        chosen = variant;
        placed.push(rect);
        break;
      }
    }
    applyLabelVariant(el, chosen);
  }
}

function overlappingGroup(storeId) {
  const base = markerPoint(state.storeById.get(storeId));
  if (!base) return [storeId];
  const group = [storeId];
  for (const id of state.markers.keys()) {
    if (id === storeId) continue;
    const point = markerPoint(state.storeById.get(id));
    if (!point) continue;
    if (Math.hypot(point.x - base.x, point.y - base.y) <= PIN_OVERLAP_PX) group.push(id);
  }
  return group;
}

async function loadStores() {
  const data = await getJSON(apiUrl('/stores'), CROSS_ORIGIN ? undefined : { headers: authHeaders() });
  for (const store of data.stores || []) {
    const content = createMarkerContent(store);
    const marker = new AMap.Marker({
      position: [store.lon, store.lat],
      title: store.name,
      content,
      anchor: 'bottom-center',
      zIndex: 120,
      map: state.map,
    });
    marker.__el = content;
    marker.on('click', () => {
      state.suppressMapClick = true;
      setTimeout(() => {
        state.suppressMapClick = false;
      }, 300);
      const group = overlappingGroup(store.id);
      if (group.length > 1) {
        // 同一位置有多家店：按 id 排序轮流切换，否则永远只能点到最上层那家
        const sorted = [...group].sort();
        const nextId = sorted[(sorted.indexOf(store.id) + 1) % sorted.length];
        const nextStore = state.storeById.get(nextId);
        if (nextStore) {
          focusStore(nextStore);
          setStatus(`此处共 ${group.length} 家门店，再点一次切换`);
          return;
        }
      }
      focusStore(store);
    });
    state.markers.set(store.id, marker);
    state.storeById.set(store.id, store);
  }
  scheduleLayout();
}

function drawUser({ lng, lat }) {
  if (!state.map) return;
  if (state.userDot) {
    state.userDot.setCenter([lng, lat]);
    state.userCircle.setCenter([lng, lat]);
  } else {
    state.userCircle = new AMap.Circle({
      center: [lng, lat],
      radius: 300,
      strokeColor: '#2481cc',
      strokeWeight: 1,
      fillColor: '#2481cc',
      fillOpacity: 0.12,
      zIndex: 100,
      map: state.map,
    });
    state.userDot = new AMap.CircleMarker({
      center: [lng, lat],
      radius: 6,
      strokeColor: '#ffffff',
      strokeWeight: 2,
      fillColor: '#2481cc',
      fillOpacity: 1,
      zIndex: 200,
      map: state.map,
    });
    state.map.setZoomAndCenter(13, [lng, lat]);
  }
}

function storePopupContent(store) {
  const box = document.createElement('div');
  box.className = 'popup';

  const title = document.createElement('strong');
  title.className = 'popup__name';
  title.textContent = store.name;
  box.append(title);

  if (typeof store.distance_m === 'number') {
    const dist = document.createElement('span');
    dist.className = 'popup__dist';
    dist.textContent = formatDistance(store.distance_m);
    box.append(dist);
  }

  if (store.addr) {
    const addr = document.createElement('p');
    addr.className = 'popup__addr';
    addr.textContent = store.addr;
    box.append(addr);
  }

  if (store.intro) {
    const intro = document.createElement('p');
    intro.className = 'popup__intro';
    // 简介是受限富文本：先按白名单重建 DOM，再把文本节点里的链接变成可点链接
    const fragment = window.RichIntro
      ? RichIntro.fragment(store.intro)
      : document.createTextNode(store.intro);
    linkifyFragment(fragment);
    intro.append(fragment);
    box.append(intro);
  }

  const nav = document.createElement('button');
  nav.type = 'button';
  nav.className = 'item__nav';
  nav.textContent = '导航';
  nav.addEventListener('click', () => openExternal(amapNavUrl(store)));
  box.append(nav);

  return box;
}

function resizeMap() {
  // 列表渲染会撑高底部面板、压缩地图容器，高德画布不会自动跟随，必须手动 resize
  if (state.map && typeof state.map.resize === 'function') {
    state.map.resize();
    scheduleLayout();
  }
}

function focusStore(store) {
  if (state.map) {
    const map = state.map;
    resizeMap();
    map.setZoomAndCenter(16, [store.lon, store.lat], true);
    setActiveMarker(store.id);
    if (state.infoWindow) {
      state.infoWindow.setContent(storePopupContent(store));
      state.infoWindow.open(map, [store.lon, store.lat]);
    }
  }
  for (const item of el.list.querySelectorAll('.item')) {
    item.classList.toggle('is-active', item.dataset.id === store.id);
  }
}

/* ---------- 定位 ---------- */

function locateByTelegram() {
  const manager = tg && tg.LocationManager;
  if (!manager || typeof manager.init !== 'function') {
    return Promise.resolve(null);
  }
  // init 或 getLocation 的回调可能一直不来，超时后交给浏览器定位兜底
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    setTimeout(() => finish(null), 6000);
    try {
      manager.init(() => {
        if (!manager.isLocationAvailable) {
          finish(null);
          return;
        }
        manager.getLocation((location) => {
          finish(
            location && typeof location.latitude === 'number'
              ? { lat: location.latitude, lon: location.longitude, crs: 'wgs84' }
              : null,
          );
        });
      });
    } catch (error) {
      finish(null);
    }
  });
}

function locateByBrowser() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('当前环境不支持定位'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) =>
        resolve({
          lat: position.coords.latitude,
          lon: position.coords.longitude,
          crs: 'wgs84',
        }),
      () => reject(new Error('定位被拒绝')),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  });
}

async function locate() {
  const fromTelegram = await locateByTelegram();
  return fromTelegram || locateByBrowser();
}

/* ---------- 手动定位（用户不授权定位时的兜底） ---------- */

let placeSearch = null;
let locateToken = 0;

// 地点搜索由浏览器直连高德，消耗「地点搜索」配额且后端无法计数，只能在前端节流
const SEARCH_MIN_INTERVAL = 1000;
const SEARCH_SESSION_CAP = 30;
let lastSearchAt = 0;
let searchCount = 0;

function openPicker(message, focus = false) {
  // 用户转向手动定位，作废仍在进行的自动定位
  locateToken += 1;
  state.pendingPick = false;
  el.picker.hidden = false;
  if (message) setStatus(message);
  if (focus) el.placeInput.focus();
  resizeMap();
}

function closePicker() {
  el.picker.hidden = true;
  el.placeResults.hidden = true;
  resizeMap();
}

function parseCoords(text) {
  const nums = text
    .split(/[^0-9.+-]+/)
    .filter(Boolean)
    .map(Number);
  if (nums.length !== 2 || nums.some((value) => !Number.isFinite(value))) return null;
  const [a, b] = nums;
  const inShenzhen = (lat, lon) => lat > 22 && lat < 23.5 && lon > 113 && lon < 115;
  if (inShenzhen(a, b)) return { lat: a, lon: b };
  if (inShenzhen(b, a)) return { lat: b, lon: a };
  return null;
}

function searchPlace(keyword) {
  if (!window.AMap || typeof AMap.PlaceSearch !== 'function') {
    setStatus('地点搜索不可用，请改用地图点选或输入经纬度');
    return;
  }
  if (searchCount >= SEARCH_SESSION_CAP) {
    setStatus(`本次已搜索 ${SEARCH_SESSION_CAP} 次，请直接在地图上点选`);
    return;
  }
  const now = Date.now();
  if (now - lastSearchAt < SEARCH_MIN_INTERVAL) {
    setStatus('搜索太快了，请稍等一秒');
    return;
  }
  searchCount += 1;
  lastSearchAt = now;
  // 冷却期间禁用按钮，避免连点把配额刷掉
  el.placeSearchBtn.disabled = true;
  setTimeout(() => {
    el.placeSearchBtn.disabled = false;
  }, SEARCH_MIN_INTERVAL);
  if (!placeSearch) {
    placeSearch = new AMap.PlaceSearch({
      city: '深圳',
      citylimit: true,
      pageSize: 8,
      extensions: 'base',
    });
  }
  setStatus('正在搜索地点…');
  placeSearch.search(keyword, (status, result) => {
    const pois = status === 'complete' && result && result.poiList ? result.poiList.pois : [];
    renderPlaceResults(pois);
    setStatus(pois.length ? `找到 ${pois.length} 个地点，点选一个` : '没找到，换个更具体的关键词');
  });
}

function renderPlaceResults(pois) {
  el.placeResults.textContent = '';
  el.placeResults.hidden = !pois.length;
  for (const poi of pois) {
    if (!poi.location) continue;
    const item = document.createElement('li');
    item.className = 'result';

    const name = document.createElement('span');
    name.className = 'result__name';
    name.textContent = poi.name || '未命名地点';

    const addr = document.createElement('span');
    addr.className = 'result__addr';
    addr.textContent = poi.address || '';

    item.append(name, addr);
    item.addEventListener('click', () => {
      usePosition(
        { lat: poi.location.lat, lon: poi.location.lng, crs: 'gcj02' },
        poi.name || '地图选点',
      );
    });
    el.placeResults.appendChild(item);
  }
}

function handlePlaceSearch() {
  const keyword = el.placeInput.value.trim();
  if (!keyword) {
    setStatus('请输入地点名或经纬度');
    return;
  }
  const coords = parseCoords(keyword);
  if (coords) {
    usePosition({ ...coords, crs: 'gcj02' }, '手动位置');
    return;
  }
  searchPlace(keyword);
}

async function usePosition(position, label) {
  locateToken += 1;
  state.manualLabel = label || '手动位置';
  closePicker();
  el.placeInput.value = '';
  await query(position);
}

function setupPicker() {
  el.manualToggle.addEventListener('click', () => {
    if (el.picker.hidden) {
      openPicker('输入地点或坐标，也可在地图上点选', true);
    } else {
      closePicker();
    }
  });
  el.placeSearchBtn.addEventListener('click', handlePlaceSearch);
  el.placeInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handlePlaceSearch();
    }
  });
  el.placeMapBtn.addEventListener('click', () => {
    closePicker();
    state.pendingPick = true;
    setStatus('在地图上点一下作为你的位置');
  });
  el.placeRelocateBtn.addEventListener('click', () => {
    closePicker();
    state.manualLabel = null;
    refresh();
  });
}

/* ---------- 查询与渲染 ---------- */

async function query(position) {
  setStatus('正在查询最近门店…');
  try {
    const data = await getJSON(
      CROSS_ORIGIN
        ? apiUrl('/nearest', {
            lat: position.lat,
            lon: position.lon,
            limit: state.limit,
            crs: position.crs,
          })
        : `${API}/nearest`,
      CROSS_ORIGIN
        ? undefined
        : {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              lat: position.lat,
              lon: position.lon,
              limit: state.limit,
              crs: position.crs,
            }),
          },
    );
    state.me = position;
    state.meGcj = data.user;
    drawUser(data.user);
    renderList(data.stores || []);
    const prefix = state.manualLabel ? `${state.manualLabel} · ` : '';
    setStatus(
      data.stores && data.stores.length
        ? `${prefix}最近 ${data.stores.length} 家`
        : `${prefix}附近暂无门店`,
    );
  } catch (error) {
    setStatus(`查询失败：${error.message}`);
  }
}

async function refresh() {
  const token = ++locateToken;
  setStatus('正在获取定位…');
  try {
    const position = await locate();
    if (token !== locateToken) return; // 期间用户已手动选点，丢弃这次结果
    state.manualLabel = null;
    await query(position);
  } catch (error) {
    if (token !== locateToken) return;
    openPicker('未获取到定位，可搜索地点或在地图上点选');
  }
}

function renderList(stores) {
  el.list.textContent = '';
  if (!stores.length) {
    const empty = document.createElement('li');
    empty.className = 'item item--empty';
    empty.textContent = '暂无门店，试试放大地图或联系管理员添加';
    el.list.appendChild(empty);
    resizeMap();
    return;
  }
  stores.forEach((store, index) => {
    const item = document.createElement('li');
    item.className = 'item';
    item.dataset.id = store.id;

    const rank = document.createElement('span');
    rank.className = 'item__rank';
    rank.textContent = String(index + 1);

    const body = document.createElement('div');
    body.className = 'item__body';

    const name = document.createElement('p');
    name.className = 'item__name';
    name.textContent = store.name;

    const meta = document.createElement('p');
    meta.className = 'item__meta';
    const introText = store.intro && window.RichIntro ? RichIntro.text(store.intro) : store.intro;
    meta.textContent = store.addr || introText || '—';

    const distance = document.createElement('span');
    distance.className = 'item__dist';
    distance.textContent = formatDistance(store.distance_m);

    body.append(name, meta);
    item.append(rank, body, distance);

    const nav = document.createElement('button');
    nav.type = 'button';
    nav.className = 'item__nav';
    nav.textContent = '导航';
    nav.setAttribute('aria-label', `在高德地图中导航到${store.name}`);
    nav.addEventListener('click', (event) => {
      event.stopPropagation();
      openExternal(amapNavUrl(store));
    });
    item.append(nav);
    item.addEventListener('click', () => focusStore(store));
    el.list.appendChild(item);
  });
  resizeMap();
}

/* ---------- 启动 ---------- */

async function boot() {
  if (tg) {
    tg.ready();
    tg.expand();
    tg.setHeaderColor('secondary_bg_color');
  }
  // /api/config 需要 initData：同域走请求头，跨域由 apiUrl 拼到查询串
  const config = await getJSON(apiUrl('/config'), CROSS_ORIGIN ? undefined : { headers: authHeaders() });
  applyLimit(await readLimit(config.defaultLimit || DEFAULT_LIMIT));

  // 先绑定数量切换，避免定位被卡住时按钮也一起失效
  el.limits.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    applyLimit(Number(chip.dataset.limit));
    writeLimit(state.limit);
    if (state.me) {
      query(state.me);
    } else {
      refresh();
    }
  });
  setupPicker();

  if (!config.amapKey) {
    showHint(config.mapNotice || '未配置高德 Key，地图不可用，但仍可查看最近门店列表');
    await refresh();
    return;
  }
  if (!config.amapSecurityCode) {
    showHint('未配置高德安全密钥（AMAP_SECURITY_CODE），地图可能加载失败');
  }

  await initMap(config);
  await loadStores();
  await refresh();
}

boot().catch((error) => {
  console.error(error);
  const message = error.message || '';
  if (/^401\b/.test(message)) {
    // 没有有效 initData：普通浏览器直接打开、或签名过期
    showHint('请从 Telegram 内打开本页面');
    setStatus('未授权');
    return;
  }
  if (/^429\b/.test(message)) {
    showHint('请求过于频繁，请稍后重试');
    setStatus('已限流');
    return;
  }
  const networkIssue = error instanceof TypeError || /Failed to fetch|NetworkError/i.test(message);
  const where = CROSS_ORIGIN ? `API 地址 ${API_BASE}` : '本页面所在域名';
  showHint(
    networkIssue
      ? `初始化失败：无法连接接口（${where}），请检查服务是否运行、config.js 的 API 地址是否正确`
      : `初始化失败：${message}`,
  );
  setStatus('初始化失败');
});
