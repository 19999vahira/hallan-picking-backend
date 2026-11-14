// Pure rota and kiosk rules. No Oracle. server.js applies these to the
// stored document so a browser cannot grant itself a department or a PIN.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

function departmentsFor(state, role, employeeId) {
  if (role === 'hr') return null;
  const grants = (state && state.accessGrants) || {};
  const list = role === 'manager' ? grants.managers : grants.editors;
  const id = String(employeeId == null ? '' : employeeId);
  const grant = (list || []).find(g => String(g.loginId) === id);
  if (!grant || !Array.isArray(grant.departments)) return [];
  return grant.departments.map(d => String(d));
}

function employeeIdsInScope(state, role, employeeId) {
  const depts = departmentsFor(state, role, employeeId);
  if (depts === null) return null;
  const allowed = new Set(depts);
  const ids = new Set();
  for (const emp of (state && state.employees) || []) {
    if (allowed.has(emp.department || '')) ids.add(emp.id);
  }
  return ids;
}

function withoutPin(emp) {
  const copy = { ...emp };
  delete copy.pin;
  return copy;
}

// HR receives the whole document except every PIN. Everyone else receives
// only the departments on their access grant, and not the grants themselves.
// Extra keys (e.g. _shiftDateFixApplied) stay on the document — dropping
// them made a one-time date correction run again on every login.
function scopeRotaForRead(state, role, employeeId) {
  const src = state && typeof state === 'object' ? state : {};
  const ids = employeeIdsInScope(src, role, employeeId);
  const employees = (src.employees || []).filter(e => ids === null || ids.has(e.id)).map(withoutPin);
  const visible = new Set(employees.map(e => e.id));
  const shifts = {};
  const srcShifts = src.shifts || {};
  for (const id of Object.keys(srcShifts)) {
    if (ids === null || visible.has(id)) shifts[id] = srcShifts[id];
  }
  const timeOff = (src.timeOff || []).filter(t => ids === null || visible.has(t.employeeId));
  const out = {
    ...src,
    shiftTypes: src.shiftTypes || [],
    employees,
    shifts,
    timeOff
  };
  if (ids === null) out.accessGrants = src.accessGrants || { editors: [], managers: [] };
  else delete out.accessGrants;
  return out;
}

function nextPin(previous, typed) {
  const value = String(typed == null ? '' : typed).trim();
  // A blank field, or a hash the page should never have been sent, keeps
  // the PIN already stored. A new PIN is hashed before it is written.
  if (!value || value.startsWith('$2')) return previous || null;
  return bcrypt.hashSync(value, 10);
}

function applyHrDocument(stored, incoming) {
  const base = stored && typeof stored === 'object' ? stored : {};
  const src = incoming && typeof incoming === 'object' ? incoming : {};
  const previous = new Map(((base.employees) || []).map(e => [e.id, e]));
  const employees = (src.employees || []).map(e => {
    const prev = previous.get(e.id);
    const next = { ...e };
    const pin = nextPin(prev && prev.pin, e.pin);
    if (pin) next.pin = pin;
    else delete next.pin;
    return next;
  });
  return {
    ...base,
    ...src,
    employees,
    shiftTypes: src.shiftTypes || base.shiftTypes || [],
    shifts: src.shifts != null ? src.shifts : (base.shifts || {}),
    timeOff: Array.isArray(src.timeOff) ? src.timeOff : (base.timeOff || []),
    accessGrants: src.accessGrants || base.accessGrants || { editors: [], managers: [] }
  };
}

// Non-HR may change shifts and time off for in-scope employees only.
// Employees, grants, PINs, shift types, and every other department stay
// as stored, including when the browser never received them.
function mergeRotaWrite(stored, incoming, role, employeeId) {
  const base = stored && typeof stored === 'object' ? stored : {};
  if (role === 'hr') return { ok: true, data: applyHrDocument(base, incoming || {}) };
  const ids = employeeIdsInScope(base, role, employeeId);
  if (!ids || ids.size === 0) return { ok: false, error: 'Not permitted for this rota' };
  const shifts = { ...(base.shifts || {}) };
  const incomingShifts = (incoming && incoming.shifts) || {};
  for (const id of ids) {
    if (incomingShifts[id]) shifts[id] = incomingShifts[id];
    else delete shifts[id];
  }
  const keptOff = (base.timeOff || []).filter(t => !ids.has(t.employeeId));
  const newOff = ((incoming && incoming.timeOff) || []).filter(t => ids.has(t.employeeId));
  const data = {
    ...base,
    shifts,
    timeOff: keptOff.concat(newOff)
  };
  if (incoming && incoming._shiftDateFixApplied) data._shiftDateFixApplied = true;
  return { ok: true, data };
}

function filterTimesheetDays(days, allowedIds) {
  if (allowedIds === null) return days || {};
  const out = {};
  for (const id of Object.keys(days || {})) {
    if (allowedIds.has(id)) out[id] = days[id];
  }
  return out;
}

function pinMatches(stored, typed) {
  const a = String(stored || '');
  const b = String(typed || '').trim();
  if (!a || !b) return { ok: false, upgrade: false };
  if (a.startsWith('$2')) {
    try {
      return { ok: bcrypt.compareSync(b, a), upgrade: false };
    } catch (e) {
      return { ok: false, upgrade: false };
    }
  }
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return { ok: false, upgrade: false };
  return { ok: crypto.timingSafeEqual(ab, bb), upgrade: true };
}

function findEmployeeByLogin(state, loginId) {
  const wanted = String(loginId || '').trim();
  if (!wanted) return null;
  return ((state && state.employees) || []).find(e => String(e.loginId || '').trim() === wanted) || null;
}

function londonDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

// The punch token is the only proof of who just passed the PIN check.
function assertPunchClaim(claim, body, today) {
  if (!claim || claim.type !== 'punch') return { ok: false, error: 'Not a clock punch' };
  if (!claim.employeeId || !claim.date) return { ok: false, error: 'Not a clock punch' };
  if (claim.date !== today) return { ok: false, error: 'That punch is for a different day' };
  if (body && body.employeeId && String(body.employeeId) !== String(claim.employeeId)) {
    return { ok: false, error: 'That punch is for a different person' };
  }
  if (body && body.date && String(body.date) !== String(claim.date)) {
    return { ok: false, error: 'That punch is for a different day' };
  }
  return { ok: true, employeeId: String(claim.employeeId), date: claim.date };
}

module.exports = {
  departmentsFor,
  employeeIdsInScope,
  scopeRotaForRead,
  mergeRotaWrite,
  filterTimesheetDays,
  pinMatches,
  findEmployeeByLogin,
  londonDate,
  assertPunchClaim
};
