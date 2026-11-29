/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import {
  ArrowPathIcon,
  ClockIcon,
  ExclamationCircleIcon,
  UserIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "@heroicons/react/24/outline";
import {
  computeSettledBills,
  fetchAllRows,
  parseDate,
  type ExecRole,
  type SettledBill,
} from "@/lib/billSettlement";

// Customer dues by executive
// --------------------------
// Uses the same settlement as the Executives page (customer payments clear the
// opening balance first, then the oldest bills). Amounts are the FULL amount
// the customer still owes on bills made by that executive - not the
// executive's commission share.

// "YYYY-MM" for one calendar month, "older" for anything before the months
// shown, or "all".
type AgeFilter = string;

// The current month and the 3 before it, newest first.
function recentMonths(count = 4): { key: string; label: string }[] {
  const now = new Date();
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    return {
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
      label: d.toLocaleDateString("en-IN", { month: "short", year: "numeric" }),
    };
  });
}

function monthKeyOf(ts: number) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
type RoleFilter = "all" | "main";

type DueBill = SettledBill & { daysPending: number };

type CustomerDue = {
  key: string;
  customerId: number | null;
  customerName: string;
  execNames: string[];
  bills: DueBill[];
  due: number;
  oldestDays: number;
  lastBillDate: string;
};

