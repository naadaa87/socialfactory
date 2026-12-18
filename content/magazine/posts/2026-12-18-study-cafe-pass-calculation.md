---
title: 스터디카페 정기권 계산, 새해 공부 계획으로 1일권과 비교하는 법
seoTitle: 건대 스터디카페 정기권 계산 · 1일권 · 2시간권 비교
slug: study-cafe-pass-calculation
date: 2026-12-18
time: "12:00"
category: work
description: 새해부터 건대입구 스터디카페 · 코워킹에 다닐 계획이라면 결제 전에 계산해 보세요. 한 번에 머무는 시간과 한 달에 오는 날로 2시간권 · 1일권 · 월간 정기권을 고르는 기준, 평일 저녁과 주말을 섞은 계산표, 정기권 결제 시점을 담았습니다.
lead: 1월부터 공부를 다시 시작하겠다고 마음먹으면 정기권부터 끊고 싶어집니다. 결제하기 전에 한 번 오면 몇 시간 머물지, 한 달에 며칠 올지 두 숫자만 적어 보면 어떤 이용권이 맞는지 금방 보입니다.
summary: ["소셜팩토리 건대 코워킹 이용권은 2시간권 {{cfg.pricing.coworkingPasses.0.price}}원, 1일권 {{cfg.pricing.coworkingPasses.1.price}}원, 월간 정기권 {{cfg.pricing.coworkingPasses.2.price}}원이고 모두 부가세 포함입니다.", "한 번에 2시간을 넘겨 머문다면 2시간권 두 장({{= cfg.pricing.coworkingPasses.0.price * 2 }}원)보다 1일권 한 장이 낮습니다.", "1일권만 쓰면 한 달에 {{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.1.price) }}일, 2시간권만 쓰면 {{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.0.price) }}번부터 월간 정기권이 더 낮습니다."]
cover: images/space/36-cowork-green-brick.webp
coverAlt: 코워킹 공용 데스크 — 가운데 긴 테이블과 벽을 따라 놓인 칸막이 좌석, 벽돌 기둥
tags: ["스터디카페 정기권", "건대 스터디카페", "건대입구 코워킹", "새해 공부 계획", "스터디카페 이용권 비교"]
related: ["exam-prep-study-spot-routine", "night-coworking-24h", "coworking-vs-private-office"]
hubs: ["/coworking", "/rooms/3", "/for/study"]
cta: work
---
새해 첫 주부터 공부하러 다니겠다고 계획을 세웠다면, 키오스크 앞에서 가장 먼저 고민하는 것은 이용권입니다. 정기권을 끊으면 매일 나와야 할 것 같고, 1일권으로 다니면 한 달 뒤 쌓인 결제 내역이 신경 쓰입니다. 어느 쪽이 맞는지는 각오보다 계산으로 정하는 편이 정확합니다.

계산에 필요한 숫자는 두 개입니다. 한 번 오면 몇 시간 머무는지, 그리고 한 달에 며칠 오는지입니다. 아래 금액은 모두 건대입구역 도보권에 있는 소셜팩토리 건대 4층 코워킹 · 스터디 공간 기준이고, 부가세가 포함되어 있습니다.

## 한 번 오면 몇 시간 머무나요

두 시간 안에 일어선다면 2시간권, 두 시간을 넘긴다면 1일권이 낮습니다. 2시간권은 {{cfg.pricing.coworkingPasses.0.price}}원, 1일권은 {{cfg.pricing.coworkingPasses.1.price}}원입니다. 두 시간을 조금 넘겨 2시간권을 한 장 더 사면 {{= cfg.pricing.coworkingPasses.0.price * 2 }}원이 되어 1일권보다 비싸집니다.

1일권은 날짜가 아니라 결제한 시각부터 24시간입니다. 저녁 7시에 결제하면 다음 날 저녁 7시까지라, 밤늦게까지 남아 있어도 자정에 끊기지 않습니다.

그래서 달력에 먼저 적을 것은 날짜보다 머무는 시간입니다. 퇴근 뒤 두 시간만 복습하는 사람과 주말에 반나절 넘게 앉아 있는 사람은 같은 횟수를 와도 쓰는 이용권이 다릅니다.

## 월간 정기권은 한 달에 며칠 와야 이득인가요

1일권으로만 다닌다면 한 달에 {{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.1.price) }}일, 2시간권으로만 다닌다면 {{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.0.price) }}번부터 월간 정기권({{cfg.pricing.coworkingPasses.2.price}}원)이 더 낮습니다.

| 주로 쓰는 이용권 | 한 장 금액 | 정기권이 더 낮아지는 횟수 | 그만큼 샀을 때 |
| --- | --- | --- | --- |
| 1일권 | {{cfg.pricing.coworkingPasses.1.price}}원 | {{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.1.price) }}일 | {{= cfg.pricing.coworkingPasses.1.price * ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.1.price) }}원 |
| 2시간권 | {{cfg.pricing.coworkingPasses.0.price}}원 | {{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.0.price) }}번 | {{= cfg.pricing.coworkingPasses.0.price * ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.0.price) }}원 |

1일권으로 주 4일씩 4주를 오면 16일이라 아직 1일권이 조금 낮습니다. 주 5일씩 오면 20일이 되어 정기권 쪽이 낮아집니다. 한 달 안에 집에 다녀올 연휴나 여행이 잡혀 있다면 그 날을 빼고 셉니다.

## 평일 저녁과 주말을 섞으면 이렇게 됩니다

새해 계획이 평일 저녁에는 짧게, 주말에는 길게 앉는 식이라면 두 이용권을 섞어서 계산합니다. 4주를 기준으로 몇 가지 경우를 적어 보면 다음과 같습니다.

