// GET /api/shop/passes — 홈페이지에서 파는 코워킹 이용권 (토스프론트 키오스크와 같은 상품·가격) + 결제 준비 상태
import { payConfig } from "../../_lib/shop.js";
import { json } from "../../_lib/auth.js";
import { webKioskProducts } from "../../_lib/kiosk-web.js";

export async function onRequestGet({ env }) {
  if (!env.DB) return json({ ok: false, error: "no-db" }, 503);
  const cfg = payConfig(env);
  try {
    return json({ ok: true, products: await webKioskProducts(env), ready: !!cfg.ready && cfg.provider === "payapp" });
  } catch (error) {
    console.error("shop-passes", error && error.message);
    return json({ ok: false, error: "db-error" }, 500);
  }
}
