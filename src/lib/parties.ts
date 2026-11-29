// Shared helpers for supplier (party) balances.

// Manual stock corrections were entered as kind = 'purchase' rows with notes like
// "Manual stock correction". They fix stock counts only and must not change what
// we owe a supplier. (Proper purchase returns will replace these later.)
export function isStockCorrection(notes: string | null | undefined): boolean {
  return /stock\s+(increase\s+)?correction/i.test(notes || "");
}

// Normalise a party name for matching: lower-case, trimmed, single spaces.
export function normalizePartyName(name: string | null | undefined): string {
  return (name || "").toLowerCase().replace(/\s+/g, " ").trim();
}

// Find the supplier a payout recipient name refers to. Supplier names are the
// master list; matching ignores case and extra spaces.
export async function findSupplierByName(supabase: any, name: string): Promise<{ id: number } | null> {
  const target = normalizePartyName(name);
  if (!target) return null;
  const { data } = await supabase.from("suppliers").select("id, name");
  const match = (data || []).find((s: any) => normalizePartyName(s.name) === target);
  return match ? { id: match.id } : null;
}
