BACKUPS - 29 Nov 2026 (before the approval-save speed-up and Customer Dues page)

approve-route.ORIGINAL.ts.txt
  Original version of: src/app/api/sales/approve/route.ts
  (the code that saves a bill when you click Approve)

executives-page.ORIGINAL.tsx.txt
  Original version of: src/app/executives/page.tsx

HOW TO RESTORE
  Copy the backup file over the real file and remove the ".txt" at the end, e.g.
    backups/2026-11-29/approve-route.ORIGINAL.ts.txt  ->  src/app/api/sales/approve/route.ts

  Files are saved with ".txt" on purpose so the app does not try to build them.

NOTE
  The SQL function approve_sale_atomic (SQL_APPROVE_SALE_ATOMIC.sql) can stay
  installed even if you restore the old route - the old route does not use it.
