// Mock order-management / CRM / ledger system. Persists to data/db.json so actions are real and inspectable.
import fs from 'fs';
import path from 'path';

const DATA_DIR = path.resolve('data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const seed = () => ({
  customers: [
    { phone: '9876543210', name: 'Priya Sharma', city: 'Indore', language: 'Hinglish', tier: 'Gold' },
    { phone: '9840012345', name: 'Karthik Subramanian', city: 'Madurai', language: 'Tanglish', tier: 'Silver' },
    { phone: '9123456780', name: 'Ramesh Yadav', city: 'Gorakhpur', language: 'Hindi', tier: 'Regular' },
  ],
  orders: [
    { id: 'BB1042', phone: '9876543210', items: [{ name: 'Prestige Pressure Cooker 5L', price: 1899 }], total: 1899, payment: 'UPI', status: 'Delivered', placed: '2026-11-18', delivered: '2026-11-22', courier: 'Delhivery', awb: 'DLV88213' },
    { id: 'BB1077', phone: '9876543210', items: [{ name: 'Cotton Kurta Set (M)', price: 749 }], total: 749, payment: 'COD', status: 'Out for delivery', placed: '2026-11-23', eta: '2026-11-26', courier: 'Ekart', awb: 'EK55120' },
    { id: 'BB2210', phone: '9840012345', items: [{ name: 'boAt Airdopes 141', price: 1299 }, { name: 'Phone Cover', price: 199 }], total: 1498, payment: 'Card', status: 'Shipped', placed: '2026-11-21', eta: '2026-11-27', courier: 'BlueDart', awb: 'BD77001' },
    { id: 'BB3301', phone: '9123456780', items: [{ name: 'Usha Ceiling Fan', price: 2650 }], total: 2650, payment: 'UPI', status: 'Delivered', placed: '2026-11-10', delivered: '2026-11-14', courier: 'Delhivery', awb: 'DLV90011' },
  ],
  tickets: [],
  refunds: [],
  slots: [],
  ledger: [],
});

let state;
export function load() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  state = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : seed();
  save();
  return state;
}
export function reset() { state = seed(); save(); return state; }
export function save() { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2)); }
export function db() { return state ?? load(); }

let counter = Date.now() % 100000;
export const newId = (prefix) => `${prefix}${++counter}`;

export function ledger(entry) {
  const row = { at: new Date().toISOString(), ...entry };
  db().ledger.unshift(row);
  save();
  return row;
}

export const normPhone = (p = '') => String(p).replace(/\D/g, '').slice(-10);
export const normOrder = (o = '') => String(o).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(\d)/, 'BB$1');
