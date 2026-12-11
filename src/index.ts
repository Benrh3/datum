// App bootstrap: migrate, configure EJS + static, mount domain routers.
import 'dotenv/config';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { db, migrate } from './db.js';
import { reports } from './routes/reports.js';
import { ap } from './routes/ap.js';
import { aiReadingOn, sampleImportUrl } from './limits.js';
import { receivables } from './routes/receivables.js';

migrate();

const here = dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('view engine', 'ejs');
app.set('views', join(here, '../views'));
app.use(express.json());
app.use(express.static(join(here, '../public')));

app.use((req, res, next) => {
  if (req.path === '/ap-review') {
    (res.locals as any).aiPaused = !aiReadingOn();
    (res.locals as any).sampleUrl = aiReadingOn() ? null : sampleImportUrl();
  }
  (res.locals as any).allBuildings = db.prepare('SELECT id, name, address, city, rentable_area_sqft FROM buildings ORDER BY name').all();
  next();
});

app.get('/', (req, res) => {
  const buildingId = req.query.building ? Number(req.query.building) : null;
  if (!buildingId) return res.render('index', { dashboard: null });

  const building = db.prepare(
    'SELECT b.*, e.name AS entity_name FROM buildings b JOIN entities e ON e.id = b.entity_id WHERE b.id = ?'
  ).get(buildingId) as any;
  if (!building) return res.render('index', { dashboard: null });

  const today = new Date().toISOString().split('T')[0];
  const year = 2026; const period = 6;

  // Occupancy
  const suites = db.prepare('SELECT status, COUNT(*) AS cnt, SUM(rentable_area_sqft) AS area FROM suites WHERE building_id = ? GROUP BY status').all(buildingId) as any[];
  const totalSuites = suites.reduce((s: number, r: any) => s + r.cnt, 0);
  const occupiedSuites = suites.filter((r: any) => r.status === 'occupied').reduce((s: number, r: any) => s + r.cnt, 0);
  const occupiedArea = suites.filter((r: any) => r.status === 'occupied').reduce((s: number, r: any) => s + (r.area || 0), 0);
  const occupancyPct = totalSuites > 0 ? (occupiedSuites / totalSuites * 100) : 0;

  // Budget variance
  const bva = db.prepare(
    'SELECT COALESCE(SUM(budget_cents),0) AS b, COALESCE(SUM(actual_cents),0) AS a FROM v_budget_vs_actual WHERE building_id = ? AND fiscal_year = ? AND period = ?'
  ).get(buildingId, year, period) as any;
  const variance = bva.a - bva.b;

  // AR arrears
  const arrearsRows = db.prepare(`
    SELECT rc.lease_id, rc.amount_cents, COALESCE((SELECT SUM(pa.amount_cents) FROM payment_applications pa WHERE pa.rent_charge_id = rc.id),0) AS paid
    FROM rent_charges rc WHERE rc.building_id = ? AND rc.status IN ('open','partial')
  `).all(buildingId) as any[];
  const totalArrears = arrearsRows.reduce((s: number, r: any) => s + (r.amount_cents - r.paid), 0);
  const tenantsInArrears = new Set(arrearsRows.map((r: any) => r.lease_id)).size;

  // Open maintenance
  const maint = db.prepare(`
    SELECT priority, COUNT(*) AS cnt FROM maintenance_requests
    WHERE building_id = ? AND status NOT IN ('completed','closed') GROUP BY priority
  `).all(buildingId) as any[];
  const openMaint = maint.reduce((s: number, r: any) => s + r.cnt, 0);
  const urgentMaint = maint.filter((r: any) => r.priority === 'emergency' || r.priority === 'urgent').reduce((s: number, r: any) => s + r.cnt, 0);

  // Expiring insurance (tenant COIs within 60 days)
  const sixtyDays = new Date(Date.now() + 60 * 86400000).toISOString().split('T')[0];
  const expiringCois = db.prepare(`
    SELECT td.tenant_id, td.expiry_date, t.name AS tenant_name
    FROM tenant_documents td
    JOIN tenants t ON t.id = td.tenant_id
    JOIN leases l ON l.tenant_id = td.tenant_id
    JOIN suites s ON s.id = l.suite_id
    WHERE s.building_id = ? AND td.doc_type = 'insurance_coi'
      AND td.expiry_date <= ? AND td.status IN ('approved','expired')
    GROUP BY td.tenant_id
  `).all(buildingId, sixtyDays) as any[];

  // Needs-attention items
  const attention: any[] = [];

  // Over-budget accounts
  const overBudget = db.prepare(`
    SELECT account_code, account_name, budget_cents, actual_cents
    FROM v_budget_vs_actual WHERE building_id = ? AND fiscal_year = ? AND period = ?
      AND actual_cents > budget_cents ORDER BY (actual_cents - budget_cents) DESC LIMIT 5
  `).all(buildingId, year, period) as any[];
  for (const ob of overBudget) {
    attention.push({ type: 'budget', label: ob.account_name + ' over budget',
      detail: '+$' + ((ob.actual_cents - ob.budget_cents) / 100).toLocaleString('en-US', { maximumFractionDigits: 0 }),
      link: '/budget-vs-actual?building=' + buildingId });
  }

  // Arrears
  const arrearsTenants = db.prepare(`
    SELECT t.name, SUM(rc.amount_cents - COALESCE((SELECT SUM(pa.amount_cents) FROM payment_applications pa WHERE pa.rent_charge_id = rc.id),0)) AS owed
    FROM rent_charges rc JOIN leases l ON l.id = rc.lease_id JOIN tenants t ON t.id = l.tenant_id
    WHERE rc.building_id = ? AND rc.status IN ('open','partial')
    GROUP BY t.id ORDER BY owed DESC LIMIT 5
  `).all(buildingId) as any[];
  for (const at of arrearsTenants) {
    attention.push({ type: 'arrears', label: at.name + ' — rent outstanding',
      detail: '$' + (at.owed / 100).toLocaleString('en-US', { maximumFractionDigits: 0 }),
      link: '/receivables?building=' + buildingId + '&tab=arrears' });
  }

  // Expiring COIs
  for (const ec of expiringCois) {
    attention.push({ type: 'insurance', label: ec.tenant_name + ' — COI expires ' + ec.expiry_date.slice(5),
      detail: '', link: '/tenant/' + ec.tenant_id });
  }

  // Emergency/urgent maintenance
  const urgentReqs = db.prepare(`
    SELECT mr.description, t.name AS tenant_name FROM maintenance_requests mr
    JOIN tenants t ON t.id = mr.tenant_id
    WHERE mr.building_id = ? AND mr.priority IN ('emergency','urgent') AND mr.status NOT IN ('completed','closed')
    LIMIT 5
  `).all(buildingId) as any[];
  for (const ur of urgentReqs) {
    attention.push({ type: 'maintenance', label: ur.tenant_name + ' — ' + ur.description.slice(0, 50),
      detail: '', link: '/maintenance?building=' + buildingId });
  }

  res.render('index', {
    dashboard: { building, buildingId, occupancyPct, occupiedSuites, totalSuites, occupiedArea,
      budget: bva.b, actual: bva.a, variance, totalArrears, tenantsInArrears,
      openMaint, urgentMaint, expiringCois: expiringCois.length, attention }
  });
});
app.get('/api/health', (_req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

app.get('/budget-vs-actual', (req, res) => {
  const buildingId = Number(req.query.building ?? 1);
  const year = Number(req.query.year ?? 2026);
  const period = Number(req.query.period ?? 6);

  const building = db.prepare(
    'SELECT b.name, e.name AS entity_name FROM buildings b JOIN entities e ON e.id = b.entity_id WHERE b.id = ?'
  ).get(buildingId) as { name: string; entity_name: string } | undefined;
  if (!building) return res.status(404).send('Building not found');

  const detail = db.prepare(
    `SELECT v.*, g.parent_id, g.sort_order
     FROM v_budget_vs_actual v
     JOIN gl_accounts g ON g.id = v.gl_account_id
     WHERE v.building_id = ? AND v.fiscal_year = ? AND v.period = ?
     ORDER BY g.sort_order`
  ).all(buildingId, year, period) as any[];

  const grouped = db.prepare(
    `SELECT * FROM v_budget_vs_actual_grouped
     WHERE building_id = ? AND fiscal_year = ? AND period = ?
     ORDER BY group_code`
  ).all(buildingId, year, period) as any[];

  const accruals = db.prepare(
    `SELECT gl_account_id, amount_cents, note FROM accruals
     WHERE building_id = ? AND fiscal_year = ? AND accrual_period = ? AND status = 'open'`
  ).all(buildingId, year, period) as any[];

  let totalBudget = 0, totalActual = 0, totalAccruals = 0;
  for (const r of detail) { totalBudget += r.budget_cents; totalActual += r.actual_cents; }
  for (const a of accruals) { totalAccruals += a.amount_cents; }

  res.render('budget-vs-actual', {
    building, buildingId, year, period, detail, grouped, accruals,
    totalBudget, totalActual,
    totalVariance: totalActual - totalBudget,
    totalAccruals,
  });
});

app.get('/rent-roll', (req, res) => {
  const buildingId = Number(req.query.building ?? 1);

  const building = db.prepare(
    'SELECT b.name, b.rentable_area_sqft, e.name AS entity_name FROM buildings b JOIN entities e ON e.id = b.entity_id WHERE b.id = ?'
  ).get(buildingId) as { name: string; rentable_area_sqft: number; entity_name: string } | undefined;
  if (!building) return res.status(404).send('Building not found');

  const rows = db.prepare(
    'SELECT v.*, l.tenant_id FROM v_rent_roll v JOIN leases l ON l.id = v.lease_id WHERE v.building_id = ? ORDER BY v.suite_number'
  ).all(buildingId) as any[];

  res.render('rent-roll', { building, buildingId, rows });
});

const MO = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'] as const;
function fmtD(iso: string) { const [y,m,d] = iso.split('T')[0].split('-').map(Number); return MO[m-1]+' '+d+', '+y; }
function fmtMY(iso: string) { const [y,m] = iso.split('T')[0].split('-').map(Number); return MO[m-1]+' '+y; }

function hasOverrun(buildingId: number, invoiceId: number, invoiceDate: string) {
  const m = parseInt(invoiceDate.split('-')[1], 10);
  const y = parseInt(invoiceDate.split('-')[0], 10);
  return db.prepare(`
    SELECT 1 FROM invoice_lines il
    JOIN v_budget_vs_actual v ON v.gl_account_id = il.gl_account_id
      AND v.building_id = ? AND v.fiscal_year = ? AND v.period = ?
    WHERE il.invoice_id = ? AND v.actual_cents > v.budget_cents LIMIT 1
  `).get(buildingId, y, m, invoiceId);
}

function hasServiceContract(vendorId: number, buildingId: number, today: string) {
  return db.prepare(
    `SELECT 1 FROM service_contracts
     WHERE vendor_id = ? AND building_id = ? AND active = 1
       AND start_date <= ? AND (end_date IS NULL OR end_date >= ?) LIMIT 1`
  ).get(vendorId, buildingId, today, today);
}

function buildChainFromRules(invoiceId: number, totalCents: number, buildingId: number, invoiceDate: string) {
  const hasBudgetOverrun = !!hasOverrun(buildingId, invoiceId, invoiceDate);
  const rules = db.prepare(`
    SELECT ar.*, r.key AS role_key, r.name AS role_name, r.rank AS role_rank
    FROM approval_rules ar
    JOIN roles r ON r.id = ar.required_role_id
    WHERE ar.active = 1
      AND (ar.scope = 'all' OR (ar.scope = 'building' AND ar.building_id = ?))
    ORDER BY r.rank
  `).all(buildingId) as any[];

  const requiredRoles = new Map<number, any>();
  for (const rule of rules) {
    if (rule.trigger_type === 'always') {
      requiredRoles.set(rule.required_role_id, rule);
    } else if (rule.trigger_type === 'amount' && rule.min_amount_cents != null && totalCents >= rule.min_amount_cents) {
      requiredRoles.set(rule.required_role_id, rule);
    } else if (rule.trigger_type === 'budget_overrun' && hasBudgetOverrun) {
      requiredRoles.set(rule.required_role_id, rule);
    }
  }

  const sorted = [...requiredRoles.values()].sort((a, b) => a.role_rank - b.role_rank);

  const existingApprovals = db.prepare(
    'SELECT * FROM approvals WHERE invoice_id = ?'
  ).all(invoiceId) as any[];
  const approvalByUser = new Map(existingApprovals.map((a: any) => [a.user_id, a]));

  const chain: any[] = [];
  let foundPending = false;
  for (let i = 0; i < sorted.length; i++) {
    const rule = sorted[i];
    const user = db.prepare('SELECT * FROM users WHERE role_id = ? LIMIT 1').get(rule.required_role_id) as any;
    if (!user) continue;
    const existing = approvalByUser.get(user.id);

    let status: string, reason: string | null, decided_at: string | null;
    if (existing) {
      status = existing.status;
      reason = existing.reason;
      decided_at = existing.decided_at;
    } else {
      status = foundPending ? 'queued' : 'pending';
      reason = rule.trigger_type === 'amount'
        ? 'required over $' + (rule.min_amount_cents / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })
        : rule.trigger_type === 'budget_overrun'
          ? 'added because the invoice exceeds budget'
          : null;
      decided_at = null;
    }

    if (status === 'pending' || status === 'queued') foundPending = true;

    chain.push({
      user_name: user.name,
      user_role: rule.role_name,
      status,
      reason,
      decided_at,
      rule_trigger: rule.trigger_type,
      rule_min: rule.min_amount_cents,
    });
  }
  return chain;
}

app.get('/ap-review', (req, res) => {
  const buildingId = Number(req.query.building ?? 1);
  const selectedId = Number(req.query.invoice ?? 1);
  const today = new Date().toISOString().split('T')[0];

  const building = db.prepare(
    'SELECT b.name, e.name AS entity_name FROM buildings b JOIN entities e ON e.id = b.entity_id WHERE b.id = ?'
  ).get(buildingId) as { name: string; entity_name: string } | undefined;
  if (!building) return res.status(404).send('Building not found');

  // Queue: invoices not yet paid
  const queueRaw = db.prepare(`
    SELECT i.id, i.invoice_number, i.total_cents, i.status, i.source, i.invoice_date,
           v.name AS vendor_name, v.id AS vendor_id, v.approval_status
    FROM invoices i JOIN vendors v ON v.id = i.vendor_id
    WHERE i.building_id = ? AND i.status IN ('entered','coded')
    ORDER BY i.invoice_date DESC
  `).all(buildingId) as any[];

  const queue = queueRaw.map(item => {
    if (item.approval_status !== 'approved')
      return { ...item, chip: { text: 'Vendor pending', cls: 'block' } };
    const ins = db.prepare(
      "SELECT expiry_date FROM vendor_documents WHERE vendor_id = ? AND doc_type = 'insurance_coi' ORDER BY expiry_date DESC LIMIT 1"
    ).get(item.vendor_id) as any;
    if (!ins || ins.expiry_date < today)
      return { ...item, chip: { text: 'Insurance lapsed', cls: 'block' } };
    if (hasServiceContract(item.vendor_id, buildingId, today)) {
      const wc = db.prepare('SELECT 1 FROM work_confirmations WHERE invoice_id = ?').get(item.id);
      if (!wc) return { ...item, chip: { text: 'Work unconfirmed', cls: 'block' } };
    }
    if (hasOverrun(buildingId, item.id, item.invoice_date))
      return { ...item, chip: { text: 'Over budget', cls: 'block' } };
    const qLineSum = db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS s FROM invoice_lines WHERE invoice_id = ?').get(item.id) as any;
    if (qLineSum.s !== item.total_cents)
      return { ...item, chip: { text: 'Lines mismatch', cls: 'block' } };
    const pending = db.prepare(
      "SELECT 1 FROM approvals WHERE invoice_id = ? AND status IN ('pending','queued')"
    ).get(item.id);
    return { ...item, chip: { text: pending ? 'In approval' : 'Ready to pay', cls: pending ? 'pend' : 'ok' } };
  });

  // Selected invoice detail
  const invoice = db.prepare(`
    SELECT i.*, v.name AS vendor_name, v.approval_status, v.id AS vendor_id
    FROM invoices i JOIN vendors v ON v.id = i.vendor_id WHERE i.id = ?
  `).get(selectedId) as any;
  if (!invoice) return res.render('ap-review', { building, buildingId, queue, selectedId, invoice: null, lines: [], gates: [], approvals: [], importInfo: null, rules: [] });

  const lines = db.prepare(`
    SELECT il.*, g.code AS gl_code, g.name AS gl_name
    FROM invoice_lines il JOIN gl_accounts g ON g.id = il.gl_account_id
    WHERE il.invoice_id = ? ORDER BY il.id
  `).all(selectedId) as any[];

  const importInfo = db.prepare('SELECT * FROM invoice_imports WHERE invoice_id = ?').get(selectedId) as any;

  // --- Gates ---
  const gates: any[] = [];

  // 1. Vendor approved
  const bankDoc = db.prepare("SELECT uploaded_at FROM vendor_documents WHERE vendor_id = ? AND doc_type = 'banking' LIMIT 1").get(invoice.vendor_id) as any;
  gates.push({
    name: 'Vendor approved',
    sub: invoice.approval_status === 'approved'
      ? 'Banking and W-9 on file' + (bankDoc ? ' · onboarded ' + fmtMY(bankDoc.uploaded_at) : '')
      : 'Vendor approval pending',
    pass: invoice.approval_status === 'approved',
    chip: invoice.approval_status === 'approved' ? 'Clear' : 'Pending',
  });

  // 2. Insurance certificate
  const coi = db.prepare(
    "SELECT description, expiry_date FROM vendor_documents WHERE vendor_id = ? AND doc_type = 'insurance_coi' ORDER BY expiry_date DESC LIMIT 1"
  ).get(invoice.vendor_id) as any;
  const insValid = !!(coi && coi.expiry_date >= today);
  gates.push({
    name: 'Insurance certificate',
    sub: coi ? coi.description + ' · valid to ' + fmtD(coi.expiry_date) : 'No certificate on file',
    pass: insValid,
    chip: insValid ? 'Valid' : 'Lapsed',
  });

  // 3. Work confirmed (only if vendor has an active service contract for this building)
  const contract = hasServiceContract(invoice.vendor_id, buildingId, today);
  if (contract) {
    const wc = db.prepare('SELECT * FROM work_confirmations WHERE invoice_id = ? LIMIT 1').get(selectedId) as any;
    gates.push({
      name: 'Work confirmed on site',
      sub: wc ? wc.notes + ' · ' + fmtD(wc.confirmed_at) : 'No confirmation on file',
      pass: !!wc,
      chip: wc ? 'Verified' : 'Unconfirmed',
    });
  }

  // 4. Duplicate check
  const dup = db.prepare(
    'SELECT id FROM invoices WHERE vendor_id = ? AND invoice_number = ? AND id != ?'
  ).get(invoice.vendor_id, invoice.invoice_number, selectedId);
  gates.push({
    name: 'Duplicate check',
    sub: dup ? 'Matches an existing invoice' : 'No prior invoice from this vendor matches ' + invoice.invoice_number,
    pass: !dup,
    chip: dup ? 'Duplicate' : 'None found',
  });

  // 5. Budget check
  const invMonth = parseInt(invoice.invoice_date.split('-')[1], 10);
  const invYear = parseInt(invoice.invoice_date.split('-')[0], 10);
  const acctIds = [...new Set(lines.map((l: any) => l.gl_account_id))];
  const overruns: any[] = [];
  for (const aid of acctIds) {
    const bva = db.prepare(
      'SELECT * FROM v_budget_vs_actual WHERE building_id = ? AND gl_account_id = ? AND fiscal_year = ? AND period = ?'
    ).get(buildingId, aid, invYear, invMonth) as any;
    if (bva && bva.actual_cents > bva.budget_cents) {
      overruns.push({
        name: bva.account_name, code: bva.account_code,
        over_cents: bva.actual_cents - bva.budget_cents,
        over_pct: ((bva.actual_cents - bva.budget_cents) / bva.budget_cents * 100).toFixed(1),
      });
    }
  }
  const budgetOk = overruns.length === 0;
  gates.push({
    name: 'Budget check',
    sub: budgetOk ? 'All accounts within budget'
      : 'Posts ' + overruns[0].name + ' $' + (overruns[0].over_cents / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })
        + ' (' + overruns[0].over_pct + '%) over Q' + Math.ceil(invMonth / 3) + ' budget',
    pass: budgetOk,
    chip: budgetOk ? 'Within budget' : 'Adds approver',
  });

  // 6. Line reconciliation
  const lineSum = lines.reduce((s: number, l: any) => s + l.amount_cents, 0);
  const reconOk = lineSum === invoice.total_cents;
  gates.push({
    name: 'Line reconciliation',
    sub: reconOk ? 'Line amounts sum to invoice total'
      : 'Lines sum to $' + (lineSum / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })
        + ' but invoice total is $' + (invoice.total_cents / 100).toLocaleString('en-US', { maximumFractionDigits: 0 }),
    pass: reconOk,
    chip: reconOk ? 'Balanced' : 'Mismatch',
  });

  // Approval chain — generated from rules, merged with persisted decisions
  const approvals = buildChainFromRules(selectedId, invoice.total_cents, buildingId, invoice.invoice_date);

  // Active rules for the rulenote
  const rules = db.prepare(`
    SELECT ar.trigger_type, ar.min_amount_cents, r.name AS role_name
    FROM approval_rules ar JOIN roles r ON r.id = ar.required_role_id
    WHERE ar.active = 1 AND (ar.scope = 'all' OR (ar.scope = 'building' AND ar.building_id = ?))
    ORDER BY r.rank
  `).all(buildingId) as any[];

  // Unusual-code warnings: lines coded differently from vendor history
  const vendorHistory = db.prepare(`
    SELECT il.gl_account_id, COUNT(*) AS cnt FROM invoice_lines il
    JOIN invoices i ON i.id = il.invoice_id
    WHERE i.vendor_id = ? AND i.id != ? GROUP BY il.gl_account_id ORDER BY cnt DESC
  `).all(invoice.vendor_id, selectedId) as any[];
  const usualCodes = new Set(vendorHistory.map((h: any) => h.gl_account_id));
  const unusualLines = vendorHistory.length > 0
    ? lines.filter((l: any) => !usualCodes.has(l.gl_account_id)).map((l: any) => l.id)
    : [];

  // Reclassification history
  const reclassHistory = db.prepare(`
    SELECT r.*, gf.code AS from_code, gt.code AS to_code, gt.name AS to_name, u.name AS user_name
    FROM reclassifications r
    JOIN gl_accounts gf ON gf.id = r.from_gl_account_id
    JOIN gl_accounts gt ON gt.id = r.to_gl_account_id
    LEFT JOIN users u ON u.id = r.user_id
    WHERE r.invoice_id = ? ORDER BY r.created_at DESC
  `).all(selectedId) as any[];

  // GL accounts for reclass dropdown
  const glAccounts = db.prepare("SELECT id, code, name FROM gl_accounts WHERE is_postable = 1 ORDER BY sort_order").all() as any[];

  res.render('ap-review', { building, buildingId, queue, selectedId, invoice, lines, gates, approvals, importInfo, rules, unusualLines, reclassHistory, glAccounts });
});

