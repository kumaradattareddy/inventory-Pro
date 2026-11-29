export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

const METHODS = ["cash", "rtgs", "neft", "imps", "upi", "cheque", "bank"];

// Record a payment made directly to a supplier (cash / RTGS / UPI etc.),
// i.e. money that did NOT go through a customer bill payout.
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const supplierId = Number(id);
  const supabase = createClient();
  const body = await req.json();

  const { amount, date, method, reference, notes, kind } = body;
  const amt = Number(amount);

  if (!supplierId || !amt || amt <= 0) {
    return NextResponse.json({ error: "Enter a valid amount" }, { status: 400 });
  }

  const m = String(method || "cash").toLowerCase();
  if (!METHODS.includes(m)) {
    return NextResponse.json({ error: `Unknown payment method: ${method}` }, { status: 400 });
  }

  // kind: 'payment'      -> we paid them (reduces what we owe)
  //       'discount'     -> they gave a discount / credit note (reduces what we owe)
  //       'charge'       -> extra charge / debit (increases what we owe)
  const isAdjustment = kind === "discount" || kind === "charge";
  const noteText = (notes || "").trim();

  // Keep today's time when only a date is picked, so same-day entries stay in order
  let ts = new Date().toISOString();
  if (date) {
    const now = new Date();
    const d = new Date(`${date}T00:00:00`);
    d.setHours(now.getHours(), now.getMinutes(), now.getSeconds());
    ts = d.toISOString();
  }

  const { error } = await supabase.from("payments").insert({
    ts,
    party_type: "supplier",
    party_id: supplierId,
    customer_id: null,
    direction: kind === "charge" ? "in" : "out",
    amount: amt,
    method: m,
    instrument_ref: reference?.trim() || null,
    notes: isAdjustment
      ? `[Adjustment] ${kind === "charge" ? "Charge" : "Discount"}${noteText ? ` - ${noteText}` : ""}`
      : noteText || null,
  });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}

// Delete a manually-entered supplier payment. Payouts that came from a
// customer bill (bill_no set) must be changed from the bill, not here.
export async function DELETE(req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const supplierId = Number(id);
  const supabase = createClient();
  const paymentId = new URL(req.url).searchParams.get("paymentId");

  if (!paymentId) {
    return NextResponse.json({ error: "paymentId is required" }, { status: 400 });
  }

  const { data: existing, error: findErr } = await supabase
    .from("payments")
    .select("id, bill_no")
    .eq("id", paymentId)
    .eq("party_type", "supplier")
    .eq("party_id", supplierId)
    .maybeSingle();

  if (findErr) return NextResponse.json({ error: findErr.message }, { status: 500 });
  if (!existing) return NextResponse.json({ error: "Payment not found" }, { status: 404 });
  if (existing.bill_no) {
    return NextResponse.json(
      { error: `This payout came from Sale #${existing.bill_no}. Edit that bill instead.` },
      { status: 400 }
    );
  }

  const { error } = await supabase.from("payments").delete().eq("id", paymentId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ success: true });
}
