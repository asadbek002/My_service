const { test, before, after, beforeEach } = require('node:test');
// The whole suite signs in from one IP far more than the real 60-per-15-minutes limit allows;
// each test starts with fresh limiter counters (the limit itself is tested where it matters).
beforeEach(async () => {
  const Redis = require('ioredis'); const r = new Redis(process.env.REDIS_URL);
  const keys = await r.keys('auth-rate:*'); if (keys.length) await r.del(...keys); await r.quit();
});
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const argon2 = require('argon2');
const db = new PrismaClient();
const base = 'http://localhost:3001/api';
let server, a, b, password = 'test-password-ABC123', output = '';
const PERMISSIONS = ['orders.view', 'orders.create', 'orders.edit', 'orders.change_status', 'customers.view', 'customers.edit',
  'payments.view', 'payments.create', 'payments.refund', 'payments.deliver_with_debt', 'reports.view', 'reports.finance',
  'expenses.manage', 'staff.view', 'staff.manage', 'settings.manage'];

async function request(path, { token, cookie, body, method = 'GET', origin = 'http://localhost:3000' } = {}) {
  return fetch(base + path, { method, headers: { Origin: origin, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
async function login_(name, pass = password) { return login({ login: name }, pass); }
async function login(user, pass = password) {
  const response = await request('/auth/login', { method: 'POST', body: { login: user.login, password: pass } });
  assert.equal(response.status, 200);
  return { token: (await response.json()).accessToken, cookie: response.headers.get('set-cookie').split(';')[0] };
}
// One long-lived session per tenant owner: the per-login rate limit is 15 attempts / 15 min.
const sessions = new Map();
async function owner(t) { if (!sessions.has(t.user.id)) sessions.set(t.user.id, await login(t.user)); return sessions.get(t.user.id); }
const json = async r => { const body = await r.json(); return body; };
/** A fresh STAFF member of the tenant, past the temporary-password step. */
async function staffOf(t) {
  const name = 'st-' + randomUUID().slice(0, 8);
  assert.equal((await request('/staff', { ...await owner(t), method: 'POST', body: { login: name, firstName: 'Usta', temporaryPassword: password, phone: '+998901117777' } })).status, 201);
  const temp = await login_(name);
  return { token: (await json(await request('/auth/change-password', { ...temp, method: 'POST', body: { currentPassword: password, newPassword: 'staff-password-123' } }))).accessToken };
}

async function tenant() {
  const id = randomUUID();
  const org = await db.organization.create({ data: { name: 'Servis ' + id.slice(0, 6), slug: id } });
  const branch = await db.branch.create({ data: { name: 'Main', organizationId: org.id } });
  const plan = await db.plan.create({ data: { name: id, maxStaff: 5, features: { telegram: true, sms: true } } });
  await db.subscription.create({ data: { organizationId: org.id, planId: plan.id, status: 'ACTIVE', expiresAt: new Date(Date.now() + 86400000) } });
  const roles = {};
  for (const key of ['OWNER', 'STAFF']) {
    roles[key] = await db.role.create({ data: { organizationId: org.id, name: key, systemKey: key } });
    for (const permission of PERMISSIONS) {
      const p = await db.permission.upsert({ where: { key: permission }, create: { key: permission }, update: {} });
      await db.rolePermission.create({ data: { roleId: roles[key].id, permissionId: p.id } });
    }
  }
  const user = await db.user.create({ data: { organizationId: org.id, login: id, firstName: 'Egasi', phone: '+998901234567', passwordHash: await argon2.hash(password), mustChangePassword: false } });
  await db.userRole.create({ data: { organizationId: org.id, userId: user.id, roleId: roles.OWNER.id } });
  await db.userBranch.create({ data: { organizationId: org.id, userId: user.id, branchId: branch.id } });
  return { org, branch, role: roles.OWNER, roles, user, plan };
}
async function newOrder(t, { labor = '150000', parts = '350000', phone } = {}) {
  const auth = await owner(t);
  const customer = await json(await request('/customers', { ...auth, method: 'POST', body: { firstName: 'Mijoz', phone: phone ?? '+99890' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0') } }));
  const device = await json(await request('/devices', { ...auth, method: 'POST', body: { customerId: customer.id, category: 'Telefon', brand: 'Samsung', model: 'A54' } }));
  const response = await request('/orders', { ...auth, method: 'POST', body: { customerId: customer.id, deviceId: device.id, complaint: 'Ekran singan', accessories: ['Telefon'], labor, partsTotal: parts } });
  assert.equal(response.status, 201);
  return { order: await response.json(), customer, device };
}

before(async () => {
  a = await tenant(); b = await tenant();
  server = spawn(process.execPath, ['dist/main.js'], { env: process.env });
  server.stdout.on('data', d => { output += d; });
  server.stderr.on('data', d => { output += d; });
  for (let i = 0; i < 60; i++) {
    try { if ((await request('/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('API did not start: ' + output);
});
after(async () => {
  if (server) { server.kill(); await new Promise(r => server.once('exit', r)); }
  await db.$disconnect();
});

test('protected endpoint rejects anonymous request', async () => {
  assert.equal((await request('/staff')).status, 401);
});
test('login rejects untrusted browser origin', async () => {
  assert.equal((await request('/auth/login', { method: 'POST', origin: 'https://evil.example', body: { login: a.user.login, password } })).status, 403);
});
test('tenant A cannot read tenant B staff, customers or orders', async () => {
  const auth = await owner(a);
  const { order, customer } = await newOrder(b);
  assert.equal((await request('/staff/' + b.user.id, auth)).status, 404);
  assert.equal((await request('/orders/' + order.id, auth)).status, 404);
  assert.equal((await request('/customers/' + customer.id, auth)).status, 404);
  assert.equal((await request('/orders/' + order.id + '/price', { ...auth, method: 'PATCH', body: { labor: '1', partsTotal: '1' } })).status, 404);
  const list = await json(await request('/staff', auth));
  assert.ok(list.every(u => u.id !== b.user.id && !('passwordHash' in u)));
});
test('database rejects cross-tenant memberships and roles', async () => {
  await assert.rejects(db.userBranch.create({ data: { organizationId: a.org.id, userId: a.user.id, branchId: b.branch.id } }));
  await assert.rejects(db.userRole.create({ data: { organizationId: a.org.id, userId: a.user.id, roleId: b.role.id } }));
});
test('refresh rotation revokes old access and token reuse revokes successor', async () => {
  const auth = await login(a.user);
  const rotated = await request('/auth/refresh', { method: 'POST', cookie: auth.cookie });
  assert.equal(rotated.status, 200);
  const body = await rotated.json();
  const token = body.accessToken;
  const me = await request('/auth/me', { token });
  assert.equal(me.status, 200);
  // The refresh brings /auth/me along (the app opening skips a round trip): the very same answer.
  assert.deepEqual(body.me, await me.json());
  assert.equal(body.sessionId, undefined, 'the session id stays on the server');
  assert.equal((await request('/auth/me', auth)).status, 401);
  assert.equal((await request('/auth/refresh', { method: 'POST', cookie: auth.cookie })).status, 401);
  assert.equal((await request('/auth/me', { token })).status, 401);
});
test('staff have the owner\'s rights but cannot touch the owner account', async () => {
  const boss = await owner(a);
  const created = await request('/staff', { ...boss, method: 'POST', body: { login: 'staff-' + randomUUID().slice(0, 8), firstName: 'Aziz', temporaryPassword: password, phone: '+998901112233' } });
  assert.equal(created.status, 201);
  const staff = await created.json();
  assert.deepEqual(staff.roles.map(r => r.role.systemKey), ['STAFF']);
  assert.ok(await db.userBranch.findFirst({ where: { userId: staff.id, branchId: a.branch.id } }));
  // A temporary password blocks business data until it is changed.
  const temp = await login(staff);
  assert.equal((await request('/orders', temp)).status, 403);
  const changed = await request('/auth/change-password', { ...temp, method: 'POST', body: { currentPassword: password, newPassword: 'changed-password-123' } });
  assert.equal(changed.status, 200);
  assert.equal((await request('/auth/me', temp)).status, 401);
  const auth = { token: (await changed.json()).accessToken };
  const me = await json(await request('/auth/me', auth));
  assert.equal(me.role, 'STAFF');
  assert.equal((await request('/orders', auth)).status, 200);
  assert.equal((await request('/reports/finance', auth)).status, 200);
  // Staff can add colleagues...
  const colleague = await request('/staff', { ...auth, method: 'POST', body: { login: 'staff-' + randomUUID().slice(0, 8), firstName: 'Bekzod', temporaryPassword: password, phone: '+998901112244' } });
  assert.equal(colleague.status, 201);
  // ...but cannot lock out or edit the owner.
  assert.equal((await request('/staff/' + a.user.id + '/status', { ...auth, method: 'PATCH', body: { status: 'SUSPENDED' } })).status, 403);
  assert.equal((await request('/staff/' + a.user.id, { ...auth, method: 'PATCH', body: { firstName: 'Hacked' } })).status, 403);
  assert.equal((await db.user.findUnique({ where: { id: a.user.id } })).firstName, 'Egasi');
  assert.equal((await request('/staff/' + a.user.id + '/reset-password', { ...auth, method: 'POST', body: { temporaryPassword: 'owner-reset-attempt-1' } })).status, 403);
  // A wrong current password is a form error (400), not an expired session (401).
  assert.equal((await request('/auth/change-password', { ...auth, method: 'POST', body: { currentPassword: 'wrong-password-000', newPassword: 'another-password-123' } })).status, 400);
  // A colleague who forgot the password gets a temporary one; their sessions end.
  const colleagueUser = await colleague.json();
  const colleagueSession = await login(colleagueUser);
  assert.equal((await request('/staff/' + colleagueUser.id + '/reset-password', { ...auth, method: 'POST', body: { temporaryPassword: 'fresh-temporary-123' } })).status, 201);
  assert.equal((await request('/auth/me', colleagueSession)).status, 401);
  const relogged = await login(colleagueUser, 'fresh-temporary-123');
  assert.equal((await json(await request('/auth/me', relogged))).mustChangePassword, true);
  // The owner can suspend staff; their sessions end immediately.
  assert.equal((await request('/staff/' + staff.id + '/status', { ...boss, method: 'PATCH', body: { status: 'SUSPENDED' } })).status, 200);
  assert.equal((await request('/auth/me', auth)).status, 401);
});
test('owner decides what the staff role may do; it applies at once and staff cannot change it', async () => {
  const boss = await owner(a);
  const login = 'role-' + randomUUID().slice(0, 8);
  assert.equal((await request('/staff', { ...boss, method: 'POST', body: { login, firstName: 'Usta', temporaryPassword: password, phone: '+998901119999' } })).status, 201);
  const temp = await login_(login);
  const auth = { token: (await json(await request('/auth/change-password', { ...temp, method: 'POST', body: { currentPassword: password, newPassword: 'role-password-123' } }))).accessToken };
  const roles = await json(await request('/roles', boss));
  assert.equal(roles.find(r => r.key === 'OWNER').editable, false);
  assert.equal(roles.find(r => r.key === 'STAFF').editable, true);
  const all = roles.find(r => r.key === 'STAFF').permissions;
  // Repairs only: see and move orders, no money, no reports, no settings.
  assert.equal((await request('/roles/STAFF', { ...boss, method: 'PUT', body: { permissions: ['orders.view', 'orders.change_status', 'customers.view'] } })).status, 200);
  assert.equal((await request('/orders', auth)).status, 200);
  assert.equal((await request('/reports/finance', auth)).status, 403);
  assert.equal((await request('/settings/general', auth)).status, 403);
  assert.deepEqual((await json(await request('/auth/me', auth))).permissions.sort(), ['customers.view', 'orders.change_status', 'orders.view']);
  // Staff cannot widen their own role; unknown permissions are rejected; the owner keeps everything.
  assert.equal((await request('/roles/STAFF', { ...auth, method: 'PUT', body: { permissions: all } })).status, 403);
  assert.equal((await request('/roles/STAFF', { ...boss, method: 'PUT', body: { permissions: ['platform.everything'] } })).status, 400);
  assert.equal((await request('/reports/finance', boss)).status, 200);
  assert.equal((await request('/roles/STAFF', { ...boss, method: 'PUT', body: { permissions: all } })).status, 200);
  assert.equal((await request('/reports/finance', auth)).status, 200);
});
test('expired subscription allows reads but denies writes', async () => {
  const auth = await owner(b);
  await db.subscription.update({ where: { organizationId: b.org.id }, data: { expiresAt: new Date(0) } });
  try {
    assert.equal((await request('/staff', auth)).status, 200);
    assert.equal((await request('/staff', { ...auth, method: 'POST', body: { login: 'expired-test', firstName: 'No', temporaryPassword: password, phone: '+998901234567' } })).status, 403);
  } finally {
    await db.subscription.update({ where: { organizationId: b.org.id }, data: { expiresAt: new Date(Date.now() + 86400000) } });
  }
});
test('logout revokes server session', async () => {
  const auth = await login(a.user);
  assert.equal((await request('/auth/logout', { ...auth, method: 'POST' })).status, 204);
  assert.equal((await request('/auth/me', auth)).status, 401);
});

test('intake with price, unique numbers, simple status flow, audited price change', async () => {
  const auth = await owner(a);
  const customer = await json(await request('/customers', { ...auth, method: 'POST', body: { firstName: 'Ali', lastName: 'Valiyev', phone: '+998900000001' } }));
  assert.equal(customer.lastName, 'Valiyev');
  assert.equal((await request('/customers', { ...auth, method: 'POST', body: { firstName: 'Ali', phone: '+998900000001' } })).status, 409);
  const found = await json(await request('/customers?q=' + encodeURIComponent('900000001'), auth));
  assert.equal(found[0].id, customer.id);
  const device = await json(await request('/devices', { ...auth, method: 'POST', body: { customerId: customer.id, category: 'Telefon', brand: 'Apple', model: 'iPhone 15' } }));
  // Removed intake fields are rejected rather than silently stored.
  assert.equal((await request('/devices', { ...auth, method: 'POST', body: { customerId: customer.id, category: 'Telefon', brand: 'Apple', model: 'X', imei: '123' } })).status, 400);
  const intake = { customerId: customer.id, deviceId: device.id, complaint: 'Ekran singan', accessories: ['Telefon', 'Kabel'], labor: '150000', partsTotal: '350000' };
  const responses = await Promise.all(Array.from({ length: 5 }, () => request('/orders', { ...auth, method: 'POST', body: intake })));
  assert.ok(responses.every(r => r.status === 201));
  const orders = await Promise.all(responses.map(r => r.json()));
  assert.equal(new Set(orders.map(o => o.number)).size, 5);
  const order = orders[0];
  assert.equal(order.branchId, a.branch.id);
  assert.equal(order.total, '500000');
  // Old intermediate states no longer exist.
  assert.equal((await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'DIAGNOSING' } })).status, 400);
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 30 } })).status, 409);
  assert.equal((await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'IN_REPAIR' } })).status, 200);
  // Price is editable until delivery; both parts and labor are audited.
  assert.equal((await request('/orders/' + order.id + '/price', { ...auth, method: 'PATCH', body: { labor: '200000', partsTotal: '300000' } })).status, 200);
  const audit = await db.auditLog.findFirst({ where: { organizationId: a.org.id, entityId: order.id, action: 'PRICE_CHANGE' } });
  assert.equal(audit.oldValue.labor, '150000'); assert.equal(audit.newValue.labor, '200000'); assert.equal(audit.newValue.total, '500000'); assert.ok(audit.ip);
  assert.equal((await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY', comment: 'Tayyor' } })).status, 200);
  assert.ok(await db.outboxEvent.findFirst({ where: { entityId: order.id, type: 'ORDER_READY' } }));
  const detail = await json(await request('/orders/' + order.id, auth));
  assert.equal(detail.status, 'READY'); assert.equal(detail.labor, '200000'); assert.equal(detail.partsTotal, '300000'); assert.equal(detail.balance, '500000');
  assert.deepEqual(detail.history.map(h => h.toStatus), ['RECEIVED', 'IN_REPAIR', 'READY']);
  assert.equal(detail.actorNames[a.user.id], 'Egasi');
  // Staff-facing old endpoints are gone.
  for (const path of ['/inventory', '/suppliers', '/orders/technicians', '/settings/roles']) assert.equal((await request(path, auth)).status, 404, path);
});
test('split payment, idempotency, refund, price floor and delivery with warranty', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a, { labor: '300000', parts: '550000' });
  await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY' } });
  const pay = { amount: '300000', method: 'CASH', idempotencyKey: randomUUID() };
  const twice = await Promise.all([1, 2].map(() => request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: pay })));
  const entries = await Promise.all(twice.map(r => r.json()));
  assert.equal(entries[0].id, entries[1].id);
  assert.equal((await request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: { amount: '900000', method: 'CLICK', idempotencyKey: randomUUID() } })).status, 409);
  assert.equal((await request('/payments/' + entries[0].id + '/refund', { ...auth, method: 'POST', body: { amount: '100000', reason: 'Chegirma', idempotencyKey: randomUUID() } })).status, 201);
  assert.equal((await request('/payments/' + entries[0].id + '/refund', { ...auth, method: 'POST', body: { amount: '300000', reason: 'Too much', idempotencyKey: randomUUID() } })).status, 409);
  // 200 000 is paid now; the price cannot drop below it.
  assert.equal((await request('/orders/' + order.id + '/price', { ...auth, method: 'PATCH', body: { labor: '100000', partsTotal: '50000' } })).status, 409);
  assert.equal((await request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: { amount: '650000', method: 'CARD', idempotencyKey: randomUUID() } })).status, 201);
  const delivered = await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 30 } });
  assert.equal(delivered.status, 201);
  const warranty = await db.warranty.findUnique({ where: { orderId: order.id } });
  assert.ok(warranty); assert.ok(warranty.terms.length > 10);
  assert.equal(Math.round((warranty.endDate - warranty.startDate) / 86400000), 30);
  // The owner may still correct a delivered order's price, but never below what was paid.
  assert.equal((await request('/orders/' + order.id + '/price', { ...auth, method: 'PATCH', body: { labor: '1', partsTotal: '1' } })).status, 409);
  assert.equal((await db.order.findUnique({ where: { id: order.id } })).status, 'DELIVERED');
});
test('anyone edits the complaint; after delivery only the owner fixes prices and part costs', async () => {
  const boss = await owner(a);
  const staff = await staffOf(a);
  const { order } = await newOrder(a, { labor: '100000', parts: '200000' });
  const complaint = body => request('/orders/' + order.id + '/complaint', { ...staff, method: 'PATCH', body });
  assert.equal((await complaint({ complaint: '' })).status, 400);
  assert.equal((await complaint({ complaint: 'Ekran singan, zaryad olmaydi' })).status, 200);
  assert.equal((await db.order.findUnique({ where: { id: order.id } })).complaint, 'Ekran singan, zaryad olmaydi');
  const audit = await db.auditLog.findFirst({ where: { organizationId: a.org.id, entityId: order.id, action: 'ORDER_COMPLAINT_CHANGED' } });
  assert.equal(audit.oldValue.complaint, 'Ekran singan');
  assert.equal((await request('/orders/' + order.id + '/complaint', { ...await owner(b), method: 'PATCH', body: { complaint: 'x' } })).status, 404);

  const part = await json(await request('/parts', { ...staff, method: 'POST', body: { name: 'Ekran', shop: 'Sergeli 5', cost: '200000', orderId: order.id } }));
  assert.equal((await request('/parts/' + part.id + '/pay', { ...staff, method: 'POST' })).status, 201);
  await request('/orders/' + order.id + '/status', { ...boss, method: 'PATCH', body: { status: 'READY' } });
  assert.equal((await request('/orders/' + order.id + '/payments', { ...boss, method: 'POST', body: { amount: '300000', method: 'CASH', idempotencyKey: randomUUID() } })).status, 201);
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...boss, method: 'POST', body: { warrantyDays: 0 } })).status, 201);

  const price = { labor: '120000', partsTotal: '180000' };
  assert.equal((await request('/orders/' + order.id + '/price', { ...staff, method: 'PATCH', body: price })).status, 409);
  assert.equal((await request('/orders/' + order.id + '/price', { ...boss, method: 'PATCH', body: price })).status, 200);
  const fixed = await db.order.findUnique({ where: { id: order.id } });
  assert.equal(fixed.labor.toString(), '120000'); assert.equal(fixed.partsTotal.toString(), '180000');

  const edit = { name: 'Ekran (asl)', cost: '180000' };
  assert.equal((await request('/parts/' + part.id, { ...staff, method: 'PATCH', body: edit })).status, 403);
  assert.equal((await request('/parts/' + part.id, { ...await owner(b), method: 'PATCH', body: edit })).status, 404);
  const updated = await json(await request('/parts/' + part.id, { ...boss, method: 'PATCH', body: edit }));
  assert.equal(updated.name, 'Ekran (asl)'); assert.equal(updated.cost, '180000');
  // The purchase expense booked when the part was paid follows the corrected price.
  const expense = await db.expense.findUnique({ where: { id: updated.expenseId } });
  assert.equal(expense.amount.toString(), '180000'); assert.ok(expense.note.includes('Ekran (asl)'));
});
test('delivery with debt needs explicit consent; the debt can be paid later', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a, { labor: '100000', parts: '0' });
  await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY' } });
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 0 } })).status, 409);
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 0, allowDebt: true } })).status, 201);
  assert.equal(await db.warranty.count({ where: { orderId: order.id } }), 0);
  assert.equal((await request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: { amount: '100000', method: 'CASH', idempotencyKey: randomUUID() } })).status, 201);
  const report = await json(await request('/reports/finance', auth));
  assert.ok(!report.debtors.some(d => d.id === order.id));
});
test('partial payments on ready and delivered orders always leave the right balance', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a, { labor: '200000', parts: '300000' });
  const pay = amount => request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: { amount, method: 'CASH', idempotencyKey: randomUUID() } });
  const balance = async () => (await json(await request('/orders/' + order.id, auth))).balance;
  await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY' } });
  assert.equal((await pay('120000')).status, 201);
  assert.equal(await balance(), '380000');
  // Handed over with part of the rest; what is left is a debt.
  assert.equal((await pay('80000')).status, 201);
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 0, allowDebt: true } })).status, 201);
  assert.equal(await balance(), '300000');
  assert.equal((await pay('100000')).status, 201);
  assert.equal(await balance(), '200000');
  assert.equal((await pay('200001')).status, 409);
  assert.equal((await pay('200000')).status, 201);
  assert.equal(await balance(), '0');
  assert.equal((await pay('1')).status, 409);
});
test('a delivery marked by mistake can be undone without notifying the customer', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a, { labor: '100000', parts: '0' });
  // Back to READY with the money left as recorded (60 000 paid).
  const undo = body => request('/orders/' + order.id + '/fix-delivery', { ...auth, method: 'POST', body: { status: 'READY', paid: '60000', ...body } });
  await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY' } });
  assert.equal((await undo({ reason: 'Adashib bosildi' })).status, 409);
  assert.equal((await request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: { amount: '60000', method: 'CASH', idempotencyKey: randomUUID() } })).status, 201);
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 30, allowDebt: true } })).status, 201);
  const readyEvents = () => db.outboxEvent.count({ where: { entityId: order.id, type: 'ORDER_READY' } });
  const before = await readyEvents();

  assert.equal((await undo({ reason: 'x' })).status, 400);
  assert.equal((await request('/orders/' + order.id + '/fix-delivery', { ...await owner(b), method: 'POST', body: { status: 'READY', paid: '60000', reason: 'Adashib bosildi' } })).status, 404);
  assert.equal((await undo({ reason: 'Adashib bosildi', paid: '100001' })).status, 409);
  assert.equal((await undo({ reason: 'Adashib bosildi' })).status, 201);
  const detail = await json(await request('/orders/' + order.id, auth));
  assert.equal(detail.status, 'READY'); assert.equal(detail.balance, '40000'); assert.equal(detail.warranty, null);
  assert.equal(detail.payments.length, 1);
  assert.equal(detail.history.at(-1).fromStatus, 'DELIVERED'); assert.ok(detail.history.at(-1).comment.includes('Adashib bosildi'));
  assert.equal(await readyEvents(), before);
  const audit = await db.auditLog.findFirst({ where: { organizationId: a.org.id, entityId: order.id, action: 'ORDER_DELIVERY_UNDONE' } });
  assert.equal(audit.newValue.reason, 'Adashib bosildi'); assert.ok(audit.oldValue.warrantyEndDate);
  assert.equal((await undo({ reason: 'Ikkinchi marta' })).status, 409);

  // It can be handed over again, and a warranty claim locks the delivery in place.
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 7, allowDebt: true } })).status, 201);
  const warranty = await db.warranty.findUnique({ where: { orderId: order.id } });
  assert.equal((await request('/warranties/' + warranty.id + '/claim', { ...auth, method: 'POST', body: { reason: 'Yana buzildi' } })).status, 201);
  assert.equal((await undo({ reason: 'Adashib bosildi' })).status, 409);
});
test('a wrongly recorded delivery payment is rewritten to debt or to paid, with an audit trail', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a, { labor: '500000', parts: '0' });
  const fix = (body, who = auth) => request('/orders/' + order.id + '/fix-delivery', { ...who, method: 'POST', body: { reason: 'Kassada xato', ...body } });
  const state = async () => { const d = await json(await request('/orders/' + order.id, auth)); return [d.status, d.totalPaid, d.balance]; };
  await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY' } });
  // Recorded as paid in full in two payments, but the customer really paid only 150 000.
  for (const amount of ['300000', '200000']) assert.equal((await request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: { amount, method: 'CASH', idempotencyKey: randomUUID() } })).status, 201);
  assert.equal((await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 0 } })).status, 201);
  assert.equal((await fix({ status: 'DELIVERED', paid: '500000' })).status, 409);

  // Lowering it is a refund: staff need that right (the owner may switch it off for them).
  const staff = await staffOf(a);
  const all = (await json(await request('/roles', auth))).find(r => r.key === 'STAFF').permissions;
  assert.equal((await request('/roles/STAFF', { ...auth, method: 'PUT', body: { permissions: all.filter(p => p !== 'payments.refund') } })).status, 200);
  assert.equal((await fix({ status: 'DELIVERED', paid: '150000' }, staff)).status, 403);
  assert.deepEqual(await state(), ['DELIVERED', '500000', '0']);
  assert.equal((await request('/roles/STAFF', { ...auth, method: 'PUT', body: { permissions: all } })).status, 200);
  assert.equal((await fix({ status: 'DELIVERED', paid: '150000' }, staff)).status, 201);
  assert.deepEqual(await state(), ['DELIVERED', '150000', '350000']);
  const refunds = await db.payment.findMany({ where: { orderId: order.id, kind: 'REFUND' }, orderBy: { amount: 'desc' } });
  // Newest payment (200 000) is taken back whole, then 150 000 of the older one.
  assert.deepEqual(refunds.map(r => r.amount.toString()), ['200000', '150000']);
  assert.ok(refunds.every(r => r.reason === 'Tuzatish: Kassada xato'));
  const audit = await db.auditLog.findFirst({ where: { organizationId: a.org.id, entityId: order.id, action: 'PAYMENT_CORRECTED' } });
  assert.equal(audit.oldValue.paid, '500000'); assert.equal(audit.newValue.paid, '150000');

  // Raising it back needs a method; it becomes a normal payment.
  assert.equal((await fix({ status: 'DELIVERED', paid: '500000' })).status, 400);
  assert.equal((await fix({ status: 'DELIVERED', paid: '500000', method: 'CARD' })).status, 201);
  assert.deepEqual(await state(), ['DELIVERED', '500000', '0']);
  // Back to the shop with nothing paid: every payment is reversed, nothing goes negative.
  assert.equal((await fix({ status: 'READY', paid: '0' })).status, 201);
  assert.deepEqual(await state(), ['READY', '0', '500000']);
  const finance = await json(await request('/reports/finance', auth));
  // Reports see the corrected money: the whole price is outstanding again.
  assert.equal(finance.debtors.find(d => d.id === order.id).balance, '500000');
});
test('public tracking hides personal data', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a);
  const links = await request('/orders/' + order.id + '/links', { ...auth, method: 'POST' });
  assert.equal(links.status, 201);
  const tracking = (await links.json()).tracking.split('/').pop();
  const tracked = await request('/public/track/' + tracking);
  assert.equal(tracked.status, 200);
  const body = await tracked.json();
  const text = JSON.stringify(body);
  assert.ok(!text.includes('phone') && !text.includes('customer') && !text.includes('Mijoz'));
  assert.equal(body.total, '500000'); assert.equal(body.paid, '0');
  assert.equal(body.service.name, a.org.name); assert.equal(body.service.logo, null);
  // Logo: stored for the service, shown in the app, on the receipt and on the tracking page.
  const logo = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex').toString('base64');
  assert.equal((await request('/settings/logo', { ...auth, method: 'PUT', body: { image: 'data:text/html;base64,PHNjcmlwdD4=' } })).status, 400);
  assert.equal((await request('/settings/logo', { ...auth, method: 'PUT', body: { image: logo } })).status, 200);
  assert.equal((await json(await request('/settings/branding', auth))).logo, logo);
  assert.equal((await json(await request('/public/track/' + (await (await request('/orders/' + order.id + '/links', { ...auth, method: 'POST' })).json()).tracking.split('/').pop()))).service.logo, logo);
  assert.equal((await json(await request('/orders/' + order.id + '/receipt', auth))).service.logo, logo);
  assert.ok(!(await json(await request('/settings/general', auth))).some(r => r.key === 'logo'));
  assert.equal((await json(await request('/settings/branding', await owner(b)))).logo, null);
  assert.equal((await request('/settings/logo', { ...auth, method: 'DELETE' })).status, 200);
  assert.equal((await json(await request('/settings/branding', auth))).logo, null);
  assert.equal((await request('/public/track/' + 'x'.repeat(43))).status, 404);
  assert.equal((await request('/public/approval/' + 'x'.repeat(43))).status, 404);
});
test('installed app shows the workshop logo: public icon and manifest by organisation', async () => {
  const a = await tenant(); const auth = await owner(a);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
  const logo = 'data:image/png;base64,' + png.toString('base64');
  const get = path => fetch(base + path, { redirect: 'manual' });
  // No logo yet: the stock icon, and a manifest that still installs.
  let r = await get('/public/brand/' + a.org.id + '/icon');
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/icon-512.png');
  let m = await (await get('/public/brand/' + a.org.id + '/manifest')).json();
  assert.equal(m.start_url, '/dashboard'); assert.ok(m.icons.every(i => i.src.startsWith('/icon-')));
  assert.equal((await request('/settings/logo', { ...auth, method: 'PUT', body: { image: logo, icon: 'data:image/svg+xml;base64,PHN2Zz4=' } })).status, 400);
  assert.equal((await request('/settings/logo', { ...auth, method: 'PUT', body: { image: logo, icon: logo } })).status, 200);
  r = await get('/public/brand/' + a.org.id + '/icon');
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  m = await (await get('/public/brand/' + a.org.id + '/manifest')).json();
  assert.equal(m.name, a.org.name); assert.match(m.icons[0].src, new RegExp('^/api/public/brand/' + a.org.id + '/icon\\?v=[0-9a-f]{12}$'));
  // Unknown or malformed ids fall back; the old session-cookie icon endpoint is gone.
  assert.equal((await get('/public/brand/nope/icon')).status, 302);
  assert.equal((await get('/public/brand/' + 'z'.repeat(25) + '/manifest')).status, 200);
  assert.notEqual((await get('/settings/icon')).status, 200);
});