app.get('/tenant/:id', (req, res) => {
  const tenantId = Number(req.params.id);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId) as any;
  if (!tenant) return res.status(404).send('Tenant not found');

  const leases = db.prepare(`
    SELECT l.*, s.suite_number, s.rentable_area_sqft, b.name AS building_name, b.id AS building_id,
      COALESCE((SELECT rs.annual_rent_cents FROM rent_steps rs WHERE rs.lease_id = l.id
        AND rs.effective_date <= date('now') ORDER BY rs.effective_date DESC LIMIT 1
      ), l.base_rent_annual_cents) AS current_annual_rent_cents
    FROM leases l JOIN suites s ON s.id = l.suite_id JOIN buildings b ON b.id = s.building_id
    WHERE l.tenant_id = ? ORDER BY l.commencement_date DESC
  `).all(tenantId) as any[];

  const documents = db.prepare('SELECT * FROM tenant_documents WHERE tenant_id = ? ORDER BY uploaded_at DESC').all(tenantId) as any[];
  const contacts = db.prepare('SELECT * FROM tenant_contacts WHERE tenant_id = ? ORDER BY is_primary DESC, name').all(tenantId) as any[];
  const notices = db.prepare(`
    SELECT n.*, u.name AS sent_by_name FROM notices n LEFT JOIN users u ON u.id = n.sent_by
    WHERE n.tenant_id = ? OR (n.scope = 'building' AND n.building_id IN (SELECT s.building_id FROM suites s JOIN leases l ON l.suite_id = s.id WHERE l.tenant_id = ?))
    ORDER BY n.sent_at DESC LIMIT 20
  `).all(tenantId, tenantId) as any[];

  const requests = db.prepare(`
    SELECT mr.*, s.suite_number FROM maintenance_requests mr LEFT JOIN suites s ON s.id = mr.suite_id
    WHERE mr.tenant_id = ? ORDER BY mr.submitted_at DESC
  `).all(tenantId) as any[];

  const arrears = db.prepare(`
    SELECT rc.*, COALESCE((SELECT SUM(pa.amount_cents) FROM payment_applications pa WHERE pa.rent_charge_id = rc.id),0) AS paid_cents
    FROM rent_charges rc WHERE rc.lease_id IN (SELECT id FROM leases WHERE tenant_id = ?) AND rc.status IN ('open','partial')
    ORDER BY rc.due_date
  `).all(tenantId) as any[];

  const buildingId = leases[0]?.building_id ?? 1;
  res.render('tenant-profile', { tenant, leases, documents, contacts, notices, requests, arrears, buildingId });
});

