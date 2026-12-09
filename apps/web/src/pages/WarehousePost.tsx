/**
 * Posting a stock movement.
 *
 * One form for all nine kinds rather than nine screens. The kind decides what
 * it asks for — a transfer needs somewhere to go, a receiving needs a patch
 * number, `Shortage & Over` needs a direction — and the sidebar entries are
 * the same form arriving with the kind already chosen, which is what the Apps
 * Script's separate Receiving/Transfer/Returns tabs actually are.
 *
 * Everything here is also checked on the server. What this does is stop
 * somebody filling a form for a minute before being told the warehouse has
 * none of it.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  WarehouseBalance, WarehouseItem, WarehousePlace, WarehouseTxType,
} from '../contract';
import { api, ApiError } from '../lib/api';
import { qk } from '../lib/keys';
import { Icon } from '../components/Icon';
import { SearchSelect } from '../components/Searchselect';
import { ErrorState, LoadingState } from '../components/States';
import { ConfirmDialog } from '../components/Confirmdialog';

interface Line { id: string; item: string; quantity: string; }
/** One row of what `post-status` answers: `POSTED`, or `UNKNOWN`. */
interface PostedRow { id: string; status: string; }

const RETURN_WAREHOUSES = new Set(['WH-02', 'WH-05']);
/**
 * How long to keep asking whether a lost posting went in.
 *
 * Only the recovery path has a clock now. A posting that returns normally is
 * finished when the reply arrives: the movement is in the ledger, committed,
 * and there is no second stage that could still fail. The screen used to wait
 * two minutes for a queue to write it to Google and called that wait the
 * posting's status, which is how a committed return came to be displayed as
 * a failure on 9 December 2026.
 */
const RECOVERY_TIMEOUT_MS = 2 * 60_000;

/** How long the note may be, matching `OPERATION_NOTE_MAX` on the server. */
const OPERATION_NOTE_MAX = 500;

/**
 * The kinds that offer a note, and what the note is for in each.
 *
 * One optional note per operation, never one per item — the server stores it
 * on `wh_operations` and every movement reads it back through
 * `operation_id`. An empty one is left out of the body entirely, so a
 * posting with nothing to say sends exactly what it always sent.
 */
const NOTE_KINDS = new Set(['RECEIVING', 'RETURN', 'TRANSFER']);

const NOTE_PLACEHOLDER: Record<string, string> = {
  RECEIVING: 'Why this came in, if it needs saying',
  RETURN: 'Why it came back, if it needs saying',
  TRANSFER: 'Why it is being moved, if it needs saying',
};

const NOTE_HINT: Record<string, string> = {
  RECEIVING: 'Saved once with this receiving and shown on every item it brings in.',
  RETURN: 'Saved once with this return and shown on every item it brings back.',
  TRANSFER: 'Saved once with this transfer and shown on both sides of every item it moves.',
};

const blankLine = (): Line => ({
  id: Math.random().toString(36).slice(2), item: '', quantity: '',
});