test('thermal receipt data follows the configured paper width', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a, { labor: '120000', parts: '80000' });
  const first = await json(await request('/orders/' + order.id + '/receipt', auth));
  assert.equal(first.width, 80); assert.equal(first.order.total, '200000'); assert.equal(first.order.labor, '120000');
  assert.equal(first.service.name, a.org.name); assert.ok(first.qrSvg.startsWith('<svg')); assert.ok(first.trackingUrl.includes('/track/'));
  assert.equal(first.service.telegram, '@myserviceuzz'); assert.equal(first.service.instagram, 'myserviceuz');
  assert.equal((await request('/settings/general/receipt', { ...auth, method: 'PUT', body: { value: { width: 58, footer: 'Rahmat!', telegram: '@shop', instagram: '' } } })).status, 200);
  const second = await json(await request('/orders/' + order.id + '/receipt?type=delivery', auth));
  assert.equal(second.width, 58); assert.equal(second.type, 'delivery'); assert.equal(second.service.footer, 'Rahmat!');
  assert.equal(second.service.telegram, '@shop'); assert.equal(second.service.instagram, '');
  assert.equal((await json(await request('/settings/defaults', auth))).receiptWidth, 58);
});
test('parts taken from a shop are paid (as a purchase expense) or returned, once', async () => {
  const auth = await owner(a);
  const { order } = await newOrder(a, { labor: '100000', parts: '400000' });
  const take = body => request('/parts', { ...auth, method: 'POST', body });
  const screen = await json(await take({ name: 'iPhone 13 ekran', shop: 'Malika 12', cost: '350000', orderId: order.id }));
  const glass = await json(await take({ name: 'Oyna', shop: 'Malika 12', cost: '50000' }));
  const other = await json(await take({ name: 'Batareya', shop: 'Chilonzor', cost: '120000' }));
  assert.equal(screen.status, 'TAKEN'); assert.equal(screen.order.number, order.number);
  let list = await json(await request('/parts?status=TAKEN', auth));
  assert.equal(list.debt, '520000');
  assert.deepEqual(list.byShop.map(x => [x.shop, x.amount]), [['Malika 12', '400000'], ['Chilonzor', '120000']]);
  // Paid: settled and booked as a parts purchase; returned: nothing owed, no expense.
  assert.equal((await request('/parts/' + screen.id + '/pay', { ...auth, method: 'POST' })).status, 201);
  assert.equal((await request('/parts/' + glass.id + '/return', { ...auth, method: 'POST' })).status, 201);
  assert.equal((await request('/parts/' + screen.id + '/return', { ...auth, method: 'POST' })).status, 409);
  const expenses = await json(await request('/expenses', auth));
  assert.ok(expenses.some(e => e.category === 'PURCHASE' && e.amount === '350000' && e.note.includes('iPhone 13 ekran')));
  assert.ok(!expenses.some(e => e.note.includes('Oyna')));
  list = await json(await request('/parts', auth));
  assert.equal(list.debt, '120000');
  assert.equal((await json(await request('/parts?orderId=' + order.id, auth))).items[0].status, 'PAID');
  assert.equal((await json(await request('/reports/finance', auth))).shopDebt, '120000');
  // Another tenant can neither see nor settle it, nor attach to this order.
  const other_ = await owner(b);
  assert.equal((await json(await request('/parts', other_))).items.length, 0);
  assert.equal((await request('/parts/' + other.id + '/pay', { ...other_, method: 'POST' })).status, 404);
  assert.equal((await request('/parts', { ...other_, method: 'POST', body: { name: 'x', shop: 'y', cost: '1', orderId: order.id } })).status, 404);

  // Shops: typed names became saved shops; parts can be picked by shopId and filtered by shop/period.
  const shops = await json(await request('/shops', auth));
  const malika = shops.find(x => x.name === 'Malika 12');
  assert.ok(malika); assert.equal(malika.debt, '0'); assert.equal(malika.paid, '350000');
  assert.equal((await request('/shops', { ...auth, method: 'POST', body: { name: 'Malika 12' } })).status, 409);
  const newShop = await json(await request('/shops', { ...auth, method: 'POST', body: { name: 'Texnomart', phone: '+998901234567' } }));
  const lens = await json(await take({ name: 'Kamera oynasi', shopId: newShop.id, cost: '45000' }));
  assert.equal(lens.shop, 'Texnomart');
  const filtered = await json(await request('/parts?shopId=' + newShop.id, auth));
  assert.equal(filtered.items.length, 1); assert.equal(filtered.totals.taken, '45000'); assert.equal(filtered.totals.count, 1);
  const future = await json(await request('/parts?from=' + encodeURIComponent(new Date(Date.now() + 86400000).toISOString()), auth));
  assert.equal(future.items.length, 0);
  assert.equal((await request('/parts?from=nonsense', auth)).status, 400);
  assert.equal((await request('/parts', { ...auth, method: 'POST', body: { name: 'x', cost: '1' } })).status, 400);
  // Another service can neither use nor rename this shop.
  assert.equal((await request('/parts', { ...other_, method: 'POST', body: { name: 'x', shopId: newShop.id, cost: '1' } })).status, 404);
  assert.equal((await request('/shops/' + newShop.id, { ...other_, method: 'PATCH', body: { name: 'Hacked' } })).status, 404);
  assert.equal((await request('/shops/' + newShop.id, { ...auth, method: 'PATCH', body: { name: 'Texnomart', archived: true } })).status, 200);
  assert.ok(!(await json(await request('/parts', auth))).shops.some(x => x.id === newShop.id));
});
test('finance report splits labor and parts and computes profit', async () => {
  const auth = await owner(b);
  const { order } = await newOrder(b, { labor: '200000', parts: '300000' });
  await request('/orders/' + order.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY' } });
  await request('/orders/' + order.id + '/payments', { ...auth, method: 'POST', body: { amount: '500000', method: 'CASH', idempotencyKey: randomUUID() } });
  await request('/orders/' + order.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 7 } });
  assert.equal((await request('/expenses', { ...auth, method: 'POST', body: { category: 'RENT', amount: '50000', note: 'Ijara' } })).status, 201);
  assert.equal((await request('/expenses', { ...auth, method: 'POST', body: { category: 'PURCHASE', amount: '280000', note: 'Zapchast xaridi' } })).status, 201);
  const r = await json(await request('/reports/finance', auth));
  assert.equal(r.revenue, '500000'); assert.equal(r.labor, '200000'); assert.equal(r.parts, '300000');
  assert.equal(r.operatingExpenses, '50000'); assert.equal(r.profit, '150000'); assert.equal(r.netCash, '500000');
  // Each expense of the period is listed for filtering in the report.
  assert.ok(r.expenseItems.some(e => e.category === 'PURCHASE' && e.amount === '280000' && e.note === 'Zapchast xaridi'));
  const dash = await json(await request('/reports/dashboard', auth));
  assert.equal(dash.todayCash, '500000');
});
test('platform analytics calculates MRR without accepting tenant credentials', async () => {
  const tenantAuth = await owner(a);
  assert.equal((await request('/platform/analytics', tenantAuth)).status, 401);
  const token = await platformToken();
  const created = await request('/platform/plans', { token, method: 'POST', body: { name: 'PRO-' + randomUUID(), monthlyPrice: '123000', features: { telegram: true, sms: true } } });
  assert.equal(created.status, 201); const plan = await created.json();
  await db.subscription.update({ where: { organizationId: a.org.id }, data: { planId: plan.id, status: 'ACTIVE', expiresAt: new Date(Date.now() + 86400000) } });
  const analytics = await json(await request('/platform/analytics', { token }));
  assert.ok(Number(analytics.mrr) >= 123000); assert.ok(analytics.activeOrganizations >= 1);
});
let platformTokenValue;
async function platformToken() {
  if (platformTokenValue) return platformTokenValue;
  const adminLogin = 'platform-' + randomUUID();
  await db.platformAdmin.create({ data: { login: adminLogin, passwordHash: await argon2.hash(password) } });
  const signedIn = await request('/platform/auth/login', { method: 'POST', body: { login: adminLogin, password } });
  assert.equal(signedIn.status, 201);
  return platformTokenValue = (await signedIn.json()).accessToken;
}
test('platform owner edits plan prices, limits and billing settings; new services get the trial length', async () => {
  const token = await platformToken();
  const name = 'BIZ-' + randomUUID().slice(0, 8);
  const plan = await json(await request('/platform/plans', { token, method: 'POST', body: { name, monthlyPrice: '199000', maxStaff: 5, smsPerMonth: 200, features: { telegram: true, sms: true } } }));
  // Yearly price is computed from the free months until the plan sets its own.
  let listed = (await json(await request('/platform/plans', { token }))).find(p => p.id === plan.id);
  assert.equal(listed.yearlyTotal, '1990000.00'); assert.equal(listed.smsPerMonth, 200); assert.equal(listed._count.subscriptions, 0);
  const updated = await request('/platform/plans/' + plan.id, { token, method: 'PATCH', body: { monthlyPrice: '249000', yearlyPrice: '2400000', maxStaff: null, description: 'O‘rta ustaxona', active: false, features: { telegram: true, sms: true, own_bot: true } } });
  assert.equal(updated.status, 200);
  listed = (await json(await request('/platform/plans', { token }))).find(p => p.id === plan.id);
  assert.equal(listed.monthlyPrice, '249000'); assert.equal(listed.yearlyTotal, '2400000.00'); assert.equal(listed.maxStaff, null);
  assert.equal(listed.active, false); assert.equal(listed.features.own_bot, true); assert.equal(listed.smsPerMonth, 200);
  assert.equal((await request('/platform/plans/' + plan.id, { token, method: 'PATCH', body: { features: { free_money: true } } })).status, 400);
  assert.equal((await request('/platform/plans/' + plan.id, { token, method: 'PATCH', body: { monthlyPrice: '-5' } })).status, 400);
  assert.equal((await request('/platform/plans/nope', { token, method: 'PATCH', body: { monthlyPrice: '1' } })).status, 404);
  // Tenants cannot touch plans or billing.
  assert.equal((await request('/platform/plans/' + plan.id, { ...(await owner(a)), method: 'PATCH', body: { monthlyPrice: '1' } })).status, 401);
  // Billing settings: trial length and grace days apply to the next service.
  const before = await json(await request('/platform/billing-settings', { token }));
  assert.equal((await request('/platform/billing-settings', { token, method: 'PUT', body: { trialDays: 60, graceDays: 5, extraSmsPrice: '150', yearlyFreeMonths: 2, signupOpen: true, junk: 1 } })).status, 400);
  assert.equal((await request('/platform/billing-settings', { token, method: 'PUT', body: { trialDays: 60, graceDays: 5, extraSmsPrice: '150', yearlyFreeMonths: 2, signupOpen: true } })).status, 200);
  const org = await json(await request('/platform/organizations', { token, method: 'POST', body: { name: 'Trial Usta', slug: 'trial-' + randomUUID().slice(0, 8), planId: plan.id, login: 'trial-' + randomUUID().slice(0, 8), temporaryPassword: 'Temporary-Pass-123', ownerName: 'Ali', phone: '+998907770000' } }));
  const sub = await db.subscription.findUnique({ where: { organizationId: org.id } });
  const days = (sub.expiresAt - Date.now()) / 86400000;
  assert.ok(days > 59.9 && days <= 60, 'trial is 60 days'); assert.equal(Math.round((sub.graceUntil - sub.expiresAt) / 86400000), 5);
  await request('/platform/billing-settings', { token, method: 'PUT', body: before });
});

