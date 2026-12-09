/**
 * Rolls and job orders.
 *
 * Two lists and a detail panel: the register on one side, job orders on the
 * other, and opening an order shows its batches and what the workshop is
 * holding. The actions each person can take are the ones their permissions
 * allow, and the server refuses the rest.
 *
 * The cycle runs Received → Planned → Issued → Reported → Delivered →
 * Closed, and the workshop's own stages sit inside Issued.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  WarehouseBatch, WarehouseItem, WarehouseJobOrder, WarehouseRoll,
  WarehouseRollCatalogue, WarehouseStageOverview,
} from '../contract';
import { api } from '../lib/api';
import { qk } from '../lib/keys';
import { Card } from '../components/Card';
import { Icon } from '../components/Icon';
import { EmptyState, ErrorState, LoadingState } from '../components/States';
import { useAuth } from '../lib/auth';
import { WarehousePlanning } from './WarehousePlanning';
import { ExportCsv } from '../components/ExportCsv';
import { Paged } from '../components/Paged';
import { ReceivingNote } from '../components/ReceivingNote';
import { SearchSelect } from '../components/Searchselect';
import type { SearchSelectOption } from '../components/Searchselect';
import { formatDate } from '../lib/format';

/** A sheet date: a serial number, or text for a hand-typed row. */
function sheetDate(v: string | number): string {
  if (typeof v === 'number' && Number.isFinite(v)) {
    /* A sheet serial is days since 30 December 1899. Formatted through the
       one formatter, so a date off the sheet and a date out of the ledger
       read the same. */
    return formatDate(new Date(Date.UTC(1899, 11, 30) + v * 86_400_000).toISOString());
  }
  return String(v ?? '') || '—';
}

/**
 * The six screens of the rolls cycle, as the Apps Script lays them out.
 *
 * They were one list with a status filter here, which is not the same
 * thing: a filter narrows one view, where these are six different jobs
 * belonging to different desks. Reconciliation asks what the workshop owes
 * back, Summary asks how the fabric is doing overall, History asks what
 * happened — and none of those is "the register, narrowed".
 */
const ROLL_SCREENS = [
  ['receive', 'Receive rolls'],
  ['plan', 'Plan'],
  ['wh', 'Warehouse (Approval / Receiving)'],
  ['workshop', 'Workshop'],
  ['recon', 'Reconciliation'],
  ['history', 'History'],
  ['planning', 'Planning'],
  ['report', 'Report'],
] as const;

type RollScreen = typeof ROLL_SCREENS[number][0];

export function WarehouseRolls() {
  const qc = useQueryClient();
  const { can } = useAuth();
  const [open, setOpen] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [tab, setTab] = useState<RollScreen>('receive');

  /*
   * The whole register, filtered here rather than on the server.
   *
   * Asking the server for one status meant the counts on the chips were
   * counted from that same filtered answer — so picking `Closed` left every
   * other chip reading nought, and there was no way back to the shape of
   * the register without clearing the filter first. One read, filtered in
   * the browser, keeps every count true whatever is selected.
   */
  const rolls = useQuery({
    queryKey: qk.whRolls(''),
    queryFn: () => api<WarehouseRoll[]>('/warehouse/rolls'),
  });

  const jobs = useQuery({
    queryKey: qk.whJobs(''),
    queryFn: () => api<WarehouseJobOrder[]>('/warehouse/rolls/jobs'),
  });

  const refresh = () => void qc.invalidateQueries({ queryKey: ['wh'] });

  if (rolls.isLoading) return <LoadingState label="Reading the roll register" />;
  if (rolls.isError) {
    return <ErrorState error={rolls.error} onRetry={() => void rolls.refetch()} />;
  }

  const everyRoll = rolls.data ?? [];

  const counts = everyRoll.reduce((m, r) => {
    m[r.status || '(blank)'] = (m[r.status || '(blank)'] ?? 0) + 1;
    return m;
  }, {} as Record<string, number>);

  /*
   * The six the sheet writes, and a chip for whatever else is in column H.
   *
   * The chips used to name statuses the sheet has never written — 'Received'
   * for `In stock`, 'Issued' and 'Reported' for `At workshop` — so All
   * counted every roll, Closed counted its own, and the hundreds in between
   * were in no chip at all with nothing on screen to say where they had
   * gone. `Other` is the guarantee that the chips add up to All: a number in
   * it is a row somebody typed by hand, which is worth finding.
   */
  const KNOWN_STATUS = [
    'In stock', 'Planned', 'Handed over', 'At workshop', 'Delivered', 'Closed',
  ];
  const otherCount = everyRoll.filter(
    (r) => !KNOWN_STATUS.includes(r.status)).length;

  const register = !status ? everyRoll
    : status === '(other)'
      ? everyRoll.filter((r) => !KNOWN_STATUS.includes(r.status))
      : everyRoll.filter((r) => r.status === status);

  /*
   * Which of the six screens, filtered by what this person does.
   *
   * The Apps Script hides tabs rather than refusing them: the workshop sees
   * only its own, and Operations has no business receiving fabric. Showing a
   * tab that answers "not allowed" teaches people to ignore the bar.
   */
  const screens = ROLL_SCREENS.filter(([key]) => {
    if (key === 'receive') return can('warehouse.rolls.receive');
    if (key === 'plan') return can('warehouse.rolls.plan');
    return true;
  });

  /* Whatever is first for this person, so nobody lands on a blank page. */
  const screen = screens.some(([k]) => k === tab) ? tab : screens[0]?.[0] ?? 'workshop';

  return (
    <div className="page">
      <header className="pagehead">
        <div>
          <h1 className="pagehead__title">Rolls</h1>
          <p className="pagehead__sub">
            Fabric from arrival to a closed job order.
          </p>
        </div>
      </header>

      <div className="tabs" role="tablist">
        {screens.map(([key, label]) => (
          <button key={key} type="button" role="tab"
                  aria-selected={screen === key}
                  className={`tabs__tab${screen === key ? ' is-active' : ''}`}
                  onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {/* Plan is the running order the workshop cuts in — not the demand
          forecast, which is the Planning tab and a different question. The
          two were wired to the same screen, so choosing Plan answered
          "what should we make" to somebody asking "what is next". */}
      {screen === 'plan' ? <RollsPlan /> : null}
      {screen === 'planning' ? <WarehousePlanning embedded /> : null}
      {screen === 'report' ? <RollsReport /> : null}
      {/* The counts above the table they summarise. The Apps Script has a
          Summary tab of its own; the screenshots of the running app put
          these figures at the top of Reconciliation instead, which is where
          somebody asking "how bad is it" is already standing. */}
      {screen === 'recon' ? <><RollsSummary /><RollsReconciliation /></> : null}
            {screen === 'history' ? <RollsHistory /> : null}
      {screen === 'workshop' ? <RollsWorkshop /> : null}
      {screen === 'wh' ? <RollsWarehouse /> : null}

      {screen !== 'receive' ? null : (
      <>
      {/* Taking fabric in is what this screen is for; the register below is
          what it has taken in so far. */}
      {can('warehouse.rolls.receive') ? <ReceiveRolls /> : null}

      {/* The cycle as counts, and as a filter — the same tabs component the
          dashboard uses for warehouses. */}
      <div className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={!status}
                className={`tabs__tab${!status ? ' is-active' : ''}`}
                onClick={() => setStatus('')}>
          All <span className="tabs__n">{everyRoll.length}</span>
        </button>
        {KNOWN_STATUS.map((s) => (
          <button key={s} type="button" role="tab" aria-selected={status === s}
                  className={`tabs__tab${status === s ? ' is-active' : ''}`}
                  onClick={() => setStatus(status === s ? '' : s)}>
            {s} <span className="tabs__n">{counts[s] ?? 0}</span>
          </button>
        ))}
        {otherCount ? (
          <button type="button" role="tab" aria-selected={status === '(other)'}
                  className={`tabs__tab${status === '(other)' ? ' is-active' : ''}`}
                  title="Rows whose status is none of the six the sheet writes"
                  onClick={() => setStatus(status === '(other)' ? '' : '(other)')}>
            Other <span className="tabs__n">{otherCount}</span>
          </button>
        ) : null}
      </div>

      <div className="panes">
        <Card title="The register"
              subtitle={status ? `${status} rolls` : 'Every roll'}>
          {!register.length ? (
            <EmptyState title="No rolls"
                        hint={status ? `Nothing is ${status.toLowerCase()}.` : 'The register is empty.'} />
          ) : (
            <Paged rows={register} perPage={25} render={(page: WarehouseRoll[]) => (
              <div className="tablewrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Roll</th>
                      <th scope="col">CTN</th>
                      <th scope="col" className="is-end">Metres</th>
                      <th scope="col">Status</th>
                      <th scope="col">Order</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.map((r) => (
                      <tr key={r.rollId}>
                        <td>
                          <span className="mono">{r.rollId}</span>
                          {r.rollName ? <small className="muted"> · {r.rollName}</small> : null}
                        </td>
                        <td className="mono">{r.ctn || '—'}</td>
                        <td className="is-end mono">{r.meters.toLocaleString()}</td>
                        <td><RollPill status={r.status} /></td>
                        <td>
                          {r.operationOrder ? (
                            <button type="button" className="ordername"
                                    onClick={() => setOpen(r.operationOrder)}>
                              {r.operationOrder}
                            </button>
                          ) : <span className="muted">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )} />
          )}
        </Card>

        <Card title="Job orders" subtitle="What is at the workshop, and what came back.">
          {jobs.isLoading ? <LoadingState label="Reading job orders" />
           : !jobs.data?.length ? (
             <EmptyState title="No job orders" hint="Nothing has been issued yet." />
           ) : (
             <Paged rows={jobs.data} perPage={25}
                    render={(page: WarehouseJobOrder[]) => (
             <ul className="attlist">
               {page.map((j) => (
                 <li key={j.operationOrder}>
                   <button type="button"
                           className={`attrow${open === j.operationOrder ? ' is-on' : ''}`}
                           onClick={() => setOpen(
                             open === j.operationOrder ? null : j.operationOrder)}>
                     <span className="attrow__name">
                       <span className="mono">{j.operationOrder}</span>
                       <small className="muted">
                         {' '}· {j.rolls} roll{j.rolls === 1 ? '' : 's'} ·{' '}
                         {j.meters.toLocaleString()}m
                       </small>
                     </span>
                     <span className="jobstat">
                       {j.status}
                       {j.variance ? (
                         /* The one number that says whether the order went
                            well: delivered against expected. */
                         <small className={j.variance < 0 ? 'is-bad' : ''}>
                           {j.variance > 0 ? '+' : ''}{j.variance}
                         </small>
                       ) : null}
                     </span>
                   </button>
                 </li>
               ))}
             </ul>
             )} />
           )}
        </Card>
      </div>

      {open ? (
        <JobOrderDetail operationOrder={open} canManage={can('warehouse.tx.manage')}
                        onChanged={refresh} />
      ) : null}
      </>
      )}
    </div>
  );
}

/* ================================================= job order detail ==== */

function JobOrderDetail({ operationOrder, canManage, onChanged }: {
  operationOrder: string; canManage: boolean; onChanged: () => void;
}) {
  const { can } = useAuth();
  const batches = useQuery({
    queryKey: qk.whBatches(operationOrder),
    queryFn: () => api<WarehouseBatch[]>(
      `/warehouse/rolls/jobs/${encodeURIComponent(operationOrder)}/batches`),
  });

  const stages = useQuery({
    queryKey: qk.whStages(operationOrder),
    queryFn: () => api<WarehouseStageOverview>(
      `/warehouse/rolls/jobs/${encodeURIComponent(operationOrder)}/stages`),
  });

  const job = useQuery({
    queryKey: qk.whJobs(''),
    queryFn: () => api<WarehouseJobOrder[]>('/warehouse/rolls/jobs'),
  });
  const mine = (job.data ?? []).find((j) => j.operationOrder === operationOrder);

  /*
   * Completing and closing are two steps, as the Apps Script has them.
   *
   * The warehouse says everything is in, which runs the reconciliation and
   * writes the verdict; a manager then says the numbers are acceptable. The
   * portal did both at once and skipped the arithmetic in the middle, so no
   * job order was ever Delivered and the sheet's own verdict column was
   * never written.
   */
  const complete = useMutation({
    mutationFn: () => api<{ flag: string; variance: number }>(
      '/warehouse/rolls/complete', {
        method: 'POST', body: { operationOrder },
      }),
    onSuccess: onChanged,
  });

  const close = useMutation({
    mutationFn: () => api('/warehouse/rolls/close', {
      method: 'POST', body: { operationOrder },
    }),
    onSuccess: onChanged,
  });

  /* The workshop's own "no more is coming". Without it the warehouse cannot
     complete, because more quantity may still arrive. */
  const finish = useMutation({
    mutationFn: () => api('/warehouse/rolls/finish', {
      method: 'POST', body: { operationOrder },
    }),
    onSuccess: onChanged,
  });

  const open = (batches.data ?? []).filter((b) => b.status !== 'Received').length;
  const workshopDone = (batches.data ?? []).some((b) => b.fullyDelivered);
  const anyReceived = (batches.data ?? []).some((b) => b.status === 'Received');
  const stage = mine?.status ?? '';

  const act = complete.isError ? complete : close.isError ? close : finish;

  return (
    <Card title={operationOrder}
          subtitle="Batches reported by the workshop, and what the warehouse counted."
          actions={
            <>
              {can('warehouse.stage.quality') && stage === 'At workshop'
               && !workshopDone ? (
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={finish.isPending || !(batches.data ?? []).length}
                        title="The workshop has nothing more to send"
                        onClick={() => finish.mutate()}>
                  {finish.isPending ? 'Closing…' : 'Close rolls (workshop)'}
                </button>
              ) : null}
              {' '}
              {stage === 'At workshop' ? (
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={complete.isPending || !!open || !anyReceived
                          || !workshopDone}
                        title={open
                          ? `${open} patch${open === 1 ? '' : 'es'} still to count in`
                          : !anyReceived ? 'Nothing has been received yet'
                          : !workshopDone
                            ? 'The workshop has not said it is finished'
                            : 'Reconcile and mark delivered'}
                        onClick={() => complete.mutate()}>
                  {complete.isPending ? 'Reconciling…' : 'Complete & reconcile'}
                </button>
              ) : null}
              {' '}
              {canManage && stage === 'Delivered' ? (
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={close.isPending}
                        onClick={() => close.mutate()}>
                  {close.isPending ? 'Closing…' : 'Review & close'}
                </button>
              ) : null}
            </>
          }>

      {/* The sheet's verdict, where the decision is taken rather than one
          screen away in Reconciliation. */}
      {mine?.flag ? (
        <p className={/shortage|high waste/i.test(mine.flag)
          ? 'notice notice--warn' : 'notice'}>
          {mine.flag}
        </p>
      ) : null}

      {complete.isSuccess ? (
        <p className="notice" role="status">
          Reconciled — variance {complete.data?.variance}. {complete.data?.flag}
        </p>
      ) : null}

      {act.isError ? (
        <p className="notice notice--warn" role="alert">
          {(act.error as Error)?.message}
        </p>
      ) : null}


      {/* ----------------------------------------------- the batches -- */}

      {batches.isLoading ? <LoadingState label="Reading batches" />
       : !batches.data?.length ? (
         <EmptyState title="Nothing reported"
                     hint="The workshop has not reported production on this order." />
       ) : (
         <div className="tablewrap">
           <table className="table">
             <thead>
               <tr>
                 <th scope="col">Batch</th>
                 <th scope="col">Reported</th>
                 <th scope="col" className="is-end">Workshop</th>
                 <th scope="col" className="is-end">Warehouse</th>
                 <th scope="col" className="is-end">Difference</th>
                 <th scope="col">Status</th>
               </tr>
             </thead>
             <tbody>
               {batches.data.map((b) => {
                 const ws = b.workshop.a + b.workshop.b + b.workshop.c;
                 const wh = b.received.a + b.received.b + b.received.c;
                 const diff = b.status === 'Received' ? wh - ws : null;
                 return (
                   <tr key={b.batch}>
                     <td className="mono">{b.batch}</td>
                     <td>
                       {sheetDate(b.reportedAt)}
                       {b.reportedBy ? <small className="muted"> · {b.reportedBy}</small> : null}
                     </td>
                     <td className="is-end mono" title={`A ${b.workshop.a} · B ${b.workshop.b} · C ${b.workshop.c}`}>
                       {ws.toLocaleString()}
                     </td>
                     <td className="is-end mono"
                         title={b.status === 'Received'
                           ? `A ${b.received.a} · B ${b.received.b} · C ${b.received.c}`
                           : 'not received yet'}>
                       {b.status === 'Received' ? wh.toLocaleString() : '—'}
                     </td>
                     {/* Both counts stay, and the gap between them is shown.
                         It is the measurement, not an error to resolve. */}
                     <td className={`is-end mono${diff ? ' whline__have is-bad' : ''}`}>
                       {diff === null ? '—' : diff === 0 ? '0' : `${diff > 0 ? '+' : ''}${diff}`}
                     </td>
                     <td>{b.status}{b.fullyDelivered ? ' · final' : ''}</td>
                   </tr>
                 );
               })}
             </tbody>
           </table>
         </div>
       )}

      {/* ------------------------------------------ the workshop lots -- */}

      {stages.data?.lots?.length ? (
        <>
          <h3 className="subhead">At the workshop</h3>
          <div className="grid">
            {[
              ['Metres cut', stages.data.totals.metersCut],
              ['Produced', stages.data.totals.produced],
              ['Counted', stages.data.totals.counted],
              ['Difference', stages.data.totals.difference],
            ].map(([label, value]) => (
              <div className="grid__cell" key={String(label)} style={{ '--span': 3 } as any}>
                <div className="tile"><div className="kpi">
                  <div className="kpi__top"><p className="kpi__label">{label}</p></div>
                  <p className={`kpi__value${label === 'Difference' && Number(value) < 0
                    ? ' is-bad' : ''}`}>
                    {Number(value) > 0 && label === 'Difference' ? '+' : ''}
                    {Number(value).toLocaleString()}
                  </p>
                </div></div>
              </div>
            ))}
          </div>

          <div className="tablewrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Lot</th>
                  <th scope="col" className="is-end">Metres</th>
                  <th scope="col" className="is-end">Produced</th>
                  <th scope="col" className="is-end">Counted</th>
                  <th scope="col" className="is-end">Difference</th>
                  <th scope="col">Where</th>
                </tr>
              </thead>
              <tbody>
                {stages.data.lots.map((l) => (
                  <tr key={l.lot}>
                    <td className="mono">{l.lot}</td>
                    <td className="is-end mono">{l.meters.toLocaleString()}</td>
                    <td className="is-end mono">{l.productionQty || '—'}</td>
                    <td className="is-end mono">{l.qualityCount || '—'}</td>
                    <td className={`is-end mono${l.difference < 0 ? ' whline__have is-bad' : ''}`}>
                      {l.difference ? `${l.difference > 0 ? '+' : ''}${l.difference}` : '—'}
                    </td>
                    <td>{l.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {open ? (
        <p className="muted whappr__note">
          <Icon name="info" size={14} /> {open} batch{open === 1 ? '' : 'es'} still
          to receive. The order cannot be closed until they are — closing loses
          whatever the workshop is holding, and the register has no way to show
          it again.
        </p>
      ) : null}
    </Card>
  );
}

/* ====================================================== status pill ==== */

function RollPill({ status }: { status: string }) {
  /* The six states, in cycle order. Anything else came from somebody typing
     in the sheet, and is shown as it is rather than guessed at. */
  const known = [
    'In stock', 'Planned', 'Handed over', 'At workshop', 'Delivered', 'Closed',
  ];
  const i = known.indexOf(status);
  return (
    <span className={`rollpill${i >= 0 ? ` is-s${i}` : ' is-unknown'}`}>
      {status || '—'}
    </span>
  );
}

/**
 * A sheet date as a timestamp, whichever of its shapes it is in.
 *
 * The column holds real dates as serial numbers and text in the day-first
 * order Egypt writes, so "how long has this been out" has to read both or
 * it silently answers zero for half the rows.
 */
function parseSheetDay(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    /* Days since 30 December 1899, the epoch Sheets counts from. */
    return Date.UTC(1899, 11, 30) + value * 86_400_000;
  }
  const t = String(value ?? '').trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) {
    return Date.UTC(1899, 11, 30) + Number(t) * 86_400_000;
  }
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (dmy) return Date.UTC(+dmy[3], +dmy[2] - 1, +dmy[1]);
  const d = Date.parse(t);
  return Number.isFinite(d) ? d : null;
}

/* ================================================= the three screens ==== */

/**
 * What the workshop still owes back.
 *
 * Meters went out on a job order; pieces and offcuts come back. The gap is
 * either fabric still being worked, or fabric nobody can account for, and
 * the two look identical until somebody lines them up — which is what this
 * screen is for and what a status filter over the register cannot do.
 */
function RollsReconciliation() {
  const [view, setView] = useState('all');

  const jobs = useQuery({
    queryKey: qk.whRolls('jobs'),
    queryFn: () => api<WarehouseJobOrder[]>('/warehouse/rolls/jobs'),
  });

  if (jobs.isLoading) return <LoadingState label="Reading the job orders" />;
  if (jobs.isError) {
    return <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />;
  }

  const all = jobs.data ?? [];
  const n = (v: unknown) => Number(v) || 0;

  /*
   * Overdue is the only alert worth a tab of its own.
   *
   * A job order is late when it has been at the workshop longer than the
   * agreed days and nothing has come back — which is the one state nobody
   * finds by scrolling, because it looks exactly like a job order that is
   * simply still running.
   */
  const daysSince = (when: unknown) => {
    const t = parseSheetDay(when);
    if (!t) return 0;
    return Math.floor((Date.now() - t) / 86_400_000);
  };

  const OVERDUE_AFTER = 14;
  const late = (j: WarehouseJobOrder) =>
    j.status === 'At workshop' && daysSince(j.issued) > OVERDUE_AFTER;

  /*
   * One predicate per chip, and a chip for everything the others miss.
   *
   * The three status chips asked for 'Issued' and 'Reported', which the
   * sheet never writes, so All counted every job order and the rest
   * counted none — and there was no way to tell from the screen where the
   * difference had gone. Now every chip carries its count and `Other`
   * catches whatever the known statuses do not, so the chips always add up
   * to All. A number in `Other` is a job order with something unexpected
   * in column O, which is worth seeing rather than silently losing.
   */
  /* `Waiting` and `Finishing` are the two the Real workbook writes in Arabic
     and 0075 added to the vocabulary. Before they had chips of their own the
     nine job orders in them fell into `Other`, which is the catch working as
     designed but is not where a planner would look for work not yet started. */
  const KNOWN = ['Waiting', 'At workshop', 'Finishing', 'Delivered', 'Closed'];

  const VIEWS: Array<[string, string, (j: WarehouseJobOrder) => boolean]> = [
    ['all', 'All', () => true],
    ['alerts', 'Alerts', late],
    ['waiting', 'Waiting', (j) => j.status === 'Waiting'],
    ['workshop', 'At workshop', (j) => j.status === 'At workshop'],
    ['finishing', 'Finishing', (j) => j.status === 'Finishing'],
    ['delivered', 'Delivered', (j) => j.status === 'Delivered'],
    ['closed', 'Closed', (j) => j.status === 'Closed'],
    ['other', 'Other', (j) => !KNOWN.includes(j.status)],
  ];

  const match = VIEWS.find(([k]) => k === view)?.[2] ?? (() => true);
  const rows = all.filter(match);

  /* What is in each chip, counted once rather than per render of each. */
  const counts = new Map(VIEWS.map(([k, , test]) =>
    [k, all.filter(test).length]));

  /* The good pieces a job order actually produced. Grade C had no column
     in the sheet map, so it counted as fabric that never came back. */
  const goodOf = (j: WarehouseJobOrder) =>
    n(j.gradeA) + n(j.gradeB) + n(j.gradeC);

  /*
   * The five figures the reconciliation is about, over the rows on screen.
   *
   * Not counts of job orders — that is the register's question. These are
   * what the fabric was supposed to become, what it actually became, and
   * where the difference went: good pieces on the selling shelf, seconds in
   * WH-04/B, thirds in WH-04/C, and the variance between the two.
   *
   * Counted from the same rows the table draws, so a card cannot drift from
   * what is underneath it — including when a filter is on, which is the
   * whole reason they are here rather than on the summary screen.
   */
  const kpi = {
    expected: rows.reduce((t, j) => t + n(j.expectedUnits), 0),
    good: rows.reduce((t, j) => t + n(j.gradeA), 0),
    seconds: rows.reduce((t, j) => t + n(j.gradeB), 0),
    thirds: rows.reduce((t, j) => t + n(j.gradeC), 0),
    variance: rows.reduce((t, j) => t + n(j.variance), 0),
  };
  const variancePct = kpi.expected
    ? Math.round((kpi.variance / kpi.expected) * 1000) / 10 : 0;

  return (
    <Card title="Reconciliation"
          subtitle="What the fabric was meant to become, against what it did."
          actions={
            <ExportCsv name="reconciliation" rows={rows} columns={[
              { header: 'Job order', value: (j) => j.operationOrder },
              { header: 'Status', value: (j) => j.status },
              { header: 'Issued', value: (j) => String(j.issued ?? '') },
              { header: 'Metres', value: (j) => n(j.meters) },
              { header: 'Expected', value: (j) => n(j.expectedUnits) },
              { header: 'Grade A', value: (j) => n(j.gradeA) },
              { header: 'Grade B', value: (j) => n(j.gradeB) },
              { header: 'Grade C', value: (j) => n(j.gradeC) },
              { header: 'Fabrication waste', value: (j) => n(j.fabricationWaste) },
              { header: 'Material waste', value: (j) => n(j.materialWaste) },
              { header: 'Variance', value: (j) => n(j.variance) },
              { header: 'Overdue days',
                value: (j) => (late(j) ? daysSince(j.issued) : '') },
            ]} />
          }>
      <div className="tabs" role="tablist">
        {VIEWS.map(([k, label]) => (
          <button key={k} type="button" role="tab"
                  aria-selected={view === k}
                  /* An empty Other chip is noise; every other chip shows
                     even at nought, because nought is an answer. */
                  hidden={k === 'other' && !counts.get(k)}
                  className={`tabs__tab${view === k ? ' is-active' : ''}`}
                  onClick={() => setView(k)}>
            {label} <span className="tabs__n">{counts.get(k) ?? 0}</span>
          </button>
        ))}
      </div>

      {rows.length ? (
        <div className="grid">
          {([
            ['Expected units', kpi.expected.toLocaleString(), 'off the fabric'],
            ['Good items', kpi.good.toLocaleString(), 'WH-02 · A and A+'],
            ['Received B', kpi.seconds.toLocaleString(), 'WH-04 / B'],
            ['Location C', kpi.thirds.toLocaleString(), 'WH-04 / C'],
            ['Variance',
             kpi.variance > 0 ? `−${kpi.variance.toLocaleString()}`
               : kpi.variance < 0 ? `+${Math.abs(kpi.variance).toLocaleString()}`
               : '0',
             /* Short is the one worth reading as a problem; over is a
                counting question. */
             kpi.variance > 0 ? `${variancePct}% missing`
               : kpi.variance < 0 ? `${Math.abs(variancePct)}% over` : 'balanced'],
          ] as const).map(([label, value, hint], i) => (
            <div className="grid__cell" key={label}
                 style={{ '--span': 2.4 } as any}>
              <div className="tile"><div className="kpi">
                <div className="kpi__top"><p className="kpi__label">{label}</p></div>
                <p className={`kpi__value${i === 4 && kpi.variance > 0
                  ? ' is-bad' : ''}`}>{value}</p>
                <p className="kpi__hint muted">{hint}</p>
              </div></div>
            </div>
          ))}
        </div>
      ) : null}

      {!rows.length ? (
        <EmptyState icon="check" title="Nothing here"
                    hint="No job order is in that state." />
      ) : (
        <Paged rows={rows} perPage={25} render={(page: WarehouseJobOrder[]) => (
          <div className="tablewrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Job order</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="is-end">Metres</th>
                  <th scope="col" className="is-end">Expected</th>
                  <th scope="col" className="is-end">Good</th>
                  <th scope="col" className="is-end">Waste</th>
                  <th scope="col" className="is-end">Variance</th>
                  <th scope="col" className="is-end">Missing %</th>
                  <th scope="col">Flag</th>
                </tr>
              </thead>
              <tbody>
                {page.map((j) => {
                  /* What was expected off the fabric against what the
                     workshop actually produced, with the waste that
                     explains the gap. */
                  const good = goodOf(j);
                  const waste = n(j.fabricationWaste) + n(j.materialWaste)
                    + n(j.dryClean);
                  const variance = n(j.variance);
                  return (
                    <tr key={j.operationOrder}>
                      <td className="mono">{j.operationOrder}</td>
                      <td><RollPill status={j.status} /></td>
                      <td className="is-end mono">{n(j.meters)}</td>
                      <td className="is-end mono">{n(j.expectedUnits)}</td>
                      <td className="is-end mono">{good || '—'}</td>
                      <td className="is-end mono">{waste || '—'}</td>
                      {/* Short is the one worth seeing: over is a counting
                          question, under is fabric that did not become
                          product. */}
                      <td className={`is-end mono${variance < 0 ? ' is-bad' : ''}`}>
                        {variance === 0 ? '—'
                          : variance > 0 ? `+${variance}` : variance}
                      </td>
                      <td className="is-end mono">
                        {variance < 0 && n(j.expectedUnits)
                          ? `${Math.round((-variance / n(j.expectedUnits)) * 1000) / 10}%`
                          : '—'}
                      </td>
                      <td>
                        {late(j) ? (
                          <span className="idtag idtag--danger">
                            Overdue · {daysSince(j.issued)} days
                          </span>
                        ) : j.flag ? (
                          <span className="muted">{j.flag}</span>
                        ) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )} />
      )}
    </Card>
  );
}

/**
 * The five figures the reconciliation is about.
 *
 * Not "how many rolls" — that is the register's question. These are what
 * the fabric was supposed to become, what it actually became, and where the
 * difference went: good pieces on the selling shelf, seconds in WH-04/B,
 * waste in WH-04/C, and the variance between expected and produced.
 *
 * Each is counted from the job orders rather than from a stored total, so a
 * tile cannot drift from the table underneath it.
 */
function RollsSummary() {
  const jobs = useQuery({
    queryKey: qk.whRolls('jobs'),
    queryFn: () => api<WarehouseJobOrder[]>('/warehouse/rolls/jobs'),
  });

  if (jobs.isLoading) return <LoadingState label="Counting" />;
  if (jobs.isError) {
    return <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />;
  }

  const all = jobs.data ?? [];
  const n = (v: unknown) => Number(v) || 0;

  const expected = all.reduce((t, j) => t + n(j.expectedUnits), 0);
  /* Grade A and A+ are what can be sold, and they live on WH-02's two
     shelves — the same definition "sellable" has everywhere else. */
  const good = all.reduce((t, j) => t + n(j.gradeA), 0);
  const seconds = all.reduce((t, j) => t + n(j.gradeB), 0);
  /* Everything that did not become a piece: both kinds of waste together,
     because the question here is how much fabric was lost, not how. */
  const waste = all.reduce(
    (t, j) => t + n(j.fabricationWaste) + n(j.materialWaste), 0);
  const variance = good + seconds - expected;
  const pct = expected ? Math.round((variance / expected) * 1000) / 10 : 0;

  const rolls = all.reduce((t, j) => t + n(j.rolls), 0);

  const tile = (
    label: string, value: number, sub: string, tone?: 'good' | 'bad',
  ) => (
    <div className="tile" key={label}>
      <div className="kpi">
        <div className="kpi__top"><p className="kpi__label">{label}</p></div>
        <p className={`kpi__value${tone ? ` is-${tone}` : ''}`}>
          {/* Signed only where the sign is the point: a variance of zero
              is a match, not an absence. */}
          {tone && value > 0 ? '+' : ''}{value.toLocaleString()}
        </p>
        <p className="kpi__sub">{sub}</p>
      </div>
    </div>
  );

  return (
    <section className="totalsgrid" aria-label="Reconciliation">
      {tile('Expected units', expected,
            `${rolls} roll${rolls === 1 ? '' : 's'} · ${all.length} job orders`)}
      {tile('Good items (WH-02 · A / A+)', good, 'what can be sold')}
      {tile('Received B (WH-04 / B)', seconds, 'seconds')}
      {tile('Location C (WH-04 / C)', waste, 'all the waste of the rolls')}
      {tile('Variance', variance,
            variance === 0 ? 'no difference · 0%'
              : `${Math.abs(variance).toLocaleString()} pieces `
                + `${variance > 0 ? 'over' : 'short'} · ${Math.abs(pct)}%`,
            variance < 0 ? 'bad' : 'good')}
    </section>
  );
}
/**
 * What happened, newest first.
 *
 * Every roll carries the dates of the steps it has been through, so the
 * history is those dates read across the register rather than a log kept
 * beside it — one fewer thing to keep in step, and it cannot disagree with
 * the register it is drawn from.
 */
function RollsHistory() {
  const [view, setView] = useState<'all' | 'plan'>('all');
  const [q, setQ] = useState('');

  /*
   * The sheet's own log, not a history inferred from the register.
   *
   * This screen used to build its rows from whatever dates the register
   * happened to carry — one per roll, for the day it arrived — and called
   * that the history. Every other step left no trace at all, because the
   * portal wrote nothing to `Rolls Events` while the Apps Script wrote a
   * line on every action. Both tabs now read what was actually recorded.
   */
  const events = useQuery({
    queryKey: ['wh', 'roll-events', q],
    queryFn: () => api<Array<{
      at: string; action: string; by: string;
      reference: string; detail: string;
    }>>(`/warehouse/rolls/events${q.trim()
      ? `?q=${encodeURIComponent(q.trim())}` : ''}`),
    enabled: view === 'all',
  });

  const plan = useQuery({
    queryKey: ['wh', 'plan-log'],
    queryFn: () => api<Array<{
      at: string; by: string; rollId: string;
      change: string; before: string; after: string;
    }>>('/warehouse/rolls/plan/log'),
    enabled: view === 'plan',
  });

  const active = view === 'all' ? events : plan;
  const needle = q.trim().toLowerCase();

  const planRows = (plan.data ?? []).filter((r) => !needle
    || `${r.rollId} ${r.change} ${r.by}`.toLowerCase().includes(needle));

  return (
    <Card title="History"
          subtitle={view === 'plan'
            ? 'Changes to what the workshop cuts next.'
            : 'Every action, as the sheet recorded it.'}
          actions={view === 'all' ? (
            <ExportCsv name="rolls-history" rows={events.data ?? []} columns={[
              { header: 'When (GMT)', value: (e) => e.at },
              { header: 'Action', value: (e) => e.action },
              { header: 'By', value: (e) => e.by },
              { header: 'Reference', value: (e) => e.reference },
              { header: 'Detail', value: (e) => e.detail },
            ]} />
          ) : (
            <ExportCsv name="rolls-plan-changes" rows={planRows} columns={[
              { header: 'When (GMT)', value: (r) => r.at },
              { header: 'By', value: (r) => r.by },
              { header: 'Roll', value: (r) => r.rollId },
              { header: 'Change', value: (r) => r.change },
              { header: 'Before', value: (r) => r.before },
              { header: 'After', value: (r) => r.after },
            ]} />
          )}>
      <div className="tabs" role="tablist">
        {([['all', 'All activity'], ['plan', 'Plan changes']] as const)
          .map(([k, label]) => (
            <button key={k} type="button" role="tab"
                    aria-selected={view === k}
                    className={`tabs__tab${view === k ? ' is-active' : ''}`}
                    onClick={() => setView(k)}>
              {label}
            </button>
          ))}
      </div>

      <label className="field">
        <span className="field__label">Search</span>
        <input className="input" value={q}
               placeholder="Search by person, roll or step…"
               onChange={(e) => setQ(e.target.value)} />
      </label>

      {active.isLoading ? <LoadingState label="Reading the log" />
       : active.isError ? (
         <ErrorState error={active.error} onRetry={() => void active.refetch()} />
       )
       : view === 'all' ? (
        !(events.data ?? []).length ? (
          <EmptyState icon="list" title="Nothing yet"
                      hint={needle ? 'Nothing matches that.'
                        : 'Nothing has been recorded in Rolls Events.'} />
        ) : (
          <Paged rows={events.data ?? []} perPage={25} render={(page) => (
            <div className="tablewrap tablewrap--scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">Action</th>
                    <th scope="col">By</th>
                    <th scope="col">Reference</th>
                    <th scope="col">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {page.map((e, i) => (
                    <tr key={`${e.at}-${i}`}>
                      <td className="mono muted">{e.at}</td>
                      <td>{e.action}</td>
                      <td>{e.by || '—'}</td>
                      <td className="mono">{e.reference || '—'}</td>
                      <td className="muted">{e.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )} />
        )
      ) : (
        !planRows.length ? (
          <EmptyState icon="list" title="No plan changes"
                      hint={needle ? 'Nothing matches that.'
                        : 'Nothing has been recorded in Rolls Plan Log.'} />
        ) : (
          <Paged rows={planRows} perPage={25} render={(page) => (
            <div className="tablewrap tablewrap--scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">By</th>
                    <th scope="col">Roll</th>
                    <th scope="col">Change</th>
                    <th scope="col">Before</th>
                    <th scope="col">After</th>
                  </tr>
                </thead>
                <tbody>
                  {page.map((r, i) => (
                    <tr key={`${r.at}-${r.rollId}-${i}`}>
                      <td className="mono muted">{r.at}</td>
                      <td>{r.by || '—'}</td>
                      <td className="mono">{r.rollId}</td>
                      <td>{r.change}</td>
                      <td className="muted">{r.before}</td>
                      <td>{r.after}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )} />
        )
      )}
    </Card>
  );
}

/* ===================================================== the workshop ===== */

interface Workshop {
  open: any[]; cutting: any[]; production: any[]; quality: any[]; finished: any[];
  counts: Record<'open' | 'cutting' | 'production' | 'quality' | 'finished', number>;
}

const BENCHES = [
  ['open', 'Open'],
  ['cutting', 'Cutting'],
  ['production', 'In Production'],
  ['quality', 'Workshop Quality'],
  ['finished', 'Finish Rolls'],
] as const;

type Bench = typeof BENCHES[number][0];

/**
 * What a day in the workshop costs, and what each open job order carries.
 *
 * Admin only, as the Apps Script has it — the figure is built from salaries,
 * and a banner is not where the rest of the warehouse should read them.
 *
 * Shown above the benches rather than on the costing page because that is
 * where the decision is: "is this job order worth keeping open another day"
 * is asked while looking at the job orders.
 */
function WorkshopDayCost() {
  const { can } = useAuth();
  const admin = can('admin.full');

  const cost = useQuery({
    queryKey: ['wh', 'day-cost'],
    queryFn: () => api<{
      month: string;
      monthly: { rent: number; utilities: number; salaries: number;
                 indirect: number; total: number };
      perDay: number; openJobOrders: number; perJobOrder: number;
      salariesMissing: boolean;
    }>('/warehouse/rolls/day-cost'),
    enabled: admin,
    staleTime: 10 * 60_000,
  });

  if (!admin || cost.isLoading || cost.isError || !cost.data) return null;

  const money = (n: number) =>
    n.toLocaleString(undefined, { maximumFractionDigits: 0 });

  return (
    <div className="daycost no-print">
      <div>
        <p className="daycost__label">A day in the workshop</p>
        <p className="daycost__n">{money(cost.data.perDay)} EGP</p>
        <p className="muted">
          Rent, utilities, salaries and indirect for {cost.data.month},
          divided by thirty.
        </p>
      </div>
      <div className="is-end">
        <p className="daycost__label">Each open job order</p>
        <p className="daycost__n">{money(cost.data.perJobOrder)} EGP</p>
        <p className="muted">
          {cost.data.openJobOrders
            ? `split evenly across ${cost.data.openJobOrders} open`
            : 'nothing is open'}
        </p>
      </div>
      {cost.data.salariesMissing ? (
        <p className="notice notice--warn daycost__warn">
          {/* A day that costs only rent reads as a cheap day rather than an
              unfilled form. */}
          <Icon name="info" size={16} /> No salaries have been entered for{' '}
          {cost.data.month}, so this is rent and utilities only.
        </p>
      ) : null}
    </div>
  );
}

/**
 * How quality splits a counted lot before it goes to the warehouse.
 *
 * The three grades have to add up to the count, because the handover
 * reports them as the batch: a split that adds to more invents pieces, and
 * one that adds to less loses them — and the loss surfaces as a shortage on
 * the job order weeks later, long after anybody can remember the lot.
 *
 * Grade A is filled with the whole count to start with, which is the common
 * case; B and C are typed in and A follows them down, so the arithmetic is
 * never the counter's job.
 */
function GradeSplit({ lot, pending, onSend }: {
  lot: any;
  pending: boolean;
  onSend: (grades: {
    gradeA: number; gradeB: number; gradeC: number; global: number;
  }) => void;
}) {
  const counted = Number(lot.qualityCount) || 0;
  const [b, setB] = useState('');
  const [c, setC] = useState('');
  const [global, setGlobal] = useState('');

  const n = (v: string) => Number(v) || 0;
  const a = counted - n(b) - n(c);
  const ok = a >= 0 && n(global) <= a;

  return (
    <div className="gradesplit">
      <div className="formrow">
        <label className="field">
          <span className="field__label">
            Grade A <span className="field__opt">the rest</span>
          </span>
          <p className={`field__fixed mono${a < 0 ? ' is-bad' : ''}`}>{a}</p>
        </label>
        {([
          ['of which Global', global, setGlobal],
          ['Grade B', b, setB],
          ['Grade C', c, setC],
        ] as const).map(([label, value, set]) => (
          <label className="field" key={label}>
            <span className="field__label">{label}</span>
            <input className="input mono" type="number" min="0" step="1"
                   value={value} placeholder="0"
                   onChange={(e) => set(e.target.value)} />
          </label>
        ))}
      </div>

      <p className={ok ? 'muted' : 'state state--error'}>
        {a < 0
          ? `B and C already come to ${n(b) + n(c)} and the lot counted ${counted}.`
          : n(global) > a
            ? `Global cannot be more than Grade A (${a}).`
            : `${counted} counted · A ${a}${n(global) ? ` (${n(global)} global)` : ''}`
              + ` · B ${n(b)} · C ${n(c)}`}
      </p>

      <button type="button" className="btn btn--primary btn--sm"
              disabled={pending || !ok || counted < 1}
              onClick={() => onSend({
                gradeA: a, gradeB: n(b), gradeC: n(c), global: n(global),
              })}>
        {pending ? 'Sending…' : 'Send to the warehouse'}
      </button>
    </div>
  );
}

function RollsWorkshop() {
  const qc = useQueryClient();
  const { can } = useAuth();
  const [bench, setBench] = useState<Bench>('open');
  const [q, setQ] = useState('');
  const [qty, setQty] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const shop = useQuery({
    queryKey: ['wh', 'workshop'],
    queryFn: () => api<Workshop>('/warehouse/stages/workshop'),
  });

  const act = useMutation({
    mutationFn: (v: {
      path: string; body?: Record<string, unknown>; rollId?: string;
    }) =>
      /* Starting a job order belongs to the rolls register, not to the
         stage tabs — it is the step that creates the thing the stages are
         about. */
      (v.rollId
        ? api('/warehouse/rolls/start', { method: 'POST', body: { rollId: v.rollId } })
        : api(`/warehouse/stages/${v.path}`, { method: 'POST', body: v.body })),
    onSuccess: () => {
      setError(null);
      void qc.invalidateQueries({ queryKey: ['wh'] });
    },
    onError: (e: any) => setError(e?.message ?? 'That could not be recorded.'),
  });

  if (shop.isLoading) return <LoadingState label="Reading the workshop" />;
  if (shop.isError) {
    return <ErrorState error={shop.error} onRetry={() => void shop.refetch()} />;
  }

  const w = shop.data!;
  const needle = q.trim().toLowerCase();
  const matches = (text: string) => !needle || text.toLowerCase().includes(needle);

  /* A lot is named by its order and number, which is how the workshop
     refers to it out loud: "WSO391-2". */
  const lotName = (l: any) => `${l.operationOrder}-${l.lot}`;

  return (
    <>
      <WorkshopDayCost />
      <div className="tabs" role="tablist">
        {BENCHES.map(([key, label]) => (
          <button key={key} type="button" role="tab"
                  aria-selected={bench === key}
                  className={`tabs__tab${bench === key ? ' is-active' : ''}`}
                  onClick={() => setBench(key)}>
            {label} <span className="tabs__n">{w.counts[key]}</span>
          </button>
        ))}
      </div>

      {error ? <p className="state state--error">{error}</p> : null}

      {/* Finish Rolls is the only bench long enough to need finding
          something in; the others are a day's work. */}
      {bench === 'finished' ? (
        <label className="field">
          <span className="field__label">Search</span>
          <input className="input" value={q} placeholder="Job order or roll…"
                 onChange={(e) => setQ(e.target.value)} />
        </label>
      ) : null}

      {bench === 'open' ? (
        !w.open.length ? (
          <EmptyState icon="check" title="Nothing waiting"
                      hint="Everything handed over has been started." />
        ) : w.open.map((r) => (
          /* A roll, not a job order: nothing has been opened on it yet,
             which is what makes it open. */
          <Card key={r.rollId}
                title={`${r.rollName}${r.ctn ? ` · CTN ${r.ctn}` : ''}`}
                actions={<span className="rollpill is-s1">{r.metres} m</span>}>
            <p className="muted">
              Handed over by the warehouse
              {r.waitingSince ? ` · ${sheetDate(r.waitingSince)}` : ''}
              {' · '}{r.rollId}
            </p>
            {can('warehouse.stage.cut') ? (
              <div className="formrow--actions">
                {/* Picking it up opens the job order: the number and the
                    pieces expected are both worked out, not typed. */}
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={act.isPending}
                        onClick={() => act.mutate({
                          path: '', rollId: r.rollId,
                        })}>
                  Start a job order
                </button>
              </div>
            ) : null}
          </Card>
        ))
      ) : null}

      {bench === 'cutting' ? (
        !w.cutting.length ? (
          <EmptyState icon="check" title="Nothing in cutting" />
        ) : w.cutting.map((j) => (
          <Card key={j.operationOrder}
                title={`${j.operationOrder} · ${j.rolls}`}
                actions={<span className="rollpill is-s2">{j.metres} m</span>}>
            <p className="muted">
              {j.cut ? `${j.cut} m to production` : 'Not started'}
              {' · '}{j.left} m left
              {j.lots ? ` · ${j.lots} lot${j.lots === 1 ? '' : 's'}` : ''}
            </p>
            {can('warehouse.stage.cut') ? (
              <div className="noterow">
                <input className="input" type="number" min="0.01" step="0.01"
                       aria-label={`Metres cut on ${j.operationOrder}`}
                       placeholder={`Metres · up to ${j.left}`}
                       value={qty[j.operationOrder] ?? ''}
                       onChange={(e) => setQty(
                         (x) => ({ ...x, [j.operationOrder]: e.target.value }))} />
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={act.isPending
                          || !(Number(qty[j.operationOrder]) > 0)}
                        onClick={() => act.mutate({
                          path: 'cut/lot',
                          body: {
                            operationOrder: j.operationOrder,
                            meters: Number(qty[j.operationOrder]),
                          },
                        })}>
                  Release a lot
                </button>
                {/* Only once something has been released: finishing with
                    nothing cut would leave the metres unaccounted for. */}
                {j.lots ? (
                  <button type="button" className="btn btn--primary btn--sm"
                          disabled={act.isPending}
                          onClick={() => act.mutate({
                            path: 'cut/end',
                            body: { operationOrder: j.operationOrder },
                          })}>
                    Finish cutting
                  </button>
                ) : null}
              </div>
            ) : null}
          </Card>
        ))
      ) : null}

      {bench === 'production' ? (
        !w.production.length ? (
          <EmptyState icon="check" title="Nothing in production" />
        ) : w.production.map((l) => (
          <Card key={lotName(l)} title={lotName(l)}
                actions={<span className="rollpill is-s2">{l.meters} m</span>}>
            <p className="muted">
              Cut {l.cutAt ? sheetDate(l.cutAt) : ''}
              {l.cutBy ? ` by ${l.cutBy}` : ''}
            </p>
            {can('warehouse.stage.production') ? (
              <div className="noterow">
                <input className="input" type="number" min="1" step="1"
                       aria-label={`Pieces made from ${lotName(l)}`}
                       placeholder="Total quantity (pieces)"
                       value={qty[lotName(l)] ?? ''}
                       onChange={(e) => setQty(
                         (x) => ({ ...x, [lotName(l)]: e.target.value }))} />
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={act.isPending || !(Number(qty[lotName(l)]) > 0)}
                        onClick={() => act.mutate({
                          path: 'production/send',
                          body: {
                            operationOrder: l.operationOrder, lot: l.lot,
                            quantity: Number(qty[lotName(l)]),
                          },
                        })}>
                  Record quantity
                </button>
              </div>
            ) : null}
          </Card>
        ))
      ) : null}

      {bench === 'quality' ? (
        !w.quality.length ? (
          <EmptyState icon="check" title="Nothing with quality" />
        ) : w.quality.map((l) => {
          const counted = l.status === 'Counted' || l.status === 'Difference';
          return (
            <Card key={lotName(l)} title={lotName(l)}
                  actions={
                    <span className={`rollpill ${counted ? 'is-s4' : 'is-s3'}`}>
                      {l.productionQty} pcs
                    </span>
                  }>
              <p className="muted">
                Production said {l.productionQty}
                {counted ? ` · quality counted ${l.qualityCount}` : ''}
                {/* The difference is the measurement, not an error — it is
                    what says whether pieces went missing between benches. */}
                {counted && l.difference ? (
                  <strong className={l.difference < 0 ? ' is-bad' : ''}>
                    {' '}({l.difference > 0 ? '+' : ''}{l.difference})
                  </strong>
                ) : null}
              </p>

              {can('warehouse.stage.quality') ? (
                <div className="noterow">
                  {!counted ? (
                    <>
                      <input className="input" type="number" min="0" step="1"
                             aria-label={`Pieces counted on ${lotName(l)}`}
                             placeholder="Quantity you counted"
                             value={qty[lotName(l)] ?? ''}
                             onChange={(e) => setQty(
                               (x) => ({ ...x, [lotName(l)]: e.target.value }))} />
                      <button type="button" className="btn btn--primary btn--sm"
                              disabled={act.isPending
                                || (qty[lotName(l)] ?? '') === ''}
                              onClick={() => act.mutate({
                                path: 'quality/count',
                                body: {
                                  operationOrder: l.operationOrder, lot: l.lot,
                                  counted: Number(qty[lotName(l)]),
                                },
                              })}>
                        Record the count
                      </button>
                    </>
                  ) : (
                    /* The grades go here because quality is who sorted
                       them, and the handover is what reports the batch to
                       the warehouse. Sending without them used to report
                       the whole count as grade A. */
                    <GradeSplit lot={l} pending={act.isPending}
                                onSend={(grades) => act.mutate({
                                  path: 'quality/handover',
                                  body: {
                                    operationOrder: l.operationOrder,
                                    lot: l.lot, ...grades,
                                  },
                                })} />
                  )}
                </div>
              ) : null}
            </Card>
          );
        })
      ) : null}

      {bench === 'finished' ? (
        (() => {
          const rows = w.finished.filter(
            (j) => matches(`${j.operationOrder} ${j.rolls}`));
          if (!rows.length) {
            return <EmptyState icon="list" title="Nothing finished"
                               hint={needle ? 'Nothing matches that.' : ''} />;
          }
          return (
            <Card title="Finish rolls"
                  subtitle={`${rows.length} job order${rows.length === 1 ? '' : 's'}`}>
              <div className="tablewrap tablewrap--scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Job order</th>
                      <th scope="col">Rolls</th>
                      <th scope="col" className="is-end">Metres</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((j) => (
                      <tr key={j.operationOrder}>
                        <td className="mono">{j.operationOrder}</td>
                        <td>{j.rolls}</td>
                        <td className="is-end mono">{j.meters}</td>
                        <td><RollPill status={j.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          );
        })()
      ) : null}
    </>
  );
}

/* =================================================== receiving rolls ==== */

/** Today, as the sheet writes it. */
const today = () =>
  formatDate(new Date().toISOString());

interface Incoming {
  key: string;
  rollName: string; rollCode: string;
  ctn: string; meters: string; poNumber: string; note: string;
}

const blank = (): Incoming => ({
  key: crypto.randomUUID(),
  rollName: '', rollCode: '', ctn: '', meters: '', poNumber: '', note: '',
});

/**
 * Fabric arriving at the warehouse.
 *
 * A delivery is several rolls off one lorry, so they are built into a list
 * and saved together: saving each as it is typed means a half-entered
 * delivery when somebody is called away, and no way to tell which half.
 *
 * The received date is today and not editable, as the Apps Script has it —
 * a roll is entered when it is unloaded, and a date somebody can change is
 * one that drifts to whatever makes a report look right.
 */
function ReceiveRolls() {
  const qc = useQueryClient();
  const [rows, setRows] = useState<Incoming[]>([]);
  const [draft, setDraft] = useState<Incoming>(blank());
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  /*
   * The catalogue, not the register.
   *
   * The picker was offering whatever names the register already held, which
   * answers "what have we received before" when the question is "what
   * fabric exists". A roll arriving for the first time was unnameable, and
   * the code — the only column that joins a roll to its item and its
   * purchase order — was never captured at all.
   */
  const catalogue = useQuery({
    queryKey: ['wh', 'roll-catalogue'],
    queryFn: () => api<WarehouseRollCatalogue[]>('/warehouse/rolls/catalogue'),
    staleTime: 10 * 60_000,
  });

  /* The code goes in `hint`, which SearchSelect also matches on — so
     typing `36AB` finds the roll just as `bamboo` does, without the
     component needing a field of its own for it. */
  const options: SearchSelectOption[] = (catalogue.data ?? []).map((c) => ({
    value: c.code,
    label: c.name,
    hint: c.code,
  }));

  const save = useMutation({
    mutationFn: async () => {
      const saved: string[] = [];
      for (const r of rows) {
        /*
         * One at a time, and stopping at the first refusal.
         *
         * A delivery that half-saved used to leave nothing on screen saying
         * which half; now the rows that went in are dropped from the list
         * and the rest stay, so the person can see exactly where it stopped.
         */
        await api('/warehouse/rolls/receive', {
          method: 'POST',
          body: {
            rollCode: r.rollCode,
            ctn: r.ctn.trim(),
            meters: Number(r.meters),
            poNumber: r.poNumber.trim(),
            note: r.note.trim() || undefined,
          },
        });
        saved.push(r.key);
      }
      return saved;
    },
    onSuccess: (saved) => {
      setDone(`${saved.length} roll${saved.length === 1 ? '' : 's'} received.`);
      setRows([]);
      setError(null);
      void qc.invalidateQueries({ queryKey: ['wh'] });
    },
    onError: (e: any) => setError(e?.message ?? 'The rolls could not be saved.'),
  });

  /* Everything the sheet refuses a row without, checked here so nobody
     finds out at the end of a delivery. */
  const ready = draft.rollCode
    && draft.ctn.trim()
    && draft.poNumber.trim()
    && Number(draft.meters) > 0;

  const set = (k: keyof Incoming) => (v: string) =>
    setDraft((d) => ({ ...d, [k]: v }));

  const nameOf = (code: string) =>
    (catalogue.data ?? []).find((c) => c.code === code)?.name ?? code;

  return (
    <Card title="Receive rolls">
      <div className="stackform">
        <label className="field">
          <span className="field__label">Roll</span>
          <SearchSelect
            id="wh-roll-pick"
            options={options}
            value={draft.rollCode}
            disabled={catalogue.isLoading || !options.length}
            disabledReason={catalogue.isLoading
              ? 'Reading the catalogue…'
              : 'The Rolls Summury tab has no fabrics in it yet.'}
            placeholder="Search by name or code, e.g. Moon Dust or 36AB01"
            onChange={(code) => {
              setDraft((d) => ({ ...d, rollCode: code, rollName: nameOf(code) }));
              setDone(null);
            }}
          />
          <span className="field__hint">
            {/* Saying where the list comes from turns "my roll is missing"
                into something the person can act on themselves. */}
            From the roll catalogue. A fabric that is not on it has to be
            added to the Rolls Summury tab first.
          </span>
        </label>

        <div className="formrow">
          <label className="field">
            <span className="field__label">CTN (supplier serial)</span>
            <input className="input mono" value={draft.ctn} maxLength={40}
                   placeholder="e.g. CTN005"
                   onChange={(e) => set('ctn')(e.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">Length (metres)</span>
            <input className="input" type="number" min="0.01" step="0.01"
                   max="2000"
                   value={draft.meters} placeholder="e.g. 200"
                   onChange={(e) => set('meters')(e.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">
              Received on <span className="field__opt">today</span>
            </span>
            {/* Not editable, as the Apps Script has it: a roll is entered
                when it is unloaded, and a date somebody can change is one
                that drifts to whatever makes a report look right. */}
            <p className="field__fixed mono">{today()}</p>
          </label>
          <label className="field">
            <span className="field__label">P.O number of Q.D</span>
            <input className="input mono" value={draft.poNumber} maxLength={60}
                   placeholder="e.g. PO-1234"
                   onChange={(e) => set('poNumber')(e.target.value)} />
          </label>
        </div>

        <label className="field">
          <span className="field__label">
            Notes <span className="field__opt">optional</span>
          </span>
          <input className="input" value={draft.note} maxLength={200}
                 placeholder="Anything worth remembering about this roll"
                 onChange={(e) => set('note')(e.target.value)} />
        </label>

        <div className="formrow--actions">
          <button type="button" className="btn btn--primary" disabled={!ready}
                  onClick={() => {
                    setRows((r) => [...r, draft]);
                    setDraft(blank());
                    setDone(null);
                  }}>
            Add roll to list
          </button>
        </div>

        {!rows.length ? (
          <p className="muted">No rolls in the list yet.</p>
        ) : (
          <Paged rows={rows} perPage={25} render={(page: Incoming[]) => (
            <div className="tablewrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Roll</th>
                    <th scope="col">Code</th>
                    <th scope="col">CTN</th>
                    <th scope="col" className="is-end">Metres</th>
                    <th scope="col">P.O</th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {page.map((r) => (
                    <tr key={r.key}>
                      <td>{r.rollName}</td>
                      <td className="mono">{r.rollCode}</td>
                      <td className="mono">{r.ctn || '—'}</td>
                      <td className="is-end mono">{r.meters}</td>
                      <td className="mono">{r.poNumber || '—'}</td>
                      <td className="is-end">
                        <button type="button" className="btn btn--primary btn--sm"
                                disabled={save.isPending}
                                onClick={() => setRows(
                                  (x) => x.filter((y) => y.key !== r.key))}>
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )} />
        )}

        {error ? <p className="state state--error">{error}</p> : null}
        {done ? <p className="notice" role="status">{done}</p> : null}

        <div className="formrow--actions">
          <button type="button" className="btn btn--primary"
                  disabled={!rows.length || save.isPending}
                  onClick={() => save.mutate()}>
            {save.isPending ? 'Saving…'
              : `Save ${rows.length || ''} roll${rows.length === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </Card>
  );
}

/* ======================================================= the plan ======= */

/** One line of the plan being edited, before it is saved. */
interface PlanRow {
  rollId: string; rollName: string; ctn: string;
  meters: number; expectedUnits: number;
  plannedDate: string; note: string;
}


/**
 * The running order the workshop cuts in.
 *
 * Not the demand forecast — that is Planning, and a different question.
 * This is which rolls go next and in what order, which Operations sets and
 * the warehouse hands over from.
 *
 * Priority is the number in the order rather than a word, because the
 * question is always "what is next" and never "is this important".
 */
function RollsPlan() {
  const qc = useQueryClient();
  const [filter, setFilter] = useState('');
  const [group, setGroup] = useState('');
  const [error, setError] = useState<string | null>(null);

  /*
   * The plan being edited, held here until it is saved.
   *
   * Every change used to be a write of its own, which is wrong three ways:
   * reordering two rolls was two writes that could half-succeed and leave
   * both at the same number, "Discard changes" had nothing to discard, and
   * the plan log had nothing to record because no call ever saw the whole
   * list. `null` means untouched — the saved plan is showing.
   */
  const [draft, setDraft] = useState<PlanRow[] | null>(null);

  const rolls = useQuery({
    queryKey: qk.whRolls(''),
    queryFn: () => api<WarehouseRoll[]>('/warehouse/rolls'),
  });

  const save = useMutation({
    mutationFn: (items: PlanRow[]) => api<{ changes: number }>(
      '/warehouse/rolls/plan/save', {
        method: 'POST',
        body: {
          items: items.map((i) => ({
            rollId: i.rollId,
            plannedDate: i.plannedDate || undefined,
            note: i.note || undefined,
          })),
          txId: crypto.randomUUID(),
        },
      }),
    onSuccess: (r) => {
      setDraft(null);
      setError(null);
      void qc.invalidateQueries({ queryKey: ['wh'] });
      setSaved(`${r.changes} change${r.changes === 1 ? '' : 's'} saved.`);
    },
    onError: (e: any) => setError(e?.message ?? 'The plan could not be saved.'),
  });

  const [saved, setSaved] = useState<string | null>(null);

  if (rolls.isLoading) return <LoadingState label="Reading the register" />;
  if (rolls.isError) {
    return <ErrorState error={rolls.error} onRetry={() => void rolls.refetch()} />;
  }

  const all = rolls.data ?? [];

  /* What the sheet currently says the plan is. A roll with no priority
     sorts last rather than first: it is in the plan but nobody placed it. */
  const saved0: PlanRow[] = all
    .filter((r) => r.status === 'Planned')
    .sort((a, b) => (Number(a.planPriority) || 9e9) - (Number(b.planPriority) || 9e9))
    .map((r) => ({
      rollId: r.rollId, rollName: r.rollName, ctn: r.ctn,
      meters: r.meters, expectedUnits: r.expectedUnits,
      plannedDate: String(r.plannedDate ?? '').slice(0, 10),
      note: r.planNote ?? '',
    }));

  const planned = draft ?? saved0;
  const dirty = draft !== null;

  /* The sheet's word, not ours. This asked for 'Received', which column H
     has never held, so the table was empty against a register with a
     hundred and fifty rolls sitting in it. */
  const inStock = all.filter((r) => r.status === 'In stock');
  const inPlan = new Set(planned.map((p) => p.rollId));

  /*
   * The groups the warehouse sorts fabric by, taken from the names rather
   * than from a column: the register has no kind of its own, and the three
   * words appear in every roll's name.
   */
  const groupOf = (name: string) => {
    const n = name.toLowerCase();
    if (n.includes('innercap')) return 'Bamboo Innercap';
    if (n.includes('bamboo')) return 'Bamboo Plain';
    if (n.includes('printed')) return 'Printed';
    return 'Other';
  };

  /* A roll moved into the draft leaves the stock list straight away, so the
     two halves of the screen never show the same roll twice. */
  const available = inStock.filter((r) => !inPlan.has(r.rollId));

  const groups = ['Printed', 'Bamboo Innercap', 'Bamboo Plain', 'Other']
    .map((g) => {
      const rows = available.filter((r) => groupOf(r.rollName) === g);
      return {
        g,
        rolls: rows.length,
        metres: Math.round(rows.reduce((n, r) => n + (Number(r.meters) || 0), 0) * 10) / 10,
      };
    })
    .filter((x) => x.rolls);

  const needle = filter.trim().toLowerCase();
  const shown = available.filter((r) =>
    (!group || groupOf(r.rollName) === group)
    && (!needle
      || r.rollName.toLowerCase().includes(needle)
      || r.rollCode.toLowerCase().includes(needle)
      || r.ctn.toLowerCase().includes(needle)));

  const totalMetres = Math.round(
    planned.reduce((n, r) => n + (Number(r.meters) || 0), 0) * 10) / 10;
  const totalUnits = planned.reduce(
    (n, r) => n + (Number(r.expectedUnits) || 0), 0);

  const edit = (next: PlanRow[]) => { setDraft(next); setSaved(null); };

  const move = (i: number, by: number) => {
    const next = [...planned];
    const j = i + by;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    edit(next);
  };

  return (
    <>
      {error ? <p className="state state--error">{error}</p> : null}
      {saved ? <p className="notice" role="status">{saved}</p> : null}

      <Card title="Workshop order"
            subtitle={planned.length
              ? `${planned.length} roll${planned.length === 1 ? '' : 's'} · `
                + `${totalMetres} m · ~${totalUnits} units`
              : undefined}
            actions={
              <>
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={!dirty || save.isPending}
                        onClick={() => { setDraft(null); setError(null); }}>
                  Discard changes
                </button>
                {' '}
                <button type="button" className="btn btn--primary btn--sm"
                        disabled={!dirty || save.isPending}
                        onClick={() => save.mutate(planned)}>
                  {save.isPending ? 'Saving…' : 'Save plan'}
                </button>
              </>
            }>
        {dirty ? (
          <p className="notice notice--warn">
            {/* Unsaved work should say so where the work is, not in a toast
                that has gone by the time somebody looks up. */}
            <Icon name="info" size={16} /> Not saved yet. Nothing changes in
            the sheet until you press Save plan.
          </p>
        ) : null}

        {!planned.length ? (
          <p className="muted">Nothing is planned yet.</p>
        ) : (
          <ul className="attlist">
            {planned.map((r, i) => (
              <li key={r.rollId}>
                <div className="polines__row">
                  <span className="attrow__name">
                    <span className="rollpill is-s1">{i + 1}</span>
                    {' '}<strong>{r.rollName}</strong>
                    <span className="muted">
                      {' '}CTN {r.ctn || '—'} · {r.meters} m
                      {r.expectedUnits ? ` · ~${r.expectedUnits} units` : ''}
                      {' · '}{r.rollId}
                    </span>
                  </span>
                  <input className="input" type="date"
                         aria-label={`Planned date for ${r.rollName}`}
                         value={r.plannedDate}
                         onChange={(e) => edit(planned.map((x, j) =>
                           (j === i ? { ...x, plannedDate: e.target.value } : x)))} />
                  <input className="input" maxLength={120}
                         aria-label={`Note for ${r.rollName}`}
                         placeholder="Note"
                         value={r.note}
                         onChange={(e) => edit(planned.map((x, j) =>
                           (j === i ? { ...x, note: e.target.value } : x)))} />
                  <button type="button" className="iconbtn" aria-label="Move up"
                          disabled={i === 0}
                          onClick={() => move(i, -1)}>↑</button>
                  <button type="button" className="iconbtn" aria-label="Move down"
                          disabled={i === planned.length - 1}
                          onClick={() => move(i, 1)}>↓</button>
                  <button type="button" className="iconbtn" aria-label="Remove"
                          onClick={() => edit(planned.filter((_, j) => j !== i))}>
                    ×
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="In stock, not planned"
            subtitle={`${available.length} roll${available.length === 1 ? '' : 's'}`}
            actions={
              <input className="input input--sm" value={filter}
                     placeholder="Filter by name, code or CTN"
                     onChange={(e) => setFilter(e.target.value)} />
            }>
        <div className="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={!group}
                  className={`tabs__tab${!group ? ' is-active' : ''}`}
                  onClick={() => setGroup('')}>
            All <span className="tabs__n">{available.length}</span>
          </button>
          {groups.map((x) => (
            <button key={x.g} type="button" role="tab"
                    aria-selected={group === x.g}
                    className={`tabs__tab${group === x.g ? ' is-active' : ''}`}
                    onClick={() => setGroup(x.g)}>
              {x.g} <span className="tabs__n">{x.rolls}</span>
              <span className="muted"> · {x.metres} m</span>
            </button>
          ))}
        </div>

        {!shown.length ? (
          <EmptyState icon="list" title="Nothing here"
                      hint={needle ? 'Nothing matches that.' : 'Everything is planned.'} />
        ) : (
          <Paged rows={shown} perPage={25} render={(page: WarehouseRoll[]) => (
            <div className="tablewrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Roll</th>
                    <th scope="col" className="is-end">CTN</th>
                    <th scope="col" className="is-end">Metres</th>
                    <th scope="col">Received</th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {page.map((r) => (
                    <tr key={r.rollId}>
                      <td>{r.rollName}</td>
                      <td className="is-end mono">{r.ctn || '—'}</td>
                      <td className="is-end mono">{r.meters}</td>
                      <td className="muted">{sheetDate(r.received)}</td>
                      <td className="is-end">
                        <button type="button" className="btn btn--primary btn--sm"
                                onClick={() => edit([...planned, {
                                  rollId: r.rollId, rollName: r.rollName,
                                  ctn: r.ctn, meters: r.meters,
                                  expectedUnits: r.expectedUnits,
                                  plannedDate: '', note: '',
                                }])}>
                          + Add to plan
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )} />
        )}
      </Card>
    </>
  );
}

/* ======================================= approval and receiving ======== */

/**
 * The warehouse's two jobs with the workshop: handing fabric over, and
 * taking finished pieces back.
 *
 * One screen because they are the same counter on the same day — the person
 * approving a handover is the person who will later count what comes back
 * against it, and splitting them meant carrying a job order number between
 * two tabs.
 */
/**
 * Counting a patch in.
 *
 * The screen listed what was waiting and offered no way to receive it — the
 * only route that books stock had no control anywhere in the portal. This is
 * that control, and it asks for the one thing the ledger cannot work out:
 * which item these pieces are. A roll is named for its fabric and stock is
 * counted by item, and the two are not the same word, so the Apps Script asks
 * the person and so does this.
 *
 * The workshop's own count sits beside each box as it is typed. Not to copy —
 * to disagree with. Pre-filling the boxes with it would make the difference
 * column read nought on every patch nobody re-counted, which is the opposite
 * of what the paper is for.
 */
function ReceivePatch({ batch, job, onClose, onDone }: {
  batch: WarehouseBatch;
  job: WarehouseJobOrder | undefined;
  onClose: () => void;
  onDone: () => void;
}) {
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [c, setC] = useState('');
  const [global, setGlobal] = useState('');
  const [item, setItem] = useState('');
  const [note, setNote] = useState(`${batch.operationOrder} #${batch.batch} `);
  const [error, setError] = useState<string | null>(null);

  const items = useQuery({
    queryKey: ['wh', 'items'],
    queryFn: () => api<WarehouseItem[]>('/warehouse/items'),
    staleTime: 10 * 60_000,
  });

  const options: SearchSelectOption[] = (items.data ?? []).map((i) => ({
    /* `sku || code` — see WarehouseItems.tsx. */
    value: i.name, label: i.name, hint: i.sku || i.code,
  }));

  const n = (v: string) => Number(v) || 0;
  const total = n(a) + n(b) + n(c);
  const said = batch.workshop.a + batch.workshop.b + batch.workshop.c;

  const receive = useMutation({
    mutationFn: () => api('/warehouse/rolls/receive-batch', {
      method: 'POST',
      body: {
        operationOrder: batch.operationOrder, batch: batch.batch,
        gradeA: n(a), gradeB: n(b), gradeC: n(c), global: n(global),
        item, note: note.trim(),
        /* Derived from the patch, so a retry from any tab is the same key
           and the stock is booked once. */
        opId: `${batch.operationOrder}-${batch.batch}`,
      },
    }),
    onSuccess: () => { onDone(); onClose(); },
    onError: (e: any) => setError(e?.message ?? 'That could not be received.'),
  });

  const ready = item && total > 0 && n(global) <= n(a)
    && note.trim().toLowerCase().startsWith(batch.operationOrder.toLowerCase());

  return (
    <div className="modal" role="dialog" aria-modal="true"
         aria-label={`Receive ${batch.operationOrder} patch ${batch.batch}`}>
      <button type="button" className="modal__scrim" aria-label="Close"
              onClick={onClose} />
      <div className="modal__panel">
        <Card title={`Receive ${batch.operationOrder} · patch ${batch.batch}`}
              subtitle={`The workshop reported ${said} piece${said === 1 ? '' : 's'}.`}>

          <p className="notice">
            {/* Said plainly, because it is the step everybody assumes has
                already happened. */}
            <Icon name="info" size={16} /> What you enter here is booked into
            stock: the total into WH-03, then grade A to WH-02 Local, Global
            to WH-02 Global, B to WH-04/B and C to WH-04/C.
          </p>

          <label className="field">
            <span className="field__label">Which item</span>
            <SearchSelect
              options={options}
              value={item}
              disabled={items.isLoading || !options.length}
              disabledReason={items.isLoading ? 'Reading the items…'
                : 'No items could be read from the sheet.'}
              placeholder="Search the item these pieces are"
              onChange={setItem}
            />
            <span className="field__hint">
              The roll is the fabric; this is what the ledger counts.
            </span>
          </label>

          <div className="formrow">
            {([
              ['Grade A', a, setA, batch.workshop.a],
              ['Grade B', b, setB, batch.workshop.b],
              ['Grade C', c, setC, batch.workshop.c],
              ['of which Global', global, setGlobal, batch.workshop.global],
            ] as const).map(([label, value, set, wsaid]) => (
              <label className="field" key={label}>
                <span className="field__label">
                  {label} <span className="field__opt">workshop said {wsaid}</span>
                </span>
                <input className="input mono" type="number" min="0" step="1"
                       value={value}
                       onChange={(e) => set(e.target.value)} />
              </label>
            ))}
          </div>

          <label className="field">
            <span className="field__label">Note</span>
            <input className="input" value={note} maxLength={120}
                   onChange={(e) => setNote(e.target.value)} />
            <span className="field__hint">
              {/* The rule, where it can be obeyed rather than discovered in
                  a refusal after the count is typed. */}
              Must start with {batch.operationOrder} — it travels onto the
              stock movement, which is how this paper is found again.
            </span>
          </label>

          <p className={total && total !== said ? 'notice notice--warn' : 'muted'}>
            Counting {total} against the workshop&rsquo;s {said}
            {total && total !== said
              ? ` — a difference of ${total - said}. Both are kept.`
              : '.'}
            {job ? ` This job order should produce ${job.expectedUnits}.` : ''}
          </p>

          {n(global) > n(a) ? (
            <p className="state state--error">
              Global cannot be more than grade A.
            </p>
          ) : null}
          {error ? <p className="state state--error">{error}</p> : null}

          <div className="confirm__actions">
            <button type="button" className="btn btn--primary" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn btn--primary"
                    disabled={!ready || receive.isPending}
                    onClick={() => { setError(null); receive.mutate(); }}>
              {receive.isPending ? 'Booking the stock…' : 'Receive and book'}
            </button>
          </div>
        </Card>
      </div>
    </div>
  );
}

function RollsWarehouse() {
  const qc = useQueryClient();
  const { can } = useAuth();
  const [ticked, setTicked] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [filter, setFilter] = useState('');
  const [alsoUnplanned, setAlsoUnplanned] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  /* Which receiving note is open, if any. */
  const [paper, setPaper] = useState<
    { job: WarehouseJobOrder; batch: number } | null>(null);
  /* Which patch is being counted in, if any. */
  const [counting, setCounting] = useState<WarehouseBatch | null>(null);

  const rolls = useQuery({
    queryKey: qk.whRolls(''),
    queryFn: () => api<WarehouseRoll[]>('/warehouse/rolls'),
  });
  const jobs = useQuery({
    queryKey: qk.whRolls('jobs'),
    queryFn: () => api<WarehouseJobOrder[]>('/warehouse/rolls/jobs'),
  });

  /*
   * Every batch in the sheet, not the job orders.
   *
   * Reported and Received are states of a batch — `rlReport_` writes the
   * first, `rlDeliver_` the second — while the job order stays `At
   * workshop` the whole time production runs. Reading these two lists off
   * the job orders asked for statuses that never appear there, so Record
   * receiving was always empty and Recorded showed finished job orders
   * instead of the receipts the paper belongs to.
   */
  const batches = useQuery({
    queryKey: ['wh', 'batches', 'all'],
    queryFn: () => api<WarehouseBatch[]>('/warehouse/rolls/batches'),
  });

  const hand = useMutation({
    mutationFn: () => api<{ rolls: number }>('/warehouse/rolls/issue', {
      method: 'POST',
      body: { rollIds: ticked, note: note.trim() || undefined },
    }),
    onSuccess: (r) => {
      setDone(`${r.rolls} roll${r.rolls === 1 ? '' : 's'} handed over.`);
      setTicked([]); setNote(''); setError(null);
      void qc.invalidateQueries({ queryKey: ['wh'] });
    },
    onError: (e: any) => setError(e?.message ?? 'The handover failed.'),
  });

  if (rolls.isLoading || jobs.isLoading) {
    return <LoadingState label="Reading the register" />;
  }
  if (rolls.isError) {
    return <ErrorState error={rolls.error} onRetry={() => void rolls.refetch()} />;
  }

  const all = rolls.data ?? [];
  const jobList = jobs.data ?? [];
  const jobOf = (oo: string) =>
    jobList.find((j) => j.operationOrder === oo);

  /*
   * Planned rolls first, because the plan is the agreement about what goes
   * next. Unplanned stock is behind a tick, for the day the workshop runs
   * out and somebody has to decide on the spot.
   */
  const offered = all.filter((r) =>
    r.status === 'Planned' || (alsoUnplanned && r.status === 'In stock'));

  const needle = filter.trim().toLowerCase();
  const shown = offered
    .filter((r) => !needle
      || r.rollName.toLowerCase().includes(needle)
      || r.rollCode.toLowerCase().includes(needle)
      || r.ctn.toLowerCase().includes(needle))
    .sort((a, b) =>
      (Number(a.planPriority) || 9e9) - (Number(b.planPriority) || 9e9));

  const allBatches = batches.data ?? [];
  /* What the workshop says it made, waiting to be counted. */
  const waiting = allBatches.filter((x) => x.status === 'Reported');
  /* What has actually been received — the receipts the paper belongs to. */
  const recorded = allBatches.filter((x) => x.status === 'Received');

  const toggle = (id: string) =>
    setTicked((t) => (t.includes(id) ? t.filter((x) => x !== id) : [...t, id]));

  /* The paper needs the job order behind the batch, so a receipt whose job
     order has gone from the sheet opens with what the batch itself holds
     rather than failing. */
  const openPaper = (x: WarehouseBatch) => setPaper({
    job: jobOf(x.operationOrder) ?? ({
      operationOrder: x.operationOrder, rolls: 0, expectedUnits: 0,
    } as WarehouseJobOrder),
    batch: x.batch,
  });

  return (
    <>
      <Card title="Hand rolls over to the workshop">
        <div className="formrow">
          <label className="field">
            <span className="field__label">
              Issue date <span className="field__opt">today</span>
            </span>
            {/* Today and not editable, as the Apps Script has it: the paper
                is signed as the rolls leave the building. */}
            <p className="field__fixed mono">{today()}</p>
          </label>
          <label className="field">
            <span className="field__label">
              Note <span className="field__opt">optional</span>
            </span>
            <input className="input" value={note} maxLength={200}
                   onChange={(e) => setNote(e.target.value)} />
          </label>
        </div>

        <div className="formrow">
          <label className="field">
            <span className="field__label">
              Planned rolls <span className="field__opt">{shown.length}</span>
            </span>
            <input className="input" value={filter}
                   placeholder="Filter by name, code or CTN"
                   onChange={(e) => setFilter(e.target.value)} />
          </label>
          <label className="field field--check">
            <input type="checkbox" checked={alsoUnplanned}
                   onChange={(e) => setAlsoUnplanned(e.target.checked)} />
            <span>also show rolls that are not planned</span>
          </label>
        </div>

        {!shown.length ? (
          <p className="muted">
            {offered.length ? 'Nothing matches that.'
              : 'Nothing is planned for the workshop yet.'}
          </p>
        ) : (
          <Paged rows={shown} perPage={25} render={(page: WarehouseRoll[]) => (
            <ul className="attlist">
              {page.map((r) => (
                <li key={r.rollId}>
                  <label className="attrow">
                    <input type="checkbox" checked={ticked.includes(r.rollId)}
                           onChange={() => toggle(r.rollId)} />
                    <span className="attrow__name">
                      {r.planPriority ? (
                        <span className="rollpill is-s1">{r.planPriority}</span>
                      ) : null}
                      {' '}<strong>{r.rollName}</strong>
                      <span className="muted">
                        {' '}CTN {r.ctn || '—'} · {r.meters} m · {r.rollId}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )} />
        )}

        <p className={ticked.length ? 'notice' : 'muted'}>
          {ticked.length
            ? `${ticked.length} roll${ticked.length === 1 ? '' : 's'} ticked`
            : 'Nothing ticked yet'}
        </p>

        {error ? <p className="state state--error">{error}</p> : null}
        {done ? <p className="notice" role="status">{done}</p> : null}

        {can('warehouse.rolls.receive') ? (
          <div className="formrow--actions">
            <button type="button" className="btn btn--primary"
                    disabled={!ticked.length || hand.isPending}
                    onClick={() => hand.mutate()}>
              {hand.isPending ? 'Handing over…'
                : 'Approve & open the handover paper'}
            </button>
          </div>
        ) : null}
      </Card>

      {/*
        * What the workshop says it made, waiting to be counted.
        *
        * The warehouse counts before anything is booked: the quantity on
        * the left is a claim and the one it writes is the stock. Showing
        * them side by side is the whole of the check.
        */}
      <Card title="Record receiving"
            subtitle={batches.isLoading ? 'Reading the batches…'
              : waiting.length ? `${waiting.length} waiting`
              : 'Nothing is waiting'}>
        {batches.isError ? (
          <ErrorState error={batches.error}
                      onRetry={() => void batches.refetch()} />
        ) : !waiting.length ? (
          <p className="muted">
            Quantities recorded by the workshop appear here.
          </p>
        ) : (
          <Paged rows={waiting} perPage={25} render={(page: WarehouseBatch[]) => (
            <div className="tablewrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Job order</th>
                    <th scope="col" className="is-end">Patch</th>
                    <th scope="col" className="is-end">Rolls</th>
                    <th scope="col" className="is-end">Units expected</th>
                    <th scope="col" className="is-end">From the workshop</th>
                    <th scope="col">Reported</th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {page.map((x) => {
                    const j = jobOf(x.operationOrder);
                    const said = x.workshop.a + x.workshop.b + x.workshop.c;
                    return (
                      <tr key={`${x.operationOrder}-${x.batch}`}>
                        <td className="mono">{x.operationOrder}</td>
                        <td className="is-end mono">{x.batch}</td>
                        <td className="is-end mono">{j?.rolls ?? '—'}</td>
                        <td className="is-end mono">{j?.expectedUnits ?? '—'}</td>
                        <td className="is-end mono">{said || '—'}</td>
                        <td className="muted">{sheetDate(x.reportedAt)}</td>
                        <td className="is-end">
                          {can('warehouse.rolls.receive') ? (
                            <button type="button"
                                    className="btn btn--primary btn--sm"
                                    onClick={() => setCounting(x)}>
                              Count it in
                            </button>
                          ) : null}
                          {' '}
                          <button type="button" className="btn btn--primary btn--sm"
                                  onClick={() => openPaper(x)}>
                            Open / Print
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )} />
        )}
      </Card>

      {/* The receipts themselves, newest first — one row per patch the
          warehouse has counted, which is what the paper is printed from. */}
      <Card title="Recorded"
            subtitle={recorded.length
              ? `${recorded.length} receipt${recorded.length === 1 ? '' : 's'}`
              : undefined}>
        {!recorded.length ? (
          <EmptyState icon="list" title="Nothing received yet"
                      hint="Patches counted by the warehouse appear here." />
        ) : (
          <Paged rows={recorded} perPage={25} render={(page: WarehouseBatch[]) => (
            <div className="tablewrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Job order</th>
                    <th scope="col" className="is-end">Patch</th>
                    <th scope="col" className="is-end">Workshop said</th>
                    <th scope="col" className="is-end">Received</th>
                    <th scope="col" className="is-end">Difference</th>
                    <th scope="col">Date</th>
                    <th scope="col">By</th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {page.map((x) => {
                    const said = x.workshop.a + x.workshop.b + x.workshop.c;
                    const mine = x.received.a + x.received.b + x.received.c;
                    return (
                      <tr key={`${x.operationOrder}-${x.batch}`}>
                        <td className="mono">{x.operationOrder}</td>
                        <td className="is-end mono">{x.batch}</td>
                        <td className="is-end mono">{said || '—'}</td>
                        <td className="is-end mono">{mine || '—'}</td>
                        {/* The whole reason both counts are kept. */}
                        <td className={`is-end mono${mine - said ? ' is-bad' : ''}`}>
                          {mine - said || '—'}
                        </td>
                        <td className="muted">{sheetDate(x.received.on)}</td>
                        <td className="muted">{x.received.by || '—'}</td>
                        <td className="is-end">
                          {/* The paper the workshop and the warehouse both
                              sign. Opened from the row it belongs to, with
                              that row's own patch number — it was hard-wired
                              to patch 1, so every reprint showed the first. */}
                          <button type="button" className="btn btn--primary btn--sm"
                                  onClick={() => openPaper(x)}>
                            Open / Print
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )} />
        )}
      </Card>

      {paper ? (
        <ReceivingNote job={paper.job} batch={paper.batch}
                       onClose={() => setPaper(null)} />
      ) : null}

      {counting ? (
        <ReceivePatch batch={counting}
                      job={jobOf(counting.operationOrder)}
                      onClose={() => setCounting(null)}
                      onDone={() => void qc.invalidateQueries({ queryKey: ['wh'] })} />
      ) : null}
    </>
  );
}

/* ======================================================= the report ===== */

interface Performance {
  from: string; to: string;
  jobOrders: { total: number; completed: number; live: number };
  rollsReceived: { count: number; metres: number };
  pieces: { expected: number; good: number; seconds: number; received: number; waste: number };
  goodPct: number; wastePct: number;
  variance: number; variancePct: number;
  yieldPerMetre: number; standardYield: number;
  cycleDays: number; overdue: number; stockAge: number;
  fabricInStock: { metres: number; rolls: number };
}

const PERIODS = [
  ['month', 'This month'],
  ['30', 'Last 30 days'],
  ['90', 'Last 90 days'],
  ['365', 'Last 12 months'],
  ['all', 'All time'],
] as const;

/**
 * How the rolls cycle has been performing.
 *
 * Headline first, then the numbers behind it — because the question this
 * screen answers is "is anything wrong", and a grid of twenty figures
 * answers it only to somebody who already knows which ones matter.
 *
 * Everything is counted from the job orders, so a figure here can always be
 * found in the Reconciliation table.
 */
function RollsReport() {
  const [period, setPeriod] = useState<typeof PERIODS[number][0]>('90');

  const range = (() => {
    const to = new Date().toISOString().slice(0, 10);
    if (period === 'all') return { from: '2000-01-01', to };
    if (period === 'month') {
      const d = new Date();
      return { from: new Date(d.getFullYear(), d.getMonth(), 1)
        .toISOString().slice(0, 10), to };
    }
    const days = Number(period);
    return {
      from: new Date(Date.now() - (days - 1) * 86_400_000)
        .toISOString().slice(0, 10),
      to,
    };
  })();

  const report = useQuery({
    queryKey: ['wh', 'rolls-performance', range.from, range.to],
    queryFn: () => api<Performance>(
      `/warehouse/rolls/performance?from=${range.from}&to=${range.to}`),
  });

  if (report.isLoading) return <LoadingState label="Reading the job orders" />;
  if (report.isError) {
    return <ErrorState error={report.error} onRetry={() => void report.refetch()} />;
  }

  const r = report.data!;

  /* What needs attention, in the order somebody would act on it. */
  const alerts: string[] = [];
  if (r.overdue) alerts.push(`${r.overdue} job orders overdue`);
  if (r.stockAge) alerts.push(`${r.stockAge} rolls waiting over 30 days`);
  if (r.yieldPerMetre && r.yieldPerMetre < r.standardYield) {
    alerts.push('yield below standard');
  }

  const tile = (
    label: string, value: string, sub: string, tone?: 'good' | 'bad' | 'warn',
  ) => (
    <div className="tile" key={label}>
      <div className="kpi">
        <div className="kpi__top"><p className="kpi__label">{label}</p></div>
        <p className={`kpi__value${tone ? ` is-${tone}` : ''}`}>{value}</p>
        <p className="kpi__sub">{sub}</p>
      </div>
    </div>
  );

  return (
    <>
      <div className="tabs no-print" role="tablist">
        {PERIODS.map(([k, label]) => (
          <button key={k} type="button" role="tab"
                  aria-selected={period === k}
                  className={`tabs__tab${period === k ? ' is-active' : ''}`}
                  onClick={() => setPeriod(k)}>
            {label}
          </button>
        ))}
      </div>

      <Card title="Rolls performance"
            subtitle={`${r.from} to ${r.to}`}
            actions={
              <>
                <ExportCsv name="rolls-performance"
                           label="Export Excel (CSV)"
                           rows={[r]} columns={[
                             { header: 'From', value: (x) => x.from },
                             { header: 'To', value: (x) => x.to },
                             { header: 'Job orders', value: (x) => x.jobOrders.total },
                             { header: 'Completed', value: (x) => x.jobOrders.completed },
                             { header: 'Rolls received', value: (x) => x.rollsReceived.count },
                             { header: 'Metres received', value: (x) => x.rollsReceived.metres },
                             { header: 'Expected pieces', value: (x) => x.pieces.expected },
                             { header: 'Good pieces', value: (x) => x.pieces.good },
                             { header: 'Seconds', value: (x) => x.pieces.seconds },
                             { header: 'Waste', value: (x) => x.pieces.waste },
                             { header: 'Good %', value: (x) => x.goodPct },
                             { header: 'Variance', value: (x) => x.variance },
                             { header: 'Cycle days', value: (x) => x.cycleDays },
                             { header: 'Overdue', value: (x) => x.overdue },
                           ]} />
                <button type="button" className="btn btn--primary btn--sm no-print"
                        onClick={() => window.print()}>
                  Print / PDF
                </button>
              </>
            }>
        <p>
          <strong>
            {alerts.length
              ? `${alerts.length} area${alerts.length === 1 ? '' : 's'} need attention`
              : 'Nothing needs attention'}
          </strong>
        </p>
        <p className="muted">
          {r.jobOrders.completed} job order
          {r.jobOrders.completed === 1 ? '' : 's'} completed:
          {' '}{r.pieces.received.toLocaleString()} pieces,
          {' '}{r.goodPct}% good,
          {' '}{r.cycleDays} days on average from the warehouse to a finished
          job order.
        </p>
        {alerts.length ? (
          <ul className="attlist">
            {alerts.map((a) => (
              <li key={a}><span className="attrow">
                <span className="idtag idtag--danger">Action needed</span>
                <span className="attrow__name"> {a}</span>
              </span></li>
            ))}
          </ul>
        ) : null}
      </Card>

      <section className="totalsgrid" aria-label="Rolls performance">
        {tile('Accuracy',
              `${r.variancePct > 0 ? '+' : ''}${r.variancePct}%`,
              'pieces against expected',
              r.variancePct < 0 ? 'bad' : 'good')}
        {tile('Waste', `${r.wastePct}%`, 'of pieces are grade C',
              r.wastePct > 5 ? 'warn' : 'good')}
        {tile('Delivery', `${r.overdue} overdue`,
              `${r.jobOrders.live} in production`,
              r.overdue ? 'bad' : 'good')}
        {/* Pieces a metre actually produced against the constant: below
            standard is fabric lost in the cutting, not in the sewing. */}
        {tile('Yield', `${r.yieldPerMetre} / m`,
              `standard ${r.standardYield} pieces / m`,
              r.yieldPerMetre < r.standardYield ? 'warn' : 'good')}
        {tile('Stock age', `${r.stockAge} old rolls`, 'waiting over 30 days',
              r.stockAge ? 'warn' : 'good')}

        {tile('Rolls received', r.rollsReceived.count.toLocaleString(),
              `${r.rollsReceived.metres.toLocaleString()} m into the warehouse`)}
        {tile('Job orders', r.jobOrders.total.toLocaleString(),
              `${r.jobOrders.completed} completed · ${r.jobOrders.live} in production`)}
        {tile('Roll cycle time', `${r.cycleDays} d`,
              'warehouse entry → completed')}
        {tile('Pieces received', r.pieces.received.toLocaleString(),
              `${r.pieces.expected.toLocaleString()} expected`)}
        {tile('Variance',
              `${r.variance > 0 ? '+' : ''}${r.variance.toLocaleString()}`,
              `pieces ${r.variance < 0 ? 'short' : 'over'} · ${Math.abs(r.variancePct)}%`,
              r.variance < 0 ? 'bad' : 'good')}

        {tile('Fabric in stock', `${r.fabricInStock.metres.toLocaleString()} m`,
              `${r.fabricInStock.rolls} rolls`)}
        {tile('Good pieces', r.pieces.good.toLocaleString(),
              `${r.goodPct}% of what came back`)}
        {tile('Seconds', r.pieces.seconds.toLocaleString(), 'grade B')}
        {tile('Waste', r.pieces.waste.toLocaleString(), 'pieces lost')}
      </section>
    </>
  );
}