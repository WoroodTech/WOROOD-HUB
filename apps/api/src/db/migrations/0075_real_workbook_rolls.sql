-- 0075_real_workbook_rolls.sql
-- Where the Real workbook's fabric history goes.
--
-- The rolls domain (0054) was designed from the Test copy, whose rolls tabs
-- the application wrote itself. The Real workbook keeps the same cycle in two
-- tabs nobody had read: `Rolls Inventory`, 896 rows, and `Workshop`, 1,014
-- rows of which 315 are job orders and 699 are empty pre-allocated serials.
--
-- The tables fit almost exactly. This adds the four places where the Real
-- workbook carries something the Test copy did not, and nothing else. Every
-- column is nullable or defaulted, so an application-created roll or job
-- order is unaffected.

/* ============================================ what a job order is for === */
-- The Test copy's `Rolls Workshop` tab identified a job order by its serial
-- and the roll issued to it. The Real workbook names the garment:
--
--     WS0125 | 74AB01 | Seven Seas | Printed Cotton | لبنى×اخضر×كحلى 2
--
-- Product, group and the workshop's own description. Three columns somebody
-- filled in on every one of the 315 real rows, and the only place the
-- workbook says what a job order was making. Folding them into `note` would
-- make them unqueryable and unreadable at once.

ALTER TABLE wh_job_orders ADD COLUMN product_name text;
ALTER TABLE wh_job_orders ADD COLUMN group_name   text;
ALTER TABLE wh_job_orders ADD COLUMN description  text;

COMMENT ON COLUMN wh_job_orders.product_name IS
  'What the job order was making, from Workshop column C. Null for job '
  'orders the application creates, which name a roll rather than a product.';
COMMENT ON COLUMN wh_job_orders.group_name IS
  'The fabric group, Workshop column D -- Printed Cotton, Plain Bamboo, '
  'Innercap Bamboo.';
COMMENT ON COLUMN wh_job_orders.description IS
  'The workshop''s own description, Workshop column E. Arabic, and the only '
  'record of the colourway and piece count a job order was cut for.';

/* ================================================= metres drawn down === */
-- `wh_rolls.metres` is the roll's length and must stay it. What the Real
-- workbook adds is that a roll is not always issued whole.
--
-- The application issues whole rolls: `issue()` hands the roll to a job
-- order and the roll is done. The Real workbook's fabric ledger draws metres
-- -- 347 of its 374 issues take a whole roll and 24 span more than one, which
-- means 27 of them leave a remainder behind.
--
-- Without this column the remainder is invisible, and `performance()` --
-- which reports fabric on hand as the metres of every roll still `In stock`
-- -- would count a part-used roll at its full length. With it, metres on hand
-- is `metres - metres_issued`, and the figure reconciles against the
-- workbook's own `Rolls Summury` for 153 of its 156 fabrics exactly, the
-- other three being rows the workbook itself issues without ever having
-- received.
--
-- Zero by default, so every roll the application creates and issues whole
-- behaves exactly as it did.

