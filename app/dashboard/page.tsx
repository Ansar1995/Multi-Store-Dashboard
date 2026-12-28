'use client';

import { useState, useEffect, useMemo, Fragment } from 'react';
import { useAuth, supabase } from '../../lib/useAuth';

// The Start Date the dashboard opens with is saved here in the browser, so
// it survives reloads (but is local to this browser -- not synced to
// Supabase or other devices).
const DEFAULT_START_DATE_KEY = 'msd_default_start_date';
const FALLBACK_START_DATE = '2026-01-01';

// Whether Refit Budget (Stores.refit_budget, a fixed per-week amount per
// store) is folded into Total Costs / Net Profit on Overview. Defaults to
// included -- this key is only ever written when the person explicitly
// switches it off in Settings, so its mere ABSENCE means "on" (the
// default), not "unset".
const INCLUDE_REFIT_BUDGET_KEY = 'msd_include_refit_budget';

// Other Operating Income toggle: defaults to EXCLUDED from Net Profit.
// Unlike Refit Budget (which defaults ON and is switched off), this
// defaults OFF -- this key is only ever written when explicitly switched
// ON in Settings, so its absence means "off" (the default).
const INCLUDE_OTHER_INCOME_KEY = 'msd_include_other_income';

// Stock-adjusted margins: defaults to ON. Only an explicit "false" previously
// saved (by switching it off in Settings) turns it off.
const INCLUDE_STOCK_KEY = 'msd_include_stock_margin';

const TAB_GROUPS: { id: string; label: string; tabs: [Tab, string][] }[] = [
  { id: 'trading', label: '📈 Trading', tabs: [['overview', '📈 Overview'], ['projections', '🔮 Projections'], ['wages', '🧾 Wages & Hours'], ['budget', '🎯 Hours Budget']] },
  { id: 'stock', label: '📦 Stock', tabs: [['stock', '📦 Stock Value'], ['suppliers', '🚚 Suppliers']] },
  { id: 'money', label: '💷 Money', tabs: [['tree', '🌳 Cost Tree'], ['other_income', '💰 Other Income'], ['cash', '💷 Cash Due'], ['vat_return', '🧮 VAT Return']] },
];

// Thresholds for the "needs attention" strip (last complete Mon-Sun week).
const ATTN_SALES_VAR_PCT = -10;   // sales this far below projection
const ATTN_GP_VAR_PTS = -1.5;     // gross profit % this many points below projection

type Tab = 'overview' | 'wages' | 'budget' | 'suppliers' | 'tree' | 'projections' | 'other_income' | 'vat_return' | 'stock' | 'cash';

// EPOS stock departments, in the order they appear on the EPOS stock report.
const DEFAULT_STOCK_DEPTS = [
  '1001 GROCERY', '1002 NON-FOOD', '1003 CONFECTIONERY', '1004 TOILETRIES', '1005 LICENSED',
  '1006 CIGARETTES', '2001 FREEZE', '3001 CHILL', '41 IN STORE BAKERY', '42 NON SCANS', '43 EURO FRUIT & VEG',
];

