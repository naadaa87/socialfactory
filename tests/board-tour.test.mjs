import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRoomTour,ROOM_GUIDES,ROOM_IDS} from '../js/reservation-board-model.mjs';

test('default tour advances every four seconds and visits all rooms without input or reservation refresh',()=>{
  const tour=createRoomTour(1000);
  assert.deepEqual([0,4000,8000,12000,16000,20000].map(t=>tour.sample(1000+t).room),['r1','r2','r3','r4','r5','r1']);
  assert.equal(tour.sample(4999).room,'r1');assert.equal(tour.sample(5000).room,'r2');
  // Repeated UI renders must not restart the dwell time.
  for(let t=1000;t<5000;t+=100)tour.sample(t);
  assert.equal(tour.sample(5000).room,'r2');
});
test('manual room selection resumes in order and grants a full new dwell time on that room',()=>{
  const tour=createRoomTour(0);tour.select('r4',3500);
  assert.equal(tour.sample(7499).room,'r4');assert.equal(tour.sample(7500).room,'r5');assert.equal(tour.sample(11500).room,'r1');
  tour.select('invalid',12000);assert.equal(tour.sample(12000).room,'r1');
});
test('pause and resume preserve the current room and remaining time, including manual selection while paused',()=>{
  const tour=createRoomTour(0);tour.pause(6000);
  assert.deepEqual(tour.sample(90000),{room:'r2',progress:1/2,paused:true});
  tour.resume(100000);assert.equal(tour.sample(101999).room,'r2');assert.equal(tour.sample(102000).room,'r3');
  tour.pause(103000);tour.select('r5',104000);assert.equal(tour.sample(200000).room,'r5');
  tour.resume(200000);assert.equal(tour.sample(203999).room,'r5');assert.equal(tour.sample(204000).room,'r1');
});
test('return from a hidden screen catches up to the schedule and locations distinguish left corridor from right side',()=>{
  const tour=createRoomTour(0);assert.equal(tour.sample(92000).room,'r4');
  assert.equal(ROOM_GUIDES.r5.arrow,'→');assert.equal(ROOM_GUIDES.r5.direction,'오른쪽');
  assert(['r1','r2','r3','r4'].every(id=>ROOM_GUIDES[id].arrow==='←'));
  assert.equal(new Set(Object.values(ROOM_GUIDES).map(g=>g.location)).size,5);
});
test('study cafe is always marked on the map but never joins the bookable room tour',()=>{
  const html=readFileSync(new URL('../reservation-board.html',import.meta.url),'utf8');
  const mark=html.match(/<span class="cafe-mark"[^>]*>.*?<\/small><\/span>/)?.[0]||'';
  assert.match(mark,/스터디카페/);assert.doesNotMatch(mark,/data-room/);
  assert.match(html,/<rect class="cafe-zone"(?![^>]*data-zone)[^>]*>/);
  assert.deepEqual(ROOM_IDS,['r1','r2','r3','r4','r5']);
});