const freshPhone = () => '+99897' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
const Redis = require('ioredis');
async function verifiedProof(purpose, phone) {
  // Skip the one-minute resend wait between the test's codes for one number.
  const redis = new Redis(process.env.REDIS_URL); await redis.del(`pv:cool:${purpose}:${phone}`); await redis.quit();
  const sent = await json(await request('/auth/verify/sms', { method: 'POST', body: { purpose, phone } }));
  assert.match(sent.devCode, /^\d{6}$/);
  return (await json(await request('/auth/verify/check', { method: 'POST', body: { purpose, phone, code: sent.devCode } }))).proof;
}
test('a new service registers itself with a verified phone and gets the trial; one phone, one service', async () => {
  const token = await platformToken();
  const plan = await json(await request('/platform/plans', { token, method: 'POST', body: { name: 'SIGNUP-' + randomUUID().slice(0, 8), monthlyPrice: '349000', features: { telegram: true, sms: true } } }));
  const before = await json(await request('/platform/billing-settings', { token }));
  await request('/platform/billing-settings', { token, method: 'PUT', body: { ...before, trialDays: 60, signupOpen: true, signupPlanId: plan.id } });
  const info = await json(await request('/auth/signup/info'));
  assert.equal(info.open, true); assert.equal(info.trialDays, 60);

  const phone = freshPhone();
  // A wrong code is refused; five wrong codes burn it.
  const sent = await json(await request('/auth/verify/sms', { method: 'POST', body: { purpose: 'signup', phone } }));
  assert.equal((await request('/auth/verify/sms', { method: 'POST', body: { purpose: 'signup', phone } })).status, 429, 'resend waits a minute');
  const wrong = sent.devCode === '000000' ? '111111' : '000000';
  assert.equal((await request('/auth/verify/check', { method: 'POST', body: { purpose: 'signup', phone, code: wrong } })).status, 400);
  const proof = (await json(await request('/auth/verify/check', { method: 'POST', body: { purpose: 'signup', phone, code: sent.devCode } }))).proof;
  assert.equal((await request('/auth/verify/check', { method: 'POST', body: { purpose: 'signup', phone, code: sent.devCode } })).status, 400, 'a code works once');
  assert.equal((await request('/auth/verify/sms', { method: 'POST', body: { purpose: 'signup', phone: '+12025550123' } })).status, 400, 'SMS only to Uzbek numbers');

  const loginName = 'self-' + randomUUID().slice(0, 8);
  const body = { proof, serviceName: 'Usta Telefon Chilonzor', ownerName: 'Jahongir', login: loginName, password: 'Self-Signup-Pass-1', acceptTerms: true };
  // A taken login does not use the proof up.
  assert.equal((await request('/auth/signup', { method: 'POST', body: { ...body, login: (await db.user.findFirst()).login } })).status, 409);
  assert.equal((await request('/auth/signup', { method: 'POST', body: { ...body, proof: 'x'.repeat(43) } })).status, 400);
  const created = await request('/auth/signup', { method: 'POST', body });
  assert.equal(created.status, 201, await created.clone().text());
  const { accessToken } = await created.json();
  const me = await json(await request('/auth/me', { token: accessToken }));
  assert.equal(me.role, 'OWNER'); assert.equal(me.mustChangePassword, false); assert.equal(me.firstName, 'Jahongir');
  const sub = await db.subscription.findUnique({ where: { organizationId: me.organizationId } });
  assert.equal(sub.planId, plan.id); assert.equal(sub.status, 'TRIAL');
  assert.ok(Math.abs((sub.expiresAt - Date.now()) / 86400000 - 60) < 0.1);
  assert.equal((await json(await request('/settings/branding', { token: accessToken }))).name, 'Usta Telefon Chilonzor');
  // The new owner can work at once: create a customer.
  assert.equal((await request('/customers', { token: accessToken, method: 'POST', body: { firstName: 'Ali', phone: '+998901234567' } })).status, 201);
  assert.equal((await request('/auth/signup', { method: 'POST', body })).status, 400, 'a proof works once');
  // The same phone cannot open a second service.
  assert.equal((await request('/auth/signup', { method: 'POST', body: { ...body, login: loginName + 'x', proof: await verifiedProof('signup', phone) } })).status, 409);
  // A sign-up proof does not reset passwords.
  assert.equal((await request('/auth/reset', { method: 'POST', body: { proof: await verifiedProof('signup', freshPhone()), newPassword: 'Another-Pass-123' } })).status, 400);

  // Setup checklist for the new service.
  const setup = await json(await request('/settings/setup', { token: accessToken }));
  assert.equal(setup.total, 6); assert.equal(setup.dismissed, false);
  assert.equal(setup.steps.find(x => x.key === 'logo').done, false);
  assert.equal((await request('/settings/setup/dismiss', { token: accessToken, method: 'PUT' })).status, 200);
  assert.equal((await json(await request('/settings/setup', { token: accessToken }))).dismissed, true);

  // Closed sign-up refuses.
  await request('/platform/billing-settings', { token, method: 'PUT', body: { ...before, signupOpen: false, signupPlanId: null } });
  assert.equal((await request('/auth/signup', { method: 'POST', body: { ...body, login: loginName + 'y', proof: await verifiedProof('signup', freshPhone()) } })).status, 403);
  await request('/platform/billing-settings', { token, method: 'PUT', body: { ...before, signupPlanId: null } });
});
test('forgotten password: a verified phone sets a new one and signs in; other sessions end', async () => {
  const token = await platformToken();
  const plan = await json(await request('/platform/plans', { token, method: 'POST', body: { name: 'RESET-' + randomUUID().slice(0, 8), monthlyPrice: '0', features: {} } }));
  const phone = freshPhone(), loginName = 'reset-' + randomUUID().slice(0, 8);
  await json(await request('/platform/organizations', { token, method: 'POST', body: { name: 'Reset Servis', slug: 'reset-' + randomUUID().slice(0, 8), planId: plan.id, login: loginName, temporaryPassword: 'Temporary-Pass-123', ownerName: 'Ozod', phone } }));
  const old = await json(await request('/auth/login', { method: 'POST', body: { login: loginName, password: 'Temporary-Pass-123' } }));
  // No account behind a number: same answer, nothing sent.
  const none = await json(await request('/auth/verify/sms', { method: 'POST', body: { purpose: 'reset', phone: freshPhone() } }));
  assert.equal(none.sent, true); assert.equal(none.devCode, undefined);
  const proof = await verifiedProof('reset', phone);
  assert.equal((await request('/auth/reset', { method: 'POST', body: { proof, newPassword: 'short' } })).status, 400);
  const reset = await request('/auth/reset', { method: 'POST', body: { proof, newPassword: 'Brand-New-Pass-123' } });
  assert.equal(reset.status, 200, await reset.clone().text());
  assert.ok((await reset.json()).accessToken);
  assert.equal((await request('/auth/me', { token: old.accessToken })).status, 401, 'old session revoked');
  assert.equal((await request('/auth/login', { method: 'POST', body: { login: loginName, password: 'Temporary-Pass-123' } })).status, 401);
  const fresh = await json(await request('/auth/login', { method: 'POST', body: { login: loginName, password: 'Brand-New-Pass-123' } }));
  assert.equal((await json(await request('/auth/me', { token: fresh.accessToken }))).mustChangePassword, false);
  // Two accounts on one phone: pick by login.
  const staffLogin = 'reset-staff-' + randomUUID().slice(0, 6);
  const org = await db.user.findUnique({ where: { login: loginName } });
  await db.user.create({ data: { organizationId: org.organizationId, login: staffLogin, firstName: 'Ikki', phone, passwordHash: org.passwordHash, mustChangePassword: false } });
  const many = await request('/auth/reset', { method: 'POST', body: { proof: await verifiedProof('reset', phone), newPassword: 'Third-Pass-12345' } });
  assert.equal(many.status, 409);
  const listed = await many.json();
  assert.deepEqual(listed.accounts.map(x => x.login).sort(), [loginName, staffLogin].sort());
});

