-- ALL-OR-NOTHING SALE APPROVAL
--
-- Used by /api/sales/approve/route.ts. Does the whole approval in ONE
-- database transaction:
--   1. Locks the approval row and checks it is still 'pending'
--      (also stops the same bill being approved twice by a double click).
--   2. Keeps the proposed bill number, or gets a new one from
--      get_next_available_bill_no() if it is already taken.
--   3. Finds or creates the customer.
--   4. Inserts stock_moves, payments and bill_adjustments.
--   5. Marks the approval 'approved'.
--
-- If ANY step fails, PostgreSQL rolls back everything — nothing is half-saved,
-- and clicking Approve again is safe.
--
-- Requires: SQL_AaTOMIC_BILL_NO_FOR_APPROVALS.sql (get_next_available_bill_no)
-- to have been run already.
--
-- Run this once in the Supabase SQL Editor.

CREATE OR REPLACE FUNCTION public.approve_sale_atomic(
    _approval_id      bigint,
    _bill_no          text,
    _bill_date        date,
    _customer_name    text,
    _is_new_customer  boolean,
    _opening_balance  numeric,
    _stock_moves      jsonb,
    _payments         jsonb,
    _adjustments      jsonb
)
RETURNS text
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_status       text;
    v_current_bill text;
    v_bill         text;
    v_customer_id  bigint;
    v_count        int;
    v_match_id     bigint;
    v_match_count  int;
    e              jsonb;
BEGIN
    -- 1) Lock the approval row and make sure it is still pending.
    SELECT status, bill_no
      INTO v_status, v_current_bill
      FROM sales_approvals
     WHERE id = _approval_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Approval not found';
    END IF;

    IF v_status IS DISTINCT FROM 'pending' THEN
        RAISE EXCEPTION 'Sale already processed (status: %)', coalesce(v_status, 'null');
    END IF;

    -- 2) Bill number. Numeric numbers are checked for clashes; manually typed
    --    (non-numeric) numbers are trusted as-is, same as before.
    v_bill := trim(_bill_no);

    IF v_bill ~ '^[0-9]+$' THEN
        -- Same lock key as create_new_sale / get_next_available_bill_no, so
        -- mobile bill creation and desktop approvals never race.
        PERFORM pg_advisory_xact_lock(12345, extract(year from coalesce(_bill_date, current_date))::int);

        IF v_current_bill IS DISTINCT FROM v_bill
           AND (
                EXISTS (SELECT 1 FROM sales_approvals WHERE bill_no = v_bill AND id <> _approval_id)
             OR EXISTS (SELECT 1 FROM stock_moves     WHERE bill_no = v_bill)
           )
        THEN
            v_bill := get_next_available_bill_no(extract(year from coalesce(_bill_date, current_date))::int);
            IF v_bill IS NULL THEN
                RAISE EXCEPTION 'Could not securely allocate a bill number';
            END IF;
        END IF;
    END IF;

    -- 3) Customer.
    IF _is_new_customer THEN
        INSERT INTO customers (name, opening_balance)
        VALUES (_customer_name, coalesce(_opening_balance, 0))
        RETURNING id INTO v_customer_id;
    ELSE
        SELECT count(*), min(id)
          INTO v_count, v_customer_id
          FROM customers
         WHERE name = _customer_name;

        IF v_count > 1 THEN
            RAISE EXCEPTION 'More than one customer is named "%". Please merge the duplicates first.', _customer_name;
        ELSIF v_count = 0 THEN
            INSERT INTO customers (name, opening_balance)
            VALUES (_customer_name, 0)
            RETURNING id INTO v_customer_id;
        END IF;
    END IF;

    -- 4a) Stock moves.
    INSERT INTO stock_moves (ts, kind, customer_id, bill_no, bill_date, product_id, qty, qty_pcs, price_per_unit)
    SELECT r.ts, r.kind, v_customer_id, v_bill, r.bill_date, r.product_id, r.qty, r.qty_pcs, r.price_per_unit
      FROM jsonb_populate_recordset(NULL::stock_moves, coalesce(_stock_moves, '[]'::jsonb)) r;

    -- 4b) Payments.
    --   _bill_customer = true        -> customer_id is this bill's customer
    --   _match_customer_name = 'x'   -> payout: if exactly one customer matches
    --                                   (ILIKE), pay that customer; otherwise
    --                                   save as 'others' with the given name.
    FOR e IN SELECT * FROM jsonb_array_elements(coalesce(_payments, '[]'::jsonb)) LOOP
        IF e ? '_match_customer_name' THEN
            SELECT count(*), min(id)
              INTO v_match_count, v_match_id
              FROM customers
             WHERE name ILIKE (e->>'_match_customer_name');

            IF v_match_count = 1 THEN
                INSERT INTO payments (ts, party_type, customer_id, direction, amount, method, bill_no)
                VALUES ((e->>'ts')::timestamptz, 'customer', v_match_id, 'out', (e->>'amount')::numeric, 'cash', v_bill);
                CONTINUE;
            END IF;
        END IF;

        INSERT INTO payments (ts, customer_id, party_type, direction, amount, method, party_id, other_name, bill_no, notes)
        SELECT r.ts,
               CASE WHEN (e->>'_bill_customer')::boolean IS TRUE THEN v_customer_id ELSE r.customer_id END,
               r.party_type, r.direction, r.amount, r.method, r.party_id, r.other_name, v_bill, r.notes
          FROM jsonb_populate_record(NULL::payments, e) r;
    END LOOP;

    -- 4c) Bill adjustments.
    INSERT INTO bill_adjustments (created_at, bill_no, customer_id, type, details, amount)
    SELECT coalesce(r.created_at, now()), v_bill, v_customer_id, r.type, r.details, r.amount
      FROM jsonb_populate_recordset(NULL::bill_adjustments, coalesce(_adjustments, '[]'::jsonb)) r;

    -- 5) Mark approved.
    UPDATE sales_approvals
       SET status = 'approved', bill_no = v_bill
     WHERE id = _approval_id;

    RETURN v_bill;
END;
$$;

GRANT EXECUTE ON FUNCTION public.approve_sale_atomic(bigint, text, date, text, boolean, numeric, jsonb, jsonb, jsonb)
    TO authenticated, anon, service_role;

-- Make the API see the new function immediately.
NOTIFY pgrst, 'reload schema';
