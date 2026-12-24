/**
 * 홈페이지에서 파는 코워킹 이용권 = 토스프론트(키오스크) 상품과 같은 목록·가격·조건
 * ------------------------------------------------------------------
 *  - 관리자 '토스프론트 상품'에서 판매 중인 상품을 그대로 읽습니다 (친구 동반 할인 분류는 현장 전용이라 제외).
 *  - 홈페이지 상품번호는 키오스크 상품번호 앞에 "k-"를 붙입니다 (예: k-seat-2h).
 *  - 이용 조건은 키오스크와 같습니다: 결제 시각부터 시작하고, 같은 휴대폰 번호에 남은 이용권이 있으면 그 뒤에 이어 붙습니다.
 *  - 주문할 때의 가격·기간을 website_order_terms 에 저장해 두므로, 결제 후 상품을 바꿔도 이미 산 이용권은 바뀌지 않습니다.
 */
import { getKioskProducts, getKioskProduct } from "./kiosk-catalog.js";
import { durationText } from "./kiosk.js";
import { ensureSchema } from "./admin.js";

export const WEB_PREFIX = "k-";
const SELLABLE = p => p && !p.friend && p.category !== "friend" && p.price > 0;

export const isKioskWebId = id => typeof id === "string" && id.startsWith(WEB_PREFIX);
function publicProduct(p) {
  return { id: WEB_PREFIX + p.id, name: p.name, price: p.price, listPrice: p.listPrice || null, short: p.short || "",
    category: p.categoryName || p.category, duration: durationText(p.duration), group: p.group };
}
/** 판매 중인 키오스크 상품 (홈페이지 공개용, 키오스크 진열 순서) */
// 키오스크 표가 아직 없는 DB(새 미리보기 등)에서도 동작하도록 먼저 표를 준비합니다.
export async function webKioskProducts(env) {
  await ensureSchema(env);
  return (await getKioskProducts(env)).filter(SELLABLE).map(publicProduct);
}
/** 주문할 수 있는 상품이면 { product, terms }, 아니면 null */
export async function webKioskProduct(env, webId) {
  if (!isKioskWebId(webId)) return null;
  await ensureSchema(env);
  const p = await getKioskProduct(env, webId.slice(WEB_PREFIX.length));
  if (!SELLABLE(p)) return null;
  return { product: { ...publicProduct(p), kioskId: p.id }, terms: kioskWebTerms(p) };
}
export function kioskWebTerms(p) {
  return { id: p.id, name: p.name, price: p.price, duration: p.duration, group: p.group, remind: p.remind, activation: "kiosk" };
}