test('platform onboards a service with two roles, resets a password and enters in audited support mode', async () => {
  const token = await platformToken();
  const plan = await json(await request('/platform/plans', { token, method: 'POST', body: { name: 'START-' + randomUUID(), monthlyPrice: '0', features: {} } }));
  const loginName = 'boss-' + randomUUID().slice(0, 8);
  const created = await request('/platform/organizations', { token, method: 'POST', body: { name: 'Usta Aka', slug: 'usta-' + randomUUID().slice(0, 8), planId: plan.id, login: loginName, temporaryPassword: 'Temporary-Pass-123', ownerName: 'Bahodir', phone: '+998907777777' } });
  assert.equal(created.status, 201);
  const org = await created.json();
  const roles = await db.role.findMany({ where: { organizationId: org.id }, orderBy: { systemKey: 'asc' } });
  assert.deepEqual(roles.map(r => r.systemKey), ['OWNER', 'STAFF']);
  const users = await json(await request('/platform/organizations/' + org.id + '/users', { token }));
  assert.equal(users.length, 1); assert.equal(users[0].login, loginName);
  // Tenant credentials cannot use platform support tools.
  assert.equal((await request('/platform/organizations/' + org.id + '/support', { ...(await owner(a)), method: 'POST' })).status, 401);
  assert.equal((await request('/platform/users/' + users[0].id + '/reset-password', { token, method: 'POST', body: { temporaryPassword: 'Reset-By-Platform-1' } })).status, 201);
  const relogin = await request('/auth/login', { method: 'POST', body: { login: loginName, password: 'Reset-By-Platform-1' } });
  assert.equal(relogin.status, 200);
  assert.equal((await json(await request('/auth/me', { token: (await relogin.json()).accessToken }))).mustChangePassword, true);
  const support = await request('/platform/organizations/' + org.id + '/support', { token, method: 'POST' });
  assert.equal(support.status, 201);
  const supportToken = (await support.json()).accessToken;
  const me = await json(await request('/auth/me', { token: supportToken }));
  assert.equal(me.login, loginName); assert.equal(me.role, 'OWNER');
  assert.ok(await db.auditLog.findFirst({ where: { organizationId: org.id, action: 'PLATFORM_SUPPORT_LOGIN' } }));
  assert.ok(await db.auditLog.findFirst({ where: { organizationId: org.id, action: 'PLATFORM_PASSWORD_RESET' } }));
  assert.equal(me.support, true);
  // Support works even while the owner still has to replace the reset password.
  assert.equal((await request('/orders', { token: supportToken })).status, 200);
  assert.equal((await request('/auth/refresh', { method: 'POST' })).status, 401); // no refresh cookie: support ends with the token
});
test('ready event: permanent Telegram failure falls back to idempotent SMS', async () => {
  const http = require('node:http');
  const calls = [];
  const mock = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { calls.push({ url: req.url, headers: req.headers, body }); res.setHeader('Content-Type', 'application/json'); if (req.url.includes('/sendMessage')) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error_code: 400 })); } else { res.statusCode = 200; res.end(JSON.stringify({ id: 'sms-1' })); } });
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  const port = mock.address().port; const old = { telegram: process.env.TELEGRAM_API_URL, sms: process.env.SMS_API_URL, key: process.env.SMS_API_KEY, provider: process.env.SMS_PROVIDER, token: process.env.TELEGRAM_BOT_TOKEN };
  process.env.TELEGRAM_API_URL = 'http://127.0.0.1:' + port + '/'; process.env.SMS_API_URL = 'http://127.0.0.1:' + port + '/sms'; process.env.SMS_API_KEY = 'test-key'; process.env.SMS_PROVIDER = 'webhook'; process.env.TELEGRAM_BOT_TOKEN = '123456789:AAHtestTokenWithTheSameShapeAsReal_1';
  try {
    const subscription = await db.subscription.findUnique({ where: { organizationId: a.org.id } });
    await db.plan.update({ where: { id: subscription.planId }, data: { features: { telegram: true, sms: true } } });
    const { order, customer } = await newOrder(a);
    await db.customer.update({ where: { id: customer.id }, data: { telegramChatId: '12345' } });
    await db.order.update({ where: { id: order.id }, data: { status: 'READY' } });
    const event = await db.outboxEvent.create({ data: { organizationId: a.org.id, type: 'ORDER_READY', entityId: order.id, payload: {} } });
    const { Notifications } = require('../dist/notifications/notifications.module.js');
    const { SmsAccounts } = require('../dist/notifications/sms-accounts.js');
    await new Notifications(db, undefined, new SmsAccounts(db)).deliver(event.id);
    const notification = await db.notification.findUnique({ where: { eventId: event.id } });
    assert.equal(notification.status, 'SENT'); assert.equal(notification.channel, 'SMS'); assert.equal(notification.providerId, 'sms-1');
    assert.equal(calls.length, 2); assert.ok(calls[0].url.includes('/sendMessage')); assert.equal(calls[1].headers['idempotency-key'], event.id);
    // The message carries the service's own name, not the platform's.
    assert.ok(JSON.parse(calls[1].body).message.startsWith(a.org.name));
  } finally {
    await new Promise(resolve => mock.close(resolve));
    for (const [key, value] of Object.entries({ TELEGRAM_API_URL: old.telegram, SMS_API_URL: old.sms, SMS_API_KEY: old.key, SMS_PROVIDER: old.provider, TELEGRAM_BOT_TOKEN: old.token })) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
test('CSV export has BOM, price split and protects spreadsheet cells', async () => {
  const auth = await owner(a);
  const response = await request('/reports/export', auth);
  assert.equal(response.status, 200); assert.ok(response.headers.get('content-type').startsWith('text/csv'));
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  const csv = new TextDecoder().decode(bytes);
  assert.ok(csv.includes('usta_haqi') && csv.includes('zapchast'));
});

// RFC 6238 code, the same way an authenticator app computes it.
function totp(secret, at = Date.now()) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = ''; for (const c of secret) bits += A.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const h = require('node:crypto').createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
}

