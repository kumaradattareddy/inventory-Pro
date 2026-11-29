/* eslint-disable @typescript-eslint/no-explicit-any */
// Shared bill settlement logic used by the Executives and Unpaid Bills pages.
// Bills are built from the bill_transaction_ledger view, executives come from
// bill_adjustments (type = 'executive'), and each customer's payments are
// applied to their opening balance first and then to their oldest bills (FIFO).

// A sub executive earns a 10% commission credit on a bill; the main executive gets the full 100%.
export const SUB_EXECUTIVE_SHARE = 0.10;

export type ExecRole = "main" | "sub";
export type ExecEntry = { name: string; role: ExecRole };

export type BillItem = {
  billNo: string;
  date: string;
  customerId: number | null;
  customerName: string;
  amount: number;
  paid: number;
  credit: number;
  status: "paid" | "partial" | "unpaid";
  role?: ExecRole; // role this specific executive played on this bill (set per-executive when aggregating)
  sharedWith?: string; // main only: name(s) of the sub executive(s) who took a cut of this bill
};

export type SettledBill = BillItem & { execs: ExecEntry[] };

// Robust date parser that handles "DD/MM/YYYY", "D/M/YYYY", "YYYY-MM-DD", ISO strings, and timestamps
export function parseDate(d: string | null | undefined): number {
  if (!d) return 0;
  const str = String(d).trim();
  if (!str || str === "—") return 0;

  // DD/MM/YYYY or D/M/YYYY
  if (str.includes("/")) {
    const parts = str.split("/");
    if (parts.length === 3) {
      const day = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10) - 1;
      let year = parseInt(parts[2], 10);
      if (year < 100) year += 2000;
      const parsed = new Date(year, month, day).getTime();
      if (!isNaN(parsed)) return parsed;
    }
  }

  // DD-MM-YYYY or YYYY-MM-DD
  if (str.includes("-") && !str.includes("T")) {
    const parts = str.split("-");
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        const year = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const day = parseInt(parts[2], 10);
        const parsed = new Date(year, month, day).getTime();
        if (!isNaN(parsed)) return parsed;
      } else {
        const day = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const year = parseInt(parts[2], 10);
        const parsed = new Date(year, month, day).getTime();
        if (!isNaN(parsed)) return parsed;
      }
    }
  }

  const native = new Date(str).getTime();
  return isNaN(native) ? 0 : native;
}

// Helper: fetch all pages of a table from Supabase (1000 rows per request)
export async function fetchAllRows(supabase: any, table: string, select = "*") {
  const PAGE_SIZE = 1000;
  let from = 0;
  let allData: any[] = [];
  let hasMore = true;

  while (hasMore) {
    const { data, error } = await supabase
      .from(table)
      .select(select)
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      console.error(`Error fetching ${table}:`, error);
      break;
    }

    if (data && data.length > 0) {
      allData = allData.concat(data);
      if (data.length < PAGE_SIZE) {
        hasMore = false;
      } else {
        from += PAGE_SIZE;
      }
    } else {
      hasMore = false;
    }
  }
  return allData;
}

