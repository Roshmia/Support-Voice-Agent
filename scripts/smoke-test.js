// Offline test of the action path (no Gemini key needed): knowledge retrieval + every backend tool.
import { reset } from '../src/db.js';
import { loadKb, searchKb } from '../src/kb.js';
import { runTool } from '../src/tools.js';

reset(); loadKb();
const approvals = [], handoffs = [];
const ctx = { callId: 'TEST', requestApproval: (a) => approvals.push(a), requestHandoff: (h) => handoffs.push(h) };
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) process.exitCode = 1; };

check('KB: Hinglish "paisa wapas kab" finds refund policy', searchKb('paisa wapas kab milega COD')[0]?.title.includes('Refund'));
check('KB: "cooker toota" finds damaged policy', /Damaged/.test(searchKb('cooker toota aaya damage')[0]?.title));
check('lookup_customer', (await runTool('lookup_customer', { phone: '+91 98765 43210' }, ctx)).orders.length === 2);
check('order status (spoken "bb 1042")', (await runTool('get_order_status', { order_id: 'bb 1042' }, ctx)).order.status === 'Delivered');
check('return on delivered order', (await runTool('create_return_request', { order_id: 'BB1042', reason: 'damaged', resolution: 'refund' }, ctx)).ok);
const small = await runTool('issue_refund', { order_id: 'BB2210', amount: 199, reason: 'cover missing' }, ctx);
check('small refund auto-processed', small.status === 'processed');
const big = await runTool('issue_refund', { order_id: 'BB1042', amount: 1899, reason: 'damaged' }, ctx);
check('large refund routed to supervisor', big.status === 'pending_supervisor_approval' && approvals.length === 1);
check('reschedule', (await runTool('reschedule_delivery', { order_id: 'BB1077', date: '2026-11-28', slot: 'Evening' }, ctx)).ok);
check('ticket', (await runTool('raise_ticket', { category: 'safety', priority: 'P1', summary: 'fan sparking' }, ctx)).sla === '2 hours');
check('handoff', (await runTool('handoff_to_human', { reason: 'safety', summary: 'x' }, ctx)).ok && handoffs.length === 1);
reset();