app.get('/maintenance', (req, res) => {
  const buildingId = Number(req.query.building ?? 1);
  const building = db.prepare('SELECT b.name FROM buildings b WHERE b.id = ?').get(buildingId) as any;
  if (!building) return res.status(404).send('Building not found');

  const requests = db.prepare(`
    SELECT mr.*, t.name AS tenant_name, s.suite_number,
      (SELECT COUNT(*) FROM work_orders wo WHERE wo.maintenance_request_id = mr.id) AS work_order_count
    FROM maintenance_requests mr
    JOIN tenants t ON t.id = mr.tenant_id
    LEFT JOIN suites s ON s.id = mr.suite_id
    WHERE mr.building_id = ?
    ORDER BY CASE mr.priority WHEN 'emergency' THEN 0 WHEN 'urgent' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, mr.submitted_at DESC
  `).all(buildingId) as any[];

  const workOrders = db.prepare(`
    SELECT wo.*, v.name AS vendor_name, u.name AS assigned_by_name,
      mr.description AS request_desc, t.name AS tenant_name, s.suite_number
    FROM work_orders wo
    LEFT JOIN maintenance_requests mr ON mr.id = wo.maintenance_request_id
    LEFT JOIN tenants t ON t.id = mr.tenant_id
    LEFT JOIN suites s ON s.id = mr.suite_id
    LEFT JOIN vendors v ON v.id = wo.assigned_vendor_id
    LEFT JOIN users u ON u.id = wo.assigned_by
    WHERE wo.building_id = ?
    ORDER BY wo.created_at DESC
  `).all(buildingId) as any[];

  res.render('maintenance', { building, buildingId, requests, workOrders });
});

// Maintenance API
app.post('/api/maintenance/submit', (req, res) => {
  try {
    const { tenant_id, building_id, suite_id, category, description, priority } = req.body;
    if (!tenant_id || !building_id || !description) return res.status(400).json({ error: 'tenant_id, building_id, description required' });
    const r = db.prepare(
      'INSERT INTO maintenance_requests (tenant_id, building_id, suite_id, category, description, priority) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(tenant_id, building_id, suite_id ?? null, category ?? 'general', description, priority ?? 'normal');
    db.prepare("INSERT INTO audit_log (table_name, record_id, action, new_values) VALUES ('maintenance_requests', ?, 'submitted', ?)")
      .run(r.lastInsertRowid, JSON.stringify({ tenant_id, description }));
    res.json({ ok: true, request_id: Number(r.lastInsertRowid) });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/maintenance/assign', (req, res) => {
  try {
    const { request_id, vendor_id, assigned_by, description } = req.body;
    if (!request_id) return res.status(400).json({ error: 'request_id required' });
    const mr = db.prepare('SELECT * FROM maintenance_requests WHERE id = ?').get(request_id) as any;
    if (!mr) return res.status(404).json({ error: 'Request not found' });

    db.prepare("UPDATE maintenance_requests SET status = 'assigned' WHERE id = ?").run(request_id);
    const wo = db.prepare(
      'INSERT INTO work_orders (maintenance_request_id, building_id, assigned_vendor_id, assigned_by, description, priority) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(request_id, mr.building_id, vendor_id ?? null, assigned_by ?? null, description || mr.description, mr.priority);
    db.prepare("INSERT INTO audit_log (table_name, record_id, action, new_values, user_id) VALUES ('work_orders', ?, 'created', ?, ?)")
      .run(wo.lastInsertRowid, JSON.stringify({ request_id, vendor_id }), assigned_by ?? null);
    res.json({ ok: true, work_order_id: Number(wo.lastInsertRowid) });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/maintenance/complete', (req, res) => {
  try {
    const { work_order_id } = req.body;
    if (!work_order_id) return res.status(400).json({ error: 'work_order_id required' });
    db.prepare("UPDATE work_orders SET status = 'completed', completed_at = datetime('now') WHERE id = ?").run(work_order_id);
    const wo = db.prepare('SELECT maintenance_request_id FROM work_orders WHERE id = ?').get(work_order_id) as any;
    if (wo?.maintenance_request_id) {
      db.prepare("UPDATE maintenance_requests SET status = 'completed', resolved_at = datetime('now') WHERE id = ?").run(wo.maintenance_request_id);
    }
    db.prepare("INSERT INTO audit_log (table_name, record_id, action) VALUES ('work_orders', ?, 'completed')").run(work_order_id);
    res.json({ ok: true });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.get('/receivables', (req, res) => {
  const buildingId = Number(req.query.building ?? 1);
  const tab = String(req.query.tab ?? 'charges');

  const building = db.prepare(
    'SELECT b.name, e.name AS entity_name FROM buildings b JOIN entities e ON e.id = b.entity_id WHERE b.id = ?'
  ).get(buildingId) as { name: string; entity_name: string } | undefined;
  if (!building) return res.status(404).send('Building not found');

  const charges = db.prepare(`
    SELECT rc.*, t.name AS tenant_name, s.suite_number,
      COALESCE((SELECT SUM(pa.amount_cents) FROM payment_applications pa WHERE pa.rent_charge_id = rc.id), 0) AS paid_cents
    FROM rent_charges rc
    JOIN leases l ON l.id = rc.lease_id
    JOIN tenants t ON t.id = l.tenant_id
    JOIN suites s ON s.id = l.suite_id
    WHERE rc.building_id = ?
    ORDER BY rc.period_year DESC, rc.period_month DESC, t.name
  `).all(buildingId) as any[];

  const receipts = db.prepare(`
    SELECT r.*, t.name AS tenant_name
    FROM receipts r
    LEFT JOIN tenants t ON t.id = (SELECT tenant_id FROM leases WHERE id = r.lease_id)
    WHERE r.building_id = ?
    ORDER BY r.receipt_date DESC
  `).all(buildingId) as any[];

  const proposals = db.prepare(`
    SELECT mp.*, bt.transaction_date, bt.amount_cents AS deposit_amount, bt.description AS deposit_desc,
           rc.charge_type, rc.amount_cents AS charge_amount, rc.period_year, rc.period_month,
           t.name AS tenant_name, s.suite_number
    FROM match_proposals mp
    JOIN bank_transactions bt ON bt.id = mp.bank_transaction_id
    LEFT JOIN rent_charges rc ON rc.id = mp.rent_charge_id
    LEFT JOIN leases l ON l.id = mp.lease_id
    LEFT JOIN tenants t ON t.id = l.tenant_id
    LEFT JOIN suites s ON s.id = l.suite_id
    WHERE mp.status = 'proposed'
      AND rc.building_id = ?
    ORDER BY mp.confidence DESC
  `).all(buildingId) as any[];

  const arrears = charges.filter((c: any) => c.status !== 'paid' && c.status !== 'void');
  const totalArrears = arrears.reduce((s: number, c: any) => s + (c.amount_cents - c.paid_cents), 0);

  res.render('receivables', { building, buildingId, tab, charges, receipts, proposals, arrears, totalArrears });
});

app.get('/reports/miscoding-review', (req, res) => {
  const buildingId = Number(req.query.building ?? 0);
  const year = Number(req.query.year ?? 2026);
  const period = Number(req.query.period ?? 6);

  // Lines coded differently from vendor norm
  const unusualRows = db.prepare(`
    SELECT il.id AS line_id, il.description, il.amount_cents, il.gl_account_id,
           g.code AS line_code, g.name AS line_acct_name,
           i.id AS invoice_id, i.invoice_number, i.invoice_date, i.status,
           v.name AS vendor_name, v.id AS vendor_id, v.default_gl_account_id,
           dg.code AS default_code, b.name AS building_name
    FROM invoice_lines il
    JOIN invoices i ON i.id = il.invoice_id
    JOIN vendors v ON v.id = i.vendor_id
    JOIN gl_accounts g ON g.id = il.gl_account_id
    LEFT JOIN gl_accounts dg ON dg.id = v.default_gl_account_id
    JOIN buildings b ON b.id = i.building_id
    WHERE (? = 0 OR i.building_id = ?)
      AND CAST(strftime('%Y', i.invoice_date) AS INTEGER) = ?
      AND CAST(strftime('%m', i.invoice_date) AS INTEGER) = ?
      AND v.default_gl_account_id IS NOT NULL
      AND il.gl_account_id != v.default_gl_account_id
    ORDER BY i.invoice_date DESC
  `).all(buildingId, buildingId, year, period) as any[];

  // Lines that pushed an account materially over budget (>10%)
  const overBudgetRows = db.prepare(`
    SELECT il.id AS line_id, il.description, il.amount_cents, il.gl_account_id,
           g.code AS line_code, g.name AS line_acct_name,
           i.id AS invoice_id, i.invoice_number, i.invoice_date,
           v.name AS vendor_name, b.name AS building_name,
           bva.budget_cents, bva.actual_cents
    FROM invoice_lines il
    JOIN invoices i ON i.id = il.invoice_id
    JOIN vendors v ON v.id = i.vendor_id
    JOIN gl_accounts g ON g.id = il.gl_account_id
    JOIN buildings b ON b.id = i.building_id
    JOIN v_budget_vs_actual bva ON bva.building_id = i.building_id
      AND bva.gl_account_id = il.gl_account_id AND bva.fiscal_year = ?
      AND bva.period = CAST(strftime('%m', i.invoice_date) AS INTEGER)
    WHERE (? = 0 OR i.building_id = ?)
      AND CAST(strftime('%Y', i.invoice_date) AS INTEGER) = ?
      AND CAST(strftime('%m', i.invoice_date) AS INTEGER) = ?
      AND bva.actual_cents > bva.budget_cents
      AND (bva.actual_cents - bva.budget_cents) * 100 / bva.budget_cents > 10
    ORDER BY (bva.actual_cents - bva.budget_cents) DESC
  `).all(year, buildingId, buildingId, year, period) as any[];

  res.render('reports-miscoding-review', { buildingId, year, period, unusualRows, overBudgetRows });
});

app.get('/reports/owner-statement', (req, res) => {
  const entityId = Number(req.query.entity ?? 0);
  const year = Number(req.query.year ?? 2026);
  const period = Number(req.query.period ?? 6);

  const entities = db.prepare('SELECT * FROM entities ORDER BY name').all() as any[];
  const entity = entityId ? db.prepare('SELECT * FROM entities WHERE id = ?').get(entityId) as any : null;

  if (!entity) return res.render('reports-owner-statement', { entities, entity: null, rows: [], year, period, totalBudget: 0, totalActual: 0 });

  const owned = db.prepare(`
    SELECT bo.ownership_bps, b.id AS building_id, b.name AS building_name
    FROM building_ownership bo JOIN buildings b ON b.id = bo.building_id
    WHERE bo.entity_id = ? ORDER BY b.name
  `).all(entityId) as any[];

  const rows: any[] = [];
  let totalBudget = 0, totalActual = 0;
  for (const ob of owned) {
    const bva = db.prepare(
      'SELECT COALESCE(SUM(budget_cents),0) AS b, COALESCE(SUM(actual_cents),0) AS a FROM v_budget_vs_actual WHERE building_id = ? AND fiscal_year = ? AND period = ?'
    ).get(ob.building_id, year, period) as any;
    const share = ob.ownership_bps / 10000;
    const bud = Math.round(bva.b * share);
    const act = Math.round(bva.a * share);
    rows.push({
      building_name: ob.building_name, building_id: ob.building_id,
      ownership_pct: (ob.ownership_bps / 100).toFixed(0),
      budget_cents: bud, actual_cents: act, variance_cents: act - bud,
    });
    totalBudget += bud;
    totalActual += act;
  }

  res.render('reports-owner-statement', { entities, entity, rows, year, period, totalBudget, totalActual });
});

// One router per domain. Add: leasing, vendors, capital, investor.
app.use('/api', reports);
app.use('/api/ap', ap);
app.use('/api/receivables', receivables);

const port = Number(process.env.PORT ?? 4010);
app.listen(port, () => console.log(`[commercial-pm] http://localhost:${port}`));
