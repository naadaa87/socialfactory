import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet as sales } from '../functions/api/admin/sales.js';
import { fixture } from './helpers/parking-fixture.mjs';
import { ensureAutomation } from '../functions/_lib/parking-automation.js';

test('sales cards count parking sales per payment and margins per vehicle by payment date', async (t) => {
  const { db, env, req, now } = await fixture(t);
  now(Date.parse('2026-01-15T02:00:00Z'));
  await ensureAutomation(env);

  function record(id, tickets, { paidAt = '2026-01-05 12:00:00', status = 'paid', refund = 0, testMode = 0, matched = true } = {}) {
    const prices = { daily: 30000, '24h': 40000, '1h': 4000, '2h': 8000, '3h': 12000 };
    const amount = tickets.reduce((sum, ticket) => sum + prices[ticket], 0);
    db.prepare(`
      INSERT INTO orders(oid, product_id, product_name, qty, amount, buyer_name, buyer_phone, status, paid_at, tid, test_mode)
      VALUES (?, 'parking-multi', '주차권', ?, ?, '테스트', '01000000000', ?, ?, ?, ?)
    `).run(id, tickets.length, amount, status, paidAt, matched ? id : 'different-transaction', testMode);
    db.prepare('INSERT INTO payapp_payments(oid, mul_no, nonce, request_id, request_hash, refunded_amount) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, id, id, id, id, refund);
    const insert = db.prepare(`
      INSERT INTO parking_orders(oid, payment_oid, vehicle_price, ticket, plate, visit_date, terms)
      VALUES (?, ?, ?, ?, '123가4567', '2026-02-01', '{}')
    `);
    tickets.forEach((ticket, i) => insert.run(id + '-' + i, id, prices[ticket], ticket));
  }

  record('mixed', ['daily', '24h', '24h', '2h']);
  record('previous-month', ['daily'], { paidAt: '2025-12-31 23:59:59' });
  record('earlier', ['24h'], { paidAt: '2024-06-17 09:00:00' });
  record('hours', ['1h', '2h', '3h']);
  record('free-already-used', ['3h']);
  record('registration-in-progress', ['2h']);
  const setStatus = db.prepare('UPDATE parking_orders SET status = ? WHERE oid = ?');
  setStatus.run('applied', 'free-already-used-0');
  setStatus.run('processing', 'registration-in-progress-0');
  const claim = db.prepare(`
    INSERT INTO parking_automation_claims(oid, free_hours, paid_hours, cost, created_at)
    VALUES (?, 0, ?, ?, '2026-02-01 10:00:00')
  `);
  claim.run('free-already-used-0', 3, 9000);
  claim.run('registration-in-progress-0', 2, 6000);
  record('full-refund', ['24h'], { status: 'refunded', refund: 40000 });
  record('partial-refund', ['daily', '2h'], { refund: 8000 });
  record('test', ['daily'], { testMode: 1 });
  record('pending', ['24h'], { paidAt: null, status: 'pending' });
  record('unmatched', ['daily'], { matched: false });

  async function summary(query) {
    const response = await sales({
      env,
      request: req('/api/admin/sales?' + query, undefined, { authorization: 'Bearer ' + env.ADMIN_KEY })
    });
    assert.equal(response.status, 200);
    return response.json();
  }

  const margin = { allTime: 108000, annual: 78000, thisMonth: 78000, lastMonth: 10000 };
  const salesAmounts = { allTime: 262000, annual: 192000, thisMonth: 192000, lastMonth: 30000 };
  for (const query of ['year=2026&basis=paid', 'year=2026&basis=paid&provider=payapp&orders=0']) {
    const report = await summary(query);
    assert.deepEqual(report.parkingMargin, margin);
    assert.deepEqual(report.parkingSales, salesAmounts);
  }
  const useReport=await summary('year=2026&basis=use');
  assert.deepEqual(useReport.parkingMargin,{allTime:108000,annual:108000,thisMonth:0,lastMonth:0});
  assert.deepEqual(useReport.parkingSales,{allTime:262000,annual:262000,thisMonth:0,lastMonth:0});
  const priorYear = await summary('year=2025&basis=paid');
  assert.deepEqual(priorYear.parkingMargin, { ...margin, annual: 10000 });
  assert.deepEqual(priorYear.parkingSales, { ...salesAmounts, annual: 30000 });
  const withoutOrders = await summary('year=2026&orders=0');
  assert.equal(withoutOrders.parkingMargin, null);
  assert.equal(withoutOrders.parkingSales, null);
});

test('sales cards count space bookings separately from parking and pass orders', async (t) => {
  const { db, env, req, now } = await fixture(t);
  now(Date.parse('2026-01-15T02:00:00Z'));
  const booking = db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at)
    VALUES(?,'confirmed','r1',?,600,660,'테스트','web',30000,'card_offline',?,?)`);
  booking.run('B1', '2026-01-10', 'paid', '2026-01-10 10:00:00');
  booking.run('B2', '2026-01-11', 'paid', '2026-01-11 10:00:00');
  booking.run('B3', '2025-12-20', 'paid', '2025-12-20 10:00:00');
  booking.run('B4', '2026-01-12', 'unpaid', null);
  db.prepare(`INSERT INTO orders(oid,product_id,product_name,qty,amount,buyer_name,buyer_phone,status,paid_at,tid,test_mode)
    VALUES('park','parking-multi','주차권',1,30000,'테스트','01000000000','paid','2026-01-05 12:00:00','park',0)`).run();
  db.prepare("INSERT INTO payapp_payments(oid,mul_no,nonce,request_id,request_hash,refunded_amount) VALUES('park','park','park','park','park',0)").run();
  db.prepare("INSERT INTO parking_orders(oid,payment_oid,vehicle_price,ticket,plate,visit_date,terms) VALUES('park-0','park',30000,'daily','123가4567','2026-01-05','{}')").run();
  db.exec("INSERT OR IGNORE INTO customers(id,phone) VALUES(1,'01000000000')");
  const pass = db.prepare(`INSERT INTO pass_payments(payment_key,status,channel,customer_id,product_id,product_name,amount,approval_number,paid_at,test_mode)
    VALUES(?,?,?,1,'cowork-2h','2시간권',5000,?,?,?)`);
  pass.run('K1', 'paid', 'toss_front', 'A1', '2026-01-03 10:00:00', 0);
  pass.run('K2', 'paid', 'toss_front', 'A2', '2025-12-03 10:00:00', 0);
  pass.run('K3', 'paid', 'toss_front', 'A3', '2026-01-04 10:00:00', 1);
  pass.run('K4', 'paid', 'website', 'A4', '2026-01-04 10:00:00', 0);
  const response = await sales({ env, request: req('/api/admin/sales?year=2026&basis=paid', undefined, { authorization: 'Bearer ' + env.ADMIN_KEY }) });
  const d = await response.json();
  assert.deepEqual(d.bookings, { allTime: 3, thisMonth: 2, lastMonth: 1, annual: 2 });
  assert.deepEqual(d.studyCafe, { allTime: 2, thisMonth: 1, lastMonth: 1, annual: 1 });
  assert.equal(d.countBy.kiosk, d.studyCafe.annual);
  assert.equal(d.thisMonth.n, 4);
  const off = await (await sales({ env, request: req('/api/admin/sales?year=2026&basis=paid&orders=0', undefined, { authorization: 'Bearer ' + env.ADMIN_KEY }) })).json();
  assert.deepEqual(off.bookings, { allTime: 3, thisMonth: 2, lastMonth: 1, annual: 2 });
  assert.equal(off.studyCafe, null);
});

test('all-time breakdown splits the cumulative total by year and undated sources and adds up exactly', async (t) => {
  const { db, env, req, now } = await fixture(t);
  now(Date.parse('2026-01-15T02:00:00Z'));
  const booking = db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at)
    VALUES(?,'confirmed','r1',?,600,660,'테스트','web',?,'card_offline','paid',?)`);
  booking.run('B1', '2026-01-10', 30000, '2026-01-10 10:00:00');
  booking.run('B2', '2025-12-20', 20000, '2025-12-20 10:00:00');
  db.prepare(`INSERT INTO orders(oid,product_id,product_name,qty,amount,buyer_name,buyer_phone,status,paid_at,tid,test_mode)
    VALUES('park','parking-multi','주차권',1,30000,'테스트','01000000000','paid','2026-01-05 12:00:00','park',0)`).run();
  db.prepare("INSERT INTO payapp_payments(oid,mul_no,nonce,request_id,request_hash,refunded_amount) VALUES('park','park','park','park','park',0)").run();
  db.prepare("INSERT INTO parking_orders(oid,payment_oid,vehicle_price,ticket,plate,visit_date,terms) VALUES('park-0','park',30000,'daily','123가4567','2026-01-05','{}')").run();
  const { ensureTossSales } = await import('../functions/_lib/toss-sales.js');
  await ensureTossSales(env);
  db.prepare(`INSERT INTO toss_payments(merchant_id,payment_id,order_id,state,source_type,payment_method,amount,refund_amount,approval_no,transaction_id,paid_at,provider_updated,origin)
    VALUES('42','1','1','APPROVED','CARD','CARD_IC',7000,0,'123','tx1','2025-06-01 10:00:00',1,'import')`).run();
  const get = async query => (await sales({ env, request: req('/api/admin/sales?year=2026&' + query, undefined, { authorization: 'Bearer ' + env.ADMIN_KEY }) })).json();
  const sum = b => b.years.reduce((n, y) => n + y.amount, 0) + b.undated.reduce((n, x) => n + x.amount, 0);
  const use = await get('basis=use');
  assert.equal(sum(use.allTimeBreakdown), use.allTime.total);
  assert.deepEqual(use.allTimeBreakdown.years, [{ year: '2026', amount: 60000 }, { year: '2025', amount: 20000 }]);
  assert.deepEqual(use.allTimeBreakdown.undated, [{ label: '토스 일반 단말기', amount: 7000 }]);
  const paid = await get('basis=paid');
  assert.equal(sum(paid.allTimeBreakdown), paid.allTime.total);
  assert.deepEqual(paid.allTimeBreakdown.years, [{ year: '2026', amount: 60000 }, { year: '2025', amount: 27000 }]);
  assert.deepEqual(paid.allTimeBreakdown.undated, []);
});
