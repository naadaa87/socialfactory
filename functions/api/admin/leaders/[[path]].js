// /api/admin/leaders/* — 관리자 '리더 지원' API. 내용은 functions/_lib/leaders-admin.js
import { handleAdmin } from '../../../_lib/leaders-admin.js';
export const onRequest = (context) => handleAdmin(context);
