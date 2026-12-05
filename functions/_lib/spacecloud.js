/** SpaceCloud iCal calendars. Feed URLs stay in SPACECLOUD_ICAL_FEEDS (server secret).
 * Snapshots are separate from reservations: no customer/payment data is invented.
 * The server collector refreshes snapshots; admin calendar reads use a prepared display projection.
 */
import { sha256Hex } from './auth.js';
import { historicalCalendarRows, rememberFeedEvents, reconcileCalendarHistory } from './spacecloud-history.js';
import { calendarEventIdentity } from './spacecloud-identity.js';
import { isCalendarLinked, reconcileCalendarLinks } from './spacecloud-links.js';
import { bookingSegments } from './booking-spacecloud-sync.js';
import { bookingHoldScope } from './booking-hold-scope.js';
import { loadHostCalendar } from './spacecloud-host-calendar.js';
import { publishCalendarDisplay, invalidateCalendarDisplay } from './spacecloud-display.js';
import { calendarReservationId } from './spacecloud-sales.js';
import { reservationDetails } from './spacecloud-reservation-details.js';

const TTL = 15 * 1000;
const DAY = 86400000, KST = 9 * 3600000;
const MAX_BYTES = 2 * 1024 * 1024;
const TABLE = `CREATE TABLE IF NOT EXISTS spacecloud_calendar_cache (
  space TEXT PRIMARY KEY, config_hash TEXT NOT NULL, checked_at INTEGER NOT NULL,
  updated_at INTEGER, error TEXT, events_json TEXT NOT NULL DEFAULT '[]')`;