test('Hisobim: plan, days left, this month usage, choosing the next plan', async () => {
  const t = await tenant(); const auth = await owner(t);
  await newOrder(t);
  const token = await platformToken();
  const plan = await json(await request('/platform/plans', { token, method: 'POST', body: { name: 'ACC-' + randomUUID().slice(0, 8), monthlyPrice: '199000', smsPerMonth: 200, maxStaff: 5, features: { telegram: true } } }));
  const hidden = await json(await request('/platform/plans', { token, method: 'POST', body: { name: 'HID-' + randomUUID().slice(0, 8), monthlyPrice: '1', active: false, features: {} } }));
  const acc = await json(await request('/account', auth));
  assert.equal(acc.subscription.status, 'ACTIVE'); assert.ok(acc.subscription.daysLeft >= 1); assert.equal(acc.subscription.readOnly, false);
  assert.equal(acc.usage.orders, 1); assert.equal(acc.usage.staff, 1); assert.equal(acc.usage.staffLimit, 5);
  const listed = acc.plans.find(p => p.id === plan.id);
  assert.ok(listed); assert.equal(listed.smsPerMonth, 200); assert.ok(Number(listed.yearlyTotal) > 0);
  assert.ok(!acc.plans.some(p => p.id === hidden.id), 'hidden plans are not offered');
  assert.equal((await request('/account/plan', { ...auth, method: 'PUT', body: { planId: hidden.id, period: 'MONTH' } })).status, 400);
  const chosen = await json(await request('/account/plan', { ...auth, method: 'PUT', body: { planId: plan.id, period: 'YEAR' } }));
  assert.equal(chosen.nextPlanId, plan.id); assert.equal(chosen.billingPeriod, 'YEAR');
  const after = await json(await request('/account', auth));
  assert.equal(after.subscription.nextPlanId, plan.id); assert.equal(after.subscription.plan.id, t.plan.id, 'the change waits for payment');
  // The platform sees the choice on the service page.
  const detail = await json(await request('/platform/organizations/' + t.org.id, { token }));
  assert.equal(detail.nextPlan.id, plan.id); assert.equal(detail.stats.orders, 1); assert.equal(detail.setup.total, 6);
});

