/**
 * QR labels and the register of printed papers, in PostgreSQL.
 *
 * Phase 5 step 2e, the last write path. Two things that both end up on paper
 * and both need the same discipline: a serial handed out before printing,
 * and a count of how many times it has been printed since.
 *
 * That count is the point. A quality note printed four times is four pieces
 * of paper that all look official, and knowing there are four is the
 * difference between a reprint and something nobody can account for.
 *
 * **Wired to nothing.** `WarehouseDocumentsService` still owns the five
 * endpoints and still writes to the sheet.
 *
 * ---
 *
 * ## The labels carry the canonical SKU
 *
 * Decided 2026-12-03, and this is where it lands:
 *
 *   `sku`   what the QR encodes and what the label prints. From
 *           `cat_items.sku`, exactly as stored — `WGS-`, `WLPOS-` and
 *           `SPPOS-` are not interchangeable and the prefix is part of the
 *           identity.
 *   `code`  the Google Sheets Item Code, where the item still has one. A
 *           **secondary line**, so somebody holding a label printed last
 *           year can confirm they have the right item. Never encoded, never
 *           searched against in a new operation, never a fallback for a
 *           missing SKU.
 *
 * An item with no canonical SKU gets **no label**. The old code is not
 * promoted to fill the gap: that is precisely the substitution this whole
 * transition exists to stop, and a QR encoding a retired identifier would
 * outlive every decision made about it.
 *
 * ## The serial
 *
 * `reserve()` in the Sheets path scans every row of the register for the
 * highest serial of its prefix and adds one — a read then a write, which two
 * people printing at once both pass, producing two papers with the same
 * number that nothing downstream can tell apart. Here each document kind has
 * its own `wh_serials` counter, advanced by one `UPDATE … RETURNING`.
 */