| 한 주 계획 | 4주 동안 살 이용권 | 4주 금액 | 더 낮은 쪽 |
| --- | --- | --- | --- |
| 평일 저녁 2시간씩 주 3일 | 2시간권 12장 | {{= cfg.pricing.coworkingPasses.0.price * 12 }}원 | 그때그때 결제 |
| 평일 저녁 2시간씩 주 4일, 토요일 하루 | 2시간권 16장, 1일권 4장 | {{= cfg.pricing.coworkingPasses.0.price * 16 + cfg.pricing.coworkingPasses.1.price * 4 }}원 | 그때그때 결제 |
| 평일 저녁 3시간씩 주 4일, 토요일 하루 | 1일권 20장 | {{= cfg.pricing.coworkingPasses.1.price * 20 }}원 | 월간 정기권 |
| 평일 저녁 2시간씩 주 5일, 주말 이틀 | 2시간권 20장, 1일권 8장 | {{= cfg.pricing.coworkingPasses.0.price * 20 + cfg.pricing.coworkingPasses.1.price * 8 }}원 | 월간 정기권 |

둘째 줄과 셋째 줄은 오는 날이 똑같습니다. 평일 저녁에 한 시간씩 더 머물렀을 뿐인데 2시간권 대신 1일권을 사게 되면서 4주 금액이 {{= cfg.pricing.coworkingPasses.1.price * 20 - (cfg.pricing.coworkingPasses.0.price * 16 + cfg.pricing.coworkingPasses.1.price * 4) }}원 늘었고, 정기권 쪽이 낮아졌습니다. 오는 날만 세지 말고 머무는 시간을 함께 적어야 하는 까닭이 여기 있습니다.

한 달은 4주와 같거나 며칠 더 깁니다. 표는 4주로 계산했으니 정기권은 실제로 표보다 며칠 더 쓸 수 있습니다.

## 정기권은 언제 결제하면 좋을까요

월간 정기권은 결제한 시각부터 다음 달 같은 날 같은 시각까지 씁니다. 다음 달에 같은 날짜가 없으면 그 달 마지막 날 같은 시각에 끝납니다. 그래서 결제하는 날에 따라 쓸 수 있는 날수가 조금씩 달라집니다.

| 결제한 날 | 끝나는 날 | 쓸 수 있는 기간 |
| --- | --- | --- |
| 1월 1일 | 2월 1일 같은 시각 | 31일 |
| 1월 28일 | 2월 28일 같은 시각 | 31일 |
| 1월 31일 | 2월 28일 같은 시각 | 28일 |

2027년 2월은 28일까지라 1월 29일부터 31일 사이에 결제하면 모두 2월 28일에 끝납니다. 2월 중에 결제한 정기권도 28일입니다. 2월이 끼는 정기권은 기간이 짧으니, 앞에서 센 기준 날수({{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.1.price) }}일)를 채울 수 있는지 한 번 더 세어 보세요. 다니기로 한 날보다 며칠 먼저 결제하면 오지 않는 날까지 기간에 들어가니, 실제로 다니기 시작하는 첫날 도착해서 결제하는 편이 낫습니다.

## 1일권으로 시작했다가 정기권으로 옮기는 순서

계획만으로 판단이 서지 않는다면 처음 한두 주는 기록부터 남겨 보세요.

1. 첫 1~2주는 2시간권과 1일권으로 다니면서 온 날과 머문 시간을 달력에 적습니다.
2. 그 기록으로 앞으로 4주를 어림합니다. 이미 산 이용권 금액은 계산에 넣지 않습니다. 어느 쪽을 고르든 돌아오지 않는 돈이기 때문입니다.
3. 앞으로 한 달 동안 1일권 기준 {{= ceil(cfg.pricing.coworkingPasses.2.price / cfg.pricing.coworkingPasses.1.price) }}일 넘게 올 것 같으면 정기권을 결제합니다.
4. 1일권이 남아 있을 때 정기권을 결제해도 남은 시간은 사라지지 않습니다. 새 이용권은 쓰던 이용권이 끝나는 시각부터 이어집니다.

같은 원리로, 정기권 기간 안에 다른 이용권을 또 결제하면 정기권이 끝난 뒤로 붙습니다. 정기권을 쓰는 동안에는 따로 결제할 필요가 없습니다. 15일권 · 3개월권과 친구 동반 할인은 현장 키오스크에서 확인할 수 있습니다.

## 함께 문제를 푸는 날은 룸을 따로 잡습니다

코워킹은 각자 조용히 쓰는 자유석입니다. 같은 시험을 준비하는 사람들과 주말마다 모여 문제를 내고 설명할 계획이라면, 그 시간은 같은 층 룸에서 갖습니다. [3번룸](/rooms/3)은 최대 {{rate.r3.max}}명이 쓰는 방이고, 평일 오전 · 심야는 시간당 {{rate.r3.wdEarly}}원입니다. 최소 {{booking.minHours}}시간부터 [예약 신청](/booking)을 할 수 있습니다.

자리 구성과 키오스크 이용 방법은 [코워킹 안내](/coworking)에, 이용권별 금액은 [이용 요금](/pricing#coworking)에 있습니다. 시험일까지 남은 날로 계산하는 방법은 [시험 기간 공부 장소 글](/magazine/exam-prep-study-spot-routine)에 따로 적어 두었습니다. 계산이 애매하다면 첫 주는 1일권으로 다녀 보고, 달력이 조금 채워진 뒤에 정해도 늦지 않습니다.
