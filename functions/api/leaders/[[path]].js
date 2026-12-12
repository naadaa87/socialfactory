// /api/leaders/* — 커뮤니티 리더(모임장) 모집 공개 API. 내용은 functions/_lib/leaders.js
import { handlePublic } from '../../_lib/leaders.js';
export const onRequest = (context) => handlePublic(context);