export function WarehousePost({ fixedType }: { fixedType?: string }) {
  const qc = useQueryClient();

  const [type, setType] = useState(fixedType ?? '');
  const [warehouse, setWarehouse] = useState('');
  const [location, setLocation] = useState('');
  const [toWarehouse, setToWarehouse] = useState('');
  const [toLocation, setToLocation] = useState('');
  const [nationalOrder, setNationalOrder] = useState('');
  const [globalOrder, setGlobalOrder] = useState('');
  const [patch, setPatch] = useState('');
  const [direction, setDirection] = useState<'in' | 'out' | ''>('');
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  /* One note for the whole posting, however many items it moves. */
  const [operationNote, setOperationNote] = useState('');
  const [done, setDone] = useState<string | null>(null);

  /*
   * The operation just posted, so its paper can be printed.
   *
   * The key, not the number: a transfer's number is issued inside the
   * posting transaction and the reply does not carry it back, while the key
   * is what this screen sent and is on the saved operation either way. The
   * paper looks the operation up by whichever it is given.
   */
  const [paperRef, setPaperRef] = useState<string | null>(null);
  const [recoveringPost, setRecoveringPost] = useState(false);
  const [recoveryTimedOut, setRecoveryTimedOut] = useState(false);
  const [recoveryStartedAt, setRecoveryStartedAt] = useState<number | null>(null);
  const [notPosted, setNotPosted] = useState(false);
  /*
   * A Return the server has refused as one it has already taken, held so
   * the operator can say it is a second lot of goods and post it anyway.
   *
   * `token` names the posting the refusal is about, and confirming hands
   * exactly that back. It is not a yes/no flag: the token goes stale the
   * instant another identical Return is written, so a request that is
   * replayed — by a retry, a second tab, a stuck button — is refused again
   * rather than posted twice. It is the only refusal that offers a way
   * past it; the quantity ceiling is a fact about what was sold, and
   * certainty does not move it.
   */
  const [duplicateReturn, setDuplicateReturn] =
    useState<{ message: string; token: string } | null>(null);
  const [awaitingSerialAdvance, setAwaitingSerialAdvance] = useState(false);
  const [serialBeforePost, setSerialBeforePost] = useState<string | null>(null);
  /* Posting moves stock, and a movement is awkward to unpick — so it is
     confirmed, with what is about to happen spelled out. */
  const [confirming, setConfirming] = useState(false);

  /*
   * One key per attempt, not per render.
   *
   * It identifies this posting on the server, so a connection that drops
   * after the post was accepted does not put the same movement in twice when
   * the button is pressed again.
   *
   * It is replaced in exactly two places, and both are a posting the server
   * has confirmed went in: the success handler, and the recovery that finds
   * it in the ledger. **A failure keeps its key**, so pressing Post again is
   * the same posting arriving again rather than a second one — which is the
   * protection the ledger's own duplicate rules are there to back up, not to
   * replace.
   */
  const [opId, setOpId] = useState(() => crypto.randomUUID());

  /* Shown, not asked for: the number this posting will carry. */
  const serial = useQuery({
    queryKey: ['wh', 'next-serial', type],
    queryFn: () => api<string | null>(`/warehouse/next-serial?type=${type}`),
    enabled: !!type,
  });

  /*
   * Asked only when the answer was lost in the wire. An empty array is a
   * real answer and not a missing one: the operation id is claimed inside
   * the posting's own transaction, so an id the server has never heard of
   * is a posting that never committed.
   */
  const recovery = useQuery({
    queryKey: ['wh', 'post-recovery', opId],
    queryFn: () => api<PostedRow[]>(
      `/warehouse/post-status?opId=${encodeURIComponent(opId)}`),
    enabled: recoveringPost && !recoveryTimedOut,
    refetchInterval: recoveringPost && !recoveryTimedOut ? 3_000 : false,
  });

  const types = useQuery({
    queryKey: qk.whTypes,
    queryFn: () => api<WarehouseTxType[]>('/warehouse/types'),
    staleTime: 60 * 60_000,
  });

  const places = useQuery({
    queryKey: qk.whWarehouses,
    queryFn: () => api<WarehousePlace[]>('/warehouse/warehouses'),
    staleTime: 30 * 60_000,
  });

  const items = useQuery({
    queryKey: qk.whItems,
    queryFn: () => api<WarehouseItem[]>('/warehouse/items'),
    staleTime: 30 * 60_000,
  });

  const balances = useQuery({
    queryKey: qk.whBalances,
    queryFn: () => api<WarehouseBalance[]>('/warehouse/balances'),
    staleTime: 60_000,
  });

  const chosen = types.data?.find((t) => t.key === type) ?? null;
  const availablePlaces = type === 'RETURN'
    ? (places.data ?? []).filter((p) => RETURN_WAREHOUSES.has(p.code))
    : places.data ?? [];

  /*
   * What the server decides for this kind.
   *
   * Receiving always lands in WH-01 and always takes the next serial, so
   * asking for either would be asking for something that gets discarded.
   */
  const fixedWarehouse = (chosen as any)?.fixedWarehouse as string | null;
  /*
   * Whether this kind of movement takes a serial.
   *
   * `chosen` comes from the types query, so on a cold load it is undefined
   * for a moment and every kind looks like one that takes no serial — which
   * is why the patch number appeared only on a second visit, once the types
   * were cached. Receiving always takes one, so it is assumed while the
   * answer is still arriving rather than assumed away.
   */
  const serialIssued = type === 'RECEIVING' || !!(chosen as any)?.serialIssued;
  const isTransfer = chosen?.mode === 'transfer';
  const takesStock = chosen?.mode === 'out' || isTransfer
    || (chosen?.mode === 'sel' && direction === 'out');

  const locationsOf = (code: string) => code === 'WH-01'
    ? []
    : places.data?.find((p) => p.code === code)?.locations ?? [];

  /* A warehouse with no sub-locations takes none, so a location left over
     from the previous choice would be sent and refused. */
  useEffect(() => { setLocation(''); }, [warehouse]);

  /* The server's warehouse, applied as soon as the kind is known. */
  useEffect(() => {
    if (fixedWarehouse) { setWarehouse(fixedWarehouse); setLocation(''); }
  }, [fixedWarehouse]);
  useEffect(() => {
    if (type === 'RETURN' && warehouse && !RETURN_WAREHOUSES.has(warehouse)) {
      setWarehouse('');
      setLocation('');
    }
  }, [type, warehouse]);
  useEffect(() => { setToLocation(''); }, [toWarehouse]);

  /**
   * What is in the place being taken from, per item.
   *
   * Shown beside each line as it is picked. The server refuses an overdraw
   * anyway; this means somebody sees the number before filling in the rest of
   * the form rather than after.
   */
  const stockHere = useMemo(() => {
    const map = new Map<string, number>();
    if (!takesStock || !warehouse) return map;
    for (const b of balances.data ?? []) {
      if (b.warehouse !== warehouse) continue;
      if ((b.location ?? '') !== (location ?? '')) continue;
      map.set(b.item.toLowerCase(), b.balance);
    }
    return map;
  }, [balances.data, warehouse, location, takesStock]);

  /*
   * What a posting changes, refreshed the moment it returns.
   *
   * It used to wait for the sheet queue to confirm the write before any of
   * this ran. There is nothing left to wait for: the balances were projected
   * by a trigger inside the posting's transaction.
   */
  const refreshAfterPost = () => Promise.all([
    qc.invalidateQueries({ queryKey: qk.whBalances, refetchType: 'all' }),
    qc.invalidateQueries({ queryKey: ['wh', 'tiles'], refetchType: 'all' }),
    qc.invalidateQueries({ queryKey: ['wh', 'warehouse-detail'], refetchType: 'all' }),
    qc.invalidateQueries({ queryKey: ['wh', 'charts'], refetchType: 'all' }),
    ...(type === 'RECEIVING'
      ? [qc.invalidateQueries({
          queryKey: ['wh', 'next-serial', type], refetchType: 'all',
        })]
      : []),
  ]);

  const post = useMutation({
    mutationFn: (confirmDuplicateOf?: string) => api<{
      alreadyPosted: boolean; rows: number; events: string[];
    }>('/warehouse/post', {
      method: 'POST',
      body: {
        type, opId,
        confirmDuplicateOf: confirmDuplicateOf || undefined,
        warehouse, location: location || undefined,
        toWarehouse: isTransfer ? toWarehouse : undefined,
        toLocation: isTransfer ? (toLocation || undefined) : undefined,
        nationalOrder: nationalOrder.trim() || undefined,
        globalOrder: globalOrder.trim() || undefined,
        patch: patch.trim() || undefined,
        /* Left out entirely when empty, so a posting with nothing to say
           sends exactly the body it sent before. */
        operationNote: operationNote.trim() || undefined,
        direction: chosen?.mode === 'sel' ? (direction || undefined) : undefined,
        lines: lines
          .filter((l) => l.item && l.quantity)
          .map((l) => ({ item: l.item, quantity: Number(l.quantity) })),
      },
    }),
    onSuccess: (res) => {
      /* Taken before the key is replaced below. */
      setPaperRef(type === 'TRANSFER' || type === 'RECEIVING' ? opId : null);
      /* Committed. Said plainly, because that is what happened. */
      setDone(res.alreadyPosted
        ? 'That was already posted — nothing was added a second time.'
        : `Posted. ${res.rows} row${res.rows === 1 ? '' : 's'} in the warehouse ledger.`);
      setDuplicateReturn(null);
      setNotPosted(false);
      if (serialIssued) {
        setSerialBeforePost(serial.data ?? null);
        setAwaitingSerialAdvance(true);
      }
      setLines([blankLine()]);
      setNationalOrder(''); setGlobalOrder(''); setPatch(''); setOperationNote('');
      /* A fresh key: the next posting is a different posting. */
      setOpId(crypto.randomUUID());
      void refreshAfterPost();
    },
    onError: (error) => {
      if (!(error instanceof ApiError)) return;
      const body = error.body as {
        code?: string; confirmable?: boolean; message?: string;
        priorToken?: string;
      } | undefined;

      /*
       * The ledger already holds an identical return and wants to know
       * which this is. The form keeps its contents and its key, so
       * confirming sends the same posting rather than a new one.
       */
      if (error.status === 400 && body?.code === 'DUPLICATE_RETURN'
          && body.confirmable && body.priorToken) {
        setDone(null);
        setNotPosted(false);
        setDuplicateReturn({
          message: body.message ?? error.message,
          token: body.priorToken,
        });
        return;
      }

      if ([502, 504].includes(error.status)) {
        setDone(null);
        setRecoveringPost(true);
        setRecoveryStartedAt(Date.now());
        setRecoveryTimedOut(false);
      }
    },
  });

  useEffect(() => {
    if (!recoveringPost || recoveryTimedOut || recoveryStartedAt === null) return;
    const remaining = RECOVERY_TIMEOUT_MS - (Date.now() - recoveryStartedAt);
    const timeout = window.setTimeout(
      () => setRecoveryTimedOut(true),
      Math.max(0, remaining),
    );
    return () => window.clearTimeout(timeout);
  }, [recoveringPost, recoveryStartedAt, recoveryTimedOut]);

  /*
   * The lost answer, found.
   *
   * Rows back means it committed; an empty array means the operation id was
   * never claimed, so it did not. Both are answers, and the second one is
   * why the key is not replaced there: pressing Post again sends the same
   * posting, which the server would refuse as already done if it were in
   * fact already done.
   */
  useEffect(() => {
    if (!recoveringPost || !recovery.isSuccess || !recovery.data) return;
    setRecoveringPost(false);
    setRecoveryTimedOut(false);
    setRecoveryStartedAt(null);
    post.reset();

    if (!recovery.data.length) {
      setNotPosted(true);
      return;
    }

    if (serialIssued) {
      setSerialBeforePost(serial.data ?? null);
      setAwaitingSerialAdvance(true);
    }
    setNotPosted(false);
    setDone(`It did go in — ${recovery.data.length} `
      + `row${recovery.data.length === 1 ? '' : 's'} in the warehouse ledger.`);
    setLines([blankLine()]);
    setNationalOrder(''); setGlobalOrder(''); setPatch(''); setOperationNote('');
    setOpId(crypto.randomUUID());
    void refreshAfterPost();
  }, [recoveringPost, recovery.isSuccess, recovery.data]);

  useEffect(() => {
    if (awaitingSerialAdvance && serial.data
      && serial.data !== serialBeforePost) {
      setAwaitingSerialAdvance(false);
    }
  }, [awaitingSerialAdvance, serial.data, serialBeforePost]);

  const filled = lines.filter((l) => l.item && Number(l.quantity) > 0);
  const ready = !!type && !!warehouse && filled.length > 0
    && (!serialIssued || (!!serial.data && !awaitingSerialAdvance))
    && (!chosen?.needsLocation || !!location || locationsOf(warehouse).length === 0)
    && (!isTransfer || !!toWarehouse)
    && (chosen?.mode !== 'sel' || !!direction)
    && (!chosen?.needsOrder || !!(nationalOrder.trim() || globalOrder.trim()))
    && (serialIssued || chosen?.duplicateBy !== 'patch' || !!patch.trim())
    && !recoveringPost
    && !post.isPending;

  if (types.isLoading || places.isLoading) return <LoadingState label="Loading the warehouse" />;
  if (types.isError) return <ErrorState error={types.error} onRetry={() => void types.refetch()} />;
  if (serialIssued && serial.isLoading) {
    return <LoadingState label="Loading the next patch number" />;
  }

  return (
    <div className="page">
      <header className="pagehead">
        <div>
          <h1 className="pagehead__title">
            {chosen ? chosen.kind : 'Post a movement'}
          </h1>
          <p className="pagehead__sub">
            Goes into the warehouse ledger. Every balance here is read from
            it, and nothing is counted anywhere else.
          </p>
        </div>
      </header>

      {done ? (
        <p className="notice" role="status">
          <Icon name="check" size={16} /> {done}
          {/* Straight to the paper for what was just saved — the next thing
              anybody does with a transfer or a receiving, and it was a tab,
              a number nobody had yet and a retyped search away. */}
          {paperRef ? (
            <>
              {' '}
              <Link className="linkbtn" to={`/warehouse/templates?paper=${encodeURIComponent(paperRef)}`}>
                Print the paper
              </Link>
            </>
          ) : null}
        </p>
      ) : null}

      {post.isError && !recoveringPost && !duplicateReturn ? (
        <p className="notice notice--warn" role="alert">
          {(post.error as Error)?.message ?? 'That could not be posted.'}
        </p>
      ) : null}
      {recoveringPost ? (
        <p className="notice" role="status">
          The request timed out. Checking whether the movement was accepted; do not post it again yet.
        </p>
      ) : null}
      {notPosted ? (
        <p className="notice notice--warn" role="alert">
          Nothing was posted — the server has no record of this one. The form
          still holds it: press Post to send it again. It carries the same key,
          so if it did go in after all it will not go in twice.
        </p>
      ) : null}
      {serial.isError && serialIssued ? (
        <p className="notice notice--warn" role="alert">
          The next patch number could not be loaded.{' '}
          <button type="button" className="btn btn--ghost btn--sm"
                  onClick={() => void serial.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {recoveryTimedOut ? (
        <p className="notice notice--warn" role="alert">
          The server has not said whether it accepted this movement, after two
          minutes. Do not post it again while that is unresolved — check the
          ledger for the order first.{' '}
          <button type="button" className="btn btn--ghost btn--sm"
                  onClick={() => {
                    setRecoveryStartedAt(Date.now());
                    setRecoveryTimedOut(false);
                    void recovery.refetch();
                  }}>
            Continue checking
          </button>
        </p>
      ) : null}

      <div className="stackform">
        {!fixedType ? (
          <label className="field">
            <span className="field__label">Kind of movement</span>
            <SearchSelect
              value={type} onChange={(v: string) => { setType(v); setDirection(''); }}
              placeholder="Choose…"
              options={(types.data ?? []).map((t) => ({
                value: t.key, label: t.kind,
                hint: t.managerOnly ? 'needs the manage permission' : undefined,
              }))} />
          </label>
        ) : null}

        {chosen?.mode === 'sel' ? (
          <label className="field">
            <span className="field__label">Which way</span>
            {/* `Shortage & Over` can go either way, and the server refuses it
                without an answer rather than guessing. */}
            <select className="input" value={direction}
                    onChange={(e) => setDirection(e.target.value as any)}>
              <option value="">Choose…</option>
              <option value="in">Stock in — there is more than the ledger says</option>
              <option value="out">Stock out — there is less</option>
            </select>
          </label>
        ) : null}

        <div className="formrow">
          {fixedWarehouse ? (
            /* Stated rather than offered: it cannot be anything else. */
            <label className="field">
              <span className="field__label">Warehouse</span>
              <p className="field__fixed mono">
                {fixedWarehouse}
                <small>receiving always lands here</small>
              </p>
            </label>
          ) : (
            <label className="field">
              <span className="field__label">
                {isTransfer ? 'Out of which warehouse' : 'Warehouse'}
              </span>
              <SearchSelect
                value={warehouse} onChange={setWarehouse}
                placeholder="Choose…"
                options={availablePlaces.map((p) => ({ value: p.code, label: p.code }))} />
            </label>
          )}

          {locationsOf(warehouse).length ? (
            <label className="field">
              <span className="field__label">
                Location{chosen?.needsLocation ? '' : ' '}
                {chosen?.needsLocation ? null : <span className="field__opt">optional</span>}
              </span>
              <SearchSelect
                value={location} onChange={setLocation}
                placeholder="Choose…"
                options={locationsOf(warehouse).map((l) => ({ value: l, label: l }))} />
            </label>
          ) : null}
        </div>

        {isTransfer ? (
          <div className="formrow">
            <label className="field">
              <span className="field__label">Into which warehouse</span>
              <SearchSelect
                value={toWarehouse} onChange={setToWarehouse}
                placeholder="Choose…"
                options={availablePlaces.map((p) => ({ value: p.code, label: p.code }))} />
            </label>
            {locationsOf(toWarehouse).length ? (
              <label className="field">
                <span className="field__label">Location</span>
                <SearchSelect
                  value={toLocation} onChange={setToLocation}
                  placeholder="Choose…"
                  options={locationsOf(toWarehouse).map((l) => ({ value: l, label: l }))} />
              </label>
            ) : null}
          </div>
        ) : null}

        <div className="formrow">
          {chosen?.needsOrder ? (
            <>
              <label className="field">
                <span className="field__label">
                  Local order number <span className="field__opt">or the global one</span>
                </span>
                <input className="input mono" value={nationalOrder} maxLength={60}
                       onChange={(e) => setNationalOrder(e.target.value)} />
              </label>
              <label className="field">
                <span className="field__label">Global order number</span>
                <input className="input mono" value={globalOrder} maxLength={60}
                       onChange={(e) => setGlobalOrder(e.target.value)} />
              </label>
            </>
          ) : null}

          {serialIssued ? (
            <label className="field">
              {/* A transfer's number is its own series, `TRA-00001` upward,
                  issued by the ledger inside the posting transaction exactly
                  as a supplier receiving's `R.O` is. Named for what it is so
                  nobody looks for a patch to type. */}
              <span className="field__label">
                {type === 'TRANSFER' ? 'Transfer number' : 'Patch number'}
              </span>
              <p className="field__fixed mono">
                {serial.data ?? '…'}
                <small>the next one, issued when you post</small>
              </p>
            </label>
          ) : chosen?.duplicateBy === 'patch' ? (
            <label className="field">
              <span className="field__label">Patch number</span>
              <input className="input mono" value={patch} maxLength={60}
                     onChange={(e) => setPatch(e.target.value)} />
              {/*
                * Said here because the number is typed, not issued.
                *
                * Each kind of movement keeps its own run, as the Apps Script
                * does — a transfer never continues a return's numbering and
                * a plain number never continues the `R.O` or `Q.C` serials.
                * Reusing one groups the two movements together, which is
                * what the number is for and so is sometimes meant.
                */}
              <span className="field__hint">
                Its own run per kind of movement — a transfer does not
                continue a return's numbers. Reuse a number to group several
                movements into one patch.
              </span>
            </label>
          ) : null}
        </div>

        {/* ------------------------------------------------------ lines -- */}

        <div className="whlines">
          <div className="whlines__head">
            <span className="field__label">Items</span>
            {takesStock && warehouse ? (
              <span className="whlines__note">
                showing what {warehouse}{location ? ` / ${location}` : ''} holds
              </span>
            ) : null}
          </div>

          {lines.map((line) => {
            const have = stockHere.get(line.item.toLowerCase());
            const want = Number(line.quantity);
            /* Red only once both are known and the sum is wrong — a half
               filled line is not a mistake yet. */
            const over = takesStock && have !== undefined && want > 0 && want > have;

            return (
              <div className="whline" key={line.id}>
                <SearchSelect
                  value={line.item}
                  onChange={(v: string) => setLines((ls) =>
                    ls.map((l) => (l.id === line.id ? { ...l, item: v } : l)))}
                  placeholder="Find an item…"
                  options={(items.data ?? []).map((it) => ({
                    /* `sku || code` — see WarehouseItems.tsx. */
                    value: it.name, label: it.name, hint: it.sku || it.code,
                  }))} />

                <input className="input whline__qty" type="number" min="1" step="1"
                       placeholder="Qty" value={line.quantity}
                       aria-invalid={over}
                       onChange={(e) => setLines((ls) =>
                         ls.map((l) => (l.id === line.id ? { ...l, quantity: e.target.value } : l)))} />

                {takesStock && line.item ? (
                  <span className={`whline__have${over || (have ?? 0) <= 0 ? ' is-bad' : ''}`}>
                    {have === undefined ? '—' : `${have} here`}
                  </span>
                ) : <span className="whline__have" />}

                <button type="button" className="iconbtn" aria-label="Remove this line"
                        disabled={lines.length === 1}
                        onClick={() => setLines((ls) => ls.filter((l) => l.id !== line.id))}>
                  <Icon name="minus" size={15} />
                </button>

              </div>
            );
          })}

          <button type="button" className="btn btn--ghost"
                  onClick={() => setLines((ls) => [...ls, blankLine()])}>
            Add another item
          </button>
        </div>

        {/*
          * One note for the whole operation, under the items it describes.
          *
          * It answers "why did this happen" — a replacement, held back for a
          * shoot, the customer said the colour was wrong — which is one fact
          * about the operation however many items are on it, so it is
          * entered once and saved once, on `wh_operations`. Every movement
          * the posting makes reads it back through `operation_id`; nothing
          * is copied onto the rows.
          *
          * Offered on the three kinds a person posts by hand and has
          * something to explain about: a receiving, a return and a transfer.
          * Not on the rest — a quality check, a defect and an adjustment are
          * each already the reason for themselves, and a New Order carries
          * its order number.
          */}
        {NOTE_KINDS.has(type) ? (
          <label className="field whnotefield">
            <span className="field__label">
              Note <span className="field__opt">optional</span>
            </span>
            <input className="input" type="text"
                   placeholder={NOTE_PLACEHOLDER[type] ?? 'Why this happened, if it needs saying'}
                   maxLength={OPERATION_NOTE_MAX}
                   value={operationNote}
                   onChange={(e) => setOperationNote(e.target.value)} />
            <span className="field__hint">
              {NOTE_HINT[type] ?? 'Saved once with this operation and shown on every item it moves.'}
            </span>
          </label>
        ) : null}

        <div className="modal__foot">
          <button type="button" className="notebtn" disabled={!ready}
                  onClick={() => { setDone(null); setConfirming(true); }}>
            {post.isPending ? 'Posting…'
             : `Post ${filled.length || ''} item${filled.length === 1 ? '' : 's'}`.trim()}
          </button>
        </div>
      </div>

      {confirming ? (
        <ConfirmDialog
          title={`Post this ${chosen?.kind ?? 'movement'}?`}
          body={
            `${filled.length} item${filled.length === 1 ? '' : 's'}, `
            + `${filled.reduce((n, l) => n + Number(l.quantity), 0)} pieces `
            + (isTransfer
              ? `out of ${warehouse}${location ? ` / ${location}` : ''} `
                + `and into ${toWarehouse}${toLocation ? ` / ${toLocation}` : ''}.`
              : `${takesStock ? 'out of' : 'into'} ${warehouse}`
                + `${location ? ` / ${location}` : ''}.`)
            + ' It goes into the warehouse ledger.'
          }
          confirmLabel="Post it"
          busy={post.isPending}
          onConfirm={() => { setConfirming(false); post.mutate(undefined); }}
          onCancel={() => setConfirming(false)} />
      ) : null}

      {/*
        * The one refusal with a way past it.
        *
        * Confirming re-sends the posting the form still holds, with the
        * same operation id and the token of the posting it was shown. The
        * server checks it against the quantity ceiling exactly as before,
        * and checks that the token still names the latest identical return
        * — so this says "I have seen that one and this is a different lot
        * of goods", not "post it regardless".
        */}
      {duplicateReturn ? (
        <ConfirmDialog
          title="Is this a second return?"
          body={duplicateReturn.message}
          confirmLabel="Yes, post it as another return"
          busy={post.isPending}
          onConfirm={() => {
            const token = duplicateReturn.token;
            setDuplicateReturn(null);
            post.mutate(token);
          }}
          onCancel={() => { setDuplicateReturn(null); post.reset(); }} />
      ) : null}
    </div>
  );
}