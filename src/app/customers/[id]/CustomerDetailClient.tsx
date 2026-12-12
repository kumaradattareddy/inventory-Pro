"use client";

// React
import { useEffect, useState, useMemo } from "react";
import { createClient } from "../../../lib/supabase/client";
import { useRouter } from "next/navigation";

/* =======================
   Types
======================= */

type Customer = {
  id: number;
  name: string;
  opening_balance: number | null;
};

type LedgerRow = {
  bill_no: string | null;
  customer_id: number | null;
  date: string;
  type: "Sale" | "Payment" | "Payout" | "Charge" | "Discount" | "Executive";
  details: string;
  qty?: number | null;
  price_per_unit?: number | null;
  amount: number; // signed from view
};

type Transaction = LedgerRow & {
  running_balance?: number;
  qty_pcs?: number | null;
  granite_size?: string | null;
};

type Grouped = Record<string, Transaction[]>;

type ExecEntry = { name: string; role: "main" | "sub" };

type BillGroup = {
  billNo: string;
  execs: ExecEntry[];
  items: Transaction[];
  summary: {
    billNet: number;
    totalPaid: number;
    billBalance: number;
  };
};

/* =======================
   Component
======================= */

export default function CustomerDetailClient({ id }: { id: string }) {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();

  const [customer, setCustomer] = useState<Customer | null>(null);
  const [currentBalance, setCurrentBalance] = useState<number | null>(null);
  const [billGroups, setBillGroups] = useState<BillGroup[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function run() {
      setLoading(true);
      const customerId = Number(id);

      /* -----------------------
         Fetch customer, ledger, and stock_moves ALL in parallel
      ------------------------ */
      const [custRes, ledgerRes, stockMovesRes, execRes] = await Promise.all([
        supabase
          .from("customers")
          .select("id, name, opening_balance")
          .eq("id", customerId)
          .single(),
        supabase
          .from("bill_transaction_ledger")
          .select("*")
          .eq("customer_id", customerId)
          .order("date", { ascending: true })
          .limit(5000),
        supabase
          .from("stock_moves")
          .select("bill_no, price_per_unit, qty, qty_pcs, product:product_id(name, size, material)")
          .eq("customer_id", customerId)
          .in("kind", ["sale", "purchase"])
          .limit(5000),
        // Fetched straight from bill_adjustments, ordered by id: the ledger view has
        // no ordering info for executive rows (same timestamp), but id reliably
        // preserves insertion order, and executives are always inserted [main, sub].
        supabase
          .from("bill_adjustments")
          .select("id, bill_no, details")
          .eq("customer_id", customerId)
          .eq("type", "executive")
          .order("id", { ascending: true }),
      ]);

      const execRoleMap = new Map<string, ExecEntry[]>();
      (execRes.data ?? []).forEach((row: any) => {
        if (!row.bill_no || !row.details) return;
        const list = execRoleMap.get(row.bill_no) ?? [];
        if (!list.some((e) => e.name === row.details)) {
          list.push({ name: row.details, role: list.length === 0 ? "main" : "sub" });
        }
        execRoleMap.set(row.bill_no, list);
      });

      if (custRes.error) {
        console.error(custRes.error);
        setLoading(false);
        return;
      }

      const cust = custRes.data;
      setCustomer(cust);

      if (ledgerRes.error) {
        console.error(ledgerRes.error);
        setLoading(false);
        return;
      }

      const rows = (ledgerRes.data ?? []) as LedgerRow[];
      const smData = stockMovesRes.data ?? [];

      /* -----------------------
         3) Enrich rows with qty_pcs (no running balance yet)
      ------------------------ */
      const enrichedRows: Transaction[] = rows.map((r) => {
        let pcs: number | null | undefined = null;
        let graniteSize: string | null = null;
        if (r.type === "Sale") {
          // Attempt to match with stock_moves
          const match: any = smData.find((sm: any) =>
            String(sm.bill_no) === String(r.bill_no) &&
            Number(sm.price_per_unit) === Number(r.price_per_unit) &&
            Number(sm.qty) === Number(r.qty) &&
            (!sm.product || !r.details || r.details.includes(sm.product.name ?? ""))
          );
          if (match && match.qty_pcs) pcs = match.qty_pcs;
          if (match?.product?.material?.toLowerCase() === "granite" && match.product.size) {
            graniteSize = match.product.size;
          }
        }
        return { ...r, qty_pcs: pcs, granite_size: graniteSize };
      });

      /* -----------------------
         4) Group by bill FIRST (before computing running balance)
      ------------------------ */
      const grouped: Grouped = enrichedRows.reduce((acc, t) => {
        const key = t.bill_no ?? "No Bill";
        (acc[key] ||= []).push(t);
        return acc;
      }, {} as Grouped);

      const groups: BillGroup[] = Object.entries(grouped).map(
        ([billNo, itemsRaw]) => {
          const execs = execRoleMap.get(billNo) ?? [];

          const items = itemsRaw.filter((i) => i.type !== "Executive");

          /* -----------------------
             Bill summary (CORRECT)
          ------------------------ */
          const billNet = Math.round(
            items
              .filter((i) => ["Sale", "Charge", "Discount"].includes(i.type))
              .reduce((s, i) => s + i.amount, 0)
          * 100) / 100;

          const totalPaid = Math.round(
            items
              .filter((i) => i.type === "Payment" || i.type === "Payout")
              .reduce((s, i) => s + Math.abs(i.amount), 0)
          * 100) / 100;

          const rawBillBalance = billNet - totalPaid;
          const billBalance = Math.round(rawBillBalance * 100) / 100;

          return {
            billNo,
            execs,
            items,
            summary: { billNet, totalPaid, billBalance },
          };
        }
      );

      // Sort bill groups chronologically by earliest item date
      groups.sort(
        (a, b) =>
          new Date(a.items[0]?.date || 0).getTime() -
          new Date(b.items[0]?.date || 0).getTime()
      );

      /* -----------------------
         5) Recalculate running balance in DISPLAY order
            (bill-by-bill, item-by-item within each bill)
            so it never appears to go backwards within a group.
      ------------------------ */
      let running = cust.opening_balance ?? 0;
      for (const group of groups) {
        for (const item of group.items) {
          const rawRunning = running + item.amount;
          running = Math.round(rawRunning * 100) / 100;
          item.running_balance = running === -0 ? 0 : running;
        }
      }

      setCurrentBalance(running);

      setBillGroups(groups);
      setLoading(false);
    }

    run();
  }, [id, supabase]);

  /* =======================
     Render
======================= */

  if (loading) return <div className="p-4">Loading...</div>;
  if (!customer) return <div className="p-4">Customer not found</div>;

  return (
    <div className="page">
      {/* Header */}
      <div className="page-header">
        <button
          className="btn btn-sm btn-secondary"
          onClick={() => router.back()}
          style={{ marginRight: 12 }}
        >
          ← Back
        </button>

        <h1 className="page-title">{customer.name}</h1>

        <div className="page-header-balances">
          <div className="balance-item">
            <div className="label">Opening Balance</div>
            <div className="value">
              ₹{(customer.opening_balance ?? 0).toLocaleString("en-IN")}
            </div>
          </div>

          <div className="balance-item">
            <div className="label">Current Balance</div>
            <div
              className={`value ${
                currentBalance !== null && currentBalance > 0 ? "is-due" : ""
              }`}
            >
              {currentBalance !== null
                ? `₹${currentBalance.toLocaleString("en-IN")}`
                : "…"}
            </div>
          </div>
        </div>
      </div>

      {/* Ledger */}
      <div className="card">
        <div className="card-header">
          <h2 className="card-title">Transaction History</h2>
        </div>

        <div className="card-body">
          {billGroups.length === 0 ? (
            <div className="empty">No transactions found.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
              {billGroups.map(({ billNo, items, summary, execs }) => (
                <div key={billNo} className="bill-group">
                  <div className="bill-header">
                    <div className="bill-no">
                      {billNo === "No Bill"
                        ? "Standalone Transactions"
                        : `Bill No: ${billNo}`}
                    </div>

                    {execs.length > 0 && billNo !== "No Bill" && (
                      <div className="exec-wrap">
                        <span className="exec-label">EXECUTIVE</span>
                        <div className="exec-badges">
                          {execs.map((e) => (
                            <span
                              key={e.name}
                              className={`exec-badge${e.role === "sub" ? " is-sub" : ""}`}
                            >
                              {e.name}
                              {e.role === "sub" && <span className="exec-role">Sub</span>}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {billNo !== "No Bill" && (
                      <div className="bill-summary">
                        <div className="summary-item">
                          <span>Net Bill:</span>
                          <span className="value">
                            ₹{summary.billNet.toLocaleString("en-IN")}
                          </span>
                        </div>
                        <div className="summary-item">
                          <span>Amount Paid:</span>
                          <span className="value positive">
                            ₹{summary.totalPaid.toLocaleString("en-IN")}
                          </span>
                        </div>
                        <div className="summary-item">
                          <span>Bill Balance:</span>
                          <span className="value negative">
                            ₹{summary.billBalance.toLocaleString("en-IN")}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Type</th>
                        <th>Details</th>
                        <th style={{ textAlign: "right" }}>Qty</th>
                        <th style={{ textAlign: "right" }}>Rate</th>
                        <th style={{ textAlign: "right" }}>Amount</th>
                        <th style={{ textAlign: "right" }}>Running Balance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((t, i) => {
                        const sign = t.amount < 0 ? "−" : "+";
                        // Returns are saved as sale rows with negative qty.
                        const isReturn = t.type === "Sale" && Number(t.qty) < 0;
                        return (
                          <tr key={i} style={isReturn ? { background: "#f0fdf4" } : undefined}>
                            <td>
                              {new Date(t.date).toLocaleDateString("en-IN")}
                            </td>
                            <td style={isReturn ? { color: "#047857", fontWeight: 700 } : undefined}>
                              {isReturn ? "Return" : t.type}
                            </td>
                            <td>
                              {t.details}
                              {t.granite_size && (
                                <div style={{ fontSize: 11, color: "#9ca3af", lineHeight: 1.3 }}>
                                  {t.granite_size}
                                </div>
                              )}
                            </td>
                            <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                              {/* @ts-ignore */}
                              {t.qty_pcs
                                ? `${Math.abs(Number(t.qty_pcs))} Pcs / ${Math.abs(Number(t.qty))} SqFt`
                                : t.qty != null ? Math.abs(Number(t.qty)) : "—"}
                            </td>
                            <td style={{ textAlign: "right" }}>
                              {t.price_per_unit
                                ? `₹${t.price_per_unit.toLocaleString("en-IN")}`
                                : "—"}
                            </td>
                            <td style={{ textAlign: "right" }}>
                              {sign}₹
                              {Math.abs(t.amount).toLocaleString("en-IN")}
                            </td>
                            <td style={{ textAlign: "right", fontWeight: 600 }}>
                              ₹
                              {(t.running_balance ?? 0).toLocaleString("en-IN")}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