const SETTINGS = `CREATE TABLE IF NOT EXISTS spacecloud_calendar_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1), payload TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
const pending = new Map();

export function validateFeedConfig(config) {
  if (!config || Array.isArray(config) || typeof config !== 'object') throw new Error('feed-config');
  return Object.entries(config).map(([space, url]) => {
    if (!/^r[1-5]$/.test(space) || typeof url !== 'string') throw new Error('feed-config');
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'api.spacecloud.kr' || u.port || u.username || u.password || u.hash
      || u.pathname !== '/partner/reservations/ical' || !/^\d+$/.test(u.searchParams.get('product_id') || '')
      || !/^[a-zA-Z0-9_-]+$/.test(u.searchParams.get('ical_uid') || '')
      || [...u.searchParams.keys()].length !== 2) throw new Error('feed-config');
    return { space, url: u.href };
  });
}

const toBase64 = bytes => btoa(String.fromCharCode(...bytes));
const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
async function configKey(env, source) {
  const secret = source === 'session' ? env.SESSION_SECRET : env.ADMIN_KEY;
  if (!secret) throw new Error('missing-config-key');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('spacecloud-config-v1|' + secret));
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function readFeedConfig(env) {
  let row;
  try { row = await env.DB.prepare('SELECT payload FROM spacecloud_calendar_settings WHERE id = 1').first(); }
  catch (error) {
    if (!/no such table/i.test(error.message)) throw error;
    await env.DB.prepare(SETTINGS).run();
    row = await env.DB.prepare('SELECT payload FROM spacecloud_calendar_settings WHERE id = 1').first();
  }
  if (row) {
    const data = JSON.parse(row.payload);
    if (data.v !== 1) throw new Error('invalid-config');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(data.iv) },
      await configKey(env, data.key_source), fromBase64(data.cipher));
    return validateFeedConfig(JSON.parse(new TextDecoder().decode(plain)));
  }
  return env.SPACECLOUD_ICAL_FEEDS ? validateFeedConfig(JSON.parse(env.SPACECLOUD_ICAL_FEEDS)) : [];
}
export async function saveFeedConfig(env, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('feed-config');
  let previous;
  try { previous = Object.fromEntries((await readFeedConfig(env)).map(f => [f.space, f.url])); }
  catch {
    if (!['r1', 'r2', 'r3', 'r4', 'r5'].every(room => typeof changes[room] === 'string' && changes[room].trim())) throw new Error('feed-config');
    previous = {};
  }
  const next = { ...previous };
  for (const [space, value] of Object.entries(changes)) {
    if (typeof value !== 'string' || !/^r[1-5]$/.test(space)) throw new Error('feed-config');
    if (value.trim()) next[space] = value.trim();
  }
  const feeds = validateFeedConfig(next);
  if (!feeds.length) throw new Error('feed-config');
  const source = env.SESSION_SECRET ? 'session' : 'admin', iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await configKey(env, source),
    new TextEncoder().encode(JSON.stringify(Object.fromEntries(feeds.map(f => [f.space, f.url])))));
  const payload = JSON.stringify({ v: 1, key_source: source, iv: toBase64(iv), cipher: toBase64(new Uint8Array(cipher)) });
  await env.DB.prepare(`INSERT INTO spacecloud_calendar_settings (id, payload, updated_at) VALUES (1, ?1, ?2)
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`).bind(payload, Date.now()).run();
}

function unescapeText(value) {
  return value.replace(/\\([nN,;\\])/g, (_, c) => /n/i.test(c) ? '\n' : c).replace(/\u0000/g, '');
}
function parseDate(prop) {
  if (!prop) throw new Error('missing-time');
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(prop.value);
  if (!m || (prop.params.VALUE === 'DATE' && m[4] !== undefined)) throw new Error('invalid-time');
  const [, year, month, day, hour = '00', minute = '00', second = '00', utc] = m;
  const tz = prop.params.TZID;
  if (tz && !['Asia/Seoul', 'UTC', 'Etc/UTC'].includes(tz)) throw new Error('unsupported-timezone');
  const wall = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second);
  const d = new Date(wall);
  if (d.getUTCFullYear() !== +year || d.getUTCMonth() !== +month - 1 || d.getUTCDate() !== +day
    || +hour > 23 || +minute > 59 || +second !== 0) throw new Error('invalid-time');
  return wall - (utc || tz === 'UTC' || tz === 'Etc/UTC' ? 0 : KST);
}
function safeEventUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port
      && ['spacecloud.kr', 'www.spacecloud.kr', 'partner.spacecloud.kr'].includes(u.hostname) ? u.href : '';
  } catch { return ''; }
}

/** Fail the whole snapshot on malformed/unsupported events, retaining the previous good data. */
export function parseCalendar(text, { includeCancelled = false } = {}) {
  if (typeof text !== 'string' || text.length > MAX_BYTES) throw new Error('invalid-calendar');
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '').trim().split('\n');
  if (lines[0] !== 'BEGIN:VCALENDAR' || lines[lines.length - 1] !== 'END:VCALENDAR') throw new Error('invalid-calendar');
  const events = new Map(); let props = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { if (props) throw new Error('invalid-calendar'); props = {}; continue; }
    if (line === 'END:VEVENT') {
      if (!props || !props.UID || !props.UID.value || props.UID.value.length > 500) throw new Error('invalid-event');
      const uid = unescapeText(props.UID.value);
      if (events.has(uid)) throw new Error('duplicate-uid');
      if (props.RRULE || props.RDATE || props.EXDATE || props['RECURRENCE-ID']) throw new Error('unsupported-recurrence');
      const start = parseDate(props.DTSTART), end = parseDate(props.DTEND);
      if (!(end > start) || end - start > 366 * DAY) throw new Error('invalid-range');
      events.set(uid, { uid, start, end, title: unescapeText(props.SUMMARY?.value || '스페이스클라우드 일정').slice(0, 200),
        source_url: safeEventUrl(props.URL?.value || ''), cancelled: props.STATUS?.value === 'CANCELLED' });
      if (events.size > 5000) throw new Error('too-many-events');
      props = null; continue;
    }
    if (!props) continue;
    const colon = line.indexOf(':'); if (colon < 1) throw new Error('invalid-event');
    const [name, ...parameters] = line.slice(0, colon).split(';');
    // Only the fields needed by the calendar are retained. Never persist feed tokens.
    if (!['UID', 'DTSTART', 'DTEND', 'SUMMARY', 'URL', 'STATUS', 'RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID'].includes(name)) continue;
    if (props[name]) throw new Error('duplicate-property');
    const params = {};
    for (const p of parameters) { const i = p.indexOf('='); if (i > 0) params[p.slice(0, i)] = p.slice(i + 1).replace(/^"|"$/g, ''); }
    props[name] = { value: line.slice(colon + 1), params };
  }
  if (props) throw new Error('invalid-calendar');
  return [...events.values()].filter(e => includeCancelled || !e.cancelled);
}

export async function calendarRows(events, space, updatedAt, { from, to } = {}) {
  const rows = [];
  const fromDay = from ? Math.floor(Date.parse(from + 'T00:00:00Z') / DAY) : -Infinity;
  const toDay = to ? Math.floor(Date.parse(to + 'T00:00:00Z') / DAY) : Infinity;
  for (const event of events) {
    const first = Math.max(Math.floor((event.start + KST) / DAY), fromDay);
    const last = Math.min(Math.ceil((event.end + KST) / DAY), toDay + 1);
    for (let day = first; day < last; day++) {
      if (rows.length >= 6000) throw new Error('too-many-events');
      const date = new Date(day * DAY).toISOString().slice(0, 10);
      rows.push({ code: 'SC' + space.slice(1) + '-' + (await sha256Hex(calendarEventIdentity(event) + '|' + date)).slice(0, 16), external: true,
        status: 'confirmed', space, date, start_min: Math.max(0, (event.start + KST - day * DAY) / 60000),
        end_min: Math.min(1440, (event.end + KST - day * DAY) / 60000), customer_name: event.title, ...(event.board_name?{board_name:event.board_name}:{}),
        ...(/^\d{1,20}$/.test(event.source_manual_id||'')?{source_manual_id:event.source_manual_id,
          source_manual_date:new Date(event.start+KST).toISOString().slice(0,10),
          source_manual_start:(event.start+KST)%DAY/60000,source_manual_duration:(event.end-event.start)/60000}:{}),
        phone: '', people: null, purpose: '', channel: 'spacecloud', amount: null, pay_method: 'spacecloud', pay_status: 'unknown',
        refund_amount: 0, source_url: event.source_url, source_start: event.start, source_end: event.end,
        synced_at: updatedAt, memo: '', inquiry_ref: '' });
      const id=calendarReservationId(event.source_url);
      if(id)Object.assign(rows[rows.length-1],{source_reservation_id:id,...reservationDetails(event)});
    }
  }
  return rows;
}

async function readBody(response) {
  if (!response.ok) throw new Error('HTTP ' + response.status);
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('feed-size');
  const reader = response.body.getReader(); const chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.byteLength; if (length > MAX_BYTES) { await reader.cancel(); throw new Error('feed-size'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function refreshRoom(env, feed, force, fetcher, now, cacheOnly = false) {
  const hash = await sha256Hex(feed.url);
  let cached = await env.DB.prepare('SELECT * FROM spacecloud_calendar_cache WHERE space = ?1').bind(feed.space).first();
  if (!cached || cached.config_hash !== hash) cached = { events_json: '[]', updated_at: null, checked_at: 0 };
  if (!cacheOnly && (force || now - cached.checked_at >= TTL)) {
    const key = feed.space + ':' + hash;
    if (pending.has(key)) return pending.get(key);
    const task = (async () => {
      let snapshot;
      const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000);
      try {
        // On upgrade, the previous cache may be the only remaining copy of a
        // host-added booking. Archive it before the upstream feed rolls forward.
        if (cached.updated_at) await rememberFeedEvents(env, feed.space, hash, JSON.parse(cached.events_json), cached.updated_at);
        const response = await fetcher(feed.url, { redirect: 'manual', signal: controller.signal, headers: { Accept: 'text/calendar, text/plain', 'User-Agent': 'SocialFactory-calendar-check' } });
        const parsed = parseCalendar(await readBody(response), { includeCancelled: true });
        const events = parsed.filter(e => !e.cancelled);
        // Validate segmentation and size before replacing a previously good snapshot.
        await calendarRows(events, feed.space, now);
        await rememberFeedEvents(env, feed.space, hash, parsed, now);
        snapshot = { events_json: JSON.stringify(events), checked_at: now, updated_at: now, error: null };
      } catch (error) {
        // Avoid logging the URL: it contains a bearer-like private feed token.
        const message = String(error?.message || '');
        const detail = /^HTTP \d{3}$/.test(message) ? '스페이스클라우드 응답 오류 (' + message + ')'
          : error?.name === 'AbortError' ? '스페이스클라우드 응답 시간이 초과되었습니다'
          : /^(invalid|missing|unsupported|duplicate|too-many|feed-size)/.test(message) ? '캘린더 데이터 형식을 확인해 주세요'
          : '스페이스클라우드 피드를 확인하지 못했습니다';
        snapshot = { ...cached, checked_at: now, error: detail + '. 마지막 정상 일정을 표시합니다.' };
      } finally { clearTimeout(timeout); }
      await env.DB.prepare(`INSERT INTO spacecloud_calendar_cache (space, config_hash, checked_at, updated_at, error, events_json)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(space) DO UPDATE SET config_hash=excluded.config_hash,
        checked_at=excluded.checked_at, updated_at=excluded.updated_at, error=excluded.error, events_json=excluded.events_json
        WHERE excluded.checked_at >= spacecloud_calendar_cache.checked_at`)
        .bind(feed.space, hash, now, snapshot.updated_at, snapshot.error, snapshot.events_json).run();
      return snapshot;
    })();
    pending.set(key, task);
    try { cached = await task; } finally { pending.delete(key); }
  }
  return cached;
}

export async function loadSpacecloud(env, { force = false, fetcher = fetch, now = Date.now(), from, to, cacheOnly = false } = {}) {
  const builtAt = Date.now();
  let feeds;
  try { feeds = await readFeedConfig(env); } catch { return { results: [], info: { configured: false, error: '캘린더 연결 설정을 확인해 주세요.', rooms: [] } }; }
  if (!feeds.length) return { results: [], info: { configured: false, rooms: [] } };
  try {
    await env.DB.prepare(TABLE).run();
    const snapshots = await Promise.all(feeds.map(async feed => {
      const cached = await refreshRoom(env, feed, force, fetcher, now, cacheOnly);
      const events = JSON.parse(cached.events_json);
      return { events, hash:await sha256Hex(feed.url), rows: await calendarRows(events, feed.space, cached.updated_at, { from, to }), room: {
        space: feed.space, count: events.length, checked_at: cached.checked_at, updated_at: cached.updated_at,
        error: cached.error || null, stale: !!cached.error || !cached.updated_at || now - cached.updated_at >= TTL * 2 } };
    }));
    const superseded = await reconcileCalendarHistory(env, snapshots);
    const verified = await loadHostCalendar(env, snapshots.map(s=>({space:s.room.space,hash:s.hash})), {from,to});
    const excluded = new Set(verified.removed.map(r=>r.code));
    const current = [...new Map(snapshots.flatMap(x => x.rows).concat(verified.rows).filter(r=>!excluded.has(r.code)).map(row => [row.code, row])).values()];
    const history = await historicalCalendarRows(env,
      await Promise.all(feeds.map(async f => ({ space:f.space, hash:await sha256Hex(f.url) }))), current, now, { from, to });
    const linkedSnapshots = snapshots.map(s=>({...s,events:s.events.concat(verified.events.get(s.room.space)||[])}));
    const removed = await reconcileCalendarLinks(env, linkedSnapshots, now, superseded.concat(verified.removed));
    const results = await withoutSupersededBookingHolds(env,current.concat(history).filter(r=>!excluded.has(r.code)),
      { hostCheckedAt:verified.summary.last_success, now });
    const data = { results, info: { configured: true, rooms: snapshots.map(x => x.room), host_calendar:verified.summary,
      removed_linked_codes: removed, refresh_minutes: TTL / 60000 } };
    try {
      if (!from && !to) {
        const copies = await websiteHoldCalendarCodes(env, data.results);
        await publishCalendarDisplay(env, { ...data, results: data.results.filter(row => !copies.has(row.code)) }, feeds, builtAt);
      } else if (!cacheOnly && (force || snapshots.some(s => s.room.checked_at === now))) {
        // A bounded availability check can refresh a room outside this range.
        // Never leave a previously published complete view showing its old slots.
        await invalidateCalendarDisplay(env);
      }
    } catch { console.error('calendar-display-publish'); }
    return data;
  } catch { return { results: [], info: { configured: true, error: '외부 일정을 읽지 못했습니다. 다시 불러와 주세요.', rooms: [] } }; }
}

/** A verified shortening supersedes only the exact website hold interval it changed. */
export async function withoutSupersededBookingHolds(env, rows, {hostCheckedAt=0, now=Date.now()}={}) {
  const candidates = new Map();
  for (const row of rows) {
    const worker = row.source === 'spacecloud_worker';
    if (!worker && (!row.external || row.source_url || row.source_manual_id || row.source_reservation_id)) continue;
    const marker = worker ? row.marker : row.customer_name;
    const observedAt = worker ? row.checked_at : row.synced_at;
    if (typeof marker !== 'string' || !/^SFWEB:B[A-Za-z0-9_-]{6,40}$/.test(marker) || !Number.isFinite(observedAt)) continue;
    const midnight = Date.parse(row.date + 'T00:00:00+09:00');
    const start = worker ? row.start_min : (row.source_start - midnight) / 60000;
    const end = worker ? row.end_min : (row.source_end - midnight) / 60000;
    const key = `${marker}|${row.space}|${row.date}|${start}|${end}`;
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push({row, worker, observedAt, code:marker.slice(6)});
  }
  if (!candidates.size) return rows;

  const codes = [...new Set([...candidates.values()].map(([candidate]) => candidate.code))];
  let jobs;
  try {
    ({results:jobs} = await env.DB.prepare(`SELECT j.*, s.marker FROM booking_paid_resizes j JOIN spacecloud_blocks s
      ON s.code=j.code AND s.room=j.room AND s.marker='SFWEB:'||j.code
      WHERE j.state='succeeded' AND j.phase='writing' AND j.code IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(codes)).all());
  } catch (error) {
    if (/no such table/.test(error.message)) return rows;
    throw error;
  }
  const obsolete = new Set();
  for (const job of jobs || []) {
    const scope = prefix => bookingSegments(bookingHoldScope({code:job.code,room:job.room,date:job[prefix+'_date'],
      start_min:job[prefix+'_start_min'],end_min:job[prefix+'_end_min']}));
    const retained = scope('target');
    for (const segment of scope('before')) {
      const {date,start_min:start,end_min:end} = segment;
      if (retained.some(part => part.date===date && part.start_min===start && part.end_min===end)) continue;
      for (const candidate of candidates.get(`${job.marker}|${job.room}|${date}|${start}|${end}`) || []) {
        // When the authenticated host audit catches up, it also detects a restored hold.
        // During the handoff, tolerate an iCal refresh that still returns the old slot.
        const superseded = candidate.worker ? candidate.observedAt <= job.updated_at
          : hostCheckedAt < job.updated_at && (candidate.observedAt <= job.updated_at || now <= job.updated_at + 60000);
        if (superseded) obsolete.add(candidate.row);
      }
    }
  }
  return rows.filter(row => !obsolete.has(row));
}