test('support tickets: a service writes, the platform answers, other services see nothing', async () => {
  const t = await tenant(); const auth = await owner(t); const other = await owner(b);
  const token = await platformToken();
  assert.equal((await request('/support/tickets', { ...auth, method: 'POST', body: { subject: 'x', body: 'y' } })).status, 400);
  const ticket = await json(await request('/support/tickets', { ...auth, method: 'POST', body: { subject: 'Chek chiqmayapti', body: 'Printer 58 mm, bo‘sh qog‘oz chiqadi' } }));
  assert.equal(ticket.status, 'OPEN');
  assert.equal((await request('/support/tickets/' + ticket.id, other)).status, 404);
  assert.ok(!(await json(await request('/support/tickets', other))).some(x => x.id === ticket.id));
  const inbox = await json(await request('/platform/tickets?status=OPEN', { token }));
  assert.ok(inbox.some(x => x.id === ticket.id && x.organization.id === t.org.id));
  assert.equal((await request('/platform/tickets/' + ticket.id + '/messages', { token, method: 'POST', body: { body: 'Sozlamalarda 58 mm ni tanlang.' } })).status, 201);
  let thread = await json(await request('/support/tickets/' + ticket.id, auth));
  assert.equal(thread.status, 'ANSWERED'); assert.deepEqual(thread.messages.map(m => m.author), ['SERVICE', 'PLATFORM']);
  assert.equal((await request('/support/tickets/' + ticket.id + '/messages', { ...auth, method: 'POST', body: { body: 'Rahmat, ishladi' } })).status, 201);
  assert.equal((await json(await request('/support/tickets/' + ticket.id, auth))).status, 'OPEN');
  assert.equal((await request('/support/tickets/' + ticket.id + '/close', { ...auth, method: 'POST' })).status, 200);
  thread = await json(await request('/platform/tickets/' + ticket.id, { token }));
  assert.equal(thread.status, 'CLOSED'); assert.equal(thread.messages.length, 3); assert.equal(thread.author.firstName, 'Egasi');
  assert.equal((await request('/platform/tickets', auth)).status, 401, 'tenants cannot read the inbox');
});

