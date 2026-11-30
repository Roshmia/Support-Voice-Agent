// Function declarations exposed to Gemini Live + their executors against the mock backend.
import { db, save, ledger, newId, normPhone, normOrder } from './db.js';
import { searchKb } from './kb.js';

const S = (description, extra = {}) => ({ type: 'STRING', description, ...extra });
const N = (description) => ({ type: 'NUMBER', description });

export const toolDeclarations = [
  {
    name: 'search_knowledge',
    description: 'Search BharatBazaar policies (returns, refunds, delivery, COD, warranty, escalation). ALWAYS call before stating any policy, timeline or eligibility. Query in English keywords.',
    parameters: { type: 'OBJECT', properties: { query: S('English keyword query, e.g. "refund timeline COD"') }, required: ['query'] },
  },
  {
    name: 'lookup_customer',
    description: 'Find a customer and their recent orders by 10-digit mobile number.',
    parameters: { type: 'OBJECT', properties: { phone: S('Mobile number, digits only') }, required: ['phone'] },
  },
  {
    name: 'get_order_status',
    description: 'Get live status, items, payment mode, courier and ETA for an order ID like BB1042.',
    parameters: { type: 'OBJECT', properties: { order_id: S('Order ID, e.g. BB1042') }, required: ['order_id'] },
  },
  {
    name: 'create_return_request',
    description: 'Create a return / replacement pickup for an order after the customer confirms. Schedules pickup.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: S('Order ID'),
        reason: S('Reason code', { enum: ['damaged', 'defective', 'wrong_item', 'size_issue', 'changed_mind'] }),
        resolution: S('What the customer wants', { enum: ['refund', 'replacement', 'exchange'] }),
        notes: S('Short note in English'),
      },
      required: ['order_id', 'reason', 'resolution'],
    },
  },
  {
    name: 'issue_refund',
    description: 'Issue a refund. Amounts above the auto-approval limit are routed to a human supervisor and return status "pending_supervisor_approval" - tell the customer you are checking with a senior colleague.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: S('Order ID'), amount: N('Refund amount in INR'), reason: S('Reason in English'), destination: S('Where to refund', { enum: ['original_payment', 'wallet', 'upi'] }) },
      required: ['order_id', 'amount', 'reason'],
    },
  },
  {
    name: 'reschedule_delivery',
    description: 'Reschedule delivery of a shipped / out-for-delivery order to a date and slot.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: S('Order ID'), date: S('Date YYYY-MM-DD'), slot: S('Slot', { enum: ['Morning', 'Afternoon', 'Evening'] }) },
      required: ['order_id', 'date', 'slot'],
    },
  },
  {
    name: 'raise_ticket',
    description: 'Raise a support ticket for issues that need back-office follow-up (warranty, courier complaint, safety, payment issue, other).',
    parameters: {
      type: 'OBJECT',
      properties: {
        category: S('Category', { enum: ['warranty', 'courier_complaint', 'safety', 'payment', 'other'] }),
        priority: S('Priority', { enum: ['P1', 'P2', 'P3'] }),
        order_id: S('Order ID if any'),
        summary: S('One-line summary in English'),
      },
      required: ['category', 'priority', 'summary'],
    },
  },
  {
    name: 'handoff_to_human',
    description: 'Transfer the conversation to a human agent with a full summary. Use for: explicit request, angry after 2 attempts, safety, legal threats, fraud, out-of-policy.',
    parameters: {
      type: 'OBJECT',
      properties: { reason: S('Why hand off'), summary: S('Case summary in English for the human agent'), sentiment: S('Customer sentiment', { enum: ['calm', 'frustrated', 'angry', 'distressed'] }) },
      required: ['reason', 'summary'],
    },
  },
];

const REFUND_LIMIT = () => Number(process.env.REFUND_AUTO_LIMIT || 1000);