type ExecRow = {
  name: string;
  customers: CustomerDue[];
  totalDue: number;
  oldestDays: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

const fmt = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

const fmtDate = (d: string) => {
  const ts = parseDate(d);
  if (!ts) return d || "—";
  return new Date(ts).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
};

function ageColor(days: number) {
  if (days > 90) return { bg: "#fef2f2", fg: "#991b1b", border: "#fecaca" };
  if (days > 60) return { bg: "#fff7ed", fg: "#9a3412", border: "#fed7aa" };
  if (days > 30) return { bg: "#fffbeb", fg: "#b45309", border: "#fde68a" };
  return { bg: "#f8fafc", fg: "#334155", border: "#e2e8f0" };
}

// Group a list of bills into one row per customer.
function groupByCustomer(bills: DueBill[]): CustomerDue[] {
  const map = new Map<string, CustomerDue>();
  bills.forEach((b) => {
    const key = b.customerId ? String(b.customerId) : `name:${b.customerName}`;
    let c = map.get(key);
    if (!c) {
      c = { key, customerId: b.customerId, customerName: b.customerName, execNames: [], bills: [], due: 0, oldestDays: 0, lastBillDate: "" };
      map.set(key, c);
    }
    c.bills.push(b);
    c.due += b.credit;
    c.oldestDays = Math.max(c.oldestDays, b.daysPending);
    if (!c.lastBillDate || parseDate(b.date) > parseDate(c.lastBillDate)) c.lastBillDate = b.date;
    (b.execs.length ? b.execs : [{ name: "Unassigned", role: "main" as ExecRole }]).forEach((e) => {
      if (!c!.execNames.includes(e.name)) c!.execNames.push(e.name);
    });
  });
  return Array.from(map.values())
    .map((c) => ({ ...c, bills: c.bills.sort((a, b) => b.daysPending - a.daysPending) }))
    .sort((a, b) => b.due - a.due);
}

const pillGroup: React.CSSProperties = {
  display: "flex",
  background: "#f1f5f9",
  padding: 4,
  borderRadius: 10,
  border: "1px solid #e2e8f0",
  gap: 2,
  flexWrap: "wrap",
};

const pill = (active: boolean): React.CSSProperties => ({
  padding: "6px 12px",
  fontSize: 12,
  fontWeight: 700,
  borderRadius: 6,
  border: "none",
  cursor: "pointer",
  background: active ? "#ffffff" : "transparent",
  color: active ? "#0f172a" : "#64748b",
  boxShadow: active ? "0 1px 3px rgba(0,0,0,0.1)" : "none",
});

const card: React.CSSProperties = {
  background: "#ffffff",
  borderRadius: 12,
  border: "1px solid #e2e8f0",
  boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
};

export default function CustomerDuesPage() {
  const supabase = useMemo(() => createClient(), []);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [rawLedger, setRawLedger] = useState<any[]>([]);
  const [rawAdjustments, setRawAdjustments] = useState<any[]>([]);
  const [rawCustomers, setRawCustomers] = useState<any[]>([]);

  const [selectedExec, setSelectedExec] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [age, setAge] = useState<AgeFilter>(() => recentMonths()[0].key);
  const [role, setRole] = useState<RoleFilter>("all");

  const loadData = async (isRefresh = false) => {
    try {
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      // Full history is needed: payments settle the oldest bills first.
      const [ledger, adjustments, customers] = await Promise.all([
        fetchAllRows(supabase, "bill_transaction_ledger"),
        fetchAllRows(supabase, "bill_adjustments"),
        fetchAllRows(supabase, "customers", "id, name, opening_balance"),
      ]);
      setRawLedger(ledger);
      setRawAdjustments(adjustments);
      setRawCustomers(customers);
    } catch (err: any) {
      console.error("Failed to load customer dues:", err);
      setLoadError(err?.message || "Failed to load data");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // All bills that still have money due.
  const dueBills: DueBill[] = useMemo(() => {
    const { allBills } = computeSettledBills(rawLedger, rawAdjustments, rawCustomers);
    const now = Date.now();
    return allBills
      .filter((b) => b.status !== "paid" && b.credit > 0.5)
      .map((b) => {
        const ts = parseDate(b.date);
        return { ...b, daysPending: ts ? Math.max(0, Math.floor((now - ts) / DAY_MS)) : 0 };
      });
  }, [rawLedger, rawAdjustments, rawCustomers]);

  // Month filter: keeps only bills dated in the chosen month, so the amounts
  // shown are what is still owed on that month's bills.
  const months = useMemo(() => recentMonths(), []);
  const ageBills: DueBill[] = useMemo(() => {
    if (age === "all") return dueBills;
    const oldestShown = months[months.length - 1].key;
    return dueBills.filter((b) => {
      const ts = parseDate(b.date);
      if (!ts) return false; // no usable date: only under "All"
      const key = monthKeyOf(ts);
      return age === "older" ? key < oldestShown : key === age;
    });
  }, [dueBills, age, months]);

  // One row per executive, each with their customers.
  const execRows: ExecRow[] = useMemo(() => {
    const billsByExec: Record<string, DueBill[]> = {};
    ageBills.forEach((b) => {
      const execs = b.execs.length ? b.execs : [{ name: "Unassigned", role: "main" as ExecRole }];
      execs.forEach((e) => {
        if (role === "main" && e.role !== "main") return;
        (billsByExec[e.name] ||= []).push(b);
      });
    });
    return Object.entries(billsByExec)
      .map(([name, bills]) => {
        const customers = groupByCustomer(bills);
        return {
          name,
          customers,
          totalDue: customers.reduce((s, c) => s + c.due, 0),
          oldestDays: customers.reduce((m, c) => Math.max(m, c.oldestDays), 0),
        };
      })
      .filter((r) => r.customers.length > 0)
      .sort((a, b) => b.totalDue - a.totalDue);
  }, [ageBills, role]);

  // "All executives" view: every customer once, across all their unpaid bills.
  const allCustomers: CustomerDue[] = useMemo(() => {
    const execAllowed = (b: DueBill) =>
      role === "all" || b.execs.length === 0 || b.execs.some((e) => e.role === "main");
    return groupByCustomer(ageBills.filter(execAllowed));
  }, [ageBills, role]);

  const currentRow = selectedExec ? execRows.find((r) => r.name === selectedExec) || null : null;
  const tableCustomers = currentRow ? currentRow.customers : allCustomers;

  const totalDue = allCustomers.reduce((s, c) => s + c.due, 0);

  if (loading) {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: "60vh", gap: 16 }}>
        <div style={{ width: 40, height: 40, border: "3px solid #e2e8f0", borderTopColor: "#2563eb", borderRadius: "50%", animation: "spin 1s linear infinite" }} />
        <div style={{ fontSize: 16, fontWeight: 600, color: "#64748b" }}>Loading customer dues...</div>
      </div>
    );
  }

  return (
    <div className="page" style={{ maxWidth: 1400, margin: "0 auto", paddingBottom: 40 }}>
      {/* Header */}
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 16, marginBottom: 20 }}>
        <div>
          <h1 style={{ fontSize: 28, fontWeight: 800, color: "#0f172a", margin: 0, letterSpacing: "-0.02em" }}>
            Customer Dues by Executive
          </h1>
          <p style={{ fontSize: 14, color: "#64748b", margin: "4px 0 0 0", fontWeight: 500 }}>
            How much each customer owes us, grouped by the executive who made the sale.
          </p>
        </div>
        <button
          onClick={() => loadData(true)}
          disabled={refreshing}
          title="Refresh"
          style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", cursor: "pointer", display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 600 }}
        >
          <ArrowPathIcon style={{ width: 16, height: 16, animation: refreshing ? "spin 1s linear infinite" : "none" }} />
          Refresh
        </button>
      </div>

      {loadError && (
        <div style={{ ...card, padding: 14, marginBottom: 16, borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b", fontWeight: 600, fontSize: 14 }}>
          Could not load data: {loadError}
        </div>
      )}

      {/* Filters */}
      <div style={{ ...card, padding: "12px 16px", marginBottom: 20, display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: "#475569" }}>Bill month:</span>
        <div style={pillGroup} title="Month the bill was made">
          {([
            ...months.map((m) => [m.key, m.label] as [AgeFilter, string]),
            ["older", "Older"],
            ["all", "All"],
          ] as [AgeFilter, string][]).map(([id, label]) => (
            <button key={id} style={pill(age === id)} onClick={() => setAge(id)}>
              {label}
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <div style={pillGroup} title="Main = the executive who made the sale; Sub = helper on the bill">
          {([
            ["all", "Main + Sub"],
            ["main", "Main only"],
          ] as [RoleFilter, string][]).map(([id, label]) => (
            <button key={id} style={pill(role === id)} onClick={() => setRole(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(260px, 320px) 1fr", gap: 20, alignItems: "start" }} className="dues-grid">
        {/* Executive list */}
        <div style={{ ...card, overflow: "hidden" }}>
          <button
            onClick={() => setSelectedExec(null)}
            style={{
              width: "100%", textAlign: "left", padding: "12px 16px", border: "none", borderBottom: "1px solid #e2e8f0", cursor: "pointer",
              background: selectedExec === null ? "#eff6ff" : "#ffffff", fontWeight: 700, fontSize: 14, color: "#0f172a",
              display: "flex", justifyContent: "space-between",
            }}
          >
            <span>All executives</span>
            <span style={{ color: "#dc2626" }}>{fmt(totalDue)}</span>
          </button>
          {execRows.length === 0 && (
            <div style={{ padding: 20, fontSize: 13, color: "#64748b" }}>No customers match these filters.</div>
          )}
          {execRows.map((r) => {
            const active = selectedExec === r.name;
            const c = ageColor(r.oldestDays);
            return (
              <button
                key={r.name}
                onClick={() => { setSelectedExec(active ? null : r.name); setExpanded(null); }}
                style={{
                  width: "100%", textAlign: "left", padding: "12px 16px", border: "none", borderBottom: "1px solid #f1f5f9", cursor: "pointer",
                  background: active ? "#eff6ff" : "#ffffff", borderLeft: active ? "4px solid #2563eb" : "4px solid transparent",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 14, color: "#0f172a" }}>
                    <UserIcon style={{ width: 15, height: 15, color: "#64748b" }} />
                    {r.name}
                  </span>
                  <span style={{ fontWeight: 800, fontSize: 14, color: "#dc2626" }}>{fmt(r.totalDue)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, fontSize: 12, color: "#64748b", fontWeight: 500 }}>
                  <span>{r.customers.length} customers</span>
                  <span style={{ padding: "1px 8px", borderRadius: 999, background: c.bg, color: c.fg, border: `1px solid ${c.border}`, fontWeight: 700 }}>
                    oldest {r.oldestDays}d
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Customers table */}
        <div style={{ ...card, overflow: "hidden" }}>
          <div style={{ padding: "12px 16px", borderBottom: "1px solid #e2e8f0", fontWeight: 700, fontSize: 14, color: "#0f172a", display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <span>{currentRow ? `${currentRow.name}'s customers` : "All customers"} ({tableCustomers.length})</span>
            <span style={{ fontSize: 12, color: "#64748b", fontWeight: 500 }}>Highest amount first · click a row for its bills</span>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="db-table" style={{ width: "100%", margin: 0 }}>
              <thead>
                <tr>
                  <th style={{ width: 28 }}></th>
                  <th>Customer</th>
                  <th>Executive</th>
                  <th className="right">Unpaid Bills</th>
                  <th>Last Bill</th>
                  <th className="right">Oldest Pending</th>
                  <th className="right">Amount Owed</th>
                </tr>
              </thead>
              <tbody>
                {tableCustomers.length === 0 && (
                  <tr>
                    <td colSpan={7} style={{ textAlign: "center", padding: 32, color: "#64748b" }}>
                      <ExclamationCircleIcon style={{ width: 22, height: 22, display: "inline", verticalAlign: "middle", marginRight: 6 }} />
                      No customers match these filters.
                    </td>
                  </tr>
                )}
                {tableCustomers.map((c) => {
                  const ac = ageColor(c.oldestDays);
                  const isOpen = expanded === c.key;
                  const Chevron = isOpen ? ChevronDownIcon : ChevronRightIcon;
                  return (
                    <React.Fragment key={c.key}>
                      <tr onClick={() => setExpanded(isOpen ? null : c.key)} style={{ cursor: "pointer", background: isOpen ? "#f8fafc" : undefined }}>
                        <td><Chevron style={{ width: 14, height: 14, color: "#64748b" }} /></td>
                        <td>
                          {c.customerId ? (
                            <Link
                              href={`/customers/${c.customerId}`}
                              onClick={(e) => e.stopPropagation()}
                              style={{ color: "#2563eb", fontWeight: 700, textDecoration: "none" }}
                            >
                              {c.customerName}
                            </Link>
                          ) : (
                            <span style={{ fontWeight: 700 }}>{c.customerName}</span>
                          )}
                        </td>
                        <td style={{ fontSize: 13, color: "#334155" }}>{c.execNames.join(", ")}</td>
                        <td className="right">{c.bills.length}</td>
                        <td style={{ whiteSpace: "nowrap" }}>{fmtDate(c.lastBillDate)}</td>
                        <td className="right">
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 8px", borderRadius: 999, background: ac.bg, color: ac.fg, border: `1px solid ${ac.border}`, fontWeight: 700, fontSize: 12, whiteSpace: "nowrap" }}>
                            <ClockIcon style={{ width: 12, height: 12 }} />
                            {c.oldestDays}d
                          </span>
                        </td>
                        <td className="right" style={{ fontWeight: 800, color: "#dc2626", fontSize: 15 }}>{fmt(c.due)}</td>
                      </tr>
                      {isOpen && (
                        <tr>
                          <td></td>
                          <td colSpan={6} style={{ background: "#f8fafc", padding: "8px 12px 14px" }}>
                            <div style={{ fontSize: 12, fontWeight: 700, color: "#64748b", marginBottom: 6 }}>Unpaid bills</div>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                              {c.bills.map((b) => (
                                <div key={b.billNo} style={{ background: "#fff", border: "1px solid #e2e8f0", borderRadius: 8, padding: "6px 10px", fontSize: 12 }}>
                                  <b>#{b.billNo}</b> · {fmtDate(b.date)} · {b.daysPending}d ·{" "}
                                  <span style={{ color: "#dc2626", fontWeight: 700 }}>{fmt(b.credit)}</span>
                                  {b.paid > 0 && <span style={{ color: "#64748b" }}> (of {fmt(b.amount)})</span>}
                                </div>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <style>{`
        @media (max-width: 900px) {
          .dues-grid { grid-template-columns: 1fr !important; }
        }
      `}</style>
    </div>
  );
}