export function computeSettledBills(rawLedger: any[], rawAdjustments: any[], rawCustomers: any[]) {
  const custMap = new Map<number, string>();
  rawCustomers.forEach((c) => custMap.set(c.id, c.name));

  // 1. Group Ledger entries by (bill_no, customer_id) and extract standalone payments
  const billGroups: Record<string, { bNo: string; cid: number | null; items: any[] }> = {};
  const standalonePaymentsByCustomer: Record<number, number> = {};

  rawLedger.forEach((row) => {
    const bNo = row.bill_no ? String(row.bill_no).trim() : "";
    const t = (row.type || "").toLowerCase();
    const cid = row.customer_id ? Number(row.customer_id) : null;
    const amt = Number(row.amount) || 0;

    if (!bNo || bNo === "—") {
      // Standalone transaction without a bill number
      if (cid) {
        if (t === "payment") {
          standalonePaymentsByCustomer[cid] = (standalonePaymentsByCustomer[cid] || 0) + Math.abs(amt);
        } else if (t === "discount" && amt < 0) {
          standalonePaymentsByCustomer[cid] = (standalonePaymentsByCustomer[cid] || 0) + Math.abs(amt);
        }
      }
    } else {
      const groupKey = `${bNo}__${cid || 'none'}`;
      if (!billGroups[groupKey]) billGroups[groupKey] = { bNo, cid, items: [] };
      billGroups[groupKey].items.push(row);
    }
  });

  // 2. Map bill_no to executives, with role (main/sub).
  // bill_adjustments.id reliably preserves insertion order — executives are
  // always inserted [main, sub] — so the lowest id per bill is the main
  // executive and any after it is sub. (The ledger view carries the same
  // "Executive" rows too, but with no ordering info since they share a
  // timestamp, so bill_adjustments is used as the sole source of truth here.)
  const billToExecs: Record<string, ExecEntry[]> = {};
  const execAdjustments = rawAdjustments
    .filter((adj) => adj.type?.toLowerCase() === "executive" && adj.bill_no && adj.details)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));

  execAdjustments.forEach((adj) => {
    const bNo = String(adj.bill_no).trim();
    const exName = String(adj.details).trim();
    if (!bNo || !exName) return;
    const list = billToExecs[bNo] || (billToExecs[bNo] = []);
    if (!list.some((e) => e.name === exName)) {
      list.push({ name: exName, role: list.length === 0 ? "main" : "sub" });
    }
  });

  // 2.5 Map bill_no to customer_id from all sources
  const billToCustomer: Record<string, number> = {};
  rawLedger.forEach((row) => {
    const bNo = row.bill_no ? String(row.bill_no).trim() : "";
    if (bNo && row.customer_id) {
      billToCustomer[bNo] = Number(row.customer_id);
    }
  });
  rawAdjustments.forEach((adj) => {
    const bNo = adj.bill_no ? String(adj.bill_no).trim() : "";
    if (bNo && adj.customer_id) {
      billToCustomer[bNo] = Number(adj.customer_id);
    }
  });

  // 3. Process each bill group (Sales, payments, and discount returns)
  const customerBillsMap: Record<number, any[]> = {};
  const unassignedCustomerBills: any[] = [];
  const customerTotalPayments: Record<number, number> = { ...standalonePaymentsByCustomer };

  Object.values(billGroups).forEach(({ bNo, cid: groupCid, items }) => {
    const sorted = [...items].sort((a, b) => parseDate(a.date) - parseDate(b.date));
    const first = sorted[0];
    const billDate = first?.date || "";

    // Customer resolution
    const itemWithCust = sorted.find((i) => i.customer_id);
    const cid =
      groupCid ||
      (itemWithCust?.customer_id ? Number(itemWithCust.customer_id) : null) ||
      billToCustomer[bNo] ||
      null;
    const customerName = cid && custMap.has(cid) ? custMap.get(cid)! : "—";

    let billNet = 0;
    let billPayments = 0;

    sorted.forEach((item) => {
      const t = (item.type || "").toLowerCase();
      const amt = Number(item.amount) || 0;
      if (["sale", "charge", "extra charges", "hamali", "transport", "gst"].includes(t)) {
        billNet += amt;
      } else if (t === "discount") {
        billNet -= Math.abs(amt);
      } else if (t === "payment") {
        billPayments += Math.abs(amt);
      }
    });

    // Add payments on this bill into customer's payment pool
    if (cid && billPayments > 0) {
      customerTotalPayments[cid] = (customerTotalPayments[cid] || 0) + billPayments;
    }

    const execs = billToExecs[bNo] || [];

    if (billNet > 0) {
      const billObj = {
        billNo: bNo,
        date: billDate,
        customerId: cid,
        customerName,
        amount: Math.round(billNet * 100) / 100,
        directPaid: 0,
        fifoPaid: 0,
        paid: 0,
        credit: Math.round(billNet * 100) / 100,
        status: "unpaid" as "paid" | "partial" | "unpaid",
        execs,
      };

      if (cid) {
        if (!customerBillsMap[cid]) customerBillsMap[cid] = [];
        customerBillsMap[cid].push(billObj);
      } else {
        unassignedCustomerBills.push(billObj);
      }
    } else {
      // Standalone discount returns / credit notes on bills with billNet < 0
      if (cid && billNet < 0) {
        customerTotalPayments[cid] = (customerTotalPayments[cid] || 0) + Math.abs(billNet);
      }
    }
  });

  // Customer Opening Balance Map
  const custOpeningBalanceMap = new Map<number, number>();
  rawCustomers.forEach((c) => custOpeningBalanceMap.set(c.id, Number(c.opening_balance) || 0));

  // 4. Run Pure Chronological FIFO Settlement for each customer (Oldest bills & opening balance cleared first)
  const allBills: (BillItem & { execs: ExecEntry[] })[] = [...unassignedCustomerBills];

  Object.entries(customerBillsMap).forEach(([cidStr, cBills]) => {
    const cid = Number(cidStr);
    // Sort bills chronologically (oldest to newest)
    cBills.sort((a, b) => parseDate(a.date) - parseDate(b.date));

    let pool = customerTotalPayments[cid] || 0;

    // Step A: Reduce Customer's Opening Balance FIRST
    let openingBal = custOpeningBalanceMap.get(cid) || 0;
    if (openingBal > 0 && pool > 0) {
      const reduceOp = Math.min(openingBal, pool);
      openingBal -= reduceOp;
      pool -= reduceOp;
    }

    // Step B: Settle oldest unpaid bills in chronological order (FIFO)
    cBills.forEach((b) => {
      if (pool > 0) {
        const settlement = Math.min(b.amount, pool);
        b.paid = Math.round(settlement * 100) / 100;
        b.credit = Math.round(Math.max(0, b.amount - b.paid) * 100) / 100;
        pool -= settlement;

        if (b.paid >= b.amount) {
          b.status = "paid";
        } else if (b.paid > 0) {
          b.status = "partial";
        } else {
          b.status = "unpaid";
        }
      } else {
        b.paid = 0;
        b.credit = b.amount;
        b.status = "unpaid";
      }
      allBills.push(b);
    });
  });

  return { allBills, allExecNames: Array.from(new Set(Object.values(billToExecs).flatMap((list) => list.map((e) => e.name)))) };
}