export async function runTool(name, args = {}, ctx) {
  const d = db();
  switch (name) {
    case 'search_knowledge': {
      const hits = searchKb(args.query || '');
      return hits.length ? { results: hits.map(({ title, text }) => ({ title, text })) } : { results: [], note: 'No policy found. Do not guess; offer a human agent.' };
    }
    case 'lookup_customer': {
      const phone = normPhone(args.phone);
      const c = d.customers.find((x) => x.phone === phone);
      if (!c) return { found: false, message: 'No customer with that number.' };
      ctx.customer = c;
      return { found: true, customer: c, orders: d.orders.filter((o) => o.phone === phone).map(({ id, status, total, items }) => ({ id, status, total, items: items.map((i) => i.name) })) };
    }
    case 'get_order_status': {
      const o = d.orders.find((x) => x.id === normOrder(args.order_id));
      if (!o) return { found: false, message: `Order ${args.order_id} not found. Ask the customer to repeat it or give their mobile number.` };
      return { found: true, order: o };
    }
    case 'create_return_request': {
      const o = d.orders.find((x) => x.id === normOrder(args.order_id));
      if (!o) return { ok: false, message: 'Order not found' };
      if (o.status !== 'Delivered') return { ok: false, message: `Order is "${o.status}", not delivered yet. Offer cancellation/refusal or rescheduling instead.` };
      const days = Math.round((Date.now() - new Date(o.delivered)) / 864e5);
      const isFault = ['damaged', 'defective', 'wrong_item'].includes(args.reason);
      if (!isFault && days > 10) return { ok: false, message: `Delivered ${days} days ago - outside return window.` };
      const pickup = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
      const r = { id: newId('RT'), order_id: o.id, reason: args.reason, resolution: args.resolution, notes: args.notes || '', pickup_date: pickup, status: 'pickup_scheduled', callId: ctx.callId };
      d.tickets.push({ ...r, type: 'return' }); o.status = 'Return requested'; save();
      ledger({ action: 'RETURN_CREATED', ref: r.id, order: o.id, detail: `${args.reason} -> ${args.resolution}, pickup ${pickup}`, callId: ctx.callId });
      return { ok: true, return_id: r.id, pickup_date: pickup, sms_sent: true };
    }
    case 'issue_refund': {
      const o = d.orders.find((x) => x.id === normOrder(args.order_id));
      if (!o) return { ok: false, message: 'Order not found' };
      const amount = Number(args.amount);
      if (!(amount > 0) || amount > o.total) return { ok: false, message: `Amount must be between 1 and order total Rs ${o.total}.` };
      const prior = d.refunds.filter((r) => r.order_id === o.id && r.status !== 'rejected');
      const ref = { id: newId('RF'), order_id: o.id, amount, reason: args.reason, destination: args.destination || (o.payment === 'COD' ? 'wallet' : 'original_payment'), callId: ctx.callId };
      if (amount <= REFUND_LIMIT() && !prior.length) {
        Object.assign(ref, { status: 'processed', approved_by: 'auto' }); d.refunds.push(ref); save();
        ledger({ action: 'REFUND_PROCESSED', ref: ref.id, order: o.id, detail: `Rs ${amount} to ${ref.destination} (auto)`, callId: ctx.callId });
        return { ok: true, refund_id: ref.id, status: 'processed', eta: ref.destination === 'wallet' ? 'instant' : '3-5 working days' };
      }
      Object.assign(ref, { status: 'pending_supervisor_approval' }); d.refunds.push(ref); save();
      ledger({ action: 'REFUND_PENDING_APPROVAL', ref: ref.id, order: o.id, detail: `Rs ${amount} needs supervisor`, callId: ctx.callId });
      ctx.requestApproval({ kind: 'refund', refundId: ref.id, order: o, amount, reason: args.reason, why: prior.length ? 'Second refund on same order' : `Above auto limit Rs ${REFUND_LIMIT()}` });
      return { ok: true, refund_id: ref.id, status: 'pending_supervisor_approval', instruction: 'Tell the customer you are getting approval from a senior colleague, it takes a few seconds; keep them engaged. You will receive the decision as a [SUPERVISOR] message.' };
    }
    case 'reschedule_delivery': {
      const o = d.orders.find((x) => x.id === normOrder(args.order_id));
      if (!o) return { ok: false, message: 'Order not found' };
      if (!['Shipped', 'Out for delivery'].includes(o.status)) return { ok: false, message: `Cannot reschedule an order that is "${o.status}".` };
      const s = { id: newId('SL'), order_id: o.id, date: args.date, slot: args.slot, callId: ctx.callId };
      d.slots.push(s); o.eta = args.date; o.slot = args.slot; save();
      ledger({ action: 'DELIVERY_RESCHEDULED', ref: s.id, order: o.id, detail: `${args.date} ${args.slot}`, callId: ctx.callId });
      return { ok: true, booking_id: s.id, date: args.date, slot: args.slot, courier_notified: o.courier };
    }
    case 'raise_ticket': {
      const t = { id: newId('TK'), type: 'ticket', ...args, status: 'open', callId: ctx.callId, sla: args.priority === 'P1' ? '2 hours' : args.priority === 'P2' ? '24 hours' : '48 hours' };
      d.tickets.push(t); save();
      ledger({ action: 'TICKET_RAISED', ref: t.id, order: args.order_id || '-', detail: `[${args.priority}] ${args.category}: ${args.summary}`, callId: ctx.callId });
      return { ok: true, ticket_id: t.id, sla: t.sla };
    }
    case 'handoff_to_human': {
      ledger({ action: 'HANDOFF', ref: ctx.callId, order: '-', detail: args.reason, callId: ctx.callId });
      ctx.requestHandoff(args);
      return { ok: true, status: 'human_notified', instruction: 'Tell the customer a senior agent is joining now and you have shared the full details so they will not need to repeat anything. Stay polite and brief until the human takes over.' };
    }
    default:
      return { ok: false, message: `Unknown tool ${name}` };
  }
}
