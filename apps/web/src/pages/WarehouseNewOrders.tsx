/**
 * New orders — a patch of Shopify orders.
 *
 * The keeper works from a printed sheet: type a reference, the items arrive
 * from Shopify, add the next order, and save the patch when the sheet is
 * done. Nothing is written until the last step, because the orders are one
 * piece of paper and a half-posted patch cannot be told apart from a whole
 * one.
 *
 * The patch number and the warehouse are decided by the server and shown
 * rather than asked for.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Card } from '../components/Card';
import { Icon } from '../components/Icon';
import { ConfirmDialog } from '../components/Confirmdialog';
import { ErrorState, LoadingState } from '../components/States';

interface Line {
  item: string; quantity: number; onHand: number; known: boolean;
  /**
   * The set this line came out of.
   *
   * Shopify sells `Cool Mint Bamboo Set`; the warehouse holds the scarf and
   * the inner cap separately and has never had a shelf for the set. The
   * server replaces a set line with its two components, so an invoice with
   * two lines arrives here with four — and this is what says why.
   */
  fromSet?: string;
  /** Why this line cannot be posted: a set with no components. */
  problem?: string;
}
interface UnresolvedSet { set: string; sku: string; missing: string[] }
interface PatchOrder {
  reference: string;
  scope: 'local' | 'global';
  lines: Line[];
  unresolvedSets?: UnresolvedSet[];
}

