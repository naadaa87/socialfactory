/** 프론트 UI 설정: 토스가 공개한 목록형·그리드형만 선택할 수 있습니다. */
export const DEFAULT_KIOSK_UI = Object.freeze({ categoryLayout: "list", productLayout: "list" });
const TABLE = `CREATE TABLE IF NOT EXISTS kiosk_ui_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1), category_layout TEXT NOT NULL,
  product_layout TEXT NOT NULL, updated_at TEXT NOT NULL)`;

export function validateKioskUi(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_KIOSK_UI, key))
    || !["list", "grid"].includes(value.categoryLayout) || !["list", "grid"].includes(value.productLayout)) {
    throw new Error("kiosk-ui-invalid");
  }
  return { categoryLayout: value.categoryLayout, productLayout: value.productLayout };
}

const tableReady = new WeakSet();
async function ensureKioskUiTable(env) {
  if (tableReady.has(env.DB)) return;
  await env.DB.prepare(TABLE).run();
  tableReady.add(env.DB);
}

export async function readKioskUi(env) {
  await ensureKioskUiTable(env);
  const row = await env.DB.prepare("SELECT * FROM kiosk_ui_settings WHERE id = 1").first();
  if (!row) return { ...DEFAULT_KIOSK_UI, updatedAt: null };
  let layout;
  try { layout = validateKioskUi({ categoryLayout: row.category_layout, productLayout: row.product_layout }); }
  catch { layout = DEFAULT_KIOSK_UI; }
  return { ...layout, updatedAt: row.updated_at };
}

export async function saveKioskUi(env, value) {
  const layout = validateKioskUi(value);
  await ensureKioskUiTable(env);
  await env.DB.prepare(`INSERT INTO kiosk_ui_settings (id, category_layout, product_layout, updated_at)
    VALUES (1, ?1, ?2, strftime('%Y-%m-%d %H:%M:%f', 'now', '+9 hours'))
    ON CONFLICT(id) DO UPDATE SET category_layout=excluded.category_layout,
      product_layout=excluded.product_layout, updated_at=excluded.updated_at`)
    .bind(layout.categoryLayout, layout.productLayout).run();
  return readKioskUi(env);
}

/** 프론트 첫 화면 문구. 기본값은 toss-front-plugin/ui.js 의 idleDefaults 와 같아야 합니다. */
export const DEFAULT_KIOSK_IDLE = Object.freeze({ title1: "소셜팩토리 건대", title2: "오늘도, 편하게",
  description: "24시간 코워킹 · 스터디 라운지", subText: "첫 이용권은 바로 시작해요", primary: "이용권 구매", secondary: "내 이용권 확인" });
export const KIOSK_IDLE_LIMITS = Object.freeze({ title1: 20, title2: 20, description: 30, subText: 30, primary: 12, secondary: 12 });
const IDLE_TABLE = `CREATE TABLE IF NOT EXISTS kiosk_idle_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1), title1 TEXT NOT NULL, title2 TEXT NOT NULL,
  description TEXT NOT NULL, sub_text TEXT NOT NULL, primary_button TEXT NOT NULL,
  secondary_button TEXT NOT NULL, updated_at TEXT NOT NULL)`;

export function validateKioskIdle(value) {
  const keys = Object.keys(DEFAULT_KIOSK_IDLE), out = {};
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error("kiosk-idle-invalid");
  for (const key of keys) {
    if (typeof value[key] !== "string") throw new Error("kiosk-idle-invalid");
    const text = value[key].normalize("NFC").replace(/[\s\p{Cc}]+/gu, " ").trim();
    if (!text || [...text].length > KIOSK_IDLE_LIMITS[key]) throw new Error("kiosk-idle-invalid");
    out[key] = text;
  }
  return out;
}

const idleReady = new WeakSet();
async function ensureKioskIdleTable(env) {
  if (idleReady.has(env.DB)) return;
  await env.DB.prepare(IDLE_TABLE).run();
  idleReady.add(env.DB);
}
export async function readKioskIdle(env) {
  await ensureKioskIdleTable(env);
  const row = await env.DB.prepare("SELECT * FROM kiosk_idle_settings WHERE id = 1").first();
  if (!row) return { ...DEFAULT_KIOSK_IDLE, updatedAt: null };
  return { title1: row.title1, title2: row.title2, description: row.description, subText: row.sub_text,
    primary: row.primary_button, secondary: row.secondary_button, updatedAt: row.updated_at };
}
export async function saveKioskIdle(env, value) {
  const idle = validateKioskIdle(value);
  await ensureKioskIdleTable(env);
  await env.DB.prepare(`INSERT INTO kiosk_idle_settings (id, title1, title2, description, sub_text, primary_button, secondary_button, updated_at)
    VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, strftime('%Y-%m-%d %H:%M:%f', 'now', '+9 hours'))
    ON CONFLICT(id) DO UPDATE SET title1=excluded.title1, title2=excluded.title2, description=excluded.description,
      sub_text=excluded.sub_text, primary_button=excluded.primary_button, secondary_button=excluded.secondary_button, updated_at=excluded.updated_at`)
    .bind(idle.title1, idle.title2, idle.description, idle.subText, idle.primary, idle.secondary).run();
  return readKioskIdle(env);
}
