import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { normalizePartyName } from "@/lib/parties";

// ----------------------------------------------------------------------------
// HOW SAVING WORKS
// ----------------------------------------------------------------------------
// The whole approval (bill number, customer, stock moves, payments,
// adjustments, status) is saved by ONE database call: the SQL function
// approve_sale_atomic (see SQL_APPROVE_SALE_ATOMIC.sql). It runs in a single
// transaction, so if anything fails NOTHING is saved and Approve can be
// clicked again safely.
//
// If that SQL function has not been installed yet, we fall back to the older
// step-by-step save (legacyApprove below) so the app keeps working.
// ----------------------------------------------------------------------------

// Row "specs" built here and sent to the database. bill_no / customer_id are
// filled in by the database (the bill number may change, and the customer
// may be created in the same transaction).
type StockMoveSpec = {
  ts: string;
  kind: "sale";
  bill_date: string | null;
  product_id: number;
  qty: number;
  qty_pcs: number | null;
  price_per_unit: number;
};

type PaymentSpec = {
  ts: string;
  party_type: "customer" | "supplier" | "others";
  direction: "in" | "out";
  amount: number;
  method: string;
  party_id?: number;
  other_name?: string;
  notes?: string;
  // This payment belongs to the bill's own customer.
  _bill_customer?: true;
  // Payout: if exactly one customer matches this name (ILIKE), pay that
  // customer; otherwise save as 'others' with other_name.
  _match_customer_name?: string;
};

type AdjustmentSpec = {
  created_at: string;
  type: "executive" | "charge" | "discount";
  details: string;
  amount: number;
};