export function WarehouseNewOrders() {
  const qc = useQueryClient();
  const [orders, setOrders] = useState<PatchOrder[]>([]);
  const [reference, setReference] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const patch = useQuery({
    queryKey: ['wh', 'next-patch'],
    queryFn: () => api<string>('/warehouse/orders/next-patch'),
  });

  const lookup = useMutation({
    mutationFn: (ref: string) =>
      api<PatchOrder>(`/warehouse/orders/lookup?reference=${encodeURIComponent(ref)}`),
    onSuccess: (order) => {
      setOrders((o) => [...o, order]);
      setReference('');
    },
  });

  const save = useMutation({
    mutationFn: () => api<{ patch: string; orders: number; rows: number; pieces: number }>(
      '/warehouse/orders/patch', { method: 'POST', body: { orders } }),
    onSuccess: (res) => {
      setDone(`Patch ${res.patch} saved — ${res.orders} order`
        + `${res.orders === 1 ? '' : 's'}, ${res.pieces} pieces.`);
      setOrders([]);
      void qc.invalidateQueries({ queryKey: ['wh'] });
    },
  });

  const alreadyAdded = (ref: string) =>
    orders.some((o) => o.reference.replace(/^#/, '').toLowerCase()
      === ref.trim().replace(/^#/, '').toLowerCase());

  const pieces = orders.reduce(
    (n, o) => n + o.lines.reduce((m, l) => m + l.quantity, 0), 0);
  const unknown = orders.flatMap((o) => o.lines.filter((l) => !l.known));
  /* Sets whose scarf or inner cap is not in the catalogue. The line is real
     and still unpostable, so it is counted apart from the unknown ones. */
  const blocked = orders.flatMap((o) =>
    o.lines.filter((l) => !!l.problem).map((l) => ({ order: o.reference, line: l })));

  /*
   * What WH-02 would hold once the whole patch is taken.
   *
   * Several orders on one patch can want the same item, and each on its own
   * can fit while together they do not — so the running figure is what the
   * keeper needs to see, not the starting one.
   */
  const shortfall = (() => {
    const left = new Map<string, number>();
    for (const o of orders) {
      for (const l of o.lines) {
        const key = l.item.toLowerCase();
        if (!left.has(key)) left.set(key, l.onHand);
        left.set(key, left.get(key)! - l.quantity);
      }
    }
    return [...left.entries()].filter(([, n]) => n < 0);
  })();

  if (patch.isLoading) return <LoadingState label="Reading the last patch" />;
  if (patch.isError) {
    return <ErrorState error={patch.error} onRetry={() => void patch.refetch()} />;
  }

  return (
    <div className="page">
      <header className="pagehead">
        <div>
          <h1 className="pagehead__title">New orders</h1>
          <p className="pagehead__sub">
            Book a sheet of Shopify orders against one patch. Nothing is
            written until you save.
          </p>
        </div>
      </header>

      {done ? (
        <p className="notice" role="status">
          <Icon name="check" size={16} /> {done}
        </p>
      ) : null}

      <div className="grid">
        <div className="grid__cell" style={{ '--span': 4 } as any}>
          <div className="tile"><div className="kpi">
            <div className="kpi__top"><p className="kpi__label">Patch</p></div>
            <p className="kpi__value mono">{patch.data}</p>
            <p className="kpi__sub">the next one · fixed</p>
          </div></div>
        </div>
        <div className="grid__cell" style={{ '--span': 4 } as any}>
          <div className="tile"><div className="kpi">
            <div className="kpi__top"><p className="kpi__label">Out of</p></div>
            <p className="kpi__value mono">WH-02</p>
            <p className="kpi__sub">everything sells from here</p>
          </div></div>
        </div>
        <div className="grid__cell" style={{ '--span': 4 } as any}>
          <div className="tile"><div className="kpi">
            <div className="kpi__top"><p className="kpi__label">On this patch</p></div>
            <p className="kpi__value">{orders.length}</p>
            <p className="kpi__sub">
              {pieces} piece{pieces === 1 ? '' : 's'}
            </p>
          </div></div>
        </div>
      </div>

      <Card title="Add an order">
        <div className="formrow">
          <label className="field">
            <span className="field__label">Order number</span>
            <input className="input mono" value={reference} maxLength={60}
                   placeholder="#1234"
                   autoFocus
                   onChange={(e) => setReference(e.target.value)}
                   onKeyDown={(e) => {
                     if (e.key === 'Enter' && reference.trim()
                         && !alreadyAdded(reference)) {
                       lookup.mutate(reference.trim());
                     }
                   }} />
          </label>
          <div className="modal__foot" style={{ alignSelf: 'end' }}>
            <button type="button" className="notebtn"
                    disabled={!reference.trim() || lookup.isPending
                      || alreadyAdded(reference)}
                    onClick={() => lookup.mutate(reference.trim())}>
              {/* One act: the order is fetched and put on the patch, and
                  the box clears for the next one. Two buttons — fetch, then
                  confirm — would leave an order sitting in between,
                  belonging to nothing, with nothing saying so. */}
              {lookup.isPending ? 'Looking it up…' : 'Add to patch'}
            </button>
          </div>
        </div>

        {alreadyAdded(reference) && reference.trim() ? (
          <p className="notice notice--warn">That order is already on this patch.</p>
        ) : null}

        {lookup.isError ? (
          <p className="notice notice--warn">{(lookup.error as Error)?.message}</p>
        ) : null}
      </Card>

      {unknown.length ? (
        <p className="notice notice--warn" role="alert">
          {/* Shown rather than hidden: an order that looks complete and is
              not is the worse failure. */}
          <Icon name="info" size={16} /> {unknown.length} line
          {unknown.length === 1 ? '' : 's'} are not items in the sheet —{' '}
          {unknown.map((l) => l.item).slice(0, 3).join(', ')}
          {unknown.length > 3 ? ', …' : ''}. Create them first, or take them
          off the patch.
        </p>
      ) : null}

      {blocked.length ? (
        <p className="notice notice--warn" role="alert">
          <Icon name="info" size={16} /> {blocked.length === 1
            ? 'A set on this patch cannot be split:'
            : `${blocked.length} sets on this patch cannot be split:`}{' '}
          {blocked.map((b) => b.line.problem).slice(0, 2).join(' ')}
          {blocked.length > 2 ? ' …' : ''}
        </p>
      ) : null}

      {shortfall.length ? (
        <p className="notice notice--warn" role="alert">
          <Icon name="info" size={16} /> WH-02 does not hold enough for the
          whole patch: {shortfall.map(([item, n]) => `${item} (${-n} short)`)
            .slice(0, 3).join(', ')}.
        </p>
      ) : null}

      {orders.map((o, i) => (
        <Card key={o.reference}
              title={o.reference}
              subtitle={`${o.lines.reduce((n, l) => n + l.quantity, 0)} pieces`}
              actions={
                <>
                  {/*
                    * Local or global, taken from the order's currency and
                    * changeable here.
                    *
                    * It decides which of the sheet's two order columns the
                    * row carries — the ledger keeps national and global
                    * order numbers apart — so getting it wrong files the
                    * order under a number nobody will find it by. The
                    * currency is right almost always; this is for the time
                    * it is not.
                    */}
                  <select className="input input--sm" value={o.scope}
                          aria-label={`Market for ${o.reference}`}
                          onChange={(e) => setOrders((os) => os.map((x, j) => (
                            j === i
                              ? { ...x, scope: e.target.value as 'local' | 'global' }
                              : x)))}>
                    <option value="local">Local</option>
                    <option value="global">Global</option>
                  </select>
                  <button type="button" className="btn btn--ghost"
                          onClick={() => setOrders((os) => os.filter((_, j) => j !== i))}>
                    Remove
                  </button>
                </>
              }>
          <div className="tablewrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col" className="is-end">Quantity</th>
                  <th scope="col" className="is-end">In WH-02</th>
                </tr>
              </thead>
              <tbody>
                {o.lines.map((l, j) => (
                  <tr key={j}>
                    <td>
                      {l.item}
                      {!l.known ? (
                        <small className="muted"> · not in the catalogue</small>
                      ) : null}
                      {l.fromSet ? (
                        <small className="muted"> · from {l.fromSet}</small>
                      ) : null}
                      {l.problem ? (
                        <small className="muted"> · this set has no components</small>
                      ) : null}
                    </td>
                    <td className="is-end mono">{l.quantity}</td>
                    <td className={`is-end mono${l.known && l.onHand < l.quantity
                      ? ' whline__have is-bad' : ''}`}>
                      {l.known ? l.onHand : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ))}

      {orders.length ? (
        <div className="modal__foot">
          <button type="button" className="notebtn"
                  disabled={save.isPending || !!unknown.length
                    || !!blocked.length || !!shortfall.length}
                  onClick={() => setConfirming(true)}>
            {/* Named for what it does rather than for the mechanism: this
                closes the patch, writes every order in it to the ledger and
                takes the stock. "Save" reads like something you could do
                twice. */}
            {save.isPending
              ? 'Completing…'
              : `Complete patch ${patch.data} · ${orders.length} order`
                + `${orders.length === 1 ? '' : 's'}`}
          </button>
        </div>
      ) : null}

      {save.isError ? (
        <p className="notice notice--warn" role="alert">
          {(save.error as Error)?.message}
        </p>
      ) : null}

      {confirming ? (
        <ConfirmDialog
          title={`Save patch ${patch.data}?`}
          body={`${orders.length} order${orders.length === 1 ? '' : 's'}, `
            + `${pieces} pieces out of WH-02. All of them go into the ledger `
            + 'together — this is the point at which stock moves.'}
          confirmLabel="Save the patch"
          busy={save.isPending}
          onConfirm={() => { setConfirming(false); setDone(null); save.mutate(); }}
          onCancel={() => setConfirming(false)} />
      ) : null}
    </div>
  );
}