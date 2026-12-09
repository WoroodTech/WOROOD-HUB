/**
 * The paper the workshop and the warehouse both sign.
 *
 * A job order comes back in batches, and each batch is a claim: the
 * workshop says it made so many of each grade, and the warehouse counts
 * them. The note puts those two columns side by side with the difference
 * between them, because that difference is the whole reason the paper
 * exists — somebody has to account for it before anybody signs.
 *
 * Three signatures, as the Apps Script has it: the workshop that made it,
 * the agent who brought it, and the keeper who put it away. One signature
 * would say the pieces arrived; three say who to ask when they do not add
 * up.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { WarehouseBatch } from '../contract';
import { api } from '../lib/api';
import { LoadingState, ErrorState } from './States';
import { formatDate, formatDateTime } from '../lib/format';

interface Job {
  operationOrder: string;
  /* How many rolls went into it — the register holds a count, not names. */
  rolls: number;
  expectedUnits: number;
}

/** The portal's one date, whichever shape the sheet gave us. */
function day(value: string | number): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(Date.UTC(1899, 11, 30) + value * 86_400_000);
    return formatDate(d.toISOString());
  }
  return String(value ?? '').trim() || '—';
}

export function ReceivingNote({ job, batch, onClose }: {
  job: Job;
  /** Which batch of this job order the paper is for. */
  batch: number;
  onClose: () => void;
}) {
  /* Which one is on screen — the row it was opened from to begin with, then
     whatever the person picks. A job order with four patches had no way to
     reach patches two to four at all. */
  const [showing, setShowing] = useState(batch);
  useEffect(() => { setShowing(batch); }, [batch]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const batches = useQuery({
    queryKey: ['wh', 'batches', job.operationOrder],
    /*
     * The job order goes in the query string, not the path.
     *
     * `J.O 001` carries a dot and a space, and a receiving serial carries a
     * slash (`WSO391/1`). Percent-encoded, a slash in a path segment is
     * rejected before any controller sees it — which is what answered 401
     * every time somebody pressed Open / Print.
     */
    queryFn: () => api<WarehouseBatch[]>(
      `/warehouse/rolls/batches?job=${encodeURIComponent(job.operationOrder)}`),
  });

  const all = batches.data ?? [];
  const b = all.find((x) => x.batch === showing);
  const got = b?.status === 'Received';

  /* What came back before this one, so the paper says where the job order
     stands rather than only what is on the trolley today. */
  const before = all
    .filter((x) => x.batch < showing && x.status === 'Received')
    .reduce((n, x) => n + x.received.a + x.received.b + x.received.c, 0);

  /*
   * The serial comes from the register, not from this component.
   *
   * It is derived the same way either side — job order and patch — so the
   * two always agree, but the register is what counts the reprints. The
   * component used to call `window.print()` and record nothing, so a note
   * printed four times looked exactly like one printed once.
   */
  const register = useMutation({
    mutationFn: () => api<{ serial: string; prints: number }>(
      '/warehouse/rolls/document/print', {
        method: 'POST',
        body: {
          kind: 'Receiving',
          operationOrder: job.operationOrder,
          batch: showing,
        },
      }),
  });

  const serial = register.data?.serial ?? `${job.operationOrder}/${showing}`;

  /* Register first, then print. If the register cannot be written the
     paper still prints — the pieces are on the counter either way — but
     the count says so. */
  const printNow = async () => {
    try { await register.mutateAsync(); } catch { /* print anyway */ }
    window.print();
  };

  /*
   * The two counts, grade by grade.
   *
   * `received` is what the API calls the warehouse's column — this read it
   * as `warehouse`, which is undefined, so the first row threw before the
   * paper ever drew. Global is part of grade A rather than a fourth grade:
   * the same quality going to a different market.
   */
  const rows = b ? [
    ['A+ (Global)', b.workshop.global, b.received.global],
    ['A (Local)',
     b.workshop.a - b.workshop.global,
     b.received.a - b.received.global],
    ['B', b.workshop.b, b.received.b],
    ['C', b.workshop.c, b.received.c],
  ] as const : [];

  const saidTotal = b ? b.workshop.a + b.workshop.b + b.workshop.c : 0;
  const gotTotal = b ? b.received.a + b.received.b + b.received.c : 0;

  return (
    <div className="modal" role="dialog" aria-modal="true"
         aria-label={`Receiving note ${serial}`}>
      <button type="button" className="modal__scrim no-print"
              aria-label="Close" onClick={onClose} />
      <div className="modal__panel">
        {batches.isLoading ? <LoadingState label="Reading the batches" />
         : batches.isError ? (
           <ErrorState error={batches.error}
                       onRetry={() => void batches.refetch()} />
         )
         : !all.length ? (
           <p className="muted">
             Nothing has been reported against {job.operationOrder} yet, so
             there is no paper to print.
           </p>
         )
         : (
          <>
            {/* Every patch of this job order, so the whole history is
                reachable from the row it was opened from. */}
            {all.length > 1 ? (
              <div className="tabs no-print" role="tablist">
                {all.map((x) => (
                  <button key={x.batch} type="button" role="tab"
                          aria-selected={showing === x.batch}
                          className={`tabs__tab${showing === x.batch ? ' is-active' : ''}`}
                          onClick={() => setShowing(x.batch)}>
                    Patch {x.batch}
                    <span className="tabs__n">
                      {x.status === 'Received' ? '✓' : '…'}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}

            {!b ? (
              <p className="muted">That patch is not on this job order.</p>
            ) : (
            <article className="docpaper">
              <header className="docpaper__head">
                <div>
                  <strong>Worood Designs</strong>
                  <p className="muted">Production receiving note — workshop</p>
                </div>
                <div className="is-end">
                  <p className="muted">Serial #</p>
                  <strong className="mono">{serial}</strong>
                </div>
              </header>

              <dl className="kv">
                <dt>Job order</dt><dd className="mono">{job.operationOrder}</dd>
                <dt>Reported on</dt><dd>{day(b.reportedAt)}</dd>
                <dt>Received on</dt>
                <dd>{got ? day(b.received.on) : '—'}</dd>
                <dt>Rolls</dt>
                <dd>{job.rolls ? `${job.rolls}` : '—'}</dd>
              </dl>

              {/* A patch the warehouse has not counted yet prints with an
                  empty column, which is what the counter writes on. Saying
                  so stops it being read as a count of nothing. */}
              {!got ? (
                <p className="notice notice--warn no-print">
                  The warehouse has not counted this patch yet. The received
                  column is blank on purpose — fill it in as you count.
                </p>
              ) : null}

              <h3>
                IN — received from the workshop · {job.operationOrder} ·
                {' '}Patch {showing}
              </h3>

              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Grade</th>
                    <th scope="col" className="is-end">Reported by the workshop</th>
                    <th scope="col" className="is-end">Received by the warehouse</th>
                    <th scope="col" className="is-end">Difference</th>
                    {/* Ticked by hand on the printed paper, against the
                        pieces in front of whoever is counting. */}
                    <th scope="col">Check point</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(([label, said, mine]) => (
                    <tr key={label}>
                      <td>{label}</td>
                      <td className="is-end mono">{said}</td>
                      <td className="is-end mono">{got ? mine : ''}</td>
                      <td className={`is-end mono${
                        got && mine - said ? ' is-bad' : ''}`}>
                        {got ? mine - said : ''}
                      </td>
                      <td><span className="docpaper__tick" /></td>
                    </tr>
                  ))}
                  <tr>
                    <td><strong>Total</strong></td>
                    <td className="is-end mono"><strong>{saidTotal}</strong></td>
                    <td className="is-end mono">
                      <strong>{got ? gotTotal : ''}</strong>
                    </td>
                    <td className="is-end mono">
                      <strong>{got ? gotTotal - saidTotal : ''}</strong>
                    </td>
                    <td />
                  </tr>
                </tbody>
              </table>

              <dl className="kv">
                <dt>Should produce (job order)</dt>
                <dd className="mono">{job.expectedUnits}</dd>
                <dt>Received before this patch</dt><dd className="mono">{before}</dd>
                <dt>This patch</dt>
                <dd className="mono">{got ? gotTotal : '—'}</dd>
                {/* What the job order still owes, never below nothing: more
                    than expected is a counting question, not a debt. */}
                <dt>Remaining</dt>
                <dd className="mono">
                  {Math.max(0,
                    job.expectedUnits - before - (got ? gotTotal : 0))}
                </dd>
              </dl>

              {b.flag ? <p className="muted">{b.flag}</p> : null}

              <footer className="docpaper__signs">
                <span>Workshop</span>
                <span>Warehouse agent</span>
                <span>Warehouse keeper</span>
              </footer>

              <p className="muted docpaper__foot">
                {serial} · {formatDateTime(new Date().toISOString())}
                {/* On the paper itself, because that is where somebody
                    holding a second copy would look. */}
                {register.data && register.data.prints > 1
                  ? ` · reprint ${register.data.prints}` : ''}
              </p>
            </article>
            )}
          </>
        )}

        <div className="confirm__actions no-print">
          <button type="button" className="btn btn--primary" onClick={onClose}>
            Close
          </button>
          <button type="button" className="btn btn--primary"
                  disabled={!b || register.isPending}
                  onClick={() => void printNow()}>
            {register.isPending ? 'Registering…' : 'Print / Save as PDF'}
          </button>
        </div>
      </div>
    </div>
  );
}