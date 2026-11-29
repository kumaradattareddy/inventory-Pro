"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Kind = "payment" | "discount" | "charge";

const KIND_LABELS: Record<Kind, { label: string; hint: string; color: string }> = {
  payment: { label: "💰 Payment", hint: "Money you paid them directly (cash / RTGS / UPI…)", color: "#15803d" },
  discount: { label: "➖ Discount", hint: "Discount or credit note — reduces what you owe", color: "#2563eb" },
  charge: { label: "➕ Extra Charge", hint: "Extra charge / debit note — increases what you owe", color: "#c2410c" },
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "9px 12px",
  border: "1px solid #d1d5db",
  borderRadius: 8,
  fontSize: 14,
  background: "#fff",
  boxSizing: "border-box",
};

const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: 11,
  fontWeight: 700,
  color: "#64748b",
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  marginBottom: 4,
};

function todayStr() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function RecordPaymentForm({ supplierId, balance }: { supplierId: number; balance: number }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<Kind>("payment");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayStr());
  const [method, setMethod] = useState("cash");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setKind("payment");
    setAmount("");
    setDate(todayStr());
    setMethod("cash");
    setReference("");
    setNotes("");
  };

  const amt = Number(amount) || 0;
  const after = kind === "charge" ? balance + amt : balance - amt;

  const submit = async () => {
    if (amt <= 0) return alert("Please enter a valid amount");
    setSaving(true);
    try {
      const res = await fetch(`/api/parties/${supplierId}/payments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: amt, date, method, reference, notes, kind }),
      });
      if (res.ok) {
        reset();
        setOpen(false);
        router.refresh();
      } else {
        const data = await res.json();
        alert("❌ Error: " + (data.error || "Unknown error"));
      }
    } catch {
      alert("❌ Network error");
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        style={{
          padding: "10px 18px",
          background: "#2563eb",
          color: "#fff",
          fontSize: 14,
          fontWeight: 600,
          border: "none",
          borderRadius: 8,
          cursor: "pointer",
        }}
      >
        + Record Payment
      </button>
    );
  }

  const showRef = kind === "payment" && method !== "cash";

  return (
    <div className="card" style={{ padding: 20, border: "1px solid #bfdbfe", background: "#f8fbff" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
        <h2 style={{ fontSize: 16, fontWeight: 700, color: "#111827", margin: 0 }}>Record Payment / Adjustment</h2>
        <button
          onClick={() => { reset(); setOpen(false); }}
          style={{ background: "none", border: "none", fontSize: 18, color: "#94a3b8", cursor: "pointer" }}
        >
          ✕
        </button>
      </div>

      {/* Kind selector */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        {(Object.keys(KIND_LABELS) as Kind[]).map((k) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            style={{
              padding: "7px 14px",
              borderRadius: 8,
              fontSize: 13,
              fontWeight: 600,
              cursor: "pointer",
              border: `1px solid ${kind === k ? KIND_LABELS[k].color : "#e2e8f0"}`,
              background: kind === k ? KIND_LABELS[k].color : "#fff",
              color: kind === k ? "#fff" : "#475569",
            }}
          >
            {KIND_LABELS[k].label}
          </button>
        ))}
      </div>
      <p style={{ fontSize: 12, color: "#64748b", margin: "0 0 14px" }}>{KIND_LABELS[kind].hint}</p>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 12 }}>
        <div>
          <label style={labelStyle}>Amount (₹)</label>
          <input
            type="number"
            min="0"
            step="0.01"
            autoFocus
            style={inputStyle}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0"
          />
        </div>
        <div>
          <label style={labelStyle}>Date</label>
          <input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        {kind === "payment" && (
          <div>
            <label style={labelStyle}>Method</label>
            <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="cash">Cash</option>
              <option value="rtgs">RTGS</option>
              <option value="neft">NEFT</option>
              <option value="imps">IMPS</option>
              <option value="upi">UPI</option>
              <option value="cheque">Cheque</option>
            </select>
          </div>
        )}
        {showRef && (
          <div>
            <label style={labelStyle}>{method === "cheque" ? "Cheque No." : "UTR / Ref No."}</label>
            <input
              style={inputStyle}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="Optional"
            />
          </div>
        )}
        <div style={{ gridColumn: "1 / -1" }}>
          <label style={labelStyle}>Notes</label>
          <input
            style={inputStyle}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Optional — e.g. paid by owner from HDFC account"
          />
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 16, flexWrap: "wrap", gap: 10 }}>
        <div style={{ fontSize: 13, color: "#64748b" }}>
          Balance now <b style={{ color: "#0f172a" }}>₹{balance.toLocaleString("en-IN")}</b>
          {amt > 0 && (
            <>
              {" → after this "}
              <b style={{ color: after > 0 ? "#be123c" : "#15803d" }}>
                ₹{(Math.round(after * 100) / 100).toLocaleString("en-IN")}
              </b>
            </>
          )}
        </div>
        <button
          onClick={submit}
          disabled={saving}
          style={{
            padding: "10px 22px",
            background: saving ? "#93c5fd" : KIND_LABELS[kind].color,
            color: "#fff",
            fontSize: 14,
            fontWeight: 600,
            border: "none",
            borderRadius: 8,
            cursor: saving ? "default" : "pointer",
          }}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}

export function DeletePaymentButton({ supplierId, paymentId }: { supplierId: number; paymentId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    if (!confirm("Delete this entry? The balance will be recalculated.")) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/parties/${supplierId}/payments?paymentId=${encodeURIComponent(paymentId)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        router.refresh();
      } else {
        const data = await res.json();
        alert("❌ Error: " + (data.error || "Unknown error"));
      }
    } catch {
      alert("❌ Network error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      onClick={remove}
      disabled={busy}
      title="Delete entry"
      style={{
        background: "none",
        border: "none",
        cursor: busy ? "default" : "pointer",
        fontSize: 14,
        color: "#94a3b8",
        padding: 4,
      }}
    >
      {busy ? "…" : "🗑"}
    </button>
  );
}