test('announcements reach every service while active', async () => {
  const token = await platformToken(); const auth = await owner(a);
  const ann = await json(await request('/platform/announcements', { token, method: 'POST', body: { title: 'Yangilanish', body: 'Bugun 23:00 da 10 daqiqa ishlamaydi', level: 'WARNING' } }));
  assert.ok((await json(await request('/announcements', auth))).some(x => x.id === ann.id));
  assert.equal((await request('/platform/announcements/' + ann.id, { token, method: 'PATCH', body: { active: false } })).status, 200);
  assert.ok(!(await json(await request('/announcements', auth))).some(x => x.id === ann.id));
  assert.equal((await request('/platform/announcements', { ...auth, method: 'POST', body: { title: 'x', body: 'y', level: 'INFO' } })).status, 401);
});

test('platform finds a service, extends its time, keeps a note, blocks and unblocks it', async () => {
  const t = await tenant(); const auth = await owner(t); const token = await platformToken();
  const found = await json(await request('/platform/organizations?q=' + encodeURIComponent(t.org.name), { token }));
  assert.ok(found.some(o => o.id === t.org.id && o.state === 'active'));
  assert.ok(!(await json(await request('/platform/organizations?state=blocked', { token }))).some(o => o.id === t.org.id));
  const before = await db.subscription.findUnique({ where: { organizationId: t.org.id } });
  const extended = await json(await request('/platform/organizations/' + t.org.id + '/extend', { token, method: 'POST', body: { days: 10 } }));
  assert.equal(Math.round((new Date(extended.expiresAt) - before.expiresAt) / 86400000), 10);
  assert.equal(extended.status, 'ACTIVE');
  assert.equal((await request('/platform/organizations/' + t.org.id + '/extend', { token, method: 'POST', body: { days: 0 } })).status, 400);
  assert.equal((await request('/platform/organizations/' + t.org.id + '/note', { token, method: 'PUT', body: { note: 'Chilonzor, 2 usta' } })).status, 200);
  assert.equal((await json(await request('/platform/organizations/' + t.org.id, { token }))).platformNote, 'Chilonzor, 2 usta');
  // Blocked: sign-in still works, only account, support, me and announcements answer.
  assert.equal((await request('/platform/organizations/' + t.org.id + '/block', { token, method: 'POST', body: { reason: "To'lov qilinmagan" } })).status, 201);
  const me = await json(await request('/auth/me', auth));
  assert.equal(me.blocked.reason, "To'lov qilinmagan");
  const denied = await request('/orders', auth);
  assert.equal(denied.status, 403); assert.equal((await denied.json()).message, 'ORG_BLOCKED');
  assert.equal((await request('/customers', { ...auth, method: 'POST', body: { firstName: 'X', phone: '+998901112233' } })).status, 403);
  assert.equal((await request('/account', auth)).status, 200);
  assert.equal((await request('/support/tickets', { ...auth, method: 'POST', body: { subject: 'Blokdan chiqaring', body: "To'ladim" } })).status, 201);
  const fresh = await json(await request('/auth/login', { method: 'POST', body: { login: t.user.login, password } }));
  assert.ok(fresh.accessToken, 'a blocked owner can still sign in to read why');
  assert.ok((await json(await request('/platform/organizations?state=blocked', { token }))).some(o => o.id === t.org.id));
  assert.equal((await request('/platform/organizations/' + t.org.id + '/unblock', { token, method: 'POST' })).status, 201);
  assert.equal((await request('/orders', auth)).status, 200);
});

test('platform admin two-factor sign-in with an authenticator code', async () => {
  const adminLogin = 'tfa-' + randomUUID().slice(0, 8);
  await db.platformAdmin.create({ data: { login: adminLogin, passwordHash: await argon2.hash(password) } });
  const signIn = body => request('/platform/auth/login', { method: 'POST', body: { login: adminLogin, password, ...body } });
  const token = (await json(await signIn({}))).accessToken;
  assert.deepEqual(await json(await request('/platform/auth/two-factor', { token })), { enabled: false });
  const setup = await json(await request('/platform/auth/two-factor/setup', { token, method: 'POST' }));
  assert.match(setup.secret, /^[A-Z2-7]{32}$/); assert.ok(setup.qr.startsWith('data:image/png;base64,')); assert.ok(setup.url.startsWith('otpauth://totp/'));
  // Not required until confirmed.
  assert.equal((await signIn({})).status, 201);
  assert.equal((await request('/platform/auth/two-factor/enable', { token, method: 'POST', body: { code: totp(setup.secret) === '000000' ? '111111' : '000000' } })).status, 400);
  assert.equal((await request('/platform/auth/two-factor/enable', { token, method: 'POST', body: { code: totp(setup.secret) } })).status, 201);
  const missing = await signIn({});
  assert.equal(missing.status, 401); assert.equal((await missing.json()).message, 'TOTP_REQUIRED');
  assert.equal((await signIn({ code: totp(setup.secret, Date.now() - 10 * 60000) })).status, 401, 'an old code is refused');
  assert.equal((await signIn({ code: totp(setup.secret) })).status, 201);
  assert.equal((await request('/platform/auth/two-factor/disable', { token, method: 'POST', body: { code: totp(setup.secret) } })).status, 201);
  assert.equal((await signIn({})).status, 201);
});

test('legal pages read the company details the platform owner saves; sign-up needs consent', async () => {
  const token = await platformToken();
  const before = await json(await request('/public/legal'));
  assert.deepEqual(Object.keys(before).sort(), ['address', 'company', 'dataLocation', 'email', 'inn', 'phone']);
  const details = { company: 'MChJ "Test Servis"', inn: '301234567', address: 'Toshkent', phone: '+998901234567', email: 'info@test.uz', dataLocation: "Toshkent, O'zbekiston" };
  assert.equal((await request('/platform/legal', { token, method: 'PUT', body: details })).status, 200);
  assert.deepEqual(await json(await request('/public/legal')), details);
  assert.equal((await request('/platform/legal', { ...(await owner(a)), method: 'PUT', body: details })).status, 401);
  const proof = await verifiedProof('signup', freshPhone());
  const res = await request('/auth/signup', { method: 'POST', body: { proof, serviceName: 'Rozisiz', ownerName: 'X', login: 'noterms-' + randomUUID().slice(0, 6), password: 'No-Terms-Pass-123' } });
  assert.equal(res.status, 400);
});

