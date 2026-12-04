// SpaceCloud's hourly controls use the full hours that intersect a booking.
// Booking times, rates and provider payment details keep the customer's interval.
export function bookingHoldScope(booking) {
  return {...booking, start_min:Math.floor(booking.start_min/60)*60, end_min:Math.ceil(booking.end_min/60)*60};
}

export const holdStartSql = value => `(CAST(${value}/60 AS INTEGER)*60)`;
export const holdEndSql = value => `(CAST((${value}+59)/60 AS INTEGER)*60)`;
export const bookingHoldMatchesSql = (hold,booking) => `${hold}.room=${booking}.room AND ${hold}.date=${booking}.date
  AND ${hold}.start_min=${holdStartSql(booking+'.start_min')} AND ${hold}.end_min=${holdEndSql(booking+'.end_min')}`;
