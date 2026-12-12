const {test}=require('node:test');const assert=require('node:assert/strict');const {rankRooms,proximity}=require('../src/services/ranking');
const room=(id,name,capacity=60,block='Block 1')=>({_id:id,name,capacity,block,isActive:true});
const origin=room('o','A-101');
test('excludes original, occupied, undersized and inactive rooms',()=>{assert.deepEqual(rankRooms(origin,[origin,room('a','A-102',30),room('b','A-103'),{...room('c','A-104'),isActive:false},room('d','A-105')],new Set(['b']),new Map()).map(x=>x.hall._id),['d']);});
test('proximity accounts for wing, floor and block',()=>{assert.ok(proximity(origin,room('a','A-102'))>proximity(origin,room('b','D-301')));assert.ok(proximity(origin,room('a','A-102'))>proximity(origin,room('a','A-102',60,'Block 2')));});
test('unknown names yield finite scores',()=>{assert.ok(Number.isFinite(proximity(origin,room('x','Main hall'))));});
test('utilization lowers score',()=>{const r=room('a','A-102');assert.ok(rankRooms(origin,[r],new Set(),new Map())[0].score>rankRooms(origin,[r],new Set(),new Map([['a',5]]))[0].score);});
test('returns at most three and deterministic ties',()=>{const candidates=['d','c','b','a'].map(id=>room(id,'A-102'));assert.deepEqual(rankRooms(origin,candidates,new Set(),new Map()).map(x=>x.hall._id),['a','b','c']);});
test('invalid origin returns no suggestions',()=>{assert.deepEqual(rankRooms({...origin,capacity:0},[],new Set(),new Map()),[]);});