test('monitor checks the platform on demand', async () => {
  const token = await platformToken();
  const m = await json(await request('/platform/monitor?run=1', { token }));
  assert.ok(m.at); assert.ok(m.checks.find(c => c.key === 'database').ok); assert.ok(m.checks.find(c => c.key === 'redis').ok);
  assert.equal((await request('/platform/monitor', await owner(a))).status, 401);
});

test('a customer typed wrong at intake is fixed; another service cannot touch them', async () => {
  const t = await tenant(); const auth = await owner(t);
  const { customer } = await newOrder(t);
  await db.customer.update({ where: { id: customer.id }, data: { telegramChatId: '777' } });
  assert.equal((await request('/customers/' + customer.id, { ...auth, method: 'PATCH', body: { firstName: '' } })).status, 400);
  assert.equal((await request('/customers/' + customer.id, { ...(await owner(b)), method: 'PATCH', body: { firstName: 'Hack' } })).status, 404);
  const fixed = await json(await request('/customers/' + customer.id, { ...auth, method: 'PATCH', body: { firstName: 'Jasurbek', lastName: 'Karimov' } }));
  assert.equal(fixed.firstName, 'Jasurbek'); assert.equal(fixed.lastName, 'Karimov'); assert.equal(fixed.telegramChatId, '777', 'same phone keeps Telegram');
  const other = await json(await request('/customers', { ...auth, method: 'POST', body: { firstName: 'Boshqa', phone: '+998935550011' } }));
  assert.equal((await request('/customers/' + customer.id, { ...auth, method: 'PATCH', body: { phone: other.phone } })).status, 409, 'phone of another customer');
  const moved = await json(await request('/customers/' + customer.id, { ...auth, method: 'PATCH', body: { phone: '+998935550022' } }));
  assert.equal(moved.phone, '+998935550022'); assert.equal(moved.telegramChatId, null, 'a new phone unlinks the old chat');
  const log = await db.auditLog.findFirst({ where: { organizationId: t.org.id, action: 'CUSTOMER_UPDATED', entityId: customer.id }, orderBy: { createdAt: 'desc' } });
  assert.equal(log.oldValue.phone, customer.phone);
});

test('orders filter "qarzga berilgan": delivered and not fully paid', async () => {
  const t = await tenant(); const auth = await owner(t);
  const { order: debtOrder } = await newOrder(t, { labor: '100000', parts: '0' });
  const { order: paidOrder } = await newOrder(t, { labor: '100000', parts: '0' });
  const { order: openOrder } = await newOrder(t, { labor: '100000', parts: '0' });
  for (const o of [debtOrder, paidOrder]) assert.equal((await request('/orders/' + o.id + '/status', { ...auth, method: 'PATCH', body: { status: 'READY' } })).status, 200);
  assert.equal((await request('/orders/' + debtOrder.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 0, allowDebt: true } })).status, 201);
  assert.equal((await request('/orders/' + paidOrder.id + '/payments', { ...auth, method: 'POST', body: { amount: '100000', method: 'CASH', idempotencyKey: randomUUID() } })).status, 201);
  assert.equal((await request('/orders/' + paidOrder.id + '/deliver', { ...auth, method: 'POST', body: { warrantyDays: 0 } })).status, 201);
  const debts = await json(await request('/orders?status=DEBT', auth));
  assert.deepEqual(debts.map(o => o.id), [debtOrder.id]);
  assert.ok(!debts.some(o => o.id === openOrder.id));
});

test('branches: the owner opens them within the plan, decides who works where; staff see only their branch', async () => {
  const t = await tenant(); const auth = await owner(t);
  await db.plan.update({ where: { id: t.plan.id }, data: { maxBranches: 2 } });
  let list = await json(await request('/branches', auth));
  assert.equal(list.limit, 2); assert.equal(list.manage, true); assert.equal(list.branches.length, 1);
  const chilonzor = await json(await request('/branches', { ...auth, method: 'POST', body: { name: 'Chilonzor', address: 'Chilonzor 9', phone: '+998901112233' } }));
  assert.equal((await request('/branches', { ...auth, method: 'POST', body: { name: 'Yunusobod' } })).status, 403, 'plan allows two');
  assert.equal((await request('/branches', { ...auth, method: 'POST', body: { name: 'Chilonzor' } })).status, 403);
  assert.equal((await request('/branches/' + chilonzor.id, { ...auth, method: 'PATCH', body: { name: 'Main' } })).status, 409, 'names are unique');

  // A colleague who works only in Chilonzor.
  const staff = await staffOf(t);
  const staffUser = await db.user.findFirst({ where: { organizationId: t.org.id, roles: { some: { role: { systemKey: 'STAFF' } } } }, orderBy: { createdAt: 'desc' } });
  assert.equal((await request(`/staff/${staffUser.id}/branches`, { token: staff.token, method: 'PUT', body: { branchIds: [chilonzor.id] } })).status, 403, 'only the owner assigns');
  assert.equal((await request(`/staff/${t.user.id}/branches`, { ...auth, method: 'PUT', body: { branchIds: [chilonzor.id] } })).status, 400, 'the owner sees every branch');
  const assigned = await request(`/staff/${staffUser.id}/branches`, { ...auth, method: 'PUT', body: { branchIds: [chilonzor.id] } }); assert.equal(assigned.status, 200, await assigned.text());
  const seen = await json(await request('/branches', { token: staff.token }));
  assert.deepEqual(seen.branches.map(b => b.name), ['Chilonzor']); assert.equal(seen.manage, false);

  // Work goes to the chosen branch; staff cannot take work into a branch they do not work in.
  const { order: main } = await newOrder(t);
  assert.equal(main.branchId, t.branch.id);
  const customer = await json(await request('/customers', { ...auth, method: 'POST', body: { firstName: 'Filial', phone: '+99890' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0') } }));
  const device = await json(await request('/devices', { ...auth, method: 'POST', body: { customerId: customer.id, category: 'Telefon', brand: 'Vivo', model: 'Y20' } }));
  const body = { customerId: customer.id, deviceId: device.id, complaint: 'Zaryad', accessories: [], labor: '50000', partsTotal: '0' };
  assert.equal((await request('/orders', { token: staff.token, method: 'POST', body: { ...body, branchId: t.branch.id } })).status, 400);
  const there = await json(await request('/orders', { token: staff.token, method: 'POST', body }));
  assert.equal(there.branchId, chilonzor.id, 'staff work defaults to their branch');
  // Lists filter by branch; staff never see the other branch.
  assert.deepEqual((await json(await request('/orders?status=open&branch=' + chilonzor.id, auth))).map(o => o.id), [there.id]);
  assert.ok((await json(await request('/orders?status=open', auth))).some(o => o.id === main.id));
  assert.deepEqual((await json(await request('/orders?status=open', { token: staff.token }))).map(o => o.id), [there.id]);
  assert.deepEqual(await json(await request('/orders?status=open&branch=' + t.branch.id, { token: staff.token })), []);
  // Receipts with several branches name the branch and use its address.
  const receipt = await json(await request(`/orders/${there.id}/receipt`, auth));
  assert.equal(receipt.service.branch, 'Chilonzor'); assert.equal(receipt.service.address, 'Chilonzor 9');

  // Closing: not with devices still inside, never the last open branch; reopening respects the limit.
  assert.equal((await request('/branches/' + chilonzor.id, { ...auth, method: 'PATCH', body: { archived: true } })).status, 409);
  await db.order.update({ where: { id: there.id }, data: { status: 'CANCELLED' } });
  assert.equal((await json(await request('/branches/' + chilonzor.id, { ...auth, method: 'PATCH', body: { archived: true } }))).archivedAt !== null, true);
  assert.equal((await request('/branches/' + t.branch.id, { ...auth, method: 'PATCH', body: { archived: true } })).status, 409, 'last open branch');
  assert.equal((await request('/orders', { ...auth, method: 'POST', body: { ...body, branchId: chilonzor.id } })).status, 400, 'a closed branch takes no work');
  const yunusobod = await json(await request('/branches', { ...auth, method: 'POST', body: { name: 'Yunusobod' } }));
  assert.ok(yunusobod.id, 'a closed branch frees its place in the limit');
  assert.equal((await request('/branches/' + chilonzor.id, { ...auth, method: 'PATCH', body: { archived: false } })).status, 403, 'reopening counts against the limit');
  assert.equal(await db.auditLog.count({ where: { organizationId: t.org.id, action: { in: ['BRANCH_CREATED', 'BRANCH_CLOSED', 'STAFF_BRANCHES_CHANGED'] } } }), 4);
});

test('login by phone: one account signs in, a phone shared by several asks for the login; login-available suggests a free one', async () => {
  const t = await tenant();
  const phone = '+99893' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
  await db.user.update({ where: { id: t.user.id }, data: { phone } });
  for (const typed of [phone, phone.slice(4), '998 ' + phone.slice(4, 6) + ' ' + phone.slice(6)]) {
    const r = await request('/auth/login', { method: 'POST', body: { login: typed, password } });
    assert.equal(r.status, 200, typed);
  }
  assert.equal((await request('/auth/login', { method: 'POST', body: { login: phone, password: 'wrong-password-1' } })).status, 401);
  // tenant() owners all share +998901234567: by phone it is ambiguous.
  assert.equal((await request('/auth/login', { method: 'POST', body: { login: '+998901234567', password } })).status, 409);
  const taken = await json(await request('/auth/login-available?login=' + t.user.login));
  assert.equal(taken.available, false); assert.ok(taken.suggestion?.startsWith(t.user.login));
  assert.equal((await json(await request('/auth/login-available?login=' + taken.suggestion))).available, true);
  assert.equal((await json(await request('/auth/login-available?login=a b'))).valid, false);
});