// Reads rows copied from the EPOS stock report (Shop No, Department, Weighed,
// Quantity, Cost VAT, Cost, NRV, Value, Sales Value, Sales VAT):
//   Cost -> Cost (ex VAT), Cost VAT -> Cost VAT,
//   Sales Value -> Retail (inc VAT), Sales VAT -> Retail VAT.
// If the report's filter line ("To Date:31/10/26 ...") is copied too, it sets the stock date.
function parseEposStockPaste(text: string) {
  let rows: { shop: string; dept: string; cost: number; costVat: number; retail: number; retailVat: number }[] = [];
  let date: string | null = null;
  const dm = text.match(/To Date:\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4})/i);
  if (dm) {
    const y = dm[3].length === 2 ? `20${dm[3]}` : dm[3];
    date = `${y}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
  }
  const num = (v: string) => {
    const x = parseFloat(String(v).replace(/[£,]/g, ''));
    return Number.isNaN(x) ? 0 : x;
  };
  for (const line of text.split(/\r?\n/)) {
    let cells = line.split('\t').map((c) => c.trim());
    if (cells.length < 9) cells = line.trim().split(/\s{2,}/).map((c) => c.trim());
    // Full row: Shop No, Department, Weighed, Quantity, Cost VAT, Cost, NRV, Value, Sales Value, Sales VAT
    if (cells.length >= 10 && /^\d{4,6}$/.test(cells[0])) {
      rows.push({
        shop: cells[0], dept: cells[1],
        costVat: num(cells[4]), cost: num(cells[5]), retail: num(cells[8]), retailVat: num(cells[9]),
      });
      continue;
    }
    // Same row copied without the Shop No column (starts at the Department)
    if (cells.length >= 9 && /^\d{1,5}\s+\S/.test(cells[0]) && /^(yes|no)$/i.test(cells[1])) {
      rows.push({
        shop: '', dept: cells[0],
        costVat: num(cells[3]), cost: num(cells[4]), retail: num(cells[7]), retailVat: num(cells[8]),
      });
    }
  }
  // Fallback: the clipboard sometimes flattens the whole report onto one line
  // (no tabs / line breaks) and may leave out the Shop No column. Read it as a
  // stream of words: [shop no] <dept code> <dept name...> yes|no then 7 numbers
  // (Quantity, Cost VAT, Cost, NRV, Value, Sales Value, Sales VAT).
  {
    const tokRows: typeof rows = [];
    const t = text.split(/\s+/).filter(Boolean);
    const isNum = (v: string) => /^-?[\d,]*\.?\d+$/.test(v);
    let lastEnd = 0;
    let i = 0;
    while (i < t.length) {
      if (/^\d{1,5}$/.test(t[i]) && i + 1 < t.length && /^[A-Za-z]/.test(t[i + 1])) {
        let j = -1;
        for (let k = i + 2; k <= Math.min(i + 8, t.length - 1); k++) {
          if (/^(yes|no)$/i.test(t[k])) { j = k; break; }
          if (isNum(t[k])) break;
        }
        if (j > 0 && j + 7 < t.length && t.slice(j + 1, j + 8).every(isNum)) {
          const n = t.slice(j + 1, j + 8).map(num);
          const shop = i > 0 && i - 1 >= lastEnd && /^\d{5,6}$/.test(t[i - 1]) ? t[i - 1] : '';
          tokRows.push({ shop, dept: t.slice(i, j).join(' '), costVat: n[1], cost: n[2], retail: n[5], retailVat: n[6] });
          i = j + 8;
          lastEnd = i;
          continue;
        }
      }
      i++;
    }
    if (tokRows.length > rows.length) rows = tokRows;
  }
  return { rows, date };
}

type CostTreeNode = {
  total: number;
  children?: Record<string, CostTreeNode>;
  items?: any[];
};

function buildCostTree(rows: any[]): Record<string, CostTreeNode> {
  const root: Record<string, CostTreeNode> = {};
  for (const r of rows) {
    const acct = r.account || 'Uncategorized';
    const dept = r.dept || 'Uncategorized';
    const store = r.store_name || 'Unknown Store';
    const supplier = r.supplier || 'Unknown Supplier';
    const total = Number(r.total || 0);

    root[acct] = root[acct] || { total: 0, children: {} };
    root[acct].total += total;
    const depts = root[acct].children!;

    depts[dept] = depts[dept] || { total: 0, children: {} };
    depts[dept].total += total;
    const stores = depts[dept].children!;

    stores[store] = stores[store] || { total: 0, children: {} };
    stores[store].total += total;
    const suppliers = stores[store].children!;

    suppliers[supplier] = suppliers[supplier] || { total: 0, items: [] };
    suppliers[supplier].total += total;
    suppliers[supplier].items!.push(r);
  }
  return root;
}

function sortedEntries(children: Record<string, CostTreeNode>) {
  return Object.entries(children).sort((a, b) => b[1].total - a[1].total);
}

function Spinner() {
  return (
    <svg className="animate-spin h-5 w-5 text-blue-500" viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
    </svg>
  );
}

function LoadingBlock({ label }: { label: string }) {
  return (
    <div className="p-12 flex flex-col items-center justify-center gap-3 text-sm font-medium text-gray-400 bg-white rounded-xl border border-gray-200">
      <Spinner />
      <span>{label}</span>
    </div>
  );
}

const LEVEL_STYLES = [
  { icon: '🏢', label: 'Account' },
  { icon: '📁', label: 'Department' },
  { icon: '🏬', label: 'Store' },
  { icon: '🚚', label: 'Supplier' },
];

function CostTreeRow({
  name, node, path, level, expanded, onToggle, formatGBP, parentTotal,
}: {
  name: string;
  node: CostTreeNode;
  path: string;
  level: number;
  expanded: Set<string>;
  onToggle: (key: string) => void;
  formatGBP: (n: number) => string;
  parentTotal: number;
}) {
  const isOpen = expanded.has(path);
  const isLeafContainer = !!node.items;
  const hasChildren = !!node.children && Object.keys(node.children).length > 0;
  const canExpand = hasChildren || isLeafContainer;
  const pct = parentTotal > 0 ? Math.round((node.total / parentTotal) * 100) : 0;
  const style = LEVEL_STYLES[Math.min(level, LEVEL_STYLES.length - 1)];

  return (
    <div className="border-b border-gray-100 last:border-b-0">
      <button
        onClick={() => canExpand && onToggle(path)}
        disabled={!canExpand}
        className={`w-full flex items-center gap-2 py-2.5 pr-3 text-left hover:bg-gray-50 transition ${canExpand ? 'cursor-pointer' : 'cursor-default'}`}
        style={{ paddingLeft: `${12 + level * 22}px` }}
      >
        <span className={`w-4 text-xs text-gray-400 transition-transform ${isOpen ? 'rotate-90' : ''}`}>
          {canExpand ? '▶' : ''}
        </span>
        <span className="text-sm">{style.icon}</span>
        <span className={`text-sm flex-1 truncate ${level === 0 ? 'font-bold text-gray-900' : level === 1 ? 'font-semibold text-gray-800' : 'text-gray-700'}`}>
          {name}
        </span>
        <span className="hidden sm:block w-24 h-1.5 rounded-full bg-gray-100 overflow-hidden">
          <span className="block h-full bg-blue-400" style={{ width: `${pct}%` }} />
        </span>
        <span className={`text-sm tabular-nums ${level === 0 ? 'font-bold text-gray-900' : 'font-medium text-gray-700'}`}>
          {formatGBP(node.total)}
        </span>
      </button>

      {isOpen && hasChildren && (
        <div>
          {sortedEntries(node.children!).map(([childName, childNode]) => (
            <CostTreeRow
              key={path + '::' + childName}
              name={childName}
              node={childNode}
              path={path + '::' + childName}
              level={level + 1}
              expanded={expanded}
              onToggle={onToggle}
              formatGBP={formatGBP}
              parentTotal={node.total}
            />
          ))}
        </div>
      )}

      {isOpen && isLeafContainer && (
        <div className="bg-gray-50/60" style={{ paddingLeft: `${12 + (level + 1) * 22}px` }}>
          {node.items!.map((it, idx) => (
            <div key={idx} className="flex items-center gap-3 py-2 pr-3 text-xs text-gray-600 border-t border-dashed border-gray-200 first:border-t-0">
              <span className="w-20 shrink-0 text-gray-400">{it.invoice_date}</span>
              <span className="flex-1 truncate">{it.details || '—'}</span>
              <span className="font-medium tabular-nums text-gray-800">{formatGBP(Number(it.total || 0))}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function pad2(n: number) {
  return n < 10 ? `0${n}` : `${n}`;
}

// Every quarter start must be Feb/May/Aug/Nov 1st - this generates the
// selectable list (2 years back through 1 year ahead of today).
function buildQuarterOptions() {
  const now = new Date();
  const thisYear = now.getFullYear();
  const opts: { value: string; label: string }[] = [];
  const quarters = [
    { month: 2, label: 'Q1', range: 'Feb-Apr' },
    { month: 5, label: 'Q2', range: 'May-Jul' },
    { month: 8, label: 'Q3', range: 'Aug-Oct' },
    { month: 11, label: 'Q4', range: 'Nov-Jan' },
  ];
  for (let y = thisYear - 2; y <= thisYear + 1; y++) {
    for (const q of quarters) {
      opts.push({
        value: `${y}-${pad2(q.month)}-01`,
        label: `${q.label} ${y} (${q.range})`,
      });
    }
  }
  return opts;
}

// Which Feb/May/Aug/Nov quarter today falls into, as a starting default.
function getCurrentQuarterStart() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1; // 1-12
  const starts = [2, 5, 8, 11];
  let chosenMonth = 11;
  let chosenYear = y - 1;
  for (const sm of starts) {
    if (m >= sm) { chosenMonth = sm; chosenYear = y; }
  }
  // If we're in Jan, the current quarter started Nov of last year.
  if (m === 1) { chosenMonth = 11; chosenYear = y - 1; }
  return `${chosenYear}-${pad2(chosenMonth)}-01`;
}

// Given a fiscal quarter start (Feb/May/Aug/Nov 1st), returns that quarter's
// end date -- mirrors the Postgres quarter_end_for() helper so the frontend
// and database always agree on where a quarter ends. Arithmetic is done in
// UTC (not local time) so it's immune to the browser's timezone -- doing it
// in local time and then calling toISOString() would silently shift the
// date backward by a day during BST (local midnight = 23:00 UTC the day
// before).
function quarterEndFromStart(qStartStr: string): string {
  const d = new Date(qStartStr + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + 3);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// Today's date as YYYY-MM-DD, using the browser's LOCAL calendar date (not
// UTC) -- so it reads "today" correctly no matter the time of day or
// timezone offset.
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// Yesterday's date (local calendar day), used as the default end date so the
// dashboard opens showing complete days only, never a partial "today".
function yesterdayStr() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// Fiscal years run Feb 1st -- Jan 31st (same anchor as the quarters above).
function fiscalYearStartForYear(y: number) {
  return `${y}-02-01`;
}

function fiscalYearEnd(fyStartStr: string): string {
  const d = new Date(fyStartStr + 'T00:00:00Z');
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function currentFiscalYear(): number {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  return m === 1 ? y - 1 : y;
}

type YearOption = { value: string; label: string; start: string; end: string; completed: boolean };

// Instead of picking individual Feb/May/Aug/Nov quarters, the report date
// selector now collapses to two kinds of period per fiscal year: the
// running "Year to Date" for the current year, and full "Year End" ranges
// (including the current, still-open fiscal year, so you can see where a
// year is projected to land). `completed` marks whether that period's true
// end date has already passed -- used to decide whether projected costs
// (management fee/finance/misc) should be folded into Total Costs.
function buildYearOptions(): YearOption[] {
  const curFy = currentFiscalYear();
  const today = todayStr();
  const opts: YearOption[] = [];

  const ytdStart = fiscalYearStartForYear(curFy);
  opts.push({
    value: `ytd-${curFy}`,
    label: `FY${curFy}/${String(curFy + 1).slice(2)} — Year to Date`,
    start: ytdStart,
    end: today,
    completed: false,
  });

  for (let y = curFy; y >= curFy - 2; y--) {
    const start = fiscalYearStartForYear(y);
    const end = fiscalYearEnd(start);
    opts.push({
      value: `yearend-${y}`,
      label: `FY${y}/${String(y + 1).slice(2)} — Year End`,
      start,
      end,
      completed: end <= today,
    });
  }
  return opts;
}

// Individual Feb/May/Aug/Nov quarters, in the same shape as buildYearOptions
// so both can live in one "Period" dropdown alongside Year End / Year to Date.
function buildQuarterPeriodOptions(): YearOption[] {
  const now = new Date();
  const thisYear = now.getFullYear();
  const today = todayStr();
  const quarters = [
    { month: 2, label: 'Q1', range: 'Feb-Apr' },
    { month: 5, label: 'Q2', range: 'May-Jul' },
    { month: 8, label: 'Q3', range: 'Aug-Oct' },
    { month: 11, label: 'Q4', range: 'Nov-Jan' },
  ];
  const opts: YearOption[] = [];
  for (let y = thisYear - 2; y <= thisYear + 1; y++) {
    for (const q of quarters) {
      const start = `${y}-${pad2(q.month)}-01`;
      const end = quarterEndFromStart(start);
      opts.push({
        value: `q-${start}`,
        label: `${q.label} ${y} (${q.range})`,
        start,
        end,
        completed: end <= today,
      });
    }
  }
  return opts;
}

// Add N days to a YYYY-MM-DD string, done in UTC for the same
// timezone-safety reason as quarterEndFromStart() above.
function addDaysToDateStr(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Picks the most recent quarter that passes isVatReturnQuarterComplete(),
// for the VAT Return tab's initial selection (declared up here since it
// needs to run before the component's quarterPeriodOptions state exists).
function getMostRecentCompleteVatQuarterStart(): string {
  const quarters = buildQuarterPeriodOptions();
  const complete = quarters.filter(q => isVatReturnQuarterComplete(q.start, q.end));
  complete.sort((a, b) => (a.start < b.start ? 1 : -1));
  return complete[0]?.start ?? quarters[0].start;
}

// The VAT Return tab only ever shows COMPLETE quarters, and real invoice
// values -- never projected/budget costs. "Complete" means:
//   - Q3 2026 (starting 2026-08-01) onward: the quarter's end date plus a
//     21-day settling window has passed, giving suppliers time to invoice
//     before the return is finalised.
//   - Before Q3 2026: these are historical quarters being backfilled from
//     the old manual system, already closed in real life, so they're
//     available as soon as their end date has passed (no 21-day wait).
const VAT_RETURN_21_DAY_RULE_START = '2026-08-01';
function isVatReturnQuarterComplete(quarterStart: string, quarterEnd: string): boolean {
  const today = todayStr();
  if (quarterStart >= VAT_RETURN_21_DAY_RULE_START) {
    return today >= addDaysToDateStr(quarterEnd, 21);
  }
  return quarterEnd <= today;
}

export default function MobileFriendlyDashboard() {
  // Redirects to /login automatically if there's no active session.
  const auth = useAuth();

  const [tab, setTab] = useState<Tab>('overview');

  // Dashboard opens on the current fiscal quarter to yesterday by default
  // (unless a custom Default Start Date has been saved in Settings, which
  // only overrides the start -- see the effect below that applies it).
  const [startDate, setStartDate] = useState(getCurrentQuarterStart());
  const [endDate, setEndDate] = useState(yesterdayStr());
  const [branchId, setBranchId] = useState<string>('all');
  const [branches, setBranches] = useState<any[]>([]);
  const [reportData, setReportData] = useState<any[]>([]);
  const [weeklyData, setWeeklyData] = useState<any[]>([]);
  const [expandedWeek, setExpandedWeek] = useState<string | null>(null);
  const [dailySalesByWeek, setDailySalesByWeek] = useState<Record<string, any[]>>({});
  const [dailySalesLoading, setDailySalesLoading] = useState<Record<string, boolean>>({});
  const [dailySalesError, setDailySalesError] = useState<Record<string, string | null>>({});
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 'total' = single totals row/table for the selected range (existing view)
  // 'weekly' = one row per week across the selected range
  const [viewMode, setViewMode] = useState<'total' | 'weekly'>('total');

  // Lets any date-range tab (Overview, Wages, Suppliers, Cost Tree, Projections)
  // be driven by a fiscal quarter picker instead of manual Start/End dates.
  // Picking a quarter sets startDate/endDate to that quarter's bounds.
  const [dateMode, setDateMode] = useState<'range' | 'quarter'>('range');
  const yearOptions = useMemo(() => buildYearOptions(), []);
  const quarterPeriodOptions = useMemo(() => buildQuarterPeriodOptions(), []);
  const periodOptions = useMemo(() => [...yearOptions, ...quarterPeriodOptions], [yearOptions, quarterPeriodOptions]);
  const [reportQuarter, setReportQuarter] = useState<string>(() => yearOptions[0]?.value ?? '');

  // Whether the currently selected date range should have projected costs
  // (management fee / finance costs / misc, and cost-tree line items)
  // folded in. Year End and Quarter options each carry their own
  // "completed" flag (based on their true end date, not a today-capped
  // one); a manual date range is treated as still open if it reaches
  // today or later.
  const includeProjected = useMemo(() => {
    if (dateMode === 'quarter') {
      const opt = periodOptions.find(o => o.value === reportQuarter);
      if (opt) return !opt.completed;
    }
    return endDate >= todayStr();
  }, [dateMode, reportQuarter, periodOptions, endDate]);

  // Settings panel: lets you change which Start Date the dashboard opens
  // with by default. Starts blank; filled in from localStorage on mount.
  const [showSettings, setShowSettings] = useState(false);
  const [savedDefaultStartDate, setSavedDefaultStartDate] = useState<string | null>(null);
  const [defaultStartDateDraft, setDefaultStartDateDraft] = useState(FALLBACK_START_DATE);

  // Refit Budget toggle: defaults to ON (included in Net Profit/Total
  // Costs) unless the person has explicitly switched it off before -- see
  // INCLUDE_REFIT_BUDGET_KEY above. Only folded into Overview/Weekly; never
  // shown in the Cost Tree or Suppliers tabs.
  const [includeRefitBudget, setIncludeRefitBudget] = useState(true);

  // Column View Toggles
  const [showSales, setShowSales] = useState(true);
  const [showCosts, setShowCosts] = useState(true);
  const [showGrossProfit, setShowGrossProfit] = useState(true);
  const [showProfit, setShowProfit] = useState(true);
  // Other Operating Income: whether it's folded into Net Profit. Defaults
  // to OFF (excluded) -- this is a Settings-level toggle, not a
  // display/visibility one, since the number itself is now shown on its
  // own "Other Income" tab regardless of this setting.
  const [includeOtherIncome, setIncludeOtherIncome] = useState(false);
  const [includeStock, setIncludeStock] = useState(true);

  // Net Profit is restricted to Master/Admin. Force it off once we know
  // the signed-in user's role isn't allowed to see it -- this also covers
  // the case where the role loads in after the initial render.
  useEffect(() => {
    if (!auth.loading && !auth.canSeeNetProfit && showProfit) {
      setShowProfit(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.loading, auth.canSeeNetProfit]);

  // Whether Other Operating Income counts toward Net Profit is restricted
  // to Master/Admin, same as Net Profit itself -- force it off for anyone
  // else, even if their browser has an old "true" saved from before this
  // restriction existed.
  useEffect(() => {
    if (!auth.loading && !auth.canSeeOtherIncomeToggle && includeOtherIncome) {
      setIncludeOtherIncome(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.loading, auth.canSeeOtherIncomeToggle]);

  // Stock-adjusted margins are Master/Admin only, like Net Profit.
  useEffect(() => {
    if (!auth.loading && !auth.isFullAccess && includeStock) setIncludeStock(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.loading, auth.isFullAccess]);

  // --- Wages detail (filter by month / store / hours worked) -- wages are
  // paid monthly (one entry per store per calendar month, dated at
  // month-end), so this is grouped by month, not fiscal week -----------
  const [wagesData, setWagesData] = useState<any[]>([]);

  // Stock Value tab: periodic stock counts per store and EPOS department
  // (Cost, Cost VAT, Retail, Retail VAT)
  type StockFields = { cost: string; cost_vat: string; retail: string; retail_vat: string };
  const [stockRows, setStockRows] = useState<any[]>([]);
  const [stockLoading, setStockLoading] = useState(false);
  const [stockError, setStockError] = useState<string | null>(null);
  const [stockDate, setStockDate] = useState<string>(new Date().toISOString().slice(0, 10));
  const [stockStore, setStockStore] = useState<string>('');
  const [stockForm, setStockForm] = useState<Record<string, Record<string, StockFields>>>({});
  const [stockPaste, setStockPaste] = useState<string>('');
  const [stockPasteMsg, setStockPasteMsg] = useState<{ ok: boolean; warn?: boolean; text: string } | null>(null);
  const [stockExpanded, setStockExpanded] = useState<Record<string, boolean>>({});
  const [stockCover, setStockCover] = useState<Record<string, number>>({});
  // Department weekly sales for the week up to each stock count: key "store|date|dept"
  const [stockCoverDept, setStockCoverDept] = useState<Record<string, number>>({});
  // The week used for each count: key "store|date" -> "2026-10-24 to 2026-10-30"
  const [stockCoverWeek, setStockCoverWeek] = useState<Record<string, string>>({});
  const [stockSaving, setStockSaving] = useState(false);
  const [stockMsg, setStockMsg] = useState<string | null>(null);

  // Cash Due tab (Master/Admin): Co-op direct debit schedule + main-account cash forecast
  const [ddSchedule, setDdSchedule] = useState<any[]>([]);
  const [ddDetail, setDdDetail] = useState<Record<string, any[]>>({});
  const [ddExpanded, setDdExpanded] = useState<Record<string, boolean>>({});
  const [forecastRows, setForecastRows] = useState<any[]>([]);
  const [bankBal, setBankBal] = useState<any | null>(null);
  const [balInput, setBalInput] = useState('');
  const [balDate, setBalDate] = useState<string>(todayStr());
  const [balNote, setBalNote] = useState('');
  const [sasSaved, setSasSaved] = useState<any | null>(null);
  // Needs-attention strip
  const [attn, setAttn] = useState<any | null>(null);
  const [attnOpen, setAttnOpen] = useState(false);
  const [sasInput, setSasInput] = useState('');
  const [adjRows, setAdjRows] = useState<any[]>([]);
  const [adjDate, setAdjDate] = useState<string>(todayStr());
  const [adjDesc, setAdjDesc] = useState('');
  const [adjAmt, setAdjAmt] = useState('');
  const [adjDir, setAdjDir] = useState<'out' | 'in'>('out');
  const [cashLoading, setCashLoading] = useState(false);
  const [cashError, setCashError] = useState<string | null>(null);
  const [cashMsg, setCashMsg] = useState<string | null>(null);
  const [forecastDaily, setForecastDaily] = useState(false);
  const [wagesLoading, setWagesLoading] = useState(false);
  const [wagesError, setWagesError] = useState<string | null>(null);

  // --- Hours budget (quarterly, read + write) ------------------------------
  const quarterOptions = useMemo(() => buildQuarterOptions(), []);
  const [budgetQuarter, setBudgetQuarter] = useState<string>(() => getCurrentQuarterStart());
  const [budgetStatus, setBudgetStatus] = useState<any[]>([]);
  const [budgetLoading, setBudgetLoading] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetFormStore, setBudgetFormStore] = useState<string>('');
  const [budgetFormHours, setBudgetFormHours] = useState<string>('');
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [budgetSaveMsg, setBudgetSaveMsg] = useState<string | null>(null);

  // --- Supplier report (filter by invoice date / date range + supplier) ---
  const [suppliers, setSuppliers] = useState<string[]>([]);
  const [supplierFilter, setSupplierFilter] = useState<string>('all');
  const [supplierData, setSupplierData] = useState<any[]>([]);
  const [supplierLoading, setSupplierLoading] = useState(false);
  const [supplierError, setSupplierError] = useState<string | null>(null);

  // --- Projections (projected vs actual, from the "projections" table) ---
  const [projectionsData, setProjectionsData] = useState<any[]>([]);
  const [projectionsWeeklyData, setProjectionsWeeklyData] = useState<any[]>([]);
  const [projectionsViewMode, setProjectionsViewMode] = useState<'total' | 'weekly'>('total');
  const [projectionsLoading, setProjectionsLoading] = useState(false);
  const [projectionsError, setProjectionsError] = useState<string | null>(null);

  // --- Cost tree (Account -> Dept -> Store -> Supplier -> line items) -----
  const [treeData, setTreeData] = useState<any[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());

  function toggleNode(key: string) {
    setExpandedNodes(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  // --- Other Income tree (same shape as Cost Tree, own isolated state so
  // expand/collapse in one never leaks into the other) --------------------
  const [otherIncomeTreeData, setOtherIncomeTreeData] = useState<any[]>([]);
  const [otherIncomeTreeLoading, setOtherIncomeTreeLoading] = useState(false);
  const [otherIncomeTreeError, setOtherIncomeTreeError] = useState<string | null>(null);
  const [expandedOtherIncomeNodes, setExpandedOtherIncomeNodes] = useState<Set<string>>(new Set());

  function toggleOtherIncomeNode(key: string) {
    setExpandedOtherIncomeNodes(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  // --- VAT Return (Outputs: Shop Sales incl PayPoint + Other Income;
  // Inputs: Purchases (Box 7, all costs) + Input VAT; real invoice values
  // only, complete quarters only -- see isVatReturnQuarterComplete) --------
  const [vatQuarter, setVatQuarter] = useState<string>(() => getMostRecentCompleteVatQuarterStart());
  const [vatReturnData, setVatReturnData] = useState<any | null>(null);
  const [vatReturnLoading, setVatReturnLoading] = useState(false);
  const [vatReturnError, setVatReturnError] = useState<string | null>(null);
  const [vatShopSalesByStore, setVatShopSalesByStore] = useState<any[]>([]);
  const [vatShopSalesExpanded, setVatShopSalesExpanded] = useState(false);
  const [vatOtherIncomeDetail, setVatOtherIncomeDetail] = useState<any[]>([]);
  const [vatOtherIncomeExpanded, setVatOtherIncomeExpanded] = useState(false);

  async function loadSuppliers() {
    const { data } = await supabase.rpc('get_suppliers');
    if (data) setSuppliers(data.map((r: any) => r.supplier));
  }

  // PostgREST caps each response at 1,000 rows, so page through large reports
  async function rpcAll(fn: string, params: Record<string, any>) {
    const PAGE = 1000;
    let all: any[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase.rpc(fn, params).range(from, from + PAGE - 1);
      if (error) return { data: null, error };
      all = all.concat(data || []);
      if (!data || data.length < PAGE) break;
    }
    return { data: all, error: null };
  }

  async function fetchSupplierReport() {
    setSupplierLoading(true);
    setSupplierError(null);
    const { data, error } = await rpcAll('get_supplier_report', {
      start_date: startDate,
      end_date: endDate,
      supplier_param: supplierFilter === 'all' ? null : supplierFilter,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId)
    });
    if (error) setSupplierError(error.message);
    else if (data) setSupplierData(data);
    setSupplierLoading(false);
  }

  async function fetchCostTree() {
    setTreeLoading(true);
    setTreeError(null);
    const { data, error } = await rpcAll('get_supplier_report', {
      start_date: startDate,
      end_date: endDate,
      supplier_param: null,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId),
      include_projected_param: includeProjected
    });
    if (error) setTreeError(error.message);
    else if (data) setTreeData(data);
    setTreeLoading(false);
  }

  async function fetchOtherIncomeTree() {
    setOtherIncomeTreeLoading(true);
    setOtherIncomeTreeError(null);
    const { data, error } = await rpcAll('get_other_income_report', {
      start_date: startDate,
      end_date: endDate,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId)
    });
    if (error) setOtherIncomeTreeError(error.message);
    else if (data) setOtherIncomeTreeData(data);
    setOtherIncomeTreeLoading(false);
  }

  async function fetchVatReturn() {
    setVatReturnLoading(true);
    setVatReturnError(null);
    const vatStart = vatQuarter;
    const vatEnd = quarterEndFromStart(vatQuarter);
    const branch_id_param = branchId === 'all' ? null : parseInt(branchId);
    const [returnRes, storeRes, otherIncomeRes] = await Promise.all([
      supabase.rpc('get_vat_return_report', { start_date: vatStart, end_date: vatEnd, branch_id_param }),
      supabase.rpc('get_vat_shop_sales_by_store', { start_date: vatStart, end_date: vatEnd, branch_id_param }),
      supabase.rpc('get_other_income_report', { start_date: vatStart, end_date: vatEnd, branch_id_param }),
    ]);
    if (returnRes.error) setVatReturnError(returnRes.error.message);
    else if (returnRes.data) setVatReturnData(returnRes.data[0] ?? null);
    if (storeRes.data) setVatShopSalesByStore(storeRes.data);
    if (otherIncomeRes.data) setVatOtherIncomeDetail(otherIncomeRes.data);
    setVatReturnLoading(false);
  }

  async function loadBranches() {
    // The actual Supabase table is "Stores" (Store_code / Store_Name), not
    // "branches" -- aliasing Store_Name to "name" here keeps the rest of
    // this component (which expects { id, name }) unchanged.
    const { data } = await supabase.from('Stores').select('id, name:Store_Name, code:Store_code');
    if (!data) return;
    // Area Managers / Store Managers only see their assigned stores.
    // (UI-level filter -- the real enforcement happens server-side once
    // the RLS/RPC cutover is done.)
    if (auth.isFullAccess) {
      setBranches(data);
    } else {
      setBranches(data.filter((b: any) => auth.storeNames.includes(b.name)));
    }
  }

  async function fetchReport() {
    setLoading(true);
    setErrorMsg(null);
    const { data, error } = await supabase.rpc('get_sales_report', {
      start_date: startDate,
      end_date: endDate,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId),
      include_projected_param: includeProjected,
      include_refit_budget_param: includeRefitBudget,
      include_other_income_param: includeOtherIncome,
      include_stock_param: includeStock
    });
    if (error) setErrorMsg(error.message);
    else if (data) setReportData(data);
    setLoading(false);
  }

  async function fetchWeeklyReport() {
    setLoading(true);
    setErrorMsg(null);
    setExpandedWeek(null);
    setDailySalesByWeek({});
    setDailySalesError({});
    const { data, error } = await supabase.rpc('get_sales_report_weekly', {
      start_date: startDate,
      end_date: endDate,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId),
      include_projected_param: includeProjected,
      include_refit_budget_param: includeRefitBudget,
      include_other_income_param: includeOtherIncome
    });
    if (error) setErrorMsg(error.message);
    else if (data) setWeeklyData(data);
    setLoading(false);
  }

  // Loads the day-by-day sales breakdown for the tapped week AND the 2
  // weeks immediately before it (3 weeks total), so you can compare the
  // week you tapped against recent trend. Cached per week_start so
  // re-opening a row you already expanded doesn't re-fetch.
  async function fetchDailySalesForWeek(weekStart: string, weekEnd: string) {
    if (dailySalesByWeek[weekStart]) return;
    setDailySalesLoading(prev => ({ ...prev, [weekStart]: true }));
    setDailySalesError(prev => ({ ...prev, [weekStart]: null }));
    const extendedStart = shiftDate(weekStart, -14); // 2 weeks (14 days) before the tapped week's start
    const { data, error } = await supabase.rpc('get_sales_report_daily', {
      start_date: extendedStart,
      end_date: weekEnd,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId)
    });
    if (error) setDailySalesError(prev => ({ ...prev, [weekStart]: error.message }));
    else if (data) setDailySalesByWeek(prev => ({ ...prev, [weekStart]: data }));
    setDailySalesLoading(prev => ({ ...prev, [weekStart]: false }));
  }

  // Splits the flat 3-week daily array into 3 labelled buckets: the 2 weeks
  // before the tapped week, and the tapped week itself.
  function groupDailyIntoWeeks(rows: any[], weekStart: string, weekEnd: string) {
    const week1Start = shiftDate(weekStart, -14);
    const week2Start = shiftDate(weekStart, -7);
    const buckets = [
      { label: `Week of ${week1Start} – ${shiftDate(week2Start, -1)}`, rows: [] as any[] },
      { label: `Week of ${week2Start} – ${shiftDate(weekStart, -1)}`, rows: [] as any[] },
      { label: `Tapped week: ${weekStart} – ${weekEnd}`, rows: [] as any[] },
    ];
    for (const r of rows) {
      if (r.day < week2Start) buckets[0].rows.push(r);
      else if (r.day < weekStart) buckets[1].rows.push(r);
      else buckets[2].rows.push(r);
    }
    return buckets;
  }

  // Tapping a week row toggles its daily breakdown open/closed, fetching
  // it the first time.
  function toggleWeekExpanded(weekStart: string, weekEnd: string) {
    if (expandedWeek === weekStart) {
      setExpandedWeek(null);
      return;
    }
    setExpandedWeek(weekStart);
    fetchDailySalesForWeek(weekStart, weekEnd);
  }

  // Sets startDate/endDate to the bounds of the chosen period (a quarter,
  // Year End, or Year to Date). Called whenever dateMode is 'quarter' and
  // reportQuarter changes.
  function applyQuarterToRange(optionValue: string) {
    const opt = periodOptions.find(o => o.value === optionValue);
    if (!opt) return;
    setReportQuarter(opt.value);
    setStartDate(opt.start);
    setEndDate(opt.end);
  }

  async function fetchProjectionsReport() {
    setProjectionsLoading(true);
    setProjectionsError(null);
    const { data, error } = await supabase.rpc('get_projections_report', {
      start_date: startDate,
      end_date: endDate,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId),
      include_stock_param: includeStock
    });
    if (error) setProjectionsError(error.message);
    else if (data) setProjectionsData(data);
    setProjectionsLoading(false);
  }

  async function fetchProjectionsWeeklyReport() {
    setProjectionsLoading(true);
    setProjectionsError(null);
    const { data, error } = await supabase.rpc('get_projections_report_weekly', {
      start_date: startDate,
      end_date: endDate,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId)
    });
    if (error) setProjectionsError(error.message);
    else if (data) setProjectionsWeeklyData(data);
    setProjectionsLoading(false);
  }

  async function fetchWagesDetail() {
    setWagesLoading(true);
    setWagesError(null);
    const { data, error } = await supabase.rpc('get_wages_detail_monthly', {
      start_date: startDate,
      end_date: endDate,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId)
    });
    if (error) setWagesError(error.message);
    else if (data) setWagesData(data);
    setWagesLoading(false);
  }

  async function fetchBudgetStatus() {
    setBudgetLoading(true);
    setBudgetError(null);
    const { data, error } = await supabase.rpc('get_hours_budget_status', {
      quarter_start_param: budgetQuarter,
      branch_id_param: branchId === 'all' ? null : parseInt(branchId)
    });
    if (error) setBudgetError(error.message);
    else if (data) setBudgetStatus(data);
    setBudgetLoading(false);
  }

  // Saved rows for one date -> the editable entry grid (strings for the inputs).
  function buildStockForm(date: string, rows: any[]) {
    const form: Record<string, Record<string, StockFields>> = {};
    for (const r of rows) {
      if (r.stock_date !== date) continue;
      if (!form[r.store_name]) form[r.store_name] = {};
      form[r.store_name][r.department] = {
        cost: String(r.cost ?? ''), cost_vat: String(r.cost_vat ?? ''),
        retail: String(r.retail ?? ''), retail_vat: String(r.retail_vat ?? ''),
      };
    }
    return form;
  }

  async function loadStock(dateForForm?: string) {
    setStockLoading(true);
    setStockError(null);
    const { data, error } = await supabase
      .from('stock_value')
      .select('*')
      .order('stock_date', { ascending: false })
      .range(0, 4999);
    if (error) setStockError(error.message);
    else if (data) {
      setStockRows(data);
      setStockForm(buildStockForm(dateForForm || stockDate, data));
    }
    // Weekly turnover (net sales ex VAT) used for "weeks stock in hand":
    //  - per stock count: the last complete week up to that count's date
    //  - per store: the latest complete week of sales
    const { data: cover } = await supabase.rpc('get_stock_cover');
    if (cover) {
      const m: Record<string, number> = {};
      const w: Record<string, string> = {};
      for (const c of cover) {
        m[`${c.store_name}|${c.stock_date}`] = Number(c.week_turnover || 0);
        w[`${c.store_name}|${c.stock_date}`] = `${c.week_start} to ${c.week_end}`;
      }
      setStockCover(m);
      setStockCoverWeek(w);
    }
    const { data: cvd } = await supabase.rpc('get_stock_cover_by_dept');
    if (cvd) {
      const m: Record<string, number> = {};
      for (const c of cvd) m[`${c.store_name}|${c.stock_date}|${c.department}`] = Number(c.week_turnover || 0);
      setStockCoverDept(m);
    }
    setStockLoading(false);
  }

  async function loadAttention() {
    const fmt = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const d = new Date();
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - 7);
    const wkStart = fmt(d);
    d.setDate(d.getDate() + 6);
    const wkEnd = fmt(d);
    const calls: any[] = [
      supabase.rpc('get_data_freshness'),
      supabase.rpc('get_projections_report', { start_date: wkStart, end_date: wkEnd, branch_id_param: null, include_stock_param: false }),
    ];
    if (auth.isFullAccess) calls.push(supabase.rpc('get_main_account_forecast', { p_days: 28 }));
    try {
      const [fr, pr, fc] = await Promise.all(calls);
      const f = fr && fr.data && fr.data[0] ? fr.data[0] : null;
      setAttn({
        sales: f ? f.last_sales : null,
        costs: f ? f.last_costs : null,
        proj: pr && pr.data ? pr.data : [],
        wkStart, wkEnd,
        fc: fc && fc.data ? fc.data : [],
      });
    } catch {
      setAttn(null);
    }
  }

  useEffect(() => {
    if (auth.loading || !auth.userId) return;
    loadAttention();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.loading, auth.userId, auth.isFullAccess]);

  async function loadCash() {
    setCashLoading(true);
    setCashError(null);
    const [sch, fc, bal, adj, sas] = await Promise.all([
      supabase.rpc('get_direct_debit_schedule'),
      supabase.rpc('get_main_account_forecast', { p_days: 56 }),
      supabase.from('bank_balance').select('*').order('as_at', { ascending: false }).order('id', { ascending: false }).limit(1),
      supabase.from('cash_adjustments').select('*').order('adj_date', { ascending: true }),
      supabase.from('second_account_setaside').select('*').order('id', { ascending: false }).limit(1),
    ]);
    const err = sch.error || fc.error || bal.error || adj.error || sas.error;
    if (err) setCashError(err.message);
    setDdSchedule(sch.data || []);
    setForecastRows(fc.data || []);
    setBankBal(bal.data && bal.data.length ? bal.data[0] : null);
    setAdjRows(adj.data || []);
    setSasSaved(sas.data && sas.data.length ? sas.data[0] : null);
    setDdDetail({});
    setDdExpanded({});
    setCashLoading(false);
  }

  async function toggleDdDetail(date: string, supplier: string) {
    const key = `${date}|${supplier}`;
    setDdExpanded((p) => ({ ...p, [key]: !p[key] }));
    if (!ddDetail[key]) {
      const { data } = await supabase.rpc('get_direct_debit_detail', { p_collection: date, p_supplier: supplier });
      if (data) setDdDetail((p) => ({ ...p, [key]: data }));
    }
  }

  async function saveBalance() {
    const v = parseFloat(String(balInput).replace(/[£,\s]/g, ''));
    if (Number.isNaN(v)) { setCashMsg('Enter the bank balance as a number.'); return; }
    if (!balDate) { setCashMsg('Choose the date the balance is as at.'); return; }
    const { error } = await supabase.from('bank_balance').insert({ balance: v, as_at: balDate, note: balNote || null });
    if (error) { setCashMsg(`Failed to save: ${error.message}`); return; }
    setCashMsg('Balance saved.');
    setBalInput('');
    setBalNote('');
    await loadCash();
  }

  async function saveSetAside(clear: boolean) {
    if (clear) {
      const { error } = await supabase.from('second_account_setaside').delete().gt('id', 0);
      if (error) { setCashMsg(`Failed: ${error.message}`); return; }
      setCashMsg('Back to the automatic estimate.');
    } else {
      const v = parseFloat(String(sasInput).replace(/[£,\s]/g, ''));
      if (Number.isNaN(v) || v < 0) { setCashMsg('Enter the weekly amount as a number.'); return; }
      const { error } = await supabase.from('second_account_setaside').insert({ weekly_amount: v });
      if (error) { setCashMsg(`Failed to save: ${error.message}`); return; }
      setCashMsg('Weekly set-aside saved.');
      setSasInput('');
    }
    await loadCash();
  }

  async function addAdjustment() {
    const v = parseFloat(String(adjAmt).replace(/[£,\s]/g, ''));
    if (Number.isNaN(v) || v === 0) { setCashMsg('Enter the adjustment amount as a number.'); return; }
    if (!adjDesc.trim()) { setCashMsg('Add a short description for the adjustment.'); return; }
    const { error } = await supabase.from('cash_adjustments').insert({
      adj_date: adjDate, description: adjDesc.trim(), amount: adjDir === 'out' ? -Math.abs(v) : Math.abs(v),
    });
    if (error) { setCashMsg(`Failed to save: ${error.message}`); return; }
    setCashMsg('Adjustment added.');
    setAdjDesc('');
    setAdjAmt('');
    await loadCash();
  }

  async function deleteAdjustment(id: number) {
    if (!window.confirm('Delete this adjustment?')) return;
    const { error } = await supabase.from('cash_adjustments').delete().eq('id', id);
    if (error) setCashMsg(`Failed to delete: ${error.message}`);
    else await loadCash();
  }

  function changeStockDate(value: string) {
    setStockDate(value);
    setStockForm(buildStockForm(value, stockRows));
    setStockMsg(null);
  }

  // Fill the entry grid from rows pasted out of the EPOS stock report.
  function applyStockPaste(textArg?: string) {
    const text = typeof textArg === 'string' ? textArg : stockPaste;
    const { rows, date } = parseEposStockPaste(text);
    if (rows.length === 0) {
      const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
      setStockPasteMsg({
        ok: false,
        text:
          `Couldn't find any stock rows in what you pasted (${lines.length} line${lines.length === 1 ? '' : 's'} received). ` +
          'Copy the data rows from the EPOS stock report (each row has a department such as 1001 GROCERY, then yes/no, then the figures) and paste them again.',
      });
      return;
    }
    const fallbackStore = stockStore || (stockStores[0]?.name ?? '');
    const useDate = date || stockDate;
    const base = date && date !== stockDate ? buildStockForm(date, stockRows) : stockForm;
    const next: Record<string, Record<string, StockFields>> = {};
    Object.keys(base).forEach((k) => { next[k] = { ...base[k] }; });
    const unknown = new Set<string>();
    const touched = new Set<string>();
    let used = 0;
    let noShop = 0;
    for (const r of rows) {
      let storeName: string | null = null;
      if (r.shop === '') {
        storeName = fallbackStore || null;
        noShop++;
      } else {
        const store = branches.find((b: any) => String(b.code).trim() === r.shop);
        if (store) storeName = store.name;
        else unknown.add(r.shop);
      }
      if (!storeName) continue;
      if (!next[storeName]) next[storeName] = {};
      next[storeName][r.dept] = {
        cost: r.cost.toFixed(2), cost_vat: r.costVat.toFixed(2),
        retail: r.retail.toFixed(2), retail_vat: r.retailVat.toFixed(2),
      };
      touched.add(storeName);
      used++;
    }
    if (used === 0) {
      setStockPasteMsg({
        ok: false,
        text: `Read ${rows.length} rows but none matched a store (shop number${unknown.size === 1 ? '' : 's'} ${Array.from(unknown).join(', ')}). Check the shop numbers match your Stores list.`,
      });
      return;
    }
    setStockDate(useDate);
    setStockForm(next);
    if (touched.size > 0) setStockStore(Array.from(touched)[0]);
    setStockPasteMsg({
      ok: true,
      warn: noShop > 0 || !date,
      text:
        `✓ Read ${used} category rows for ${Array.from(touched).join(', ')} as at ${useDate}.` +
        (date ? '' : ` ⚠ No date was in what you pasted, so check the Stock date above is the day the stock was counted.`) +
        (noShop > 0 ? ` ⚠ No shop number was pasted, so these went under ${fallbackStore} — if that's the wrong store, use "Clear this store's entries", pick the right store in the Store box and paste again.` : '') +
        ' Check the grid below, then press Save stock.' +
        (unknown.size ? ` Skipped unknown shop number${unknown.size === 1 ? '' : 's'}: ${Array.from(unknown).join(', ')}.` : ''),
    });
    setStockMsg(null);
  }

  async function saveStock() {
    const toNum = (v: string) => parseFloat(String(v).replace(/,/g, ''));
    if (!stockDate) { setStockMsg('Please choose the date the stock was counted.'); return; }
    const out: any[] = [];
    Object.keys(stockForm).forEach((store) => {
      Object.keys(stockForm[store]).forEach((dept) => {
        const f = stockForm[store][dept];
        if (!f || (f.cost === '' && f.cost_vat === '' && f.retail === '' && f.retail_vat === '')) return;
        out.push({
          store_name: store,
          stock_date: stockDate,
          department: dept,
          cost: f.cost === '' ? 0 : toNum(f.cost),
          cost_vat: f.cost_vat === '' ? 0 : toNum(f.cost_vat),
          retail: f.retail === '' ? 0 : toNum(f.retail),
          retail_vat: f.retail_vat === '' ? 0 : toNum(f.retail_vat),
          updated_at: new Date().toISOString(),
        });
      });
    });
    if (out.length === 0) { setStockMsg('Enter some figures first.'); return; }
    if (out.some((r) => [r.cost, r.cost_vat, r.retail, r.retail_vat].some((n) => Number.isNaN(n)))) {
      setStockMsg('One of the figures is not a valid number.');
      return;
    }
    setStockSaving(true);
    setStockMsg(null);
    const { error } = await supabase.from('stock_value').upsert(out, { onConflict: 'store_name,stock_date,department' });
    if (error) {
      setStockMsg(`Failed to save: ${error.message}`);
    } else {
      const storeCount = new Set(out.map((r) => r.store_name)).size;
      setStockMsg(`Saved ${out.length} category figures for ${storeCount} store${storeCount === 1 ? '' : 's'} as at ${stockDate}.`);
      await loadStock(stockDate);
    }
    setStockSaving(false);
  }

  async function deleteStockSnapshot(store: string, date: string) {
    if (!window.confirm(`Delete all of ${store}'s stock figures dated ${date}?`)) return;
    const { error } = await supabase.from('stock_value').delete().eq('store_name', store).eq('stock_date', date);
    if (error) setStockMsg(`Failed to delete: ${error.message}`);
    else await loadStock();
  }

  async function saveBudget() {
    if (!budgetFormStore || budgetFormHours === '') return;
    setBudgetSaving(true);
    setBudgetSaveMsg(null);
    const hoursNum = parseFloat(budgetFormHours);
    const { error } = await supabase
      .from('hours_budget')
      .upsert(
        { store_name: budgetFormStore, quarter_start: budgetQuarter, budget_hours: hoursNum },
        { onConflict: 'store_name,quarter_start' }
      );
    if (error) {
      setBudgetSaveMsg(`Failed to save: ${error.message}`);
    } else {
      setBudgetSaveMsg(`Saved ${hoursNum} budgeted hours for ${budgetFormStore}.`);
      setBudgetFormHours('');
      fetchBudgetStatus();
    }
    setBudgetSaving(false);
  }

  useEffect(() => {
    if (auth.loading) return; // wait until role + store access are known
    loadBranches();
    loadSuppliers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.loading, auth.isFullAccess, auth.storeNames.join(',')]);

  // On first load, apply the saved default Start Date (if one was set in
  // an earlier visit) instead of the hardcoded fallback.
  useEffect(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem(DEFAULT_START_DATE_KEY) : null;
    if (saved) {
      setSavedDefaultStartDate(saved);
      setDefaultStartDateDraft(saved);
      setStartDate(saved);
    }
  }, []);

  // Refit Budget defaults to ON. Only an explicit "false" previously saved
  // turns it off -- any other stored value (or none at all) leaves it on.
  useEffect(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem(INCLUDE_REFIT_BUDGET_KEY) : null;
    if (saved === 'false') setIncludeRefitBudget(false);
  }, []);

  function toggleIncludeRefitBudget() {
    const next = !includeRefitBudget;
    setIncludeRefitBudget(next);
    localStorage.setItem(INCLUDE_REFIT_BUDGET_KEY, String(next));
  }

  // Other Operating Income defaults to OFF. Only an explicit "true"
  // previously saved turns it on -- any other stored value (or none at
  // all) leaves it off.
  useEffect(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem(INCLUDE_OTHER_INCOME_KEY) : null;
    if (saved === 'true') setIncludeOtherIncome(true);
  }, []);

  useEffect(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem(INCLUDE_STOCK_KEY) : null;
    if (saved === 'false') setIncludeStock(false);
  }, []);

  function toggleIncludeStock() {
    const next = !includeStock;
    setIncludeStock(next);
    localStorage.setItem(INCLUDE_STOCK_KEY, String(next));
  }

  function toggleIncludeOtherIncome() {
    const next = !includeOtherIncome;
    setIncludeOtherIncome(next);
    localStorage.setItem(INCLUDE_OTHER_INCOME_KEY, String(next));
  }

  useEffect(() => {
    if (tab !== 'overview') return;
    if (viewMode === 'weekly') fetchWeeklyReport();
    else fetchReport();
  }, [tab, startDate, endDate, branchId, viewMode, includeProjected, includeRefitBudget, includeOtherIncome, includeStock]);

  useEffect(() => {
    if (tab === 'wages') fetchWagesDetail();
  }, [tab, startDate, endDate, branchId]);

  useEffect(() => {
    if (tab === 'stock') loadStock();
    if (tab === 'cash' && auth.isFullAccess) loadCash();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, auth.isFullAccess]);

  useEffect(() => {
    if (tab !== 'projections') return;
    if (projectionsViewMode === 'weekly') fetchProjectionsWeeklyReport();
    else fetchProjectionsReport();
  }, [tab, startDate, endDate, branchId, projectionsViewMode, includeStock]);

  useEffect(() => {
    if (tab === 'budget') fetchBudgetStatus();
  }, [tab, budgetQuarter, branchId]);

  useEffect(() => {
    if (tab === 'suppliers') fetchSupplierReport();
  }, [tab, startDate, endDate, branchId, supplierFilter]);

  useEffect(() => {
    if (tab === 'tree') fetchCostTree();
  }, [tab, startDate, endDate, branchId, includeProjected]);

  useEffect(() => {
    if (tab === 'other_income') fetchOtherIncomeTree();
  }, [tab, startDate, endDate, branchId]);

  useEffect(() => {
    if (tab === 'vat_return') fetchVatReturn();
  }, [tab, vatQuarter, branchId]);

  function saveDefaultStartDate() {
    localStorage.setItem(DEFAULT_START_DATE_KEY, defaultStartDateDraft);
    setSavedDefaultStartDate(defaultStartDateDraft);
    setStartDate(defaultStartDateDraft);
  }

  function clearDefaultStartDate() {
    localStorage.removeItem(DEFAULT_START_DATE_KEY);
    setSavedDefaultStartDate(null);
    setDefaultStartDateDraft(FALLBACK_START_DATE);
  }

  // Format a number as GBP, e.g. 12345.6 -> "£12,345.60"
  const formatGBP = (n: number) =>
    new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(n);

  const formatHours = (n: number) =>
    new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 }).format(n || 0);

  // Format an ISO date as "Mon 24 Aug" for the daily breakdown under a week.
  const formatDayLabel = (isoDate: string) =>
    new Date(isoDate + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

  // Shifts an ISO date string by N days (negative = earlier). Done in UTC
  // so it's immune to the browser's local timezone -- this must land on
  // exactly the same day the server's week boundaries use, or the "week
  // starts Saturday" grouping drifts by a day during BST.
  const shiftDate = (isoDate: string, days: number) => {
    const d = new Date(isoDate + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };

  // 📥 Function to Convert Data and Download CSV File
  const downloadCSV = () => {
    const activeData = viewMode === 'weekly' ? weeklyData : reportData;
    if (activeData.length === 0) return;

    const headers = [viewMode === 'weekly' ? 'Week' : 'Branch Name'];
    if (showSales) headers.push('Total Sales');
    if (showCosts) headers.push('Total Costs');
    if (showGrossProfit) headers.push('Gross Profit %');
    if (showProfit) headers.push('Net Profit');

    const csvRows = [headers.join(',')];

    for (const row of activeData) {
      const label = viewMode === 'weekly' ? `${row.week_start} to ${row.week_end}` : row.branch_name;
      const values = [ `"${label.replace(/"/g, '""')}"` ];
      if (showSales) values.push(row.total_sales);
      if (showCosts) values.push(row.total_costs);
      if (showGrossProfit) values.push(row.gross_profit_pct);
      if (showProfit) values.push(row.net_profit);
      csvRows.push(values.join(','));
    }

    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');

    link.setAttribute('href', url);
    link.setAttribute('download', `sales_report_${startDate}_to_${endDate}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Format an ISO date (the 1st of a month) as "August 2026" for the Wages
  // & Hours tab, which is grouped by calendar month (wages are paid
  // monthly).
  const formatMonthLabel = (isoDate: string) =>
    new Date(isoDate + 'T00:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

  const formatPct = (v: any) => (v == null || v === '' ? '—' : `${Number(v).toFixed(1)}%`);

  // Direct debits still to come (today onwards)
  const nextDd = useMemo(() => {
    const t = todayStr();
    return ddSchedule.filter((r: any) => r.collection_date >= t);
  }, [ddSchedule]);

  // Automatic estimate of what the second account needs per week (next 7 days of the forecast)
  const sasSuggested = useMemo(() => {
    const rows = forecastRows.slice(0, 7);
    if (rows.length === 0) return null;
    const sum = (k: string) => rows.reduce((a: number, r: any) => a + Number(r[k]), 0) * (7 / rows.length);
    return { vat: sum('setaside_vat'), wages: sum('setaside_wages'), mgmt: sum('setaside_mgmt'), rent: sum('setaside_rent') };
  }, [forecastRows]);

  // Cash forecast shaped for the table: weekly blocks of 7 days, or day by day
  const forecastView = useMemo(() => {
    const shape = (key: string, label: string, r: any) => ({
      key, label,
      takings: Number(r.takings_gross), setaside: Number(r.takings_gross) - Number(r.main_in),
      mainIn: Number(r.main_in), dd: Number(r.dd_out), cash: Number(r.cash_suppliers), other: Number(r.other_suppliers),
      adj: Number(r.adjustments), closing: Number(r.closing_balance), low: Number(r.closing_balance),
      est: !!(r.takings_est || r.dd_est || r.other_est),
    });
    if (forecastDaily) return forecastRows.map((r: any) => shape(r.fday, formatDayLabel(r.fday), r));
    const weeks: any[] = [];
    forecastRows.forEach((r: any, i: number) => {
      const d = shape(r.fday, '', r);
      const w = Math.floor(i / 7);
      if (!weeks[w]) weeks[w] = { ...d, key: r.fday, label: `${formatDayLabel(r.fday)} – `, takings: 0, setaside: 0, mainIn: 0, dd: 0, cash: 0, other: 0, adj: 0, low: Infinity, est: false };
      const x = weeks[w];
      x.label = `${formatDayLabel(weeks[w].key)} – ${formatDayLabel(r.fday)}`;
      x.takings += d.takings; x.setaside += d.setaside; x.mainIn += d.mainIn; x.dd += d.dd; x.cash += d.cash; x.other += d.other; x.adj += d.adj;
      x.closing = d.closing; x.low = Math.min(x.low, d.low); x.est = x.est || d.est;
    });
    return weeks;
  }, [forecastRows, forecastDaily]);

  const forecastLow = useMemo(() => {
    let low: any = null;
    for (const r of forecastRows) if (!low || Number(r.closing_balance) < Number(low.closing_balance)) low = r;
    return low;
  }, [forecastRows]);

  const firstShortfall = useMemo(() => forecastRows.find((r: any) => Number(r.closing_balance) < 0) || null, [forecastRows]);

  // Stores that hold stock (Central Costs doesn't).
  const stockStores = useMemo(
    () => branches.filter((b: any) => String(b.name).trim() !== 'Central Costs'),
    [branches]
  );

  // Margin on the shelf = (retail ex VAT - cost) / retail ex VAT, where
  // retail ex VAT = Retail - Retail VAT.
  const stockMargin = (r: any) => {
    const retailEx = Number(r.retail || 0) - Number(r.retail_vat || 0);
    return retailEx > 0 ? ((retailEx - Number(r.cost || 0)) / retailEx) * 100 : null;
  };

  // Weeks stock in hand = stock at retail ex VAT (Retail - Retail VAT) divided
  // by the store's weekly turnover (net sales ex VAT).
  const stockWeeks = (r: any) => {
    const retailEx = Number(r.retail || 0) - Number(r.retail_vat || 0);
    const t = Number(r.turnover || 0);
    return t > 0 ? retailEx / t : null;
  };
  const formatWeeks = (w: number | null) => (w == null ? '—' : `${w.toFixed(1)} wks`);

  // Weeks stock in hand for one department = its stock at retail ex VAT divided
  // by that department's weekly net sales ex VAT. Returns a reason when it
  // can't be worked out (e.g. the stock report gives no retail value).
  const deptWeeks = (it: any, turnover: number | undefined) => {
    const retailEx = Number(it.retail || 0) - Number(it.retail_vat || 0);
    if (retailEx <= 0) return { weeks: null as number | null, note: 'The stock report gives no retail value for this department' };
    if (turnover == null || turnover <= 0) return { weeks: null as number | null, note: 'No sales in this department in that week' };
    return { weeks: retailEx / turnover, note: '' };
  };

  const formatDateGB = (iso: string) =>
    new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

  // Items for the needs-attention strip
  const attnItems = useMemo(() => {
    const items: { level: 'red' | 'amber' | 'info'; text: string }[] = [];
    if (!attn) return items;
    const daysAgo = (ds: string) => Math.round((new Date(todayStr()).getTime() - new Date(ds).getTime()) / 86400000);
    if (attn.fc && attn.fc.length) {
      const short = attn.fc.find((r: any) => Number(r.closing_balance) < 0);
      if (short) items.push({ level: 'red', text: `Main account is forecast to go overdrawn from ${formatDayLabel(short.fday)} (${formatGBP(Number(short.closing_balance))}).` });
      const dd = attn.fc.find((r: any) => Number(r.dd_out) > 0);
      if (dd) items.push({ level: 'info', text: `Next Co-op direct debit: ${formatGBP(Number(dd.dd_out))} on ${formatDayLabel(dd.fday)}${dd.dd_est ? ' (estimate)' : ''}.` });
    }
    if (attn.sales && daysAgo(attn.sales) > 2) items.push({ level: 'amber', text: `Sales only loaded to ${formatDateGB(attn.sales)}.` });
    if (attn.costs && daysAgo(attn.costs) > 5) items.push({ level: 'amber', text: `Costs only loaded to ${formatDateGB(attn.costs)}, so recent margins may be overstated.` });
    const costsCoverWeek = !!attn.costs && attn.costs >= attn.wkEnd;
    const flagged: string[] = [];
    for (const r of attn.proj || []) {
      if (!(Number(r.projected_turnover) > 0)) continue;
      const bits: string[] = [];
      if (r.sales_variance_pct != null && Number(r.sales_variance_pct) <= ATTN_SALES_VAR_PCT) bits.push(`sales ${r.sales_variance_pct}% vs projection`);
      if (costsCoverWeek && r.gp_variance_pct != null && Number(r.gp_variance_pct) <= ATTN_GP_VAR_PTS) bits.push(`gross profit ${r.gp_variance_pct} pts vs projection`);
      if (bits.length) flagged.push(`${r.branch_name}: ${bits.join(', ')}`);
    }
    flagged.slice(0, 6).forEach((t) => items.push({ level: 'amber', text: `${t} (week ${formatDayLabel(attn.wkStart)} – ${formatDayLabel(attn.wkEnd)})` }));
    if (flagged.length > 6) items.push({ level: 'amber', text: `+${flagged.length - 6} more stores behind projection last week.` });
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attn]);

  // One snapshot = one store's count on one date, totalled across departments,
  // with the departments kept as `items` and the cost change vs that store's
  // previous count.
  const stockSnapshots = useMemo(() => {
    const m = new Map<string, any>();
    for (const r of stockRows) {
      const key = `${r.store_name}|${r.stock_date}`;
      let snap = m.get(key);
      if (!snap) {
        snap = { key, store_name: r.store_name, stock_date: r.stock_date, cost: 0, cost_vat: 0, retail: 0, retail_vat: 0, turnover: stockCover[key] ?? null, items: [] as any[], cost_change: null };
        m.set(key, snap);
      }
      snap.cost += Number(r.cost || 0);
      snap.cost_vat += Number(r.cost_vat || 0);
      snap.retail += Number(r.retail || 0);
      snap.retail_vat += Number(r.retail_vat || 0);
      snap.items.push(r);
    }
    const list = Array.from(m.values());
    const byStore = new Map<string, any[]>();
    for (const x of list) {
      if (!byStore.has(x.store_name)) byStore.set(x.store_name, []);
      byStore.get(x.store_name)!.push(x);
    }
    byStore.forEach((arr) => {
      arr.sort((a, b) => (a.stock_date < b.stock_date ? -1 : 1));
      arr.forEach((x, i) => { x.cost_change = i === 0 ? null : x.cost - arr[i - 1].cost; });
    });
    return list;
  }, [stockRows, stockCover]);

  const stockLatest = useMemo(() => {
    const latest = new Map<string, any>();
    for (const x of stockSnapshots) {
      const cur = latest.get(x.store_name);
      if (!cur || x.stock_date > cur.stock_date) latest.set(x.store_name, x);
    }
    return Array.from(latest.values()).sort((a, b) => String(a.store_name).localeCompare(String(b.store_name)));
  }, [stockSnapshots]);

  // Latest stock per store, measured against sales for the week up to its stock
  // valuation date (same week the department figures use).
  const stockLatestView = stockLatest;

  const stockHistory = useMemo(
    () =>
      [...stockSnapshots].sort((a, b) =>
        a.stock_date === b.stock_date ? String(a.store_name).localeCompare(String(b.store_name)) : a.stock_date < b.stock_date ? 1 : -1
      ),
    [stockSnapshots]
  );

  // Department rows in the entry grid: the standard EPOS departments plus any
  // others that have turned up in saved or pasted data.
  const stockDepts = useMemo(() => {
    const extra = new Set<string>();
    for (const r of stockRows) if (r.department && !DEFAULT_STOCK_DEPTS.includes(r.department)) extra.add(r.department);
    Object.values(stockForm).forEach((st) =>
      Object.keys(st).forEach((d) => { if (!DEFAULT_STOCK_DEPTS.includes(d)) extra.add(d); })
    );
    return [...DEFAULT_STOCK_DEPTS, ...Array.from(extra).sort()];
  }, [stockRows, stockForm]);

  const selectedBranchName = useMemo(() => {
    if (branchId === 'all') return null;
    const b = branches.find((x: any) => String(x.id) === String(branchId));
    return b ? b.name : null;
  }, [branchId, branches]);

  const downloadWagesCSV = () => {
    if (wagesData.length === 0) return;
    const headers = ['Month', 'Store', 'Day Hours', 'Night Hours', 'Hol Hours', 'Total Hours', 'Wages Cost', 'NI Cost', 'Pension Cost', 'Total Wage Cost', 'Wage % of Turnover'];
    const csvRows = [headers.join(',')];
    for (const row of wagesData) {
      csvRows.push([
        `"${formatMonthLabel(row.month_start)}"`,
        `"${String(row.branch_name).replace(/"/g, '""')}"`,
        row.day_hours, row.night_hours, row.hol_hours, row.total_hours,
        row.wages_cost, row.ni_cost, row.pension_cost, row.total_wage_cost,
        row.wage_pct_of_turnover ?? '',
      ].join(','));
    }
    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `wages_detail_${startDate}_to_${endDate}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const downloadProjectionsCSV = () => {
    const activeData = projectionsViewMode === 'weekly' ? projectionsWeeklyData : projectionsData;
    if (activeData.length === 0) return;
    const headers = [projectionsViewMode === 'weekly' ? 'Week' : 'Store', 'Projected Turnover', 'Actual Sales', 'Sales Variance', 'Sales Variance %', 'Projected GP %', 'Actual GP %', 'GP Variance', 'Projected Waste %', 'Projected Waste £', 'Actual Waste £', 'Actual Waste %', 'Waste Variance %', 'Actual Wage %'];
    const csvRows = [headers.join(',')];
    for (const row of activeData) {
      const label = projectionsViewMode === 'weekly' ? `${row.week_start} to ${row.week_end}` : row.branch_name;
      csvRows.push([
        `"${String(label).replace(/"/g, '""')}"`,
        row.projected_turnover, row.actual_sales, row.sales_variance, row.sales_variance_pct,
        row.projected_gp_pct, row.actual_gp_pct, row.gp_variance_pct, row.projected_waste_pct,
        row.projected_waste_value, row.actual_waste_value, row.actual_waste_pct, row.waste_variance_pct, row.actual_wage_pct ?? '',
      ].join(','));
    }
    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `projections_report_${startDate}_to_${endDate}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Aggregated projected vs actual waste across whatever's currently
  // loaded in the Projections tab (total or weekly rows), for the summary
  // card at the top of that tab.
  const wasteSummary = useMemo(() => {
    const rows = projectionsViewMode === 'weekly' ? projectionsWeeklyData : projectionsData;
    const totals = rows.reduce(
      (acc, r) => ({
        projectedValue: acc.projectedValue + Number(r.projected_waste_value || 0),
        actualValue: acc.actualValue + Number(r.actual_waste_value || 0),
        sales: acc.sales + Number(r.actual_sales || 0),
      }),
      { projectedValue: 0, actualValue: 0, sales: 0 }
    );
    const actualPct = totals.sales > 0 ? (totals.actualValue / totals.sales) * 100 : null;
    const projectedPct = totals.sales > 0 ? (totals.projectedValue / totals.sales) * 100 : null;
    return { ...totals, actualPct, projectedPct };
  }, [projectionsViewMode, projectionsWeeklyData, projectionsData]);

  // Sum of projected management fee/finance/misc currently folded into
  // Total Costs on the Overview tab (0 whenever includeProjected is false).
  const projectedExtraTotal = useMemo(() => {
    const rows = viewMode === 'weekly' ? weeklyData : reportData;
    return rows.reduce((s, r) => s + Number(r.projected_extra_costs || 0), 0);
  }, [viewMode, weeklyData, reportData]);

  const supplierTotals = useMemo(() => {
    return supplierData.reduce(
      (acc, r) => ({ total: acc.total + Number(r.total || 0), vat: acc.vat + Number(r.vat || 0) }),
      { total: 0, vat: 0 }
    );
  }, [supplierData]);

  // Sums every currently-displayed Wages & Hours row -- e.g. when "All
  // Branches" is selected, this is the grand total across every store for
  // the visible months (each row is one store's one month).
  const wagesTotals = useMemo(() => {
    return wagesData.reduce(
      (acc, r) => ({
        dayHours: acc.dayHours + Number(r.day_hours || 0),
        nightHours: acc.nightHours + Number(r.night_hours || 0),
        holHours: acc.holHours + Number(r.hol_hours || 0),
        totalHours: acc.totalHours + Number(r.total_hours || 0),
        wagesCost: acc.wagesCost + Number(r.wages_cost || 0),
        niCost: acc.niCost + Number(r.ni_cost || 0),
        pensionCost: acc.pensionCost + Number(r.pension_cost || 0),
        totalWageCost: acc.totalWageCost + Number(r.total_wage_cost || 0),
        turnover: acc.turnover + (Number(r.total_wage_cost || 0) > 0 ? Number(r.turnover || 0) : 0),
      }),
      { dayHours: 0, nightHours: 0, holHours: 0, totalHours: 0, wagesCost: 0, niCost: 0, pensionCost: 0, totalWageCost: 0, turnover: 0 }
    );
  }, [wagesData]);

  // Breakdown of the current supplier/date filter across every branch it
  // touched -- lets you see one supplier's spend by branch at a glance,
  // regardless of whether the top Store Filter is set to "All" or one store.
  const supplierByBranch = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of supplierData) {
      const store = r.store_name || 'Unknown Store';
      map.set(store, (map.get(store) || 0) + Number(r.total || 0));
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [supplierData]);

  const costTree = useMemo(() => buildCostTree(treeData), [treeData]);
  const costTreeGrandTotal = useMemo(
    () => Object.values(costTree).reduce((s, n) => s + n.total, 0),
    [costTree]
  );

  function expandAllTree() {
    const keys = new Set<string>();
    for (const [acctName, acct] of sortedEntries(costTree)) {
      const acctPath = acctName;
      keys.add(acctPath);
      for (const [deptName, dept] of sortedEntries(acct.children!)) {
        keys.add(acctPath + '::' + deptName);
      }
    }
    setExpandedNodes(keys);
  }
  function collapseAllTree() {
    setExpandedNodes(new Set());
  }

  const otherIncomeTree = useMemo(() => buildCostTree(otherIncomeTreeData), [otherIncomeTreeData]);
  const otherIncomeGrandTotal = useMemo(
    () => Object.values(otherIncomeTree).reduce((s, n) => s + n.total, 0),
    [otherIncomeTree]
  );

  function expandAllOtherIncomeTree() {
    const keys = new Set<string>();
    for (const [acctName, acct] of sortedEntries(otherIncomeTree)) {
      const acctPath = acctName;
      keys.add(acctPath);
      for (const [deptName] of sortedEntries(acct.children!)) {
        keys.add(acctPath + '::' + deptName);
      }
    }
    setExpandedOtherIncomeNodes(keys);
  }
  function collapseAllOtherIncomeTree() {
    setExpandedOtherIncomeNodes(new Set());
  }

  const downloadSupplierCSV = () => {
    if (supplierData.length === 0) return;
    const headers = ['Invoice Date', 'Supplier', 'Store', 'Invoice/Details', 'Account', 'Dept', 'Total', 'VAT'];
    const csvRows = [headers.join(',')];
    for (const row of supplierData) {
      csvRows.push([
        row.invoice_date,
        `"${String(row.supplier).replace(/"/g, '""')}"`,
        `"${String(row.store_name).replace(/"/g, '""')}"`,
        `"${String(row.details || '').replace(/"/g, '""')}"`,
        `"${String(row.account || '').replace(/"/g, '""')}"`,
        `"${String(row.dept || '').replace(/"/g, '""')}"`,
        row.total, row.vat,
      ].join(','));
    }
    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `supplier_report_${supplierFilter === 'all' ? 'all-suppliers' : supplierFilter.replace(/\s+/g, '_')}_${startDate}_to_${endDate}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // While the session is being checked, show nothing but a simple loading
  // state -- avoids a flash of dashboard content before a signed-out
  // visitor gets redirected to /login (useAuth() handles that redirect).
  if (auth.loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-b from-slate-100 to-gray-100">
        <p className="text-sm text-gray-500">Loading…</p>
      </div>
    );
  }
  if (!auth.userId) {
    return null;
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-100 to-gray-100 text-gray-800">
      <div className="sm:sticky sm:top-0 z-10 bg-gradient-to-b from-slate-100/95 to-slate-100/80 backdrop-blur-sm pt-4 sm:pt-6 pb-2">
        <div className="px-4 sm:px-6 max-w-6xl mx-auto">
          {/* HEADER SECTION */}
          <div className="flex items-center justify-end gap-3 mb-1 text-xs text-gray-500">
            <span>{auth.email}</span>
            <button
              onClick={auth.signOut}
              className="underline hover:text-gray-700"
            >
              Sign out
            </button>
          </div>
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-4">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center h-11 w-11 rounded-xl bg-blue-600 text-white text-xl shadow-sm shrink-0">📊</div>
              <div>
                <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-gray-900">Sales Dashboard</h1>
                <p className="text-xs sm:text-sm text-gray-500">Multi-store sales, cost and wages analytics</p>
              </div>
            </div>
          </div>

          {/* 🗂️ TABS: three groups, then the tabs inside the open group */}
          {(() => {
            const visible = (g: typeof TAB_GROUPS[number]) => g.tabs.filter(([key]) => key !== 'cash' || auth.isFullAccess);
            const activeGroup = TAB_GROUPS.find((g) => g.tabs.some(([key]) => key === tab)) || TAB_GROUPS[0];
            return (
              <div className="space-y-2">
                <div className="flex gap-1 bg-white p-1 rounded-xl border border-gray-200 shadow-sm w-full sm:w-fit">
                  {TAB_GROUPS.map((g) => (
                    <button
                      key={g.id}
                      onClick={() => { if (g.id !== activeGroup.id) setTab(visible(g)[0][0]); }}
                      className={`flex-1 sm:flex-none whitespace-nowrap px-3 sm:px-5 py-2.5 sm:py-2 rounded-lg text-sm font-semibold transition ${
                        activeGroup.id === g.id ? 'bg-blue-600 text-white shadow-sm' : 'text-gray-600 hover:bg-gray-100'
                      }`}
                    >
                      {g.label}
                    </button>
                  ))}
                  <button
                    onClick={() => setShowSettings(!showSettings)}
                    aria-label="Settings"
                    className={`whitespace-nowrap px-3 sm:px-4 py-2.5 sm:py-2 rounded-lg text-sm font-medium transition ${
                      showSettings ? 'bg-blue-600 text-white shadow-sm' : 'text-gray-600 hover:bg-gray-100'
                    }`}
                  >
                    ⚙️<span className="hidden sm:inline"> Settings</span>
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {visible(activeGroup).map(([key, label]) => (
                    <button
                      key={key}
                      onClick={() => setTab(key)}
                      className={`whitespace-nowrap px-3.5 py-2 rounded-full text-sm font-medium border transition ${
                        tab === key ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>
      </div>

      <div className="p-4 sm:p-6 pt-2 max-w-6xl mx-auto">

      {/* 🔔 NEEDS ATTENTION */}
      {attn && (() => {
        const warn = attnItems.filter((i) => i.level !== 'info');
        const hasRed = attnItems.some((i) => i.level === 'red');
        const tone = hasRed ? 'bg-red-50 border-red-200 text-red-800' : warn.length ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-green-50 border-green-200 text-green-800';
        return (
          <div className={`mb-4 rounded-xl border shadow-sm ${tone}`}>
            <button onClick={() => setAttnOpen(!attnOpen)} className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left" aria-expanded={attnOpen}>
              <span className="text-sm font-semibold">
                {warn.length ? `${hasRed ? '🚨' : '⚠️'} ${warn.length} ${warn.length === 1 ? 'thing needs' : 'things need'} attention` : '✅ Nothing needs attention'}
              </span>
              <span className="text-xs shrink-0">{attnOpen ? 'Hide ▴' : 'Details ▾'}</span>
            </button>
            {attnOpen && (
              <div className="px-4 pb-3 space-y-1.5 text-sm">
                {attnItems.map((i, idx) => (
                  <div key={idx} className="flex gap-2">
                    <span>{i.level === 'red' ? '🔴' : i.level === 'amber' ? '🟠' : 'ℹ️'}</span>
                    <span>{i.text}</span>
                  </div>
                ))}
                <div className="text-xs opacity-70 pt-1">
                  {attn.sales ? `Sales loaded to ${formatDateGB(attn.sales)}` : ''}{attn.sales && attn.costs ? ' · ' : ''}{attn.costs ? `Costs loaded to ${formatDateGB(attn.costs)}` : ''}
                  {' · '}Store checks use last week, flagged at {ATTN_SALES_VAR_PCT}% sales or {ATTN_GP_VAR_PTS} pts gross profit below projection.
                  <button onClick={loadAttention} className="ml-2 underline">Refresh</button>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* ⚙️ SETTINGS PANEL: change the Start Date the dashboard opens with */}
      {showSettings && (
        <div className="mb-4 bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
          <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">
            Default Start Date
          </label>
          <p className="text-xs text-gray-500 mb-2">
            The dashboard will open with this as the Start Date from now on (saved in this browser only).
            {savedDefaultStartDate ? ` Currently saved: ${savedDefaultStartDate}.` : ' No default saved yet -- using the current fiscal quarter\'s start.'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={defaultStartDateDraft}
              onChange={(e) => setDefaultStartDateDraft(e.target.value)}
              className="rounded-lg border-gray-300 p-2 text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none"
            />
            <button
              onClick={saveDefaultStartDate}
              className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2 px-3 rounded-lg shadow-sm transition"
            >
              Save as Default
            </button>
            {savedDefaultStartDate && (
              <button
                onClick={clearDefaultStartDate}
                className="inline-flex items-center justify-center bg-white hover:bg-gray-50 text-gray-600 font-medium text-sm py-2 px-3 rounded-lg border border-gray-200 transition"
              >
                Clear Default
              </button>
            )}
          </div>

          {auth.canSeeRefitToggle && (
            <div className="mt-4 pt-4 border-t border-gray-100">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">
                Refit Budget
              </label>
              <p className="text-xs text-gray-500 mb-2">
                Each store's weekly Refit Budget (set per store in Stores) is included in Total Costs and Net Profit
                on Overview by default. It never appears in the Cost Tree or Suppliers tabs. Turn this off if you want
                Overview figures to exclude it.
              </p>
              <label className="flex items-center gap-2 cursor-pointer w-fit">
                <button
                  type="button"
                  role="switch"
                  aria-checked={includeRefitBudget}
                  onClick={toggleIncludeRefitBudget}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition ${includeRefitBudget ? 'bg-blue-600' : 'bg-gray-300'}`}
                >
                  <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${includeRefitBudget ? 'translate-x-6' : 'translate-x-1'}`} />
                </button>
                <span className="text-sm font-medium text-gray-700">
                  {includeRefitBudget ? 'Included in Net Profit' : 'Excluded from Net Profit'}
                </span>
              </label>
            </div>
          )}

          {auth.canSeeOtherIncomeToggle && (
            <div className="mt-4 pt-4 border-t border-gray-100">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">
                Other Operating Income
              </label>
              <p className="text-xs text-gray-500 mb-2">
                Revenue that isn't till sales (Sales Invoices / "SIN" rows, e.g. wholesale) is excluded from Net Profit
                on Overview by default. Turn this on to include it. It never affects Gross Profit %, and it has its own
                "Other Income" tab for the full breakdown regardless of this setting. Restricted to Master/Admin accounts.
              </p>
              <label className="flex items-center gap-2 cursor-pointer w-fit">
                <button
                  type="button"
                  role="switch"
                  aria-checked={includeOtherIncome}
                  onClick={toggleIncludeOtherIncome}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition ${includeOtherIncome ? 'bg-blue-600' : 'bg-gray-300'}`}
                >
                  <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${includeOtherIncome ? 'translate-x-6' : 'translate-x-1'}`} />
                </button>
                <span className="text-sm font-medium text-gray-700">
                  {includeOtherIncome ? 'Included in Net Profit' : 'Excluded from Net Profit'}
                </span>
              </label>
            </div>
          )}

          {auth.isFullAccess && (
            <div className="mt-4 pt-4 border-t border-gray-100">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">
                Stock-adjusted margins
              </label>
              <p className="text-xs text-gray-500 mb-2">
                On by default. Gross Profit uses Sales − (Opening stock + Purchases − Closing stock), using the stock counts entered on the
                Stock Value tab (at Cost, ex VAT). Turn it off to go back to sales minus the purchases booked to Cost of Sales only. Between counts the last count carries forward, so a period only
                changes when a newer count falls inside it. Net Profit moves by the same amount. Applies to the
                Overview and Projections total views (not the weekly views). Restricted to Master/Admin accounts.
              </p>
              <label className="flex items-center gap-2 cursor-pointer w-fit">
                <button
                  type="button"
                  role="switch"
                  aria-checked={includeStock}
                  onClick={toggleIncludeStock}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition ${includeStock ? 'bg-blue-600' : 'bg-gray-300'}`}
                >
                  <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition ${includeStock ? 'translate-x-6' : 'translate-x-1'}`} />
                </button>
                <span className="text-sm font-medium text-gray-700">
                  {includeStock ? 'Stock movement included in margins' : 'Stock movement not included'}
                </span>
              </label>
            </div>
          )}
        </div>
      )}

      {/* 🗓️ MOBILE & DESKTOP FRIENDLY FILTERS TOOLBAR (Store always shown; date range shown for Overview/Wages) */}
      <div className={`grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4 bg-white p-4 rounded-xl border border-gray-200 shadow-sm ${tab === 'cash' ? 'hidden' : ''}`}>
        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">Store Filter</label>
          <select value={branchId} onChange={(e) => setBranchId(e.target.value)} className="w-full rounded-lg border-gray-300 p-2 text-base sm:text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none">
            <option value="all">All Branches Combined</option>
            {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
        {tab !== 'budget' ? (
          <div className="sm:col-span-2">
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500">
                {dateMode === 'quarter' ? 'Period' : 'Date Range'}
              </label>
              <div className="flex gap-1 bg-gray-100 rounded-md p-0.5">
                <button
                  type="button"
                  onClick={() => setDateMode('range')}
                  className={`text-xs font-medium px-2 py-0.5 rounded transition ${dateMode === 'range' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500'}`}
                >
                  Range
                </button>
                <button
                  type="button"
                  onClick={() => { setDateMode('quarter'); applyQuarterToRange(reportQuarter); }}
                  className={`text-xs font-medium px-2 py-0.5 rounded transition ${dateMode === 'quarter' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500'}`}
                >
                  Quarter / Year
                </button>
              </div>
            </div>
            {dateMode === 'range' ? (
              <div className="flex items-center w-full rounded-lg border border-gray-300 bg-white focus-within:ring-2 focus-within:ring-blue-500 overflow-hidden">
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  max={endDate}
                  aria-label="Start Date"
                  className="flex-1 min-w-0 p-2 text-base sm:text-sm border-0 focus:ring-0 focus:outline-none bg-transparent"
                />
                <span className="px-2 text-gray-400 text-sm select-none">to</span>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  min={startDate}
                  aria-label="End Date"
                  className="flex-1 min-w-0 p-2 text-base sm:text-sm border-0 focus:ring-0 focus:outline-none bg-transparent"
                />
              </div>
            ) : null}
            {dateMode === 'range' && includeProjected && (
              <p className="text-xs text-gray-400 mt-1">
                Range reaches today -- projected management fee, finance costs and misc are included in Total Costs and the Cost Tree until actuals are invoiced.
              </p>
            )}
            {dateMode === 'quarter' && (
              <div>
                <select
                  value={reportQuarter}
                  onChange={(e) => applyQuarterToRange(e.target.value)}
                  className="w-full rounded-lg border-gray-300 p-2 text-base sm:text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none"
                >
                  <optgroup label="Year">
                    {yearOptions.map(q => <option key={q.value} value={q.value}>{q.label}</option>)}
                  </optgroup>
                  <optgroup label="Quarter">
                    {quarterPeriodOptions.map(q => <option key={q.value} value={q.value}>{q.label}</option>)}
                  </optgroup>
                </select>
                <p className="text-xs text-gray-400 mt-1">
                  Runs {startDate} to {endDate}.{' '}
                  {includeProjected
                    ? 'Still in progress -- projected management fee, finance costs and misc are included in Total Costs and the Cost Tree until actuals are invoiced.'
                    : 'Complete -- figures reflect actuals only.'}
                </p>
              </div>
            )}
          </div>
        ) : (
          <div className="sm:col-span-2">
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">Quarter</label>
            <select value={budgetQuarter} onChange={(e) => setBudgetQuarter(e.target.value)} className="w-full rounded-lg border-gray-300 p-2 text-base sm:text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none">
              {quarterOptions.map(q => <option key={q.value} value={q.value}>{q.label}</option>)}
            </select>
          </div>
        )}
      </div>

      {tab === 'suppliers' && (
        <div className="mb-4 bg-white p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="sm:col-span-2">
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">Supplier</label>
            <select value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)} className="w-full rounded-lg border-gray-300 p-2 text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none">
              <option value="all">All Suppliers</option>
              {suppliers.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="flex items-end">
            <p className="text-xs text-gray-400">
              Dates above filter by invoice date (the date on each Costs line). Pick a single day by setting Start and End the same, or a range.
            </p>
          </div>
        </div>
      )}

      {tab === 'overview' && (
        <>
          {projectedExtraTotal > 0 && (
            <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
              🔮 Projected Costs included
            </div>
          )}
          {!includeRefitBudget && (
            <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
              🛠️ Refit Budget excluded (switched off in Settings)
            </div>
          )}
          {includeOtherIncome && (
            <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
              💰 Other Operating Income included (switched on in Settings)
            </div>
          )}
          {includeStock && (
            <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
              {viewMode === 'weekly'
                ? '📦 Stock-adjusted margins are on, but only apply to the total view — the weekly view is not stock-adjusted.'
                : (() => {
                    const adj = reportData.reduce((a: number, r: any) => a + Number(r.stock_adjustment || 0), 0);
                    const n = reportData.reduce((a: number, r: any) => a + Number(r.stock_stores_adjusted || 0), 0);
                    const t = reportData.reduce((a: number, r: any) => a + Number(r.stock_stores_total || 0), 0);
                    if (n === 0) return '📦 Stock-adjusted margins are on, but no store has a stock count at both ends of this period, so nothing has been adjusted.';
                    return `📦 Stock-adjusted margins on: ${adj >= 0 ? '+' : ''}${formatGBP(adj)} stock movement applied to Gross Profit and Net Profit (${n} of ${t} stores had a stock count at both ends of this period; the rest are unadjusted).`;
                  })()}
            </div>
          )}
          {/* 🔍 FLEXIBLE COLUMN CHANGER BAR + view/download actions */}
          <div className="flex flex-wrap gap-4 sm:gap-6 mb-6 bg-white p-4 rounded-xl border border-gray-200 shadow-sm items-center text-sm">
            <span className="font-semibold text-gray-500 text-xs uppercase tracking-wider">Metrics Shown:</span>
            <label className="flex items-center gap-2 font-medium cursor-pointer"><input type="checkbox" checked={showSales} onChange={() => setShowSales(!showSales)} className="rounded text-blue-600 focus:ring-blue-500 h-4 w-4" /> Sales</label>
            <label className="flex items-center gap-2 font-medium cursor-pointer"><input type="checkbox" checked={showCosts} onChange={() => setShowCosts(!showCosts)} className="rounded text-blue-600 focus:ring-blue-500 h-4 w-4" /> Costs</label>
            <label className="flex items-center gap-2 font-medium cursor-pointer"><input type="checkbox" checked={showGrossProfit} onChange={() => setShowGrossProfit(!showGrossProfit)} className="rounded text-blue-600 focus:ring-blue-500 h-4 w-4" /> Gross Profit %</label>
            {auth.canSeeNetProfit && (
              <label className="flex items-center gap-2 font-medium cursor-pointer"><input type="checkbox" checked={showProfit} onChange={() => setShowProfit(!showProfit)} className="rounded text-blue-600 focus:ring-blue-500 h-4 w-4" /> Profit</label>
            )}
            <div className="flex-1" />
            <button
              onClick={() => setViewMode(viewMode === 'weekly' ? 'total' : 'weekly')}
              className={`inline-flex items-center justify-center font-medium text-sm py-2 px-4 rounded-lg shadow-sm border transition ${
                viewMode === 'weekly'
                  ? 'bg-blue-600 hover:bg-blue-700 text-white border-blue-600'
                  : 'bg-white hover:bg-gray-50 text-gray-700 border-gray-200'
              }`}
            >
              📅 {viewMode === 'weekly' ? 'Viewing by Week' : 'View by Week'}
            </button>
            <button
              onClick={downloadCSV}
              disabled={(viewMode === 'weekly' ? weeklyData : reportData).length === 0}
              className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2 px-4 rounded-lg shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
            >
              📥 Download CSV
            </button>
          </div>

          {errorMsg && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load this report: {errorMsg}
            </div>
          )}

          {/* 📦 ADAPTIVE DATA CONTAINER */}
          {loading ? (
            <LoadingBlock label="Retrieving transactional database tables..." />
          ) : viewMode === 'weekly' ? (
            <>
              {/* DESKTOP MODE: WEEKLY BREAKDOWN TABLE */}
              <div className="hidden md:block bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Week</th>
                      {showSales && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Total Sales</th>}
                      {showCosts && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Total Costs</th>}
                      {showGrossProfit && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Gross Profit %</th>}
                      {showProfit && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Net Profit</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {weeklyData.length === 0 && (
                      <tr><td className="px-6 py-8 text-center text-gray-400" colSpan={4}>No data in this date range.</td></tr>
                    )}
                    {weeklyData.map((row, idx) => (
                      <Fragment key={idx}>
                        <tr
                          className="hover:bg-gray-50 transition cursor-pointer"
                          onClick={() => toggleWeekExpanded(row.week_start, row.week_end)}
                          aria-expanded={expandedWeek === row.week_start}
                        >
                          <td className="px-6 py-4 font-semibold text-gray-900">
                            <span className={`inline-block mr-1.5 text-gray-400 transition-transform ${expandedWeek === row.week_start ? 'rotate-90' : ''}`}>▶</span>
                            {row.week_start} – {row.week_end}
                          </td>
                          {showSales && <td className="px-6 py-4 font-medium text-green-600">{formatGBP(row.total_sales)}</td>}
                          {showCosts && <td className="px-6 py-4 font-medium text-red-600">{formatGBP(row.total_costs)}</td>}
                          {showGrossProfit && (
                            <td className="px-6 py-4 font-medium text-blue-600">
                              {row.gross_profit_pct}%
                            </td>
                          )}
                          {showProfit && (
                            <td className={`px-6 py-4 font-bold ${row.net_profit >= 0 ? 'text-green-700' : 'text-red-700'}`}>
                              {formatGBP(row.net_profit)}
                            </td>
                          )}
                        </tr>
                        {expandedWeek === row.week_start && (
                          <tr>
                            <td colSpan={1 + [showSales, showCosts, showGrossProfit, showProfit].filter(Boolean).length} className="bg-gray-50 px-6 py-4">
                              {dailySalesLoading[row.week_start] ? (
                                <div className="text-sm text-gray-400 py-2">Loading daily sales…</div>
                              ) : dailySalesError[row.week_start] ? (
                                <div className="text-sm text-red-600 py-2">Couldn&apos;t load daily sales: {dailySalesError[row.week_start]}</div>
                              ) : (
                                <div className="space-y-4">
                                  {groupDailyIntoWeeks(dailySalesByWeek[row.week_start] || [], row.week_start, row.week_end).map((bucket, bIdx) => (
                                    <div key={bIdx}>
                                      <div className={`text-xs font-semibold uppercase tracking-wider mb-2 ${bIdx === 2 ? 'text-gray-700' : 'text-gray-400'}`}>{bucket.label}</div>
                                      <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-3">
                                        {bucket.rows.map((d: any) => (
                                          <div key={d.day} className={`rounded-lg border p-3 ${bIdx === 2 ? 'bg-blue-50 border-blue-200' : 'bg-white border-gray-200'}`}>
                                            <div className="text-xs text-gray-400 font-medium">{formatDayLabel(d.day)}</div>
                                            <div className="text-sm font-bold text-green-700">{formatGBP(d.total_sales)}</div>
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* MOBILE MODE: WEEKLY BREAKDOWN CARDS */}
              <div className="block md:hidden space-y-4">
                {weeklyData.length === 0 && (
                  <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No data in this date range.</div>
                )}
                {weeklyData.map((row, idx) => (
                  <div
                    key={idx}
                    className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm space-y-3 cursor-pointer"
                    onClick={() => toggleWeekExpanded(row.week_start, row.week_end)}
                  >
                    <div className="border-b border-gray-100 pb-2 flex items-center justify-between">
                      <div>
                        <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Week</span>
                        <div className="text-base font-bold text-gray-900">{row.week_start} – {row.week_end}</div>
                      </div>
                      <span className={`text-gray-400 transition-transform ${expandedWeek === row.week_start ? 'rotate-90' : ''}`}>▶</span>
                    </div>
                    <div className="grid grid-cols-2 gap-3 text-sm">
                      {showSales && (
                        <div>
                          <div className="text-xs text-gray-400 font-medium">Total Sales</div>
                          <div className="text-green-600 font-bold">{formatGBP(row.total_sales)}</div>
                        </div>
                      )}
                      {showCosts && (
                        <div>
                          <div className="text-xs text-gray-400 font-medium">Total Costs</div>
                          <div className="text-red-600 font-bold">{formatGBP(row.total_costs)}</div>
                        </div>
                      )}
                      {showGrossProfit && (
                        <div>
                          <div className="text-xs text-gray-400 font-medium">Gross Profit %</div>
                          <div className="text-blue-600 font-bold">{row.gross_profit_pct}%</div>
                        </div>
                      )}
                      {showProfit && (
                        <div className="col-span-2 pt-1 border-t border-dashed border-gray-100 mt-1">
                          <div className="text-xs text-gray-400 font-medium">Net Profit</div>
                          <div className={`text-base font-extrabold ${row.net_profit >= 0 ? 'text-green-700' : 'text-red-700'}`}>
                            {formatGBP(row.net_profit)}
                          </div>
                        </div>
                      )}
                    </div>
                    {expandedWeek === row.week_start && (
                      <div className="pt-2 border-t border-dashed border-gray-100 space-y-3" onClick={(e) => e.stopPropagation()}>
                        {dailySalesLoading[row.week_start] ? (
                          <div className="text-sm text-gray-400 py-1">Loading daily sales…</div>
                        ) : dailySalesError[row.week_start] ? (
                          <div className="text-sm text-red-600 py-1">Couldn&apos;t load daily sales: {dailySalesError[row.week_start]}</div>
                        ) : (
                          groupDailyIntoWeeks(dailySalesByWeek[row.week_start] || [], row.week_start, row.week_end).map((bucket, bIdx) => (
                            <div key={bIdx}>
                              <div className={`text-xs font-semibold uppercase tracking-wider mb-1.5 ${bIdx === 2 ? 'text-gray-700' : 'text-gray-400'}`}>{bucket.label}</div>
                              <div className="grid grid-cols-2 gap-2">
                                {bucket.rows.map((d: any) => (
                                  <div key={d.day} className={`rounded-lg border p-2 ${bIdx === 2 ? 'bg-blue-50 border-blue-200' : 'bg-gray-50 border-gray-200'}`}>
                                    <div className="text-xs text-gray-400 font-medium">{formatDayLabel(d.day)}</div>
                                    <div className="text-sm font-bold text-green-700">{formatGBP(d.total_sales)}</div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              {/* DESKTOP MODE: FULL DATA TABLE VIEW */}
              <div className="hidden md:block bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Branch Name</th>
                      {showSales && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Total Sales</th>}
                      {showCosts && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Total Costs</th>}
                      {showGrossProfit && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Gross Profit %</th>}
                      {showProfit && <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Net Profit</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {reportData.map((row, idx) => (
                      <tr key={idx} className="hover:bg-gray-50 transition">
                        <td className="px-6 py-4 font-semibold text-gray-900">{row.branch_name}</td>
                        {showSales && <td className="px-6 py-4 font-medium text-green-600">{formatGBP(row.total_sales)}</td>}
                        {showCosts && <td className="px-6 py-4 font-medium text-red-600">{formatGBP(row.total_costs)}</td>}
                        {showGrossProfit && (
                          <td className="px-6 py-4 font-medium text-blue-600">
                            {row.gross_profit_pct}%
                          </td>
                        )}
                        {showProfit && (
                          <td className={`px-6 py-4 font-bold ${row.net_profit >= 0 ? 'text-green-700' : 'text-red-700'}`}>
                            {formatGBP(row.net_profit)}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* MOBILE MODE: STACKED METRIC CARDS LIST VIEW */}
              <div className="block md:hidden space-y-4">
                {reportData.map((row, idx) => (
                  <div key={idx} className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm space-y-3">
                    <div className="border-b border-gray-100 pb-2">
                      <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Store</span>
                      <div className="text-base font-bold text-gray-900">{row.branch_name}</div>
                    </div>
                    <div className="grid grid-cols-2 gap-3 text-sm">
                      {showSales && (
                        <div>
                          <div className="text-xs text-gray-400 font-medium">Total Sales</div>
                          <div className="text-green-600 font-bold">{formatGBP(row.total_sales)}</div>
                        </div>
                      )}
                      {showCosts && (
                        <div>
                          <div className="text-xs text-gray-400 font-medium">Total Costs</div>
                          <div className="text-red-600 font-bold">{formatGBP(row.total_costs)}</div>
                        </div>
                      )}
                      {showGrossProfit && (
                        <div>
                          <div className="text-xs text-gray-400 font-medium">Gross Profit %</div>
                          <div className="text-blue-600 font-bold">{row.gross_profit_pct}%</div>
                        </div>
                      )}
                      {showProfit && (
                        <div className="col-span-2 pt-1 border-t border-dashed border-gray-100 mt-1">
                          <div className="text-xs text-gray-400 font-medium">Net Profit</div>
                          <div className={`text-base font-extrabold ${row.net_profit >= 0 ? 'text-green-700' : 'text-red-700'}`}>
                            {formatGBP(row.net_profit)}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {tab === 'projections' && (
        <>
          <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
            <p className="text-xs text-gray-400 max-w-xl">
              Compares actual results against the store-level targets from your Projections upload.
              Projections are only as granular as the periods you've imported -- if you've only
              loaded one week of targets, picking a wider date range here will compare that single
              week's projection against a full range of actuals, which will look skewed. Pick a
              date range matching the period your projections cover for a meaningful comparison.
              Actual Wage % is wages ÷ net sales for the months where wages have been posted; in the
              weekly view each month&apos;s wages are spread evenly across its days.
            </p>
            <div className="flex gap-2 shrink-0">
              <button
                onClick={() => setProjectionsViewMode(projectionsViewMode === 'weekly' ? 'total' : 'weekly')}
                className={`inline-flex items-center justify-center font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm border transition ${
                  projectionsViewMode === 'weekly'
                    ? 'bg-blue-600 hover:bg-blue-700 text-white border-blue-600'
                    : 'bg-white hover:bg-gray-50 text-gray-700 border-gray-200'
                }`}
              >
                📅 {projectionsViewMode === 'weekly' ? 'Viewing by Week' : 'View by Week'}
              </button>
              <button
                onClick={downloadProjectionsCSV}
                disabled={(projectionsViewMode === 'weekly' ? projectionsWeeklyData : projectionsData).length === 0}
                className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                📥 Download CSV
              </button>
            </div>
          </div>

          {includeStock && (
            <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
              {projectionsViewMode === 'weekly'
                ? '📦 Stock-adjusted margins are on, but only apply to the total view — the weekly view is not stock-adjusted.'
                : '📦 Actual GP % is stock-adjusted (switched on in Settings).'}
            </div>
          )}

          {/* 🗑️ PROJECTED VS ACTUAL WASTE SUMMARY */}
          {!projectionsLoading && (wasteSummary.projectedValue > 0 || wasteSummary.actualValue > 0) && (
            <div className="mb-4 bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
              <div className="text-xs font-semibold uppercase tracking-wider text-gray-500 mb-3">
                🗑️ Projected vs Actual Waste {branchId === 'all' ? '(All Branches Combined)' : ''}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <div>
                  <div className="text-xs text-gray-400 font-medium">Projected Waste</div>
                  <div className="text-lg font-bold text-gray-900">{formatGBP(wasteSummary.projectedValue)}</div>
                  <div className="text-xs text-gray-500">{wasteSummary.projectedPct == null ? '—' : `${wasteSummary.projectedPct.toFixed(2)}% of sales`}</div>
                </div>
                <div>
                  <div className="text-xs text-gray-400 font-medium">Actual Waste</div>
                  <div className="text-lg font-bold text-gray-900">{formatGBP(wasteSummary.actualValue)}</div>
                  <div className="text-xs text-gray-500">{wasteSummary.actualPct == null ? '—' : `${wasteSummary.actualPct.toFixed(2)}% of sales`}</div>
                </div>
                <div className="col-span-2 sm:col-span-2">
                  <div className="text-xs text-gray-400 font-medium">Variance</div>
                  <div className={`text-lg font-bold ${wasteSummary.actualValue - wasteSummary.projectedValue <= 0 ? 'text-green-700' : 'text-red-700'}`}>
                    {formatGBP(wasteSummary.actualValue - wasteSummary.projectedValue)}
                  </div>
                  <div className="text-xs text-gray-500">
                    {wasteSummary.actualPct == null || wasteSummary.projectedPct == null
                      ? '—'
                      : `${(wasteSummary.actualPct - wasteSummary.projectedPct >= 0 ? '+' : '')}${(wasteSummary.actualPct - wasteSummary.projectedPct).toFixed(2)} pts vs target`}
                  </div>
                </div>
              </div>
            </div>
          )}

          {projectionsError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load projections: {projectionsError}
            </div>
          )}

          {projectionsLoading ? (
            <LoadingBlock label="Comparing projections against actuals..." />
          ) : projectionsViewMode === 'weekly' ? (
            <>
              {/* DESKTOP: weekly projections vs actuals table */}
              <div className="hidden md:block bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Week</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Projected Turnover</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual Sales</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Variance</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Variance %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Projected GP %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual GP %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">GP Variance</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Projected Waste %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual Waste %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Waste Variance</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual Wage %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {projectionsWeeklyData.length === 0 && (
                      <tr><td className="px-4 py-8 text-center text-gray-400" colSpan={12}>No data in this date range.</td></tr>
                    )}
                    {projectionsWeeklyData.map((row, idx) => {
                      const salesOver = row.sales_variance >= 0;
                      const gpOver = row.gp_variance_pct == null ? null : row.gp_variance_pct >= 0;
                      const wasteOver = row.waste_variance_pct == null ? null : row.waste_variance_pct > 0;
                      return (
                        <tr key={idx} className="hover:bg-gray-50 transition">
                          <td className="px-4 py-3 font-semibold text-gray-900 whitespace-nowrap">{row.week_start} – {row.week_end}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{formatGBP(row.projected_turnover)}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{formatGBP(row.actual_sales)}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${salesOver ? 'text-green-700' : 'text-red-700'}`}>{formatGBP(row.sales_variance)}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${salesOver ? 'text-green-700' : 'text-red-700'}`}>{row.sales_variance_pct == null ? '—' : `${row.sales_variance_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.projected_gp_pct == null ? '—' : `${row.projected_gp_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.actual_gp_pct == null ? '—' : `${row.actual_gp_pct}%`}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${gpOver == null ? 'text-gray-400' : gpOver ? 'text-green-700' : 'text-red-700'}`}>{row.gp_variance_pct == null ? '—' : `${row.gp_variance_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.projected_waste_pct == null ? '—' : `${row.projected_waste_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.actual_waste_pct == null ? '—' : `${row.actual_waste_pct}%`}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${wasteOver == null ? 'text-gray-400' : wasteOver ? 'text-red-700' : 'text-green-700'}`}>{row.waste_variance_pct == null ? '—' : `${row.waste_variance_pct > 0 ? '+' : ''}${row.waste_variance_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{formatPct(row.actual_wage_pct)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* MOBILE: weekly projections vs actuals cards */}
              <div className="block md:hidden space-y-4">
                {projectionsWeeklyData.length === 0 && (
                  <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No data in this date range.</div>
                )}
                {projectionsWeeklyData.map((row, idx) => {
                  const salesOver = row.sales_variance >= 0;
                  const gpOver = row.gp_variance_pct == null ? null : row.gp_variance_pct >= 0;
                  const wasteOver = row.waste_variance_pct == null ? null : row.waste_variance_pct > 0;
                  return (
                    <div key={idx} className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm space-y-3">
                      <div className="border-b border-gray-100 pb-2">
                        <span className="text-base font-bold text-gray-900">{row.week_start} – {row.week_end}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-3 text-sm">
                        <div><div className="text-xs text-gray-400 font-medium">Projected Turnover</div><div className="font-semibold">{formatGBP(row.projected_turnover)}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Actual Sales</div><div className="font-semibold">{formatGBP(row.actual_sales)}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Variance</div><div className={`font-bold ${salesOver ? 'text-green-700' : 'text-red-700'}`}>{formatGBP(row.sales_variance)} ({row.sales_variance_pct == null ? '—' : `${row.sales_variance_pct}%`})</div></div>
                      </div>
                      <div className="pt-2 border-t border-dashed border-gray-100 grid grid-cols-3 gap-3 text-sm">
                        <div><div className="text-xs text-gray-400 font-medium">Projected GP %</div><div className="font-semibold">{row.projected_gp_pct == null ? '—' : `${row.projected_gp_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Actual GP %</div><div className="font-semibold">{row.actual_gp_pct == null ? '—' : `${row.actual_gp_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">GP Variance</div><div className={`font-bold ${gpOver == null ? 'text-gray-400' : gpOver ? 'text-green-700' : 'text-red-700'}`}>{row.gp_variance_pct == null ? '—' : `${row.gp_variance_pct}%`}</div></div>
                      </div>
                      <div className="pt-2 border-t border-dashed border-gray-100 grid grid-cols-3 gap-3 text-sm">
                        <div><div className="text-xs text-gray-400 font-medium">Projected Waste %</div><div className="font-semibold">{row.projected_waste_pct == null ? '—' : `${row.projected_waste_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Actual Waste %</div><div className="font-semibold">{row.actual_waste_pct == null ? '—' : `${row.actual_waste_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Waste Variance</div><div className={`font-bold ${wasteOver == null ? 'text-gray-400' : wasteOver ? 'text-red-700' : 'text-green-700'}`}>{row.waste_variance_pct == null ? '—' : `${row.waste_variance_pct > 0 ? '+' : ''}${row.waste_variance_pct}%`}</div></div>
                      </div>
                      <div className="pt-2 border-t border-dashed border-gray-100 text-sm">
                        <div className="text-xs text-gray-400 font-medium">Actual Wage % of Turnover</div>
                        <div className="font-semibold">{formatPct(row.actual_wage_pct)}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              {/* DESKTOP: projections vs actuals table */}
              <div className="hidden md:block bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Store</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Projected Turnover</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual Sales</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Variance</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Variance %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Projected GP %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual GP %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">GP Variance</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Projected Waste %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual Waste %</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Waste Variance</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Actual Wage %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {projectionsData.length === 0 && (
                      <tr><td className="px-4 py-8 text-center text-gray-400" colSpan={12}>No projections uploaded for this date range.</td></tr>
                    )}
                    {projectionsData.map((row, idx) => {
                      const salesOver = row.sales_variance >= 0;
                      const gpOver = row.gp_variance_pct == null ? null : row.gp_variance_pct >= 0;
                      const wasteOver = row.waste_variance_pct == null ? null : row.waste_variance_pct > 0;
                      return (
                        <tr key={idx} className="hover:bg-gray-50 transition">
                          <td className="px-4 py-3 font-semibold text-gray-900 whitespace-nowrap">{row.branch_name}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{formatGBP(row.projected_turnover)}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{formatGBP(row.actual_sales)}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${salesOver ? 'text-green-700' : 'text-red-700'}`}>{formatGBP(row.sales_variance)}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${salesOver ? 'text-green-700' : 'text-red-700'}`}>{row.sales_variance_pct == null ? '—' : `${row.sales_variance_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.projected_gp_pct == null ? '—' : `${row.projected_gp_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.actual_gp_pct == null ? '—' : `${row.actual_gp_pct}%`}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${gpOver == null ? 'text-gray-400' : gpOver ? 'text-green-700' : 'text-red-700'}`}>{row.gp_variance_pct == null ? '—' : `${row.gp_variance_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.projected_waste_pct == null ? '—' : `${row.projected_waste_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{row.actual_waste_pct == null ? '—' : `${row.actual_waste_pct}%`}</td>
                          <td className={`px-4 py-3 text-right font-semibold ${wasteOver == null ? 'text-gray-400' : wasteOver ? 'text-red-700' : 'text-green-700'}`}>{row.waste_variance_pct == null ? '—' : `${row.waste_variance_pct > 0 ? '+' : ''}${row.waste_variance_pct}%`}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{formatPct(row.actual_wage_pct)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* MOBILE: projections vs actuals cards */}
              <div className="block md:hidden space-y-4">
                {projectionsData.length === 0 && (
                  <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No projections uploaded for this date range.</div>
                )}
                {projectionsData.map((row, idx) => {
                  const salesOver = row.sales_variance >= 0;
                  const gpOver = row.gp_variance_pct == null ? null : row.gp_variance_pct >= 0;
                  const wasteOver = row.waste_variance_pct == null ? null : row.waste_variance_pct > 0;
                  return (
                    <div key={idx} className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm space-y-3">
                      <div className="border-b border-gray-100 pb-2">
                        <span className="text-base font-bold text-gray-900">{row.branch_name}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-3 text-sm">
                        <div><div className="text-xs text-gray-400 font-medium">Projected Turnover</div><div className="font-semibold">{formatGBP(row.projected_turnover)}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Actual Sales</div><div className="font-semibold">{formatGBP(row.actual_sales)}</div></div>
                        <div className="col-span-2"><div className="text-xs text-gray-400 font-medium">Variance</div><div className={`font-bold ${salesOver ? 'text-green-700' : 'text-red-700'}`}>{formatGBP(row.sales_variance)} ({row.sales_variance_pct == null ? '—' : `${row.sales_variance_pct}%`})</div></div>
                      </div>
                      <div className="pt-2 border-t border-dashed border-gray-100 grid grid-cols-3 gap-3 text-sm">
                        <div><div className="text-xs text-gray-400 font-medium">Projected GP %</div><div className="font-semibold">{row.projected_gp_pct == null ? '—' : `${row.projected_gp_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Actual GP %</div><div className="font-semibold">{row.actual_gp_pct == null ? '—' : `${row.actual_gp_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">GP Variance</div><div className={`font-bold ${gpOver == null ? 'text-gray-400' : gpOver ? 'text-green-700' : 'text-red-700'}`}>{row.gp_variance_pct == null ? '—' : `${row.gp_variance_pct}%`}</div></div>
                      </div>
                      <div className="pt-2 border-t border-dashed border-gray-100 grid grid-cols-3 gap-3 text-sm">
                        <div><div className="text-xs text-gray-400 font-medium">Projected Waste %</div><div className="font-semibold">{row.projected_waste_pct == null ? '—' : `${row.projected_waste_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Actual Waste %</div><div className="font-semibold">{row.actual_waste_pct == null ? '—' : `${row.actual_waste_pct}%`}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Waste Variance</div><div className={`font-bold ${wasteOver == null ? 'text-gray-400' : wasteOver ? 'text-red-700' : 'text-green-700'}`}>{row.waste_variance_pct == null ? '—' : `${row.waste_variance_pct > 0 ? '+' : ''}${row.waste_variance_pct}%`}</div></div>
                      </div>
                      <div className="pt-2 border-t border-dashed border-gray-100 text-sm">
                        <div className="text-xs text-gray-400 font-medium">Actual Wage % of Turnover</div>
                        <div className="font-semibold">{formatPct(row.actual_wage_pct)}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}

      {tab === 'wages' && (
        <>
          <div className="flex justify-end mb-4">
            <button
              onClick={downloadWagesCSV}
              disabled={wagesData.length === 0}
              className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
            >
              📥 Download CSV
            </button>
          </div>

          <p className="text-xs text-gray-400 mb-3 max-w-2xl">
            Wage % of Turnover = total wage cost (wages + NI + pension) ÷ the store&apos;s net sales (ex VAT) for the
            whole calendar month the wages relate to. Months where wages haven&apos;t been posted yet show &quot;—&quot;.
          </p>

          {wagesError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load wages detail: {wagesError}
            </div>
          )}

          {wagesLoading ? (
            <LoadingBlock label="Retrieving wages and hours data..." />
          ) : (
            <>
              {/* DESKTOP: wages detail table */}
              <div className="hidden md:block w-full max-w-full bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <table className="w-full divide-y divide-gray-200 text-xs lg:text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-2.5 lg:px-4 py-3.5 text-left font-semibold text-gray-600">Month</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-left font-semibold text-gray-600">Store</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Day Hrs</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Night Hrs</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Hol Hrs</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Total Hrs</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Wages</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">NI</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Pension</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Total Wage Cost</th>
                      <th className="px-2.5 lg:px-4 py-3.5 text-right font-semibold text-gray-600">Wage % of Turnover</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {wagesData.length === 0 && (
                      <tr><td className="px-4 py-8 text-center text-gray-400" colSpan={11}>No wages data in this date range.</td></tr>
                    )}
                    {wagesData.map((row, idx) => (
                      <tr key={idx} className="hover:bg-gray-50 transition">
                        <td className="px-2.5 lg:px-4 py-3 font-medium text-gray-900 whitespace-nowrap">{formatMonthLabel(row.month_start)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-gray-700 whitespace-nowrap">{row.branch_name}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-700">{formatHours(row.day_hours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-700">{formatHours(row.night_hours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-700">{formatHours(row.hol_hours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right font-semibold text-gray-900">{formatHours(row.total_hours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-red-600">{formatGBP(row.wages_cost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-red-600">{formatGBP(row.ni_cost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-red-600">{formatGBP(row.pension_cost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right font-bold text-red-700">{formatGBP(row.total_wage_cost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right font-bold text-gray-900">{formatPct(row.wage_pct_of_turnover)}</td>
                      </tr>
                    ))}
                  </tbody>
                  {wagesData.length > 0 && (
                    <tfoot>
                      <tr className="bg-gray-50 border-t-2 border-gray-200 font-bold">
                        <td className="px-2.5 lg:px-4 py-3 text-gray-900" colSpan={2}>Total{branchId === 'all' ? ' (All Branches)' : ''}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-900">{formatHours(wagesTotals.dayHours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-900">{formatHours(wagesTotals.nightHours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-900">{formatHours(wagesTotals.holHours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-900">{formatHours(wagesTotals.totalHours)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-red-700">{formatGBP(wagesTotals.wagesCost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-red-700">{formatGBP(wagesTotals.niCost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-red-700">{formatGBP(wagesTotals.pensionCost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-red-800">{formatGBP(wagesTotals.totalWageCost)}</td>
                        <td className="px-2.5 lg:px-4 py-3 text-right text-gray-900">{wagesTotals.turnover > 0 ? formatPct((wagesTotals.totalWageCost / wagesTotals.turnover) * 100) : '—'}</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
              {/* MOBILE: wages detail cards */}
              <div className="block md:hidden space-y-4">
                {wagesData.length === 0 && (
                  <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No wages data in this date range.</div>
                )}
                {wagesData.length > 0 && (
                  <div className="bg-gray-900 text-white p-4 rounded-xl shadow-sm space-y-3">
                    <div className="text-xs font-semibold uppercase tracking-wider text-gray-300">
                      Total{branchId === 'all' ? ' (All Branches)' : ''}
                    </div>
                    <div className="grid grid-cols-3 gap-3 text-sm">
                      <div><div className="text-xs text-gray-400 font-medium">Day Hrs</div><div className="font-semibold">{formatHours(wagesTotals.dayHours)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Night Hrs</div><div className="font-semibold">{formatHours(wagesTotals.nightHours)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Hol Hrs</div><div className="font-semibold">{formatHours(wagesTotals.holHours)}</div></div>
                    </div>
                    <div className="pt-2 border-t border-dashed border-gray-700 grid grid-cols-3 gap-3 text-sm">
                      <div><div className="text-xs text-gray-400 font-medium">Total Hrs</div><div className="font-bold">{formatHours(wagesTotals.totalHours)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Total Wage Cost</div><div className="font-bold">{formatGBP(wagesTotals.totalWageCost)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Wage % of Turnover</div><div className="font-bold">{wagesTotals.turnover > 0 ? formatPct((wagesTotals.totalWageCost / wagesTotals.turnover) * 100) : '—'}</div></div>
                    </div>
                  </div>
                )}
                {wagesData.map((row, idx) => (
                  <div key={idx} className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm space-y-3">
                    <div className="border-b border-gray-100 pb-2">
                      <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">{formatMonthLabel(row.month_start)}</span>
                      <div className="text-base font-bold text-gray-900">{row.branch_name}</div>
                    </div>
                    <div className="grid grid-cols-3 gap-3 text-sm">
                      <div><div className="text-xs text-gray-400 font-medium">Day Hrs</div><div className="font-semibold">{formatHours(row.day_hours)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Night Hrs</div><div className="font-semibold">{formatHours(row.night_hours)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Hol Hrs</div><div className="font-semibold">{formatHours(row.hol_hours)}</div></div>
                    </div>
                    <div className="pt-2 border-t border-dashed border-gray-100 grid grid-cols-3 gap-3 text-sm">
                      <div><div className="text-xs text-gray-400 font-medium">Total Hrs</div><div className="font-bold">{formatHours(row.total_hours)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Total Wage Cost</div><div className="font-bold text-red-700">{formatGBP(row.total_wage_cost)}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Wage % of Turnover</div><div className="font-bold">{formatPct(row.wage_pct_of_turnover)}</div></div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {tab === 'stock' && (
        <>
          <p className="text-xs text-gray-400 mb-4 max-w-3xl">
            Stock counted in each store by category, as at a date (the stock held at close of business that day).
            Cost and Retail come straight from the EPOS stock report: Cost is ex VAT, Retail is the selling value
            inc VAT, and each has its own VAT column (Cost VAT on the cost, Retail VAT inside the retail value).
            Weeks Stock in Hand = stock at retail ex VAT ÷ the store&apos;s weekly net sales ex VAT. Sales are for the last complete week up to each stock valuation date, for both the store and its departments. Click a store to see the figures by department: each department is measured against its own sales for the week up to the stock valuation date (a department shows "—" if the stock report gives it no retail value, or it had no sales that week).
            {auth.isFullAccess ? ' Enter a new count whenever a stocktake is done; re-saving the same store, date and category updates it.' : ' Figures are entered by Master/Admin users.'}
          </p>

          {stockError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load stock values: {stockError}
            </div>
          )}

          {stockLoading ? (
            <LoadingBlock label="Retrieving stock values..." />
          ) : (
            <>
              {/* LATEST POSITION */}
              <div className="mb-6 bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <div className="px-4 py-3 border-b border-gray-100 text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Latest stock position <span className="normal-case font-normal text-gray-400">(click a store for the category breakdown)</span>
                </div>
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">Store</th>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">As at</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Cost</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Cost VAT</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Retail</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Retail VAT</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600" title="(Retail − Retail VAT − Cost) ÷ (Retail − Retail VAT)">Stock Margin %</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600" title="The store's net sales ex VAT for the last complete week up to the stock date">Weekly Sales (to stock date)</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600" title="Stock at retail ex VAT ÷ weekly sales ex VAT for the week up to the stock date">Weeks Stock in Hand</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {stockLatestView.filter((r: any) => !selectedBranchName || r.store_name === selectedBranchName).length === 0 && (
                      <tr><td className="px-4 py-8 text-center text-gray-400" colSpan={9}>No stock has been entered yet.</td></tr>
                    )}
                    {stockLatest
                      .filter((r: any) => !selectedBranchName || r.store_name === selectedBranchName)
                      .map((r: any) => (
                        <Fragment key={r.key}>
                          <tr
                            className="hover:bg-gray-50 transition cursor-pointer"
                            onClick={() => setStockExpanded((p) => ({ ...p, [`L|${r.key}`]: !p[`L|${r.key}`] }))}
                          >
                            <td className="px-4 py-3 font-medium text-gray-900 whitespace-nowrap">{stockExpanded[`L|${r.key}`] ? '▾' : '▸'} {r.store_name}</td>
                            <td className="px-4 py-3 text-gray-700 whitespace-nowrap">{formatDateGB(r.stock_date)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.cost)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.cost_vat)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.retail)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.retail_vat)}</td>
                            <td className="px-4 py-3 text-right font-semibold text-gray-900">{formatPct(stockMargin(r))}</td>
                            <td className="px-4 py-3 text-right text-gray-700" title={`Week ${stockCoverWeek[`${r.store_name}|${r.stock_date}`] || ''}`}>{r.turnover == null ? '—' : formatGBP(r.turnover)}</td>
                            <td className="px-4 py-3 text-right font-bold text-gray-900">{formatWeeks(stockWeeks(r))}</td>
                          </tr>
                          {stockExpanded[`L|${r.key}`] &&
                            [...r.items]
                              .sort((a: any, b: any) => stockDepts.indexOf(a.department) - stockDepts.indexOf(b.department))
                              .map((it: any) => (
                                <tr key={it.id} className="bg-gray-50 text-xs">
                                  <td className="pl-10 pr-4 py-2 text-gray-600 whitespace-nowrap" colSpan={2}>{it.department}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.cost)}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.cost_vat)}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.retail)}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.retail_vat)}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatPct(stockMargin(it))}</td>
                                  {(() => {
                                    const t = stockCoverDept[`${r.store_name}|${r.stock_date}|${it.department}`];
                                    const d = deptWeeks(it, t);
                                    return (
                                      <>
                                        <td
                                          className="px-4 py-2 text-right text-gray-600"
                                          title={`Department sales for the week ${stockCoverWeek[`${r.store_name}|${r.stock_date}`] || ''} (the last complete week up to the stock date)`}
                                        >
                                          {t == null ? '—' : formatGBP(t)}
                                        </td>
                                        <td className="px-4 py-2 text-right font-semibold text-gray-800" title={d.note}>{formatWeeks(d.weeks)}</td>
                                      </>
                                    );
                                  })()}
                                </tr>
                              ))}
                        </Fragment>
                      ))}
                  </tbody>
                  {stockLatestView.filter((r: any) => !selectedBranchName || r.store_name === selectedBranchName).length > 1 && (
                    <tfoot>
                      <tr className="bg-gray-50 border-t-2 border-gray-200 font-bold">
                        <td className="px-4 py-3 text-gray-900" colSpan={2}>Total (latest count per store)</td>
                        {(() => {
                          const rows = stockLatestView.filter((r: any) => !selectedBranchName || r.store_name === selectedBranchName);
                          const t = rows.reduce(
                            (a: any, r: any) => ({
                              cost: a.cost + r.cost, cost_vat: a.cost_vat + r.cost_vat,
                              retail: a.retail + r.retail, retail_vat: a.retail_vat + r.retail_vat,
                              turnover: a.turnover + Number(r.turnover || 0),
                            }),
                            { cost: 0, cost_vat: 0, retail: 0, retail_vat: 0, turnover: 0 }
                          );
                          return (
                            <>
                              <td className="px-4 py-3 text-right text-gray-900">{formatGBP(t.cost)}</td>
                              <td className="px-4 py-3 text-right text-gray-900">{formatGBP(t.cost_vat)}</td>
                              <td className="px-4 py-3 text-right text-gray-900">{formatGBP(t.retail)}</td>
                              <td className="px-4 py-3 text-right text-gray-900">{formatGBP(t.retail_vat)}</td>
                              <td className="px-4 py-3 text-right text-gray-900">{formatPct(stockMargin(t))}</td>
                              <td className="px-4 py-3 text-right text-gray-900">{formatGBP(t.turnover)}</td>
                              <td className="px-4 py-3 text-right text-gray-900">{formatWeeks(stockWeeks(t))}</td>
                            </>
                          );
                        })()}
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>

              {/* ENTRY -- Master/Admin only */}
              {auth.isFullAccess && (
                <div className="mb-6 bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
                  <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
                    <div>
                      <h2 className="text-sm font-semibold text-gray-700">Enter / update stock</h2>
                      <p className="text-xs text-gray-400">
                        Fastest: copy the rows from the EPOS stock report and paste them below. Or type the figures into the grid.
                      </p>
                    </div>
                    <label className="text-xs font-medium text-gray-500">
                      Stock date
                      <input
                        type="date"
                        value={stockDate}
                        onChange={(e) => changeStockDate(e.target.value)}
                        className="mt-1 block border border-gray-300 rounded-lg px-3 py-2 text-sm text-gray-900"
                      />
                    </label>
                  </div>

                  <div className="mb-4">
                    <label className="text-xs font-medium text-gray-500">Paste from EPOS stock report</label>
                    <textarea
                      value={stockPaste}
                      onChange={(e) => { setStockPaste(e.target.value); setStockPasteMsg(null); }}
                      onPaste={(e) => {
                        const t = e.clipboardData.getData('text');
                        if (t) {
                          e.preventDefault();
                          setStockPaste(t);
                          applyStockPaste(t);
                        }
                      }}
                      rows={4}
                      placeholder="Click here and paste (Ctrl+V) the rows copied from the EPOS stock report. Include the Filters line at the top to pick up the date automatically. You can paste several stores at once — it reads them as soon as you paste."
                      className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-xs font-mono text-gray-900"
                    />
                    <button
                      onClick={() => applyStockPaste()}
                      disabled={stockPaste.trim() === ''}
                      className="mt-2 inline-flex items-center justify-center bg-white hover:bg-gray-50 text-gray-700 border border-gray-300 font-medium text-sm py-2 px-4 rounded-lg shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      📋 Read pasted report
                    </button>
                    {stockPasteMsg && (
                      <div className={`mt-2 p-3 rounded-lg text-sm border ${stockPasteMsg.ok ? (stockPasteMsg.warn ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-green-50 border-green-200 text-green-800') : 'bg-red-50 border-red-200 text-red-700'}`}>
                        {stockPasteMsg.text}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-end gap-3 mb-3">
                    <label className="text-xs font-medium text-gray-500">
                      Store
                      <select
                        value={stockStore || (stockStores[0]?.name ?? '')}
                        onChange={(e) => setStockStore(e.target.value)}
                        className="mt-1 block border border-gray-300 rounded-lg px-3 py-2 text-sm text-gray-900"
                      >
                        {stockStores.map((b: any) => {
                          const n = Object.values(stockForm[b.name] || {}).filter((f: any) => f.cost !== '' || f.retail !== '' || f.cost_vat !== '' || f.retail_vat !== '').length;
                          return <option key={b.id} value={b.name}>{b.name}{n > 0 ? ` (${n} categories entered)` : ''}</option>;
                        })}
                      </select>
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        const store = stockStore || (stockStores[0]?.name ?? '');
                        setStockForm((prev) => { const n = { ...prev }; delete n[store]; return n; });
                        setStockPasteMsg(null);
                      }}
                      className="text-xs text-gray-600 hover:text-gray-900 underline pb-2.5"
                    >
                      Clear this store&apos;s entries
                    </button>
                  </div>

                  {(() => {
                    const store = stockStore || (stockStores[0]?.name ?? '');
                    const form = stockForm[store] || {};
                    const blank: StockFields = { cost: '', cost_vat: '', retail: '', retail_vat: '' };
                    const setField = (dept: string, field: keyof StockFields, value: string) =>
                      setStockForm((prev) => ({
                        ...prev,
                        [store]: { ...(prev[store] || {}), [dept]: { ...((prev[store] || {})[dept] || blank), [field]: value } },
                      }));
                    const sum = (field: keyof StockFields) =>
                      stockDepts.reduce((a, d) => {
                        const v = parseFloat(String((form[d] || blank)[field]).replace(/,/g, ''));
                        return a + (Number.isNaN(v) ? 0 : v);
                      }, 0);
                    const fields: [keyof StockFields, string][] = [['cost', 'Cost'], ['cost_vat', 'Cost VAT'], ['retail', 'Retail'], ['retail_vat', 'Retail VAT']];
                    return (
                      <div className="overflow-x-auto">
                        <table className="min-w-full text-sm">
                          <thead>
                            <tr className="text-left text-xs font-semibold text-gray-500">
                              <th className="py-2 pr-4">Category</th>
                              {fields.map(([k, label]) => <th key={k} className="py-2 pr-2 text-right">{label}</th>)}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-100">
                            {stockDepts.map((dept) => (
                              <tr key={dept}>
                                <td className="py-2 pr-4 font-medium text-gray-900 whitespace-nowrap">{dept}</td>
                                {fields.map(([k]) => (
                                  <td key={k} className="py-1.5 pr-2">
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      placeholder="0.00"
                                      value={(form[dept] || blank)[k]}
                                      onChange={(e) => setField(dept, k, e.target.value)}
                                      className="w-24 sm:w-28 border border-gray-300 rounded-lg px-2 py-1.5 text-sm text-right text-gray-900"
                                    />
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                          <tfoot>
                            <tr className="border-t-2 border-gray-200 font-bold text-gray-900">
                              <td className="py-2 pr-4">Total — {store}</td>
                              {fields.map(([k]) => <td key={k} className="py-2 pr-2 text-right">{formatGBP(sum(k))}</td>)}
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    );
                  })()}

                  <div className="mt-4 flex flex-wrap items-center gap-3">
                    <button
                      onClick={saveStock}
                      disabled={stockSaving}
                      className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {stockSaving ? 'Saving...' : '💾 Save stock'}
                    </button>
                    {stockMsg && <span className="text-sm text-gray-600">{stockMsg}</span>}
                  </div>
                  <p className="mt-2 text-xs text-gray-400">Saving writes every store you&apos;ve filled in for this date, not just the one shown.</p>
                </div>
              )}

              {/* HISTORY */}
              <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <div className="px-4 py-3 border-b border-gray-100 text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Stock history{selectedBranchName ? ` — ${selectedBranchName}` : ''}
                </div>
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">Date</th>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">Store</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Cost</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Cost VAT</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Retail</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Retail VAT</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600" title="Stock at retail ex VAT ÷ the store's net sales ex VAT for the last complete week up to the stock date">Weeks Stock in Hand</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Cost vs previous count</th>
                      {auth.isFullAccess && <th className="px-4 py-3"></th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {stockHistory.filter((r: any) => !selectedBranchName || r.store_name === selectedBranchName).length === 0 && (
                      <tr><td className="px-4 py-8 text-center text-gray-400" colSpan={auth.isFullAccess ? 9 : 8}>No stock entries yet.</td></tr>
                    )}
                    {stockHistory
                      .filter((r: any) => !selectedBranchName || r.store_name === selectedBranchName)
                      .map((r: any) => (
                        <Fragment key={r.key}>
                          <tr
                            className="hover:bg-gray-50 transition cursor-pointer"
                            onClick={() => setStockExpanded((p) => ({ ...p, [`H|${r.key}`]: !p[`H|${r.key}`] }))}
                          >
                            <td className="px-4 py-3 text-gray-900 whitespace-nowrap">{stockExpanded[`H|${r.key}`] ? '▾' : '▸'} {formatDateGB(r.stock_date)}</td>
                            <td className="px-4 py-3 text-gray-700 whitespace-nowrap">{r.store_name}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.cost)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.cost_vat)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.retail)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatGBP(r.retail_vat)}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatWeeks(stockWeeks(r))}</td>
                            <td className={`px-4 py-3 text-right font-semibold ${r.cost_change == null ? 'text-gray-400' : r.cost_change >= 0 ? 'text-gray-900' : 'text-red-700'}`}>
                              {r.cost_change == null ? '—' : `${r.cost_change >= 0 ? '+' : ''}${formatGBP(r.cost_change)}`}
                            </td>
                            {auth.isFullAccess && (
                              <td className="px-4 py-3 text-right">
                                <button
                                  onClick={(e) => { e.stopPropagation(); deleteStockSnapshot(r.store_name, r.stock_date); }}
                                  className="text-xs text-red-600 hover:text-red-800"
                                >
                                  Delete
                                </button>
                              </td>
                            )}
                          </tr>
                          {stockExpanded[`H|${r.key}`] &&
                            [...r.items]
                              .sort((a: any, b: any) => stockDepts.indexOf(a.department) - stockDepts.indexOf(b.department))
                              .map((it: any) => (
                                <tr key={it.id} className="bg-gray-50 text-xs">
                                  <td className="pl-10 pr-4 py-2 text-gray-600 whitespace-nowrap" colSpan={2}>{it.department}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.cost)}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.cost_vat)}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.retail)}</td>
                                  <td className="px-4 py-2 text-right text-gray-600">{formatGBP(it.retail_vat)}</td>
                                  {(() => {
                                    const d = deptWeeks(it, stockCoverDept[`${r.store_name}|${r.stock_date}|${it.department}`]);
                                    return <td className="px-4 py-2 text-right font-semibold text-gray-800" title={d.note || `Department sales for the week ${stockCoverWeek[`${r.store_name}|${r.stock_date}`] || ''}`}>{formatWeeks(d.weeks)}</td>;
                                  })()}
                                  <td className="px-4 py-2" colSpan={auth.isFullAccess ? 2 : 1}></td>
                                </tr>
                              ))}
                        </Fragment>
                      ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}

      {tab === 'cash' && auth.isFullAccess && (
        <>
          <p className="text-xs text-gray-400 mb-4 max-w-3xl">
            Co-op Wholesale is paid by direct debit every Wednesday: the first Wednesday on or after the invoice date + 12 days. The amount
            is the invoice total (inc VAT) less any Co-op credit that applies to it. Amounts are only as current as the last Costs upload,
            so check &quot;Invoices loaded up to&quot; below. Everything else you pay by bank transfer is treated as already paid when its invoice is uploaded.
          </p>

          {cashError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load the cash figures: {cashError}
            </div>
          )}

          {cashLoading ? (
            <LoadingBlock label="Working out what is due..." />
          ) : (
            <>
              {ddSchedule.some((r: any) => r.credit_missing && !r.is_past) && (
                <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
                  ⚠️ A large Co-op invoice in the schedule has no credit matched against it yet, so its full value is shown. If a credit is due, the debit will be lower.
                </div>
              )}

              {/* HEADLINES */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
                {[0, 1].map((i) => {
                  const r = nextDd[i];
                  return (
                    <div key={i} className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
                      <div className="text-xs font-semibold uppercase tracking-wider text-gray-500">{i === 0 ? 'Next direct debit' : 'Following direct debit'}</div>
                      {r ? (
                        <>
                          <div className="text-2xl font-bold text-gray-900 mt-1">{formatGBP(Number(r.net_due))}</div>
                          <div className="text-xs text-gray-500 mt-1">
                            {formatDayLabel(r.collection_date)} · {r.supplier}
                            <br />
                            {r.invoice_count} invoices dated {formatDayLabel(r.first_invoice)}{r.first_invoice !== r.last_invoice ? ` – ${formatDayLabel(r.last_invoice)}` : ''}
                            {Number(r.credits) > 0 && <><br />after {formatGBP(Number(r.credits))} Co-op credit</>}
                          </div>
                        </>
                      ) : (
                        <div className="text-sm text-gray-400 mt-2">Nothing scheduled from the invoices loaded so far.</div>
                      )}
                    </div>
                  );
                })}
                <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
                  <div className="text-xs font-semibold uppercase tracking-wider text-gray-500">Lowest main-account balance (8 weeks)</div>
                  {forecastLow ? (
                    <>
                      <div className={`text-2xl font-bold mt-1 ${Number(forecastLow.closing_balance) < 0 ? 'text-red-700' : 'text-gray-900'}`}>{formatGBP(Number(forecastLow.closing_balance))}</div>
                      <div className="text-xs text-gray-500 mt-1">
                        on {formatDayLabel(forecastLow.fday)}
                        {firstShortfall && <><br /><span className="text-red-700 font-semibold">Goes overdrawn from {formatDayLabel(firstShortfall.fday)}</span></>}
                      </div>
                    </>
                  ) : (
                    <div className="text-sm text-gray-400 mt-2">Enter your bank balance below to see the forecast.</div>
                  )}
                </div>
              </div>

              {/* BANK BALANCE */}
              <div className="mb-4 bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
                <h2 className="text-sm font-semibold text-gray-700 mb-1">Main account balance</h2>
                <p className="text-xs text-gray-400 mb-3">
                  {bankBal
                    ? `Forecast starts from ${formatGBP(Number(bankBal.balance))} as at ${formatDateGB(bankBal.as_at)}${bankBal.note ? ` (${bankBal.note})` : ''}.`
                    : 'No balance saved yet. Type your current balance and the date it is as at, then save.'}
                  {' '}Update it whenever you like; the latest one saved is used.
                </p>
                <div className="flex flex-wrap items-end gap-3">
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    Balance (£)
                    <input type="text" inputMode="decimal" value={balInput} onChange={(e) => setBalInput(e.target.value)} placeholder="0.00"
                      className="mt-1 block w-full sm:w-36 border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-right text-gray-900" />
                  </label>
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    As at
                    <input type="date" value={balDate} onChange={(e) => setBalDate(e.target.value)}
                      className="mt-1 block border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-gray-900" />
                  </label>
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    Note (optional)
                    <input type="text" value={balNote} onChange={(e) => setBalNote(e.target.value)}
                      className="mt-1 block w-full sm:w-48 border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-gray-900" />
                  </label>
                  <button onClick={saveBalance}
                    className="w-full sm:w-auto inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition">
                    💾 Save balance
                  </button>
                </div>
                {cashMsg && <p className="mt-2 text-sm text-gray-600">{cashMsg}</p>}
              </div>

              {/* DIRECT DEBIT SCHEDULE */}
              <div className="mb-6 bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <div className="px-4 py-3 border-b border-gray-100 text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Direct debits <span className="normal-case font-normal text-gray-400">(click a row to see the invoices by store)</span>
                </div>
                <div className="md:hidden divide-y divide-gray-100">
                  {ddSchedule.length === 0 && <div className="px-4 py-8 text-center text-gray-400 text-sm">No direct debit invoices found.</div>}
                  {ddSchedule.map((r: any) => {
                    const key = `${r.collection_date}|${r.supplier}`;
                    const open = !!ddExpanded[key];
                    return (
                      <div key={key} className={`px-4 py-3 cursor-pointer ${r.is_past ? 'text-gray-400' : ''}`} onClick={() => toggleDdDetail(r.collection_date, r.supplier)}>
                        <div className="flex items-baseline justify-between gap-3">
                          <span className={`font-semibold ${r.is_past ? '' : 'text-gray-900'}`}>{open ? '▾' : '▸'} {formatDayLabel(r.collection_date)}{r.is_past ? ' (taken)' : ''}</span>
                          <span className={`text-base font-bold ${r.is_past ? '' : 'text-gray-900'}`}>{formatGBP(Number(r.net_due))}</span>
                        </div>
                        <div className="text-xs mt-1 text-gray-500">
                          {r.supplier} · {r.invoice_count} invoices dated {formatDayLabel(r.first_invoice)}{r.first_invoice !== r.last_invoice ? ` – ${formatDayLabel(r.last_invoice)}` : ''}
                          {Number(r.credits) > 0 && ` · after ${formatGBP(Number(r.credits))} credit`}
                        </div>
                        {open && (
                          <div className="mt-2 space-y-1">
                            {ddDetail[key] ? ddDetail[key].map((d: any, i: number) => (
                              <div key={i} className="flex items-baseline justify-between gap-3 text-xs bg-gray-50 rounded px-2 py-1.5 text-gray-700">
                                <span>{d.store} <span className="text-gray-400">{d.details}</span></span>
                                <span className="font-semibold shrink-0">{formatGBP(Number(d.net))}</span>
                              </div>
                            )) : <div className="text-xs text-gray-400">Loading invoices…</div>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <table className="hidden md:table min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">Collection</th>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">Supplier</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Invoices</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Invoice total</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">Credit</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">To be taken</th>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">Invoice dated</th>
                      <th className="px-4 py-3 text-left font-semibold text-gray-600">Invoices loaded up to</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {ddSchedule.length === 0 && (
                      <tr><td className="px-4 py-8 text-center text-gray-400" colSpan={8}>No direct debit invoices found.</td></tr>
                    )}
                    {ddSchedule.map((r: any) => {
                      const key = `${r.collection_date}|${r.supplier}`;
                      const open = !!ddExpanded[key];
                      return (
                        <Fragment key={key}>
                          <tr className={`hover:bg-gray-50 transition cursor-pointer ${r.is_past ? 'text-gray-400' : ''}`} onClick={() => toggleDdDetail(r.collection_date, r.supplier)}>
                            <td className={`px-4 py-3 whitespace-nowrap font-medium ${r.is_past ? '' : 'text-gray-900'}`}>{open ? '▾' : '▸'} {formatDayLabel(r.collection_date)}{r.is_past ? ' (taken)' : ''}</td>
                            <td className="px-4 py-3 whitespace-nowrap">{r.supplier}</td>
                            <td className="px-4 py-3 text-right">{r.invoice_count}</td>
                            <td className="px-4 py-3 text-right">{formatGBP(Number(r.invoice_total))}</td>
                            <td className="px-4 py-3 text-right">{Number(r.credits) > 0 ? `-${formatGBP(Number(r.credits))}` : '—'}</td>
                            <td className={`px-4 py-3 text-right font-bold ${r.is_past ? '' : 'text-gray-900'}`}>{formatGBP(Number(r.net_due))}</td>
                            <td className="px-4 py-3 whitespace-nowrap">{formatDayLabel(r.first_invoice)}{r.first_invoice !== r.last_invoice ? ` – ${formatDayLabel(r.last_invoice)}` : ''}</td>
                            <td className="px-4 py-3 whitespace-nowrap">{r.loaded_up_to ? formatDateGB(r.loaded_up_to) : '—'}</td>
                          </tr>
                          {open && (
                            ddDetail[key] ? ddDetail[key].map((d: any, i: number) => (
                              <tr key={i} className="bg-gray-50 text-xs">
                                <td className="pl-10 pr-4 py-2 text-gray-600 whitespace-nowrap" colSpan={2}>{d.store}</td>
                                <td className="px-4 py-2 text-right text-gray-500" colSpan={1}>{d.details}</td>
                                <td className="px-4 py-2 text-right text-gray-600">{formatGBP(Number(d.total))}</td>
                                <td className="px-4 py-2 text-right text-gray-600">{Number(d.credit) > 0 ? `-${formatGBP(Number(d.credit))}` : '—'}</td>
                                <td className="px-4 py-2 text-right font-semibold text-gray-800">{formatGBP(Number(d.net))}</td>
                                <td className="px-4 py-2 text-gray-500" colSpan={2}>{d.credit_ref ? `credit ${d.credit_ref}` : ''}</td>
                              </tr>
                            )) : (
                              <tr className="bg-gray-50 text-xs"><td className="pl-10 py-2 text-gray-400" colSpan={8}>Loading invoices…</td></tr>
                            )
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* SECOND ACCOUNT SET-ASIDE */}
              <div className="mb-4 bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
                <h2 className="text-sm font-semibold text-gray-700 mb-1">Set aside for the second account</h2>
                <p className="text-xs text-gray-500 mb-2">
                  The second account pays: <b>net VAT due</b>, <b>total wages</b> (wages, PAYE/NI and pension), the <b>management fee</b> and the <b>Holloway Road rent</b>.
                  Enter how much of each week&apos;s takings you move across to cover these. It is taken off the takings before they reach the main account, spread evenly over 7 days.
                </p>
                {sasSuggested && (
                  <p className="text-xs text-gray-400 mb-3">
                    Automatic estimate if you leave this blank: {formatGBP(sasSuggested.vat + sasSuggested.wages + sasSuggested.mgmt + sasSuggested.rent)} a week
                    (net VAT {formatGBP(sasSuggested.vat)}, wages {formatGBP(sasSuggested.wages)}, management fee {formatGBP(sasSuggested.mgmt)}, Holloway Road rent {formatGBP(sasSuggested.rent)}).
                  </p>
                )}
                <div className="flex flex-wrap items-end gap-3">
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    Weekly amount (£)
                    <input type="text" inputMode="decimal" value={sasInput} onChange={(e) => setSasInput(e.target.value)}
                      placeholder={sasSaved ? String(Number(sasSaved.weekly_amount)) : sasSuggested ? String(Math.round(sasSuggested.vat + sasSuggested.wages + sasSuggested.mgmt + sasSuggested.rent)) : '0'}
                      className="mt-1 block w-full sm:w-36 border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-right text-gray-900" />
                  </label>
                  <button onClick={() => saveSetAside(false)}
                    className="w-full sm:w-auto inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition">
                    💾 Save
                  </button>
                  {sasSaved && (
                    <button onClick={() => saveSetAside(true)} className="text-xs text-gray-500 hover:text-gray-800 underline pb-3">Use automatic estimate</button>
                  )}
                </div>
                <p className="mt-2 text-xs text-gray-500">
                  {sasSaved ? `Using your figure: ${formatGBP(Number(sasSaved.weekly_amount))} a week.` : 'Using the automatic estimate.'}
                </p>
              </div>

              {/* FORECAST */}
              <div className="mb-6 bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold uppercase tracking-wider text-gray-500">Main account forecast</div>
                  <button
                    onClick={() => setForecastDaily(!forecastDaily)}
                    className="text-xs font-medium text-blue-600 hover:text-blue-800 bg-blue-50 hover:bg-blue-100 px-3 py-1.5 rounded-lg transition"
                  >
                    {forecastDaily ? 'Show by week' : 'Show day by day'}
                  </button>
                </div>
                {forecastView.length === 0 ? (
                  <div className="px-4 py-8 text-center text-gray-400 text-sm">Save your bank balance above to see the forecast.</div>
                ) : (
                  <>
                  <div className="md:hidden divide-y divide-gray-100">
                    {forecastView.map((w: any) => (
                      <div key={w.key} className={`px-4 py-3 ${w.low < 0 ? 'bg-red-50/60' : ''}`}>
                        <div className="flex items-baseline justify-between gap-3">
                          <span className="font-semibold text-gray-900">{w.label}{w.est ? ' ≈' : ''}</span>
                          <span className={`text-base font-bold ${w.closing < 0 ? 'text-red-700' : 'text-gray-900'}`}>{formatGBP(w.closing)}</span>
                        </div>
                        <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                          {([
                            ['Takings banked', w.takings, 'text-gray-700', ''],
                            ['Set aside (2nd acct)', w.setaside, 'text-gray-500', '-'],
                            ['Co-op direct debit', w.dd, 'text-red-600', '-'],
                            ['Cash suppliers', w.cash, 'text-red-600', '-'],
                            ['Other suppliers', w.other, 'text-red-600', '-'],
                          ] as [string, number, string, string][]).map(([lbl, v, cls, sign]) => (
                            <div key={lbl} className="flex justify-between gap-2">
                              <span className="text-gray-400">{lbl}</span>
                              <span className={`font-medium ${cls}`}>{v > 0 ? `${sign}${formatGBP(v)}` : '—'}</span>
                            </div>
                          ))}
                          {w.adj !== 0 && (
                            <div className="flex justify-between gap-2"><span className="text-gray-400">Adjustments</span><span className="font-medium text-gray-700">{formatGBP(w.adj)}</span></div>
                          )}
                          {!forecastDaily && (
                            <div className="flex justify-between gap-2"><span className="text-gray-400">Lowest in week</span><span className={`font-medium ${w.low < 0 ? 'text-red-700' : 'text-gray-600'}`}>{formatGBP(w.low)}</span></div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  <table className="hidden md:table min-w-full divide-y divide-gray-200 text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-4 py-3 text-left font-semibold text-gray-600">{forecastDaily ? 'Day' : 'Week'}</th>
                        <th className="px-4 py-3 text-right font-semibold text-gray-600" title="Takings (inc VAT) from 3 days earlier reaching the bank">Takings banked</th>
                        <th className="px-4 py-3 text-right font-semibold text-gray-600" title="Net VAT due, wages, management fee and Holloway Road rent are paid from the second account, so they come off the takings">Set aside (2nd account)</th>
                        <th className="px-4 py-3 text-right font-semibold text-gray-600">Co-op direct debit</th>
                        <th className="px-4 py-3 text-right font-semibold text-gray-600" title="Cash-paid suppliers such as Euro Express, at their recent average">Cash suppliers</th>
                        <th className="px-4 py-3 text-right font-semibold text-gray-600" title="Other supplier payments: uploaded invoices, then recent average once the uploads run out">Other suppliers</th>
                        <th className="px-4 py-3 text-right font-semibold text-gray-600">Adjustments</th>
                        <th className="px-4 py-3 text-right font-semibold text-gray-600">Closing balance</th>
                        {!forecastDaily && <th className="px-4 py-3 text-right font-semibold text-gray-600">Lowest in week</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-200 bg-white">
                      {forecastView.map((w: any) => (
                        <tr key={w.key} className={`hover:bg-gray-50 transition ${w.low < 0 ? 'bg-red-50/60' : ''}`}>
                          <td className="px-4 py-3 font-medium text-gray-900 whitespace-nowrap">{w.label}{w.est ? ' ≈' : ''}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{formatGBP(w.takings)}</td>
                          <td className="px-4 py-3 text-right text-gray-500">{w.setaside > 0 ? `-${formatGBP(w.setaside)}` : '—'}</td>
                          <td className="px-4 py-3 text-right text-red-600">{w.dd > 0 ? `-${formatGBP(w.dd)}` : '—'}</td>
                          <td className="px-4 py-3 text-right text-red-600">{w.cash > 0 ? `-${formatGBP(w.cash)}` : '—'}</td>
                          <td className="px-4 py-3 text-right text-red-600">{w.other > 0 ? `-${formatGBP(w.other)}` : '—'}</td>
                          <td className="px-4 py-3 text-right text-gray-700">{w.adj !== 0 ? formatGBP(w.adj) : '—'}</td>
                          <td className={`px-4 py-3 text-right font-bold ${w.closing < 0 ? 'text-red-700' : 'text-gray-900'}`}>{formatGBP(w.closing)}</td>
                          {!forecastDaily && <td className={`px-4 py-3 text-right ${w.low < 0 ? 'text-red-700 font-semibold' : 'text-gray-600'}`}>{formatGBP(w.low)}</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </>
                )}
                <p className="px-4 py-3 text-xs text-gray-400 border-t border-gray-100">
                  ≈ marks a period that includes estimates (sales not yet recorded, or Co-op invoices and other supplier invoices not yet uploaded). Takings are
                  taken to reach the bank 3 days after the sale, cash and card alike, using the same weekday&apos;s average over the last 8 weeks once actual sales run out.
                  {forecastRows[0] && (
                    <>
                      {' '}The set-aside column is the weekly amount above (or the automatic estimate), spread over 7 days, for VAT, wages, management fee and Holloway Road rent paid from the second account.
                    </>
                  )}
                  {' '}Co-op debits for invoices not yet issued use the median of the last 8 collections. This is an estimate to plan funds, not a bank statement.
                </p>
              </div>

              {/* ADJUSTMENTS */}
              <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
                <h2 className="text-sm font-semibold text-gray-700 mb-1">One-off adjustments</h2>
                <p className="text-xs text-gray-400 mb-3">Add anything the forecast cannot know about (a large payment, a refund, a transfer to or from the other account). They are included on their date.</p>
                <div className="flex flex-wrap items-end gap-3 mb-3">
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    Date
                    <input type="date" value={adjDate} onChange={(e) => setAdjDate(e.target.value)}
                      className="mt-1 block border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-gray-900" />
                  </label>
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    Description
                    <input type="text" value={adjDesc} onChange={(e) => setAdjDesc(e.target.value)}
                      className="mt-1 block w-full sm:w-56 border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-gray-900" />
                  </label>
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    Direction
                    <select value={adjDir} onChange={(e) => setAdjDir(e.target.value as 'out' | 'in')}
                      className="mt-1 block border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-gray-900">
                      <option value="out">Money out</option>
                      <option value="in">Money in</option>
                    </select>
                  </label>
                  <label className="w-full sm:w-auto text-xs font-medium text-gray-500">
                    Amount (£)
                    <input type="text" inputMode="decimal" value={adjAmt} onChange={(e) => setAdjAmt(e.target.value)} placeholder="0.00"
                      className="mt-1 block w-full sm:w-32 border border-gray-300 rounded-lg px-3 py-2 text-base sm:text-sm text-right text-gray-900" />
                  </label>
                  <button onClick={addAdjustment}
                    className="w-full sm:w-auto inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition">
                    Add
                  </button>
                </div>
                {adjRows.length > 0 && (
                  <table className="min-w-full text-sm">
                    <tbody className="divide-y divide-gray-100">
                      {adjRows.map((a: any) => (
                        <tr key={a.id}>
                          <td className="py-2 pr-4 text-gray-700 whitespace-nowrap">{formatDateGB(a.adj_date)}</td>
                          <td className="py-2 pr-4 text-gray-900">{a.description}</td>
                          <td className={`py-2 pr-4 text-right font-semibold ${Number(a.amount) < 0 ? 'text-red-600' : 'text-green-700'}`}>{formatGBP(Number(a.amount))}</td>
                          <td className="py-2 text-right"><button onClick={() => deleteAdjustment(a.id)} className="text-xs text-red-600 hover:text-red-800">Delete</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </>
      )}

      {tab === 'budget' && (
        <>
          {/* ✍️ SET BUDGET FORM (writes to Supabase) -- Master/Admin only */}
          {auth.canEditBudgets && (
            <div className="mb-6 bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
              <h2 className="text-sm font-semibold text-gray-700 mb-3">Set hours budget for this quarter</h2>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">Store</label>
                  <select
                    value={budgetFormStore}
                    onChange={(e) => setBudgetFormStore(e.target.value)}
                    className="w-full rounded-lg border-gray-300 p-2 text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  >
                    <option value="">Select a store...</option>
                    {branches.map(b => <option key={b.id} value={b.name}>{b.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 mb-1">Budget Hours</label>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    value={budgetFormHours}
                    onChange={(e) => setBudgetFormHours(e.target.value)}
                    placeholder="e.g. 1200"
                    className="w-full rounded-lg border-gray-300 p-2 text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>
                <button
                  onClick={saveBudget}
                  disabled={budgetSaving || !budgetFormStore || budgetFormHours === ''}
                  className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {budgetSaving ? 'Saving...' : '💾 Save Budget'}
                </button>
              </div>
              <p className="text-xs text-gray-400 mt-2">
                Quarters always start Jan/Apr/Jul/Oct 1st. Saving again for the same store + quarter updates the existing budget.
              </p>
              {budgetSaveMsg && (
                <p className={`text-sm mt-2 ${budgetSaveMsg.startsWith('Failed') ? 'text-red-600' : 'text-green-600'}`}>{budgetSaveMsg}</p>
              )}
            </div>
          )}

          {budgetError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load budget status: {budgetError}
            </div>
          )}

          {budgetLoading ? (
            <LoadingBlock label="Calculating hours used against budget..." />
          ) : (
            <>
              {/* DESKTOP: budget status table */}
              <div className="hidden md:block bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-6 py-3.5 text-left font-semibold text-gray-600">Store</th>
                      <th className="px-6 py-3.5 text-right font-semibold text-gray-600">Budget Hrs</th>
                      <th className="px-6 py-3.5 text-right font-semibold text-gray-600">Actual Hrs</th>
                      <th className="px-6 py-3.5 text-right font-semibold text-gray-600">Remaining</th>
                      <th className="px-6 py-3.5 text-right font-semibold text-gray-600">% Used</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {budgetStatus.length === 0 && (
                      <tr><td className="px-6 py-8 text-center text-gray-400" colSpan={5}>No stores found.</td></tr>
                    )}
                    {budgetStatus.map((row, idx) => {
                      const over = row.hours_remaining < 0;
                      const noBudget = Number(row.budget_hours) === 0;
                      return (
                        <tr key={idx} className={`hover:bg-gray-50 transition ${over ? 'bg-red-50/50' : ''}`}>
                          <td className="px-6 py-4 font-semibold text-gray-900">{row.store_name}</td>
                          <td className="px-6 py-4 text-right text-gray-700">{noBudget ? '—' : formatHours(row.budget_hours)}</td>
                          <td className="px-6 py-4 text-right text-gray-700">{formatHours(row.actual_hours)}</td>
                          <td className={`px-6 py-4 text-right font-semibold ${over ? 'text-red-700' : 'text-green-700'}`}>
                            {noBudget ? '—' : formatHours(row.hours_remaining)}
                          </td>
                          <td className={`px-6 py-4 text-right font-bold ${row.pct_used == null ? 'text-gray-400' : over ? 'text-red-700' : 'text-gray-900'}`}>
                            {row.pct_used == null ? 'no budget set' : `${row.pct_used}%`}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* MOBILE: budget status cards */}
              <div className="block md:hidden space-y-4">
                {budgetStatus.length === 0 && (
                  <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No stores found.</div>
                )}
                {budgetStatus.map((row, idx) => {
                  const over = row.hours_remaining < 0;
                  const noBudget = Number(row.budget_hours) === 0;
                  return (
                    <div key={idx} className={`bg-white p-4 rounded-xl border shadow-sm space-y-3 ${over ? 'border-red-200' : 'border-gray-200'}`}>
                      <div className="border-b border-gray-100 pb-2">
                        <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Store</span>
                        <div className="text-base font-bold text-gray-900">{row.store_name}</div>
                      </div>
                      <div className="grid grid-cols-2 gap-3 text-sm">
                        <div><div className="text-xs text-gray-400 font-medium">Budget Hrs</div><div className="font-semibold">{noBudget ? '—' : formatHours(row.budget_hours)}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Actual Hrs</div><div className="font-semibold">{formatHours(row.actual_hours)}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">Remaining</div><div className={`font-bold ${over ? 'text-red-700' : 'text-green-700'}`}>{noBudget ? '—' : formatHours(row.hours_remaining)}</div></div>
                        <div><div className="text-xs text-gray-400 font-medium">% Used</div><div className={`font-bold ${row.pct_used == null ? 'text-gray-400' : over ? 'text-red-700' : 'text-gray-900'}`}>{row.pct_used == null ? '—' : `${row.pct_used}%`}</div></div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}

      {tab === 'suppliers' && (
        <>
          {supplierByBranch.length > 0 && (
            <div className="mb-4 bg-white p-4 rounded-xl border border-gray-200 shadow-sm">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-500 mb-3">
                {supplierFilter === 'all' ? 'All Suppliers' : supplierFilter} · by branch
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                {supplierByBranch.map(([store, amount]) => (
                  <div key={store} className="bg-gray-50 rounded-lg p-3 border border-gray-100">
                    <div className="text-xs text-gray-500 font-medium truncate" title={store}>{store}</div>
                    <div className="text-sm font-bold text-gray-900">{formatGBP(amount)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-between items-center mb-4">
            <div className="text-sm text-gray-500">
              {supplierData.length} line{supplierData.length === 1 ? '' : 's'} · Total {formatGBP(supplierTotals.total)}{supplierTotals.vat > 0 ? ` (incl. ${formatGBP(supplierTotals.vat)} VAT)` : ''}
            </div>
            <button
              onClick={downloadSupplierCSV}
              disabled={supplierData.length === 0}
              className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm py-2.5 px-4 rounded-lg shadow-sm transition disabled:opacity-50 disabled:cursor-not-allowed"
            >
              📥 Download CSV
            </button>
          </div>

          {supplierError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load supplier report: {supplierError}
            </div>
          )}

          {supplierLoading ? (
            <LoadingBlock label="Retrieving supplier invoices..." />
          ) : (
            <>
              {/* DESKTOP: supplier report table */}
              <div className="hidden md:block bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Invoice Date</th>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Supplier</th>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Store</th>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Invoice / Details</th>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Account</th>
                      <th className="px-4 py-3.5 text-left font-semibold text-gray-600">Dept</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">Total</th>
                      <th className="px-4 py-3.5 text-right font-semibold text-gray-600">VAT</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white">
                    {supplierData.length === 0 && (
                      <tr><td className="px-4 py-8 text-center text-gray-400" colSpan={8}>No invoices in this date range.</td></tr>
                    )}
                    {supplierData.map((row, idx) => (
                      <tr key={idx} className="hover:bg-gray-50 transition">
                        <td className="px-4 py-3 text-gray-700 whitespace-nowrap">{row.invoice_date}</td>
                        <td className="px-4 py-3 font-medium text-gray-900 whitespace-nowrap">{row.supplier}</td>
                        <td className="px-4 py-3 text-gray-700 whitespace-nowrap">{row.store_name}</td>
                        <td className="px-4 py-3 text-gray-500">{row.details}</td>
                        <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{row.account}</td>
                        <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{row.dept}</td>
                        <td className="px-4 py-3 text-right font-semibold text-gray-900">{formatGBP(row.total)}</td>
                        <td className="px-4 py-3 text-right text-gray-500">{Number(row.vat) > 0 ? formatGBP(row.vat) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                  {supplierData.length > 0 && (
                    <tfoot className="bg-gray-50 border-t-2 border-gray-200">
                      <tr>
                        <td className="px-4 py-3 font-bold text-gray-700" colSpan={6}>Total</td>
                        <td className="px-4 py-3 text-right font-bold text-gray-900">{formatGBP(supplierTotals.total)}</td>
                        <td className="px-4 py-3 text-right font-bold text-gray-900">{supplierTotals.vat > 0 ? formatGBP(supplierTotals.vat) : '—'}</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>

              {/* MOBILE: supplier report cards */}
              <div className="block md:hidden space-y-4">
                {supplierData.length === 0 && (
                  <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No invoices in this date range.</div>
                )}
                {supplierData.map((row, idx) => (
                  <div key={idx} className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm space-y-3">
                    <div className="border-b border-gray-100 pb-2 flex justify-between items-start">
                      <div>
                        <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">{row.invoice_date}</span>
                        <div className="text-base font-bold text-gray-900">{row.supplier}</div>
                      </div>
                      <div className="text-base font-bold text-gray-900">{formatGBP(row.total)}</div>
                    </div>
                    <div className="grid grid-cols-2 gap-3 text-sm">
                      <div><div className="text-xs text-gray-400 font-medium">Store</div><div className="font-medium">{row.store_name}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">VAT</div><div className="font-medium">{Number(row.vat) > 0 ? formatGBP(row.vat) : '—'}</div></div>
                      <div className="col-span-2"><div className="text-xs text-gray-400 font-medium">Invoice / Details</div><div className="font-medium">{row.details}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Account</div><div className="font-medium">{row.account}</div></div>
                      <div><div className="text-xs text-gray-400 font-medium">Dept</div><div className="font-medium">{row.dept}</div></div>
                    </div>
                  </div>
                ))}
                {supplierData.length > 0 && (
                  <div className="bg-gray-900 text-white p-4 rounded-xl flex justify-between items-center font-bold">
                    <span>Total ({supplierData.length} lines)</span>
                    <span>{formatGBP(supplierTotals.total)}</span>
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {tab === 'tree' && (
        <>
          {(includeProjected || treeData.some((r: any) => r.account === 'Projected Costs')) && (
            <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm">
              🔮 A "Projected Costs" account is included below with the management fee not yet invoiced (plus finance costs and misc while the period is in progress). Invoiced management fees are shown against each store, split as per your projections.
            </div>
          )}
          <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
            <div className="text-sm text-gray-500">
              Total for range: <span className="font-bold text-gray-900">{formatGBP(costTreeGrandTotal)}</span>
            </div>
            <div className="flex gap-2">
              <button onClick={expandAllTree} className="text-xs font-medium text-blue-600 hover:text-blue-800 bg-blue-50 hover:bg-blue-100 px-3 py-1.5 rounded-lg transition">Expand Accounts</button>
              <button onClick={collapseAllTree} className="text-xs font-medium text-gray-500 hover:text-gray-700 bg-gray-100 hover:bg-gray-200 px-3 py-1.5 rounded-lg transition">Collapse All</button>
            </div>
          </div>

          {treeError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load the cost tree: {treeError}
            </div>
          )}

          {treeLoading ? (
            <LoadingBlock label="Building cost tree..." />
          ) : Object.keys(costTree).length === 0 ? (
            <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No costs in this date range.</div>
          ) : (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
              <div className="hidden sm:flex items-center gap-2 py-2.5 pr-3 pl-3 bg-gray-50 border-b border-gray-200 text-xs font-semibold uppercase tracking-wider text-gray-500">
                <span className="w-4" />
                <span className="flex-1">Account / Department / Store / Supplier</span>
                <span className="hidden sm:block w-24 text-center">Share</span>
                <span>Amount</span>
              </div>
              {sortedEntries(costTree).map(([name, node]) => (
                <CostTreeRow
                  key={name}
                  name={name}
                  node={node}
                  path={name}
                  level={0}
                  expanded={expandedNodes}
                  onToggle={toggleNode}
                  formatGBP={formatGBP}
                  parentTotal={costTreeGrandTotal}
                />
              ))}
            </div>
          )}
          <p className="text-xs text-gray-400 mt-3">
            Click any row with a ▶ to drill down: Account → Department → Store → Supplier → individual invoice lines.
          </p>
        </>
      )}

      {tab === 'other_income' && (
        <>
          <div className="mb-4 p-3 rounded-lg bg-blue-50 border border-blue-200 text-blue-800 text-sm">
            💰 Revenue that isn't till sales (e.g. wholesale invoices). Shown here regardless of the Settings toggle
            below -- that toggle only controls whether it's folded into Net Profit on Overview.
          </div>
          <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
            <div className="text-sm text-gray-500">
              Total for range: <span className="font-bold text-gray-900">{formatGBP(otherIncomeGrandTotal)}</span>
            </div>
            <div className="flex gap-2">
              <button onClick={expandAllOtherIncomeTree} className="text-xs font-medium text-blue-600 hover:text-blue-800 bg-blue-50 hover:bg-blue-100 px-3 py-1.5 rounded-lg transition">Expand Accounts</button>
              <button onClick={collapseAllOtherIncomeTree} className="text-xs font-medium text-gray-500 hover:text-gray-700 bg-gray-100 hover:bg-gray-200 px-3 py-1.5 rounded-lg transition">Collapse All</button>
            </div>
          </div>

          {otherIncomeTreeError && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
              Couldn&apos;t load the other income breakdown: {otherIncomeTreeError}
            </div>
          )}

          {otherIncomeTreeLoading ? (
            <LoadingBlock label="Building other income breakdown..." />
          ) : Object.keys(otherIncomeTree).length === 0 ? (
            <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No other operating income in this date range.</div>
          ) : (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
              <div className="hidden sm:flex items-center gap-2 py-2.5 pr-3 pl-3 bg-gray-50 border-b border-gray-200 text-xs font-semibold uppercase tracking-wider text-gray-500">
                <span className="w-4" />
                <span className="flex-1">Account / Department / Store / Supplier</span>
                <span className="hidden sm:block w-24 text-center">Share</span>
                <span>Amount</span>
              </div>
              {sortedEntries(otherIncomeTree).map(([name, node]) => (
                <CostTreeRow
                  key={name}
                  name={name}
                  node={node}
                  path={name}
                  level={0}
                  expanded={expandedOtherIncomeNodes}
                  onToggle={toggleOtherIncomeNode}
                  formatGBP={formatGBP}
                  parentTotal={otherIncomeGrandTotal}
                />
              ))}
            </div>
          )}
          <p className="text-xs text-gray-400 mt-3">
            Click any row with a ▶ to drill down: Account → Department → Store → Supplier → individual invoice lines.
          </p>
        </>
      )}

      {tab === 'vat_return' && (() => {
        const vatQuarterOptions = quarterPeriodOptions.filter(q => isVatReturnQuarterComplete(q.start, q.end));
        const selectedQuarterOpt = vatQuarterOptions.find(q => q.value === `q-${vatQuarter}`);
        return (
          <>
            <div className="mb-4 p-3 rounded-lg bg-blue-50 border border-blue-200 text-blue-800 text-sm">
              🧮 Real invoice values only -- no projected or budget costs are ever included here. Only complete
              quarters are shown (Q3 2026 onward: 21 days after quarter end, to give suppliers time to invoice;
              earlier quarters are available as soon as they have passed, since they are being backfilled from
              the old manual system).
            </div>

            <div className="flex flex-wrap items-center gap-2 mb-4">
              <label className="text-xs font-semibold uppercase tracking-wider text-gray-500">Quarter</label>
              {vatQuarterOptions.length === 0 ? (
                <span className="text-sm text-gray-400">No complete quarters available yet.</span>
              ) : (
                <select
                  value={`q-${vatQuarter}`}
                  onChange={(e) => setVatQuarter(e.target.value.replace(/^q-/, ''))}
                  className="rounded-lg border-gray-300 p-2 text-sm border focus:ring-2 focus:ring-blue-500 focus:outline-none"
                >
                  {vatQuarterOptions.map(q => (
                    <option key={q.value} value={q.value}>{q.label}</option>
                  ))}
                </select>
              )}
              {selectedQuarterOpt && (
                <span className="text-xs text-gray-400">{selectedQuarterOpt.start} to {selectedQuarterOpt.end}</span>
              )}
            </div>

            {vatReturnError && (
              <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm">
                Couldn&apos;t load the VAT return: {vatReturnError}
              </div>
            )}

            {vatReturnLoading ? (
              <LoadingBlock label="Building VAT return..." />
            ) : !vatReturnData ? (
              <div className="p-8 text-center text-gray-400 bg-white rounded-xl border border-gray-200">No data for this quarter.</div>
            ) : (
              <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">

                <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200 text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Outputs
                </div>

                {/* Shop Sales (incl PayPoint) -- drill down to store level */}
                <div className="border-b border-gray-100">
                  <button
                    onClick={() => setVatShopSalesExpanded(v => !v)}
                    className="w-full flex items-center gap-2 px-4 py-3 hover:bg-gray-50 transition text-left"
                  >
                    <span className="w-4 text-gray-400">{vatShopSalesExpanded ? '▼' : '▶'}</span>
                    <span className="flex-1 font-medium text-gray-800">Shop Sales (incl. PayPoint)</span>
                    <span className="text-xs text-gray-400 w-28 text-right">VAT {formatGBP(vatReturnData.shop_sales_vat)}</span>
                    <span className="font-semibold text-gray-900 w-28 text-right">{formatGBP(vatReturnData.shop_sales_net)}</span>
                  </button>
                  {vatShopSalesExpanded && (
                    <div className="bg-gray-50 border-t border-gray-100">
                      {vatShopSalesByStore.map((row: any) => (
                        <div key={row.store_name} className="flex items-center gap-2 pl-10 pr-4 py-2 text-sm border-b border-gray-100 last:border-b-0">
                          <span className="flex-1 text-gray-600">{row.store_name}</span>
                          <span className="text-xs text-gray-400 w-28 text-right">VAT {formatGBP(row.vat)}</span>
                          <span className="text-gray-800 w-28 text-right">{formatGBP(row.net_sales)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Other Income -- drill down to individual invoices */}
                <div className="border-b border-gray-200">
                  <button
                    onClick={() => setVatOtherIncomeExpanded(v => !v)}
                    className="w-full flex items-center gap-2 px-4 py-3 hover:bg-gray-50 transition text-left"
                  >
                    <span className="w-4 text-gray-400">{vatOtherIncomeExpanded ? '▼' : '▶'}</span>
                    <span className="flex-1 font-medium text-gray-800">Other Income</span>
                    <span className="text-xs text-gray-400 w-28 text-right">VAT {formatGBP(vatReturnData.other_income_vat)}</span>
                    <span className="font-semibold text-gray-900 w-28 text-right">{formatGBP(vatReturnData.other_income_net)}</span>
                  </button>
                  {vatOtherIncomeExpanded && (
                    <div className="bg-gray-50 border-t border-gray-100">
                      {vatOtherIncomeDetail.length === 0 ? (
                        <div className="pl-10 pr-4 py-2 text-sm text-gray-400">No other income invoices this quarter.</div>
                      ) : vatOtherIncomeDetail.map((row: any, i: number) => (
                        <div key={i} className="flex items-center gap-2 pl-10 pr-4 py-2 text-sm border-b border-gray-100 last:border-b-0">
                          <span className="text-gray-400 w-24 shrink-0">{row.invoice_date}</span>
                          <span className="flex-1 text-gray-600 truncate">{row.supplier} -- {row.details} ({row.store_name})</span>
                          <span className="text-xs text-gray-400 w-24 text-right">VAT {formatGBP(row.vat)}</span>
                          <span className="text-gray-800 w-28 text-right">{formatGBP(row.total - row.vat)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 px-4 py-2.5 bg-blue-50/50 text-sm">
                  <span className="flex-1 font-semibold text-gray-700">Output VAT</span>
                  <span className="font-bold text-gray-900 w-28 text-right">{formatGBP(vatReturnData.output_vat)}</span>
                </div>

                <div className="px-4 py-2.5 bg-gray-50 border-b border-t border-gray-200 text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Inputs
                </div>

                {/* Purchases (Box 7: all costs, net of VAT) -- no drill-down */}
                <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-100">
                  <span className="w-4" />
                  <span className="flex-1 font-medium text-gray-800">Purchases</span>
                  <span className="font-semibold text-gray-900 w-28 text-right">{formatGBP(vatReturnData.purchases_net)}</span>
                </div>

                {/* Input VAT -- no drill-down */}
                <div className="flex items-center gap-2 px-4 py-2.5 bg-blue-50/50 text-sm">
                  <span className="flex-1 font-semibold text-gray-700">Input VAT</span>
                  <span className="font-bold text-gray-900 w-28 text-right">{formatGBP(vatReturnData.input_vat)}</span>
                </div>

                {/* VAT due / refund */}
                <div className={`flex items-center gap-2 px-4 py-4 border-t-2 ${vatReturnData.vat_due >= 0 ? 'bg-red-50 border-red-200' : 'bg-green-50 border-green-200'}`}>
                  <span className={`flex-1 font-bold ${vatReturnData.vat_due >= 0 ? 'text-red-700' : 'text-green-700'}`}>
                    {vatReturnData.vat_due >= 0 ? 'VAT Due to HMRC' : 'VAT Refund Due'}
                  </span>
                  <span className={`font-bold text-lg ${vatReturnData.vat_due >= 0 ? 'text-red-700' : 'text-green-700'}`}>
                    {formatGBP(Math.abs(vatReturnData.vat_due))}
                  </span>
                </div>
              </div>
            )}
          </>
        );
      })()}
      </div>
    </div>
  );
}