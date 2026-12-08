// 결제 원장에 남은 미확인 거래는 등록 번호가 같은 신규 구매만 막습니다.
// 취소/승인으로 상태를 추정하지 않으며 다른 경로에서 결제가 확인돼도 원장은 보존합니다.
export const openKioskReview = `
  FROM kiosk_payment_reviews kr
  JOIN pass_payments pp ON pp.id = kr.payment_id
  LEFT JOIN passes p ON p.payment_id = pp.id
  WHERE kr.resolved_at IS NULL AND pp.customer_id = ?1
    AND NOT (COALESCE(pp.approval_number, '') <> '' AND pp.paid_at IS NOT NULL AND p.id IS NOT NULL
      AND ((pp.status = 'paid' AND p.status <> 'cancelled')
        OR (pp.status = 'refunded' AND pp.refunded_at IS NOT NULL AND p.status = 'cancelled')))`;

export const kioskReviewMessage = "이 번호의 이전 결제를 확인해야 해요.\n다시 결제하지 말고 직원에게 문의해 주세요.";

// 오래된 버전에서도 복구를 막았던 거래를 관리자 원장에서 찾을 수 있게 합니다.
export const canConfirmNoCharge = `pp.channel = 'toss_front' AND pp.device_id IS NOT NULL
  AND pp.status IN ('pending', 'canceled', 'timeout', 'failed')
  AND COALESCE(pp.approval_number, '') = '' AND pp.paid_at IS NULL
  AND COALESCE(pp.updated_at, pp.created_at) <= datetime('now', '+9 hours', '-2 minutes')
  AND NOT EXISTS (SELECT 1 FROM passes WHERE payment_id = pp.id)
  AND (kr.payment_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM kiosk_error_logs l WHERE l.payment_key = pp.payment_key AND l.device_id = pp.device_id
      AND l.kind = 'PAYMENT_RECOVERY_FAILED'))`;