ALTER TABLE wh_rolls ADD COLUMN metres_issued numeric(12,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN wh_rolls.metres_issued IS
  'Metres drawn off this roll. Equal to `metres` once the roll is used up, '
  'zero for a roll nothing has been taken from, and in between for a roll '
  'the workshop drew part of. Metres on hand is `metres - metres_issued`.';

/* ================================= two states the workbook actually has = */
-- `wh_statuses` is a table rather than a CHECK precisely so the vocabulary
-- can grow without a code change, and 0052 says why: a status word the
-- business writes and the application does not know becomes a filter that
-- matches nothing and a screen that looks like an empty warehouse.
--
-- The Real workbook's `Workshop` tab writes four states, in Arabic:
--
--     تم التسليم للمخزن          292  delivered to the warehouse  -> Delivered
--     تحت التشغيل                 14  in production               -> At workshop
--     منتظر للدخول في التصنيع      8  waiting to start            -> new
--     تم التصنيع و منتظر التاج     1  made, awaiting finishing    -> new
--
-- The first two already exist. The other two do not, and coercing them into
-- `At workshop` would assert production had begun on nine job orders where
-- the workbook says it had not -- six of which have fabric issued and are
-- genuinely waiting, two of which have no fabric issued at all.
--
-- `label` is the code, as it is for every other status in 0052: the English
-- word IS the vocabulary, and a descriptive label here would be the only
-- place in the table where the two differ. The workbook's own phrase goes in
-- `label_ar`, which 0052 built for exactly that and fills from the Arabic in
-- apps/web/src/lib/i18n.ts.
--
-- The whole domain is renumbered rather than squeezed into the gaps. A job
-- order is waiting, then at the workshop, then made and awaiting its tag,
-- then delivered, then closed; `Finishing` belongs between `At workshop` and
-- `Delivered`, and 0052 left no number there. Giving it 2 alongside
-- `Delivered` would leave the order of the two down to whatever the planner
-- happened to return.

INSERT INTO wh_statuses (domain, code, label, label_ar, sort_order, is_terminal)
SELECT * FROM (VALUES
  ('job_order', 'Waiting',   'Waiting',   'منتظر للدخول في التصنيع', 1, false),
  ('job_order', 'Finishing', 'Finishing', 'تم التصنيع و منتظر التاج', 3, false)
) AS v(domain, code, label, label_ar, sort_order, is_terminal)
 WHERE NOT EXISTS (
   SELECT 1 FROM wh_statuses s
    WHERE s.domain = v.domain AND s.code = v.code);

UPDATE wh_statuses SET sort_order = v.ord
  FROM (VALUES ('At workshop', 2), ('Delivered', 4), ('Closed', 5))
       AS v(code, ord)
 WHERE wh_statuses.domain = 'job_order' AND wh_statuses.code = v.code;

-- The moves those two states make. `assertCanMoveTo` keeps its message and
-- its permission check; this is the backstop behind it, as 0052 intends.
INSERT INTO wh_status_transitions (domain, from_code, to_code)
SELECT * FROM (VALUES
  ('job_order', 'Waiting',     'At workshop'),
  ('job_order', 'At workshop', 'Finishing'),
  ('job_order', 'Finishing',   'Delivered')
) AS v(domain, from_code, to_code)
 WHERE NOT EXISTS (
   SELECT 1 FROM wh_status_transitions t
    WHERE t.domain = v.domain AND t.from_code = v.from_code
      AND t.to_code = v.to_code);

/* =========================== the same carton twice, in real history ===== */
-- `wh_rolls_open_ctn_idx` refuses a second open roll with the same carton
-- number on the same fabric. That is `receive()`'s rule, lifted into the
-- schema so two people receiving at once cannot defeat it, and for anything
-- the application creates it stays exactly as it was.
--
-- The Real workbook contradicts it once. Row 649 of `Rolls Inventory`
-- receives carton 76 of a fabric whose carton 76 is still open, and both
-- genuinely hold metres today. The index is a rule about what staff may
-- enter now; it is not a fact about what the warehouse did in 2026, and
-- enforcing it over history costs a roll that physically exists.
--
-- So the rule is narrowed rather than relaxed, the same way 0071 narrowed
-- `wh_movements_moves_something`: `legacy_source_row IS NULL` is set on every
-- roll the application creates and never on a backfilled one, so the entry
-- somebody could get wrong is still refused at the moment they get it wrong.

DROP INDEX IF EXISTS wh_rolls_open_ctn_idx;
CREATE UNIQUE INDEX wh_rolls_open_ctn_idx
  ON wh_rolls (catalogue_id, lower(ctn))
  WHERE status <> 'Closed' AND catalogue_id IS NOT NULL AND ctn IS NOT NULL
    AND legacy_source_row IS NULL;