/** An external calendar copy must match a hold we registered, including its original interval. */
export async function websiteHoldCalendarCodes(env, rows) {
  const candidates = rows.flatMap(row => {
    const marker = row.external && !row.source_url
      ? /(?:^|[^A-Za-z0-9_-])(SFWEB:B[A-Za-z0-9_-]{6,40})(?![A-Za-z0-9_-])/.exec(row.customer_name)?.[1]
      : null;
    return marker ? [{ row, marker }] : [];
  });
  const codes = new Set();
  if (!candidates.length) return codes;
  const table = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='spacecloud_blocks'").first();
  if (!table) return codes;

  const markers = [...new Set(candidates.map(candidate => candidate.marker))];
  const holds = new Map();
  for (let i = 0; i < markers.length; i += 90) {
    const chunk = markers.slice(i, i + 90);
    const { results } = await env.DB.prepare(`SELECT code,marker,room,date,start_min,end_min FROM spacecloud_blocks
      WHERE marker IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
    for (const hold of results || []) {
      try { holds.set(hold.marker, { room: hold.room, segments: bookingSegments(hold) }); }
      catch { /* Preserve the feed entry if the saved hold has an invalid interval. */ }
    }
  }
  for (const { row, marker } of candidates) {
    const hold = holds.get(marker);
    if (!hold || hold.room !== row.space) continue;
    const segment = hold.segments.find(part => part.date === row.date);
    if (!segment) continue;
    const midnight = Date.parse(segment.date + 'T00:00:00+09:00');
    if (row.source_start === midnight + segment.start_min * 60000 && row.source_end === midnight + segment.end_min * 60000)
      codes.add(row.code);
  }
  return codes;
}

// Booking checks keep the complete feed. Confirmed schedules display the website's original reservation.
export async function loadSpacecloudForDisplay(env, options) {
  const external = await loadSpacecloud(env, options);
  const copies = await websiteHoldCalendarCodes(env, external.results);
  return { ...external, results: external.results.filter(row => !copies.has(row.code)) };
}

export function filterExternal(rows, params) {
  const get = key => (params.get(key) || '').trim();
  if (get('code') || get('status') === 'cancelled' || get('pstatus') || (get('pay') && get('pay') !== 'spacecloud')) return [];
  const q = get('q').toLowerCase().replace(/-/g, '');
  return rows.filter(r => (!/^\d{4}-\d{2}-\d{2}$/.test(get('from')) || r.date >= get('from'))
    && (!/^\d{4}-\d{2}-\d{2}$/.test(get('to')) || r.date <= get('to')) && (!get('space') || r.space === get('space'))
    && (!q || [r.customer_name, r.code].join(' ').toLowerCase().replace(/-/g, '').includes(q)));
}

/** A manually recorded SpaceCloud booking already covering the slot is shown once. */
export function mergeCalendarRows(manual, external, { info, sourceRows = external, now = Date.now() } = {}) {
  // A payment entered from an external calendar remains a financial record.
  // Stop displaying its future occupancy when a successful room feed no longer
  // contains it. Failed/missing feeds and ordinary staff bookings remain intact.
  const removed = new Set(info?.removed_linked_codes || []);
  const byCode=new Map(sourceRows.filter(row=>calendarReservationId(row.source_url)).map(row=>[row.code,row]));
  const visible = manual.filter(r => {
    if (!isCalendarLinked(r) || r.status !== 'confirmed') return true;
    if (removed.has(r.code)) return false;
    const end = Date.parse(r.date + 'T00:00:00+09:00') + r.end_min * 60000;
    if (end <= now) return true;
    const room = info?.rooms?.find(x => x.space === r.space);
    if (!info?.configured || info.error || !room?.updated_at || room.error || room.stale) return true;
    return sourceRows.some(e => e.space === r.space && e.date === r.date
      && e.start_min === r.start_min && e.end_min === r.end_min
      && e.customer_name.normalize('NFC').trim() === r.customer_name.normalize('NFC').trim());
  }).map(row=>{
    // Stable SC codes include the original reservation ID. Never attach private
    // choices by customer name, matching time, or a merely overlapping slot.
    const source=isCalendarLinked(row)?byCode.get(row.code):null;
    const id=source&&calendarReservationId(source.source_url);
    return id && source.space===row.space?{...row,source_reservation_id:id,...reservationDetails(source)}:row;
  });
  const recorded = visible.filter(r => r.status === 'confirmed' && r.channel === 'spacecloud');
  const absolute = r => ({ start: Date.parse(r.date + 'T00:00:00Z') + r.start_min * 60000,
    end: Date.parse(r.date + 'T00:00:00Z') + r.end_min * 60000 });
  return visible.concat(external.filter(e => {
    const x = absolute(e);
    return !recorded.some(r => { const y = absolute(r); return r.space === e.space && y.start <= x.start && y.end >= x.end; });
  })).sort((a, b) => a.date.localeCompare(b.date) || a.start_min - b.start_min || a.code.localeCompare(b.code));
}