export async function POST(req: Request) {
  const supabase = createClient();
  const { searchParams } = new URL(req.url);
  const approvalId = searchParams.get("approval_id");

  if (!approvalId) {
    return NextResponse.json({ error: "Missing approval_id" }, { status: 400 });
  }

  const body = await req.json().catch(() => ({}));

  const {
    billNo,
    billDate,
    customerName,
    isNewCustomer,
    newCustomerOpeningBalance,
    executives = [],
    rows,
    customerPayment,
    payouts,
    gst,
    hamali,
    hamaliName,
    isHamaliPaid,
    transport,
    transportName,
    isTransportPaid,
    extraCharges,
    discount,
  } = body;

  const hasPayouts =
    Array.isArray(payouts) && payouts.some((p: any) => p.amount > 0 && p.recipientName?.trim());

  // Check the approval status and load suppliers (for payout matching) together.
  const [{ data: approval, error: fetchError }, suppliersRes] = await Promise.all([
    supabase
      .from("sales_approvals" as any)
      .select("status")
      .eq("id", approvalId)
      .single(),
    hasPayouts ? supabase.from("suppliers").select("id, name") : Promise.resolve(null),
  ]);

  if (fetchError || !approval) {
    return NextResponse.json({ error: "Approval not found" }, { status: 404 });
  }

  const approvalData = approval as unknown as { status: string };

  if (approvalData.status !== "pending") {
    return NextResponse.json(
      { error: "Sale already processed (status: " + approvalData.status + ")" },
      { status: 400 }
    );
  }

  if (!billNo || !customerName) {
    return NextResponse.json(
      { error: "Bill Number and Customer Name are required." },
      { status: 400 }
    );
  }

  const ts = billDate
    ? new Date(billDate).toISOString()
    : new Date().toISOString();

  try {
    const supplierList: any[] = (suppliersRes as any)?.data || [];

    // ------------------------------------------------------------------
    // Build the rows to save
    // ------------------------------------------------------------------

    // STOCK MOVES
    const stockMoves: StockMoveSpec[] = (rows || [])
      .filter((r: any) => r.product_id && (Number(r.qty) > 0 || Number(r.qty_sqft) > 0))
      .map((r: any) => {
        const isGranite = r.material?.toLowerCase() === "granite";
        return {
          ts,
          kind: "sale",
          bill_date: billDate,
          product_id: r.product_id,
          qty: isGranite ? Number(r.qty_sqft) || 0 : Number(r.qty) || 0,
          qty_pcs: isGranite ? Number(r.qty) || 0 : null,
          price_per_unit: r.rate,
        };
      });

    // RETURNS: saved as "sale" rows with NEGATIVE quantity. Every report
    // already works out stock as "minus sold qty" and amounts as qty x rate,
    // so a negative row automatically puts the stock back and reduces what
    // the customer owes, the bill total and sales in Profit & Loss.
    if (Array.isArray(body.returns)) {
      for (const r of body.returns) {
        if (!r?.product_id) continue;
        const isGranite = r.material?.toLowerCase() === "granite";
        const qty = isGranite ? Number(r.qty_sqft) || 0 : Number(r.qty) || 0;
        if (qty <= 0) continue;
        stockMoves.push({
          ts,
          kind: "sale",
          bill_date: billDate,
          product_id: r.product_id,
          qty: -qty,
          qty_pcs: isGranite ? -(Number(r.qty) || 0) : null,
          price_per_unit: Number(r.rate) || 0,
        });
      }
    }

    // PAYMENTS
    const payments: PaymentSpec[] = [];
    const totalIn =
      (customerPayment?.advance || 0) +
      (customerPayment?.paidNow || 0);

    if (totalIn > 0) {
      payments.push({
        ts,
        party_type: "customer",
        direction: "in",
        amount: totalIn,
        method: customerPayment.method.toLowerCase(),
        _bill_customer: true,
      });
    }

    if (Array.isArray(payouts)) {
      for (const p of payouts) {
        if (p.amount > 0 && p.recipientName?.trim()) {
          const rName = p.recipientName.trim();

          // 1. Supplier? Supplier names are the master list; match ignoring case / extra spaces.
          const target = normalizePartyName(rName);
          const supplierRow = target
            ? supplierList.find((s: any) => normalizePartyName(s.name) === target)
            : null;

          if (supplierRow) {
            payments.push({
              ts,
              party_type: "supplier",
              direction: "out",
              amount: p.amount,
              method: "cash",
              party_id: supplierRow.id,
            });
            continue;
          }

          // 2. Customer? (resolved by the database) 3. Otherwise 'others'.
          payments.push({
            ts,
            party_type: "others",
            direction: "out",
            amount: p.amount,
            method: "cash",
            other_name: p.recipientName,
            _match_customer_name: rName,
          });
        }
      }
    }

    if (hamali > 0 && hamaliName?.trim() && isHamaliPaid) {
      payments.push({
        ts,
        party_type: "others",
        direction: "out",
        amount: hamali,
        method: "cash",
        other_name: hamaliName.trim(),
        notes: "Hamali (Paid instantly)",
      });
    }

    if (transport > 0 && transportName?.trim() && isTransportPaid) {
      payments.push({
        ts,
        party_type: "others",
        direction: "out",
        amount: transport,
        method: "cash",
        other_name: transportName.trim(),
        notes: "Transport (Paid instantly)",
      });
    }

    // BILL ADJUSTMENTS
    const adjustments: AdjustmentSpec[] = [];

    for (const ex of executives) {
      if (ex?.trim()) {
        adjustments.push({ created_at: ts, type: "executive", details: ex, amount: 0 });
      }
    }

    if (gst > 0)
      adjustments.push({ created_at: ts, type: "charge", details: "GST", amount: gst });
    if (hamali > 0)
      adjustments.push({ created_at: ts, type: "charge", details: "Hamali", amount: hamali });
    if (transport > 0)
      adjustments.push({ created_at: ts, type: "charge", details: "Transport", amount: transport });

    if (Array.isArray(extraCharges)) {
      for (const c of extraCharges) {
        if (c.name && c.amount > 0) {
          adjustments.push({ created_at: ts, type: "charge", details: c.name, amount: c.amount });
        }
      }
    }

    if (discount?.amount > 0) {
      adjustments.push({
        created_at: ts,
        type: "discount",
        details: discount.details || "Discount",
        amount: discount.amount,
      });
    }

    // ------------------------------------------------------------------
    // Save everything in ONE transaction
    // ------------------------------------------------------------------
    const { error: rpcError } = await supabase.rpc("approve_sale_atomic" as any, {
      _approval_id: Number(approvalId),
      _bill_no: String(billNo),
      _bill_date: billDate || null,
      _customer_name: customerName,
      _is_new_customer: !!isNewCustomer,
      _opening_balance: newCustomerOpeningBalance || 0,
      _stock_moves: stockMoves,
      _payments: payments,
      _adjustments: adjustments,
    });

    if (!rpcError) {
      return NextResponse.json({ success: true });
    }

    // SQL function not installed yet -> use the old step-by-step save.
    // Only when approve_sale_atomic ITSELF is missing - not when something
    // inside it fails (that must be reported, not retried the old way).
    const fnMissing =
      rpcError.code === "PGRST202" ||
      /could not find the function public\.approve_sale_atomic/i.test(rpcError.message || "");

    if (!fnMissing) {
      const status = /already processed|not found/i.test(rpcError.message || "") ? 400 : 500;
      console.error(rpcError);
      return NextResponse.json({ error: rpcError.message }, { status });
    }

    console.warn("approve_sale_atomic not installed - using legacy save. Run SQL_APPROVE_SALE_ATOMIC.sql.");
    await legacyApprove(supabase, approvalId, {
      billNo,
      billDate,
      customerName,
      isNewCustomer,
      newCustomerOpeningBalance,
      stockMoves,
      payments,
      adjustments,
    });

    return NextResponse.json({ success: true });
  } catch (e: any) {
    console.error(e);
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}

// ----------------------------------------------------------------------------
// FALLBACK: old step-by-step save (NOT all-or-nothing). Only used until
// SQL_APPROVE_SALE_ATOMIC.sql has been run in Supabase.
// ----------------------------------------------------------------------------
async function legacyApprove(
  supabase: any,
  approvalId: string,
  input: {
    billNo: any;
    billDate: any;
    customerName: string;
    isNewCustomer: boolean;
    newCustomerOpeningBalance: number;
    stockMoves: StockMoveSpec[];
    payments: PaymentSpec[];
    adjustments: AdjustmentSpec[];
  }
) {
  const { billNo, billDate, customerName, isNewCustomer, newCustomerOpeningBalance } = input;

  // BILL NUMBER: keep it unless it is taken elsewhere, then ask the DB for a new one.
  let finalBillNo = String(billNo).trim();
  let needsBillNoWrite = true;

  if (/^\d+$/.test(finalBillNo)) {
    const [{ data: sameRow }, { data: otherRow }, { data: historical }] = await Promise.all([
      supabase.from("sales_approvals").select("id").eq("id", approvalId).eq("bill_no", finalBillNo).maybeSingle(),
      supabase.from("sales_approvals").select("id").eq("bill_no", finalBillNo).neq("id", approvalId).limit(1),
      supabase.from("stock_moves").select("id").eq("bill_no", finalBillNo).limit(1),
    ]);

    const alreadyOwns = !!sameRow;
    const takenElsewhere = (otherRow && otherRow.length > 0) || (historical && historical.length > 0);
    if (alreadyOwns) needsBillNoWrite = false;

    if (!alreadyOwns && takenElsewhere) {
      const billYear = billDate ? new Date(billDate).getFullYear() : new Date().getFullYear();
      const { data: safeNo, error } = await supabase.rpc("get_next_available_bill_no", { _year: billYear });
      if (error || !safeNo) {
        throw new Error("Could not securely allocate a bill number: " + (error?.message || "unknown error"));
      }
      finalBillNo = safeNo as string;
      needsBillNoWrite = true;
    }
  }

  if (needsBillNoWrite) {
    await supabase.from("sales_approvals").update({ bill_no: finalBillNo }).eq("id", approvalId);
  }

  // CUSTOMER
  let customerId: number;
  if (isNewCustomer) {
    const { data, error } = await supabase
      .from("customers")
      .insert({ name: customerName, opening_balance: newCustomerOpeningBalance || 0 })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    customerId = data.id;
  } else {
    const { data, error } = await supabase.from("customers").select("id").eq("name", customerName).maybeSingle();
    if (error) throw new Error(error.message);
    if (data) {
      customerId = data.id;
    } else {
      const ins = await supabase
        .from("customers")
        .insert({ name: customerName, opening_balance: 0 })
        .select("id")
        .single();
      if (ins.error) throw new Error(ins.error.message);
      customerId = ins.data.id;
    }
  }

  // PAYOUT -> CUSTOMER MATCHES (after customer creation, all in parallel)
  const matchNames = Array.from(
    new Set(input.payments.map((p) => p._match_customer_name).filter(Boolean) as string[])
  );
  const matchResults = await Promise.all(
    matchNames.map((nm) => supabase.from("customers").select("id").ilike("name", nm).maybeSingle())
  );
  const matchMap = new Map<string, number | null>();
  matchNames.forEach((nm, i) => matchMap.set(nm, (matchResults[i] as any).data?.id ?? null));

  // Turn specs into real rows.
  const stockRows = input.stockMoves.map((r) => ({ ...r, customer_id: customerId, bill_no: finalBillNo }));

  const paymentRows = input.payments.map((p) => {
    const { _bill_customer, _match_customer_name, ...rest } = p;
    if (_match_customer_name) {
      const matchedId = matchMap.get(_match_customer_name);
      if (matchedId) {
        return {
          ts: p.ts,
          party_type: "customer",
          customer_id: matchedId,
          direction: "out",
          amount: p.amount,
          method: "cash",
          bill_no: finalBillNo,
        };
      }
    }
    return {
      ...rest,
      ...(_bill_customer ? { customer_id: customerId } : {}),
      bill_no: finalBillNo,
    };
  });

  const adjustmentRows = input.adjustments.map((a) => ({ ...a, customer_id: customerId, bill_no: finalBillNo }));

  // Inserts one after another (if one fails, later ones are skipped).
  if (stockRows.length) {
    const { error } = await supabase.from("stock_moves").insert(stockRows);
    if (error) throw new Error(error.message);
  }
  if (paymentRows.length) {
    const { error } = await supabase.from("payments").insert(paymentRows);
    if (error) throw new Error(error.message);
  }
  if (adjustmentRows.length) {
    const { error } = await supabase.from("bill_adjustments").insert(adjustmentRows);
    if (error) throw new Error(error.message);
  }

  const { error: updateError } = await supabase
    .from("sales_approvals")
    .update({ status: "approved", bill_no: finalBillNo })
    .eq("id", approvalId);

  if (updateError) {
    console.error("CRITICAL: Data saved but status update failed", updateError);
    throw new Error("Sale saved successfully, but failed to mark 'approved'. Please contact support.");
  }
}