import {
  BadRequestException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one, query, tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import { DOC_TYPES } from '../domain';
import {
  Label, LabelSheet, OperationPaper, PaperMovement, composeOperationPaper,
  labelSheet,
} from './documents-rules';

/** What a label carries. */
/* `Label` now lives in `documents-rules.ts`, shared with the Sheets
   implementation. It was declared here and separately there, which is
   how the two return shapes drifted apart without anything noticing. */
export type { Label };

@Injectable()
export class WarehouseDocumentsPgService {
  private readonly log = new Logger('WarehouseDocsPg');

  constructor(private readonly audit?: AuditService) {}

  /* ----------------------------------------------------- QR labels -- */

  /**
   * What goes on each label.
   *
   * Nothing is invented: an item not in the catalogue has no label, because
   * a label carrying an identifier the catalogue does not know is worse than
   * no label.
   */
  async labels(dto: { lines: { item: string; copies: number }[] }): Promise<LabelSheet> {
    const lines = (dto?.lines ?? [])
      .map((l) => ({
        item: String(l?.item ?? '').trim(),
        copies: Math.max(1, Math.min(200, Math.floor(Number(l?.copies) || 1))),
      }))
      .filter((l) => l.item);

    if (!lines.length) throw new BadRequestException('Choose at least one item.');

    const rows = await query<any>(
      `SELECT i.name,
              COALESCE(i.sku, '')              AS sku,
              COALESCE(i.legacy_item_code, '') AS code,
              COALESCE(c.name, '') || ' ' || COALESCE(m.name, '') AS "group",
              lower(btrim(regexp_replace(i.name, '\\s+', ' ', 'g'))) AS key
         FROM cat_items i
         JOIN cat_materials  m ON m.id = i.material_id
         JOIN cat_categories c ON c.id = i.category_id
        WHERE i.merged_into IS NULL AND i.excluded_at IS NULL`);

    const byName = new Map(rows.map((r) => [r.key, r]));
    const out: Label[] = [];
    const missing: string[] = [];
    const unlabelled: string[] = [];

    for (const l of lines) {
      const item = byName.get(l.item.replace(/\s+/g, ' ').trim().toLowerCase());
      if (!item) { missing.push(l.item); continue; }

      /*
       * No canonical SKU, no label.
       *
       * The old item code is NOT used instead. Promoting it would put a
       * retired identifier onto a physical label that outlives every
       * decision made about it — which is the substitution this transition
       * exists to prevent.
       */
      if (!item.sku) { unlabelled.push(item.name); continue; }

      out.push({
        /* The catalogue's spelling, not what was typed: the label has to
           match what the ledger calls it. */
        name: item.name,
        sku: item.sku,
        code: item.code,
        group: String(item.group).trim(),
        /* The SKU alone, so a scanner reading it gets something that can be
           looked up rather than a URL that will be wrong the first time
           anything moves. */
        qr: item.sku,
        copies: l.copies,
      });
    }

    if (missing.length) {
      throw new BadRequestException(
        missing.length === 1
          ? `"${missing[0]}" is not an item in the catalogue.`
          : `Not in the catalogue: ${missing.slice(0, 5).join(', ')}`
            + (missing.length > 5 ? `, and ${missing.length - 5} more.` : '.'));
    }
    if (unlabelled.length) {
      throw new BadRequestException(
        `${unlabelled.slice(0, 3).join(', ')}`
        + (unlabelled.length > 3 ? ` and ${unlabelled.length - 3} more` : '')
        + ` ${unlabelled.length === 1 ? 'has' : 'have'} no SKU yet, so `
        + `${unlabelled.length === 1 ? 'it has' : 'they have'} nothing to put `
        + 'on a label. The SKU is what a scan looks up.');
    }
    /* The same composer the Sheets implementation uses. This used to return
       `out` — a bare array where the other side returned an object, which a
       screen reading `response.labels` would have rendered as nothing at
       all, without an error. */
    return labelSheet(out);
  }

  /**
   * Find an item by anything a person might scan or type.
   *
   * The canonical SKU first, then its numeric without the prefix, then the
   * retired item code, then the name. **A numeric alone is not an
   * identity** — in block 400 `SPPOS-400001` is a scarf and `WLPOS-400001`
   * is a brooch — so this returns candidates and never picks one.
   */
  async find(q: string) {
    const want = String(q ?? '').trim();
    if (!want) return [];
    const rows = await query<any>(
      `SELECT i.name, COALESCE(i.sku,'') sku,
              COALESCE(i.legacy_item_code,'') code,
              CASE
                WHEN lower(i.sku) = lower($1)            THEN 'sku'
                WHEN i.sku_digits = $1                   THEN 'numeric'
                WHEN lower(i.legacy_item_code) = lower($1) THEN 'legacy'
                ELSE 'name'
              END AS matched
         FROM cat_items i
        WHERE i.merged_into IS NULL AND i.excluded_at IS NULL
          AND (lower(i.sku) = lower($1)
            OR i.sku_digits = $1
            OR lower(i.legacy_item_code) = lower($1)
            OR i.name ILIKE '%' || $1 || '%')
        ORDER BY matched, i.name
        LIMIT 50`, [want]);
    return rows.map((r) => ({
      name: r.name, sku: r.sku, code: r.code, matchedOn: r.matched,
    }));
  }

  /* ----------------------------------------- one operation's paper -- */

  /**
   * The paper for one saved transfer or receiving.
   *
   * Read back from the ledger, never composed from the screen: printing the
   * posting form printed whatever was in it at that moment, which after a
   * successful posting is the beginning of the next one.
   *
   * Found by the number on the paper — a transfer's `TRA-00012`, a
   * receiving's serial, a patch somebody typed — or by the operation's own
   * key, which is what the posting screen holds the moment it succeeds and
   * before any number has been read back.
   */
  async operationPaper(reference: string): Promise<OperationPaper> {
    const ref = String(reference ?? '').trim();
    if (!ref) throw new BadRequestException('Which transfer or receiving?');

    /* Both kinds, and only these two: a sale or a quality check has its own
       paper elsewhere, and neither reads as a handover of goods. */
    const kinds = ['Transfer', 'Receiving'];

    const op = await one<any>(
      `SELECT o.id, o.kind, o.note,
              (SELECT count(*) FROM wh_operations o2
                JOIN wh_movements m2 ON m2.operation_id = o2.id
                WHERE m2.patch = $1 AND o2.kind = ANY($2) AND o2.id <> o.id
              ) AS others
         FROM wh_operations o
         LEFT JOIN wh_movements m ON m.operation_id = o.id
        WHERE o.kind = ANY($2)
          AND (o.op_id = $1 OR m.patch = $1)
        GROUP BY o.id, o.kind, o.note
        ORDER BY max(m.posted_at) DESC NULLS LAST, o.created_at DESC
        LIMIT 1`, [ref, kinds]);

    if (!op) {
      return { ...composeOperationPaper('', null, []), reference: ref };
    }

    const rows = await query<any>(
      `SELECT i.name AS item,
              COALESCE(i.sku, '')                 AS sku,
              m.qty_in, m.qty_out,
              w.code                              AS warehouse,
              COALESCE(l.name, '')                AS location,
              to_char(m.business_date, 'YYYY-MM-DD') AS business_date,
              m.posted_at,
              COALESCE(m.patch, '')               AS patch,
              COALESCE(m.national_order, '')      AS national_order,
              COALESCE(m.global_order, '')        AS global_order,
              COALESCE(m.entered_by_name, '')     AS entered_by
         FROM wh_movements m
         JOIN cat_items i      ON i.id = m.item_id
         JOIN wh_warehouses w  ON w.id = m.warehouse_id
         LEFT JOIN wh_locations l ON l.id = m.location_id
        WHERE m.operation_id = $1
        ORDER BY i.name, m.posted_at, m.id`, [op.id]);

    const moves: PaperMovement[] = rows.map((r) => ({
      item: r.item,
      sku: r.sku,
      qtyIn: Number(r.qty_in ?? 0),
      qtyOut: Number(r.qty_out ?? 0),
      warehouse: r.warehouse,
      location: r.location,
      businessDate: r.business_date ?? '',
      postedAt: r.posted_at ? new Date(r.posted_at).toISOString() : '',
      patch: r.patch,
      nationalOrder: r.national_order,
      globalOrder: r.global_order,
      enteredBy: r.entered_by,
    }));

    const paper = composeOperationPaper(op.kind, op.note, moves);
    return {
      ...paper,
      /* A posting that moved nothing still has its note and its key; the
         reference asked for is better than an empty box. */
      reference: paper.reference || ref,
      /* Honest about ambiguity rather than silently picking one: a typed
         patch can sit on several receivings, and the newest is a guess. */
      others: Number(op.others ?? 0),
    } as OperationPaper & { others: number };
  }

  /* ------------------------------------------------- the register -- */

  /** Papers reserved and printed, newest first. */
  async documents(filter: { type?: string } = {}) {
    const rows = await query<any>(
      `SELECT d.serial, d.document_kind, COALESCE(d.reference,'') reference,
              COALESCE(d.patch,'') patch, COALESCE(d.units,0) units,
              COALESCE(d.items,0) items,
              d.first_printed_at, COALESCE(d.first_printed_by,'') created_by,
              COALESCE(d.times_printed,0) times_printed,
              d.last_printed_at, COALESCE(d.last_printed_by,'') last_by,
              d.legacy_source_row
         FROM wh_documents d
        WHERE $1::text IS NULL OR d.document_kind = $1
        ORDER BY d.first_printed_at DESC NULLS LAST, d.created_at DESC
        LIMIT 300`, [filter.type ?? null]);

    return rows.map((r) => ({
      rowNumber: r.legacy_source_row ?? 0,
      serial: r.serial,
      type: r.document_kind,
      transaction: r.patch,
      ref: r.reference,
      units: Number(r.units),
      items: String(r.items ?? ''),
      created: r.first_printed_at ?? '',
      createdBy: r.created_by,
      /* Zero means a serial was reserved and nothing was ever printed —
         which is itself worth seeing. */
      timesPrinted: Number(r.times_printed),
      lastPrinted: r.last_printed_at ?? '',
      lastPrintedBy: r.last_by,
    }));
  }

  /**
   * Reserve a serial for a paper about to be printed.
   *
   * Handed out by the server, before printing, because two people printing
   * at once would otherwise produce two papers with the same number and
   * nothing downstream could tell them apart.
   */
  async reserve(p: Principal, dto: {
    type: string; transaction?: string; ref?: string;
    units?: number; items?: string;
  }) {
    const type = String(dto.type ?? '').trim().toUpperCase();
    const spec = DOC_TYPES[type];
    if (!spec) {
      throw new BadRequestException(
        `"${dto.type}" is not a kind of document. `
        + `Expected one of: ${Object.keys(DOC_TYPES).join(', ')}.`);
    }

    const serial = await tx(async (c) => {
      const serialNo = await allocateDocSerial(c, type, spec.prefix);
      await c.query(
        `INSERT INTO wh_documents
           (serial, document_kind, reference, patch, units, items,
            first_printed_by, first_printed_at, times_printed, source_tab)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now(), 0, 'Print Documents')`,
        [serialNo, spec.label, dto.ref ?? null, dto.transaction ?? null,
          Number(dto.units) || null,
          Number.isFinite(Number(dto.items)) ? Number(dto.items) : null,
          who(p)]);
      return serialNo;
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.doc.reserve',
      entityType: 'warehouse_document', entityId: serial,
      payload: { type: spec.label, ref: dto.ref ?? null },
    });
    return { ok: true, serial, type: spec.label };
  }

  /**
   * Record that a paper was printed.
   *
   * Counted rather than logged as separate rows: what anybody asks later is
   * *"how many of these are out there"*, and a count answers it directly.
   *
   * The increment is one statement under a row lock, so two people printing
   * the same paper at the same moment count two copies and not one.
   */
  async recordPrint(p: Principal, serialNo: string) {
    const out = await tx(async (c) => {
      const doc = (await c.query(
        `SELECT id, serial, document_kind, COALESCE(times_printed,0) n
           FROM wh_documents WHERE lower(serial) = lower($1) FOR UPDATE`,
        [String(serialNo ?? '').trim()])).rows[0];
      if (!doc) {
        throw new NotFoundException(`${serialNo} is not a registered document.`);
      }
      await c.query(
        `UPDATE wh_documents
            SET times_printed = COALESCE(times_printed,0) + 1,
                last_printed_at = now(), last_printed_by = $2
          WHERE id = $1`, [doc.id, who(p)]);
      return { serial: doc.serial, kind: doc.document_kind, copy: Number(doc.n) + 1 };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.doc.print',
      entityType: 'warehouse_document', entityId: out.serial,
      /* The number this print makes. A fourth copy of a quality note is
         worth noticing, and the audit trail is where somebody will look. */
      payload: { copy: out.copy, type: out.kind },
    });
    return { ok: true, copy: out.copy };
  }

  /** Handover papers, optionally for one job order. */
  async handovers(operationOrder?: string) {
    const want = operationOrder?.trim() || null;
    const rows = await query<any>(
      `SELECT d.serial, d.document_kind, COALESCE(d.reference,'') reference,
              COALESCE(d.patch,'') patch, COALESCE(d.units,0) units,
              COALESCE(d.first_printed_by,'') first_by, d.first_printed_at,
              COALESCE(d.times_printed,0) times_printed,
              COALESCE(d.last_printed_by,'') last_by, d.last_printed_at,
              d.legacy_source_row
         FROM wh_documents d
        WHERE d.document_kind = 'Handover'
          AND ($1::text IS NULL OR lower(d.reference) = lower($1))
        ORDER BY d.first_printed_at DESC NULLS LAST
        LIMIT 300`, [want]);

    return rows.map((r) => ({
      rowNumber: r.legacy_source_row ?? 0,
      serial: r.serial,
      document: r.document_kind,
      operation: r.reference,
      patch: r.patch,
      units: Number(r.units),
      firstPrintedBy: r.first_by,
      firstPrintedAt: r.first_printed_at ?? '',
      timesPrinted: Number(r.times_printed),
      lastPrintedBy: r.last_by,
      lastPrintedAt: r.last_printed_at ?? '',
    }));
  }

  /**
   * `rolls.documentPrint`: reserve a paper for a roll operation, or count a
   * reprint of one already reserved.
   *
   * One paper per (kind, reference): printing the handover for `J.O 001`
   * twice is a reprint of one document, not two documents. The Sheets path
   * scans the register for a matching row; here it is a lookup and, failing
   * that, a reservation — in one transaction, so two people printing at once
   * get one serial and a count of two rather than two serials.
   */
  async documentPrint(p: Principal, dto: {
    kind: 'Issue' | 'Receiving' | 'Handover';
    /**
     * The paper's own number. Derived by the caller, not allocated here:
     * `J.O 001` for an issue, `J.O 001/2` for a patch receipt, and for a
     * handover the `W.R` serial reserved when it was approved — *"a handover
     * is numbered when it is approved, never here"*.
     */
    serial: string;
    operation?: string; patch?: string; units?: number;
  }) {
    const kind = dto.kind;
    if (!['Issue', 'Receiving', 'Handover'].includes(kind)) {
      throw new BadRequestException('Unknown document.');
    }
    const serial = String(dto.serial ?? '').trim();
    if (!serial) throw new BadRequestException('Which paper?');

    const out = await tx(async (c) => {
      /*
       * Serialise the look-then-write on this one paper.
       *
       * `SELECT … FOR UPDATE` locks a row that exists; the first print of a
       * paper has none, so three people printing at once would all find
       * nothing and all insert — three serials for one document, which is
       * the exact fault the register exists to prevent. The advisory lock
       * is held for the transaction and keyed on the paper itself, so it
       * blocks only the people printing the same one.
       */
      /* A printable separator, not a NUL: PostgreSQL refuses NUL bytes in
         text, which is a lesson this codebase has now learned twice. */
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${kind}|${serial.toLowerCase()}`]);

      const existing = (await c.query(
        `SELECT id, serial, COALESCE(times_printed,0) n FROM wh_documents
          WHERE document_kind = $1 AND lower(serial) = lower($2)
          ORDER BY first_printed_at LIMIT 1`, [kind, serial])).rows[0];

      if (existing) {
        await c.query(
          `UPDATE wh_documents
              SET times_printed = COALESCE(times_printed,0) + 1,
                  last_printed_at = now(), last_printed_by = $2
            WHERE id = $1`, [existing.id, who(p)]);
        return {
          serial: existing.serial as string,
          copy: Number(existing.n) + 1, created: false,
        };
      }

      await c.query(
        `INSERT INTO wh_documents
           (serial, document_kind, reference, patch, units,
            first_printed_by, first_printed_at, times_printed,
            last_printed_by, last_printed_at, source_tab)
         VALUES ($1,$2,$3,$4,$5,$6, now(), 1, $6, now(), 'Documents Register')`,
        [serial, kind, dto.operation ?? null, dto.patch ?? null,
          Number(dto.units) || null, who(p)]);
      return { serial, copy: 1, created: true };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.doc.print',
      entityType: 'warehouse_document', entityId: out.serial,
      payload: { kind, copy: out.copy, created: out.created },
    });
    return { ok: true, ...out };
  }
}

/* ======================================================== plumbing === */

const who = (p: Principal) => p.fullName ?? p.email ?? '';

/**
 * The next serial for a document kind.
 *
 * `wh_serials` already holds a counter per quality cycle and for handovers;
 * a kind without one gets a row created on first use rather than falling
 * back to scanning the register, which is the read-then-write this replaces.
 *
 * The padding is widened rather than truncated, as everywhere else: a run of
 * `Q.C 001` does not become `Q.C 1000` at the thousandth.
 */
async function allocateDocSerial(
  c: any, type: string, prefix: string,
): Promise<string> {
  const scope = `doc:${type}`;
  await c.query(
    `INSERT INTO wh_serials (scope, prefix, pad_width, next_value)
     VALUES ($1, $2, 3, 1) ON CONFLICT (scope) DO NOTHING`,
    [scope, `${prefix} `]);
  const r = await c.query(
    `UPDATE wh_serials SET next_value = next_value + 1
      WHERE scope = $1 RETURNING prefix, pad_width, next_value - 1 AS taken`,
    [scope]);
  const { prefix: pre, pad_width, taken } = r.rows[0];
  return `${pre}${String(taken).padStart(Number(pad_width), '0')}`;
}
