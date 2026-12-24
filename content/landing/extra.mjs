/* ==========================================================================
   인원별 안내(/for/size) · 영문 안내(/en) 원본
   --------------------------------------------------------------------------
   - 인원 구간과 추천 방, 금액은 js/booking-rates.js 의 최대 인원 · 요금으로 계산합니다(scripts/landing.mjs).
     여기에는 계산으로 만들 수 없는 설명 글만 둡니다.
   - 배치별 정원(책상을 놓으면 몇 명)은 확인된 숫자가 없어 쓰지 않습니다.
   - 영문 안내는 사실만 옮깁니다. 영어 상담을 약속하는 문장은 넣지 않습니다.
   ========================================================================== */
export const SIZE = {
  title: '건대 20명 · 30명 · 40명 모임 장소 | 인원별 대관 안내 · 소셜팩토리 건대',
  description: '건대입구에서 10명, 20명, 30명, 40명이 모일 장소를 찾는다면 인원에 맞는 방부터 고르세요. 최대 {{stat.minCap}}~{{stat.maxCap}}명 방 다섯 개를 인원 구간별로 나누고, 평일 저녁 2시간 대관료와 1인당 금액을 함께 정리했습니다.',
  h1: '인원으로 고르는 건대 모임 장소',
  lead: '소셜팩토리 건대의 방은 최대 인원이 {{rate.r3.max}}명, {{rate.r5.max}}명, {{rate.r1.max}}명, {{rate.r2.max}}명, {{rate.r4.max}}명으로 서로 다릅니다. 요금은 사람 수가 아니라 방과 시간으로 정해지므로, 모이는 인원보다 조금 넉넉한 방을 고르면 됩니다.',
  og: 'images/og/room-layout-types.jpg',
  hero: ['images/aerial/05-topview.webp', '소셜팩토리 건대 4층을 위에서 내려다본 조감도 — 룸 다섯 개와 코워킹, 독립사무실의 위치'],
  heroNote: '4층 조감도입니다. 가구 배치는 예시입니다.',
  rule: [
    ['진행자까지 세어 주세요', '강사, 운영진, 촬영 담당처럼 자리에 앉지 않는 사람도 인원에 들어갑니다. 방마다 정해진 최대 인원을 넘기면 이용이 중단될 수 있습니다.'],
    ['책상을 놓으면 덜 앉습니다', '최대 인원은 그 방에 들어갈 수 있는 상한입니다. 노트북이나 교재를 펴는 자리라면 책상 수와 통로만큼 앉을 수 있는 사람이 줄어듭니다.'],
    ['애매하면 한 단계 큰 방', '인원이 상한에 가깝거나 아직 늘어날 수 있다면 큰 방을 고르는 편이 안전합니다. 인원이 늘어도 요금은 그대로입니다.']
  ],
  checks: [
    '참석 인원이 정해지지 않았다면 가장 많이 올 때를 기준으로 방을 고릅니다.',
    '책상이 꼭 필요한 모임인지, 의자만 놓아도 되는지 먼저 정합니다.',
    '배치를 바꾸고 원래대로 돌려놓는 시간까지 예약에 넣습니다.',
    '{{stat.maxCap}}명을 넘으면 방을 두 개로 나눌지, 한곳에 모두 모여야 하는지부터 정합니다.'
  ],
  posts: ['room-layout-types', 'large-event-over-48', 'setup-cleanup-time-by-layout']
};

export const EN = {
  title: 'Meeting Rooms near Konkuk Univ. | Social Factory Kondae',
  description: 'Social Factory Kondae rents five seminar and meeting rooms for up to {{stat.minCap}}–{{stat.maxCap}} people by the hour, a 7-minute walk from Konkuk Univ. Station, Seoul.',
  h1: 'Seminar, class and meeting rooms near Konkuk University Station',
  lead: 'Social Factory Kondae is a meeting space on the whole 4th floor of the Hanareum Building in Gwangjin-gu, Seoul, about a 7-minute walk (485 m) from Konkuk Univ. Station on subway Lines 2 and 7. Five rooms for up to {{stat.minCap}}–{{stat.maxCap}} people are rented by the hour, around the clock. The same floor has a 50-seat coworking area open 24 hours and four private offices for one to three people.',
  og: 'images/og-image.jpg',
  hero: ['images/space/room-2-01-lecture-angle.webp', 'Room 2 at Social Factory Kondae with desks facing a projector screen and chalkboard'],
  roomUse: { r1: 'Classes and training', r2: 'Seminars and talks', r3: 'Meetings and study groups', r4: 'Workshops and large groups', r5: 'Talks, screenings and club meetings' },
  roomGear: { r1: 'Large monitor, chalkboard', r2: 'Projector, chalkboard', r3: 'Large monitor, chalkboard, whiteboard', r4: 'Projector, chalkboard', r5: 'Projector, chalkboard' },
  rules: [
    'Rates are per room, not per person. The price stays the same when more people come, up to the room limit.',
    'Bookings start from {{booking.minHours}} hour and are made in {{booking.stepMinutes}}-minute steps. Please include setup and cleanup time.',
    'You may bring food and soft drinks. Alcohol is not allowed, because the building is inside a school environment protection zone.',
    'Amplified sound is not allowed after 22:00, and only quiet use is possible after 23:00.',
    'The space runs without on-site staff. Entry instructions are sent by text message or messenger after a booking is confirmed.',
    'Guests move the furniture themselves and return it to the original layout before leaving.'
  ],
  steps: [
    ['Choose a room', 'Open the booking page and pick one of the five rooms. Each card shows the room number and its maximum capacity.'],
    ['Pick a date and time', 'Select a date on the calendar, then a start time and an end time. The estimated fee appears right away.'],
    ['Request and pay', 'Submit the request. After the schedule is checked, a payment link is sent to your mobile number. The booking is confirmed once payment is complete.']
  ],
  bookingNote: 'The booking page and the confirmation messages are in Korean. Questions can be sent by email to {{cfg.contact.inquiryEmail}} or through the KakaoTalk channel.',
  faq: [
    ['Where is Social Factory Kondae?', 'It is on the 4th floor of the Hanareum Building, 39 Neungdong-ro 13-gil, Gwangjin-gu, Seoul. The nearest subway stop is Konkuk Univ. Station on Lines 2 and 7, about a 7-minute walk (485 m).'],
    ['How much does a room cost?', 'Room rates range from KRW {{stat.from}} to KRW {{stat.top}} per hour including VAT, depending on the room, the day of the week and the time of day. There is no extra charge per person.'],
    ['How many people can a room hold?', 'Each room has its own limit: Room 3 up to {{rate.r3.max}}, Room 5 up to {{rate.r5.max}}, Room 1 up to {{rate.r1.max}}, Room 2 up to {{rate.r2.max}} and Room 4 up to {{rate.r4.max}} people.'],
    ['Can I book at night or on weekends?', 'Yes. Rooms can be booked 24 hours a day, every day. Weekend and public holiday rates are higher than weekday rates.'],
    ['Can I bring food and drinks?', 'Yes, food and soft drinks are fine. Alcohol is not allowed in the building.'],
    ['What is the cancellation policy?', 'A full refund is given within 2 hours of booking or up to 8 days before the date of use. After that the refund is 80% at 6–7 days, 60% at 4–5 days and 40% at 2–3 days before. There is no refund from the day before.']
  ]
};
