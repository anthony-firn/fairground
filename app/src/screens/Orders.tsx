/**
 * Orders, both ways. Buyers follow status updates from the seller and review once an order is paid and complete;
 * sellers see incoming orders, check payment on the chain, and send status updates. All of it travels as private
 * messages; payments go wallet to wallet.
 */
import { useEffect, useState } from 'react';
import {
  checkOrders,
  createReview,
  orderPayment,
  parseListing,
  parseOrder,
  parseOrderUpdate,
  parseQuote,
  parseStore,
  sellerTerms,
  type Listing,
  type Order,
  type OrderCheck,
  type OrderStatus,
  type SentQuote,
  type Store,
} from '@core/commerce.ts';
import { KIND } from '@core/kinds.ts';
import { algorandUsdc, RAIL } from '@core/rails/algorand.ts';
import { Field, Name, Segmented, Sheet, TopBar } from '../components/ui.tsx';
import { DonationSheet } from '../components/DonationSheet.tsx';
import { useApp } from '../context.ts';
import { payoutAddress } from '../lib/data.ts';
import { sendMessage, useMessages, type Message } from '../lib/dm.ts';
import { timeAgo, usd } from '../lib/format.ts';
import { useEvents } from '../lib/hooks.ts';
import { publish } from '../lib/net.ts';
import { load, save } from '../lib/storage.ts';
import type { StoredOrder } from './Market.tsx';

const STATUS_LABELS: Record<OrderStatus | 'placed', string> = {
  placed: 'Sent to seller', accepted: 'Accepted', declined: 'Declined', ready: 'Ready', 'on-the-way': 'On the way', completed: 'Completed', cancelled: 'Cancelled',
};

/** The latest status update for an order, from whoever is allowed to send it. */
function latestStatus(messages: Message[], orderId: string, from: string): OrderStatus | undefined {
  return messages.filter((m) => m.from === from).map((m) => parseOrderUpdate(m.data)).filter((u) => u?.orderId === orderId).at(-1)?.status;
}

function ReviewSheet({ stored, onClose }: { stored: StoredOrder; onClose: () => void }) {
  const { account, toast } = useApp();
  const [rating, setRating] = useState<1 | 2 | 3 | 4 | 5>(5);
  const [text, setText] = useState('');
  async function submit() {
    try {
      await publish(createReview(account.nostrKey, account.pq, {
        seller: stored.seller, subject: stored.order.lines[0]?.listing, rating, text, rail: RAIL, txid: stored.txid!, orderId: stored.order.orderId, nonce: stored.nonce,
      }));
      save('orders', load<StoredOrder[]>('orders', []).map((s) => (s.order.orderId === stored.order.orderId ? { ...s, reviewed: true } : s)));
      toast('Thanks. Your review is tied to your payment, so others can trust it.');
      onClose();
    } catch (e) {
      toast((e as Error).message);
    }
  }
  return (
    <Sheet title="Leave a review" onClose={onClose}>
      <div className="stars" role="radiogroup" aria-label="Rating">
        {([1, 2, 3, 4, 5] as const).map((n) => (
          <button key={n} type="button" className={n <= rating ? 'on' : ''} role="radio" aria-checked={rating === n} aria-label={`${n} stars`} onClick={() => setRating(n)}>★</button>
        ))}
      </div>
      <Field label="What was it like?"><textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} /></Field>
      <button type="button" className="btn primary block" onClick={submit}>Post review</button>
      <p className="tiny muted">Public, and linked to your payment so it counts as a verified order. Your payment stays anonymous until you post this.</p>
    </Sheet>
  );
}

function Buying() {
  const messages = useMessages();
  const [orders, setOrders] = useState(() => load<StoredOrder[]>('orders', []).slice().reverse());
  const [reviewing, setReviewing] = useState<StoredOrder>();
  if (!orders.length) return <p className="muted center">Nothing ordered yet. Find something in the Market.</p>;
  return (
    <>
      {orders.map((o) => {
        const status = latestStatus(messages, o.order.orderId, o.seller) ?? 'placed';
        return (
          <div key={o.order.orderId} className="card stack">
            <div className="row between"><strong><Name pubkey={o.seller} /></strong><span className={`badge${status === 'completed' ? ' good' : status === 'declined' || status === 'cancelled' ? ' bad' : ' warn'}`}>{STATUS_LABELS[status]}</span></div>
            <span className="small">{o.order.lines.map((l) => `${l.quantity}× ${l.title}`).join(', ')}</span>
            <span className="small muted">{usd(BigInt(o.order.total))} · {o.txid ? 'paid' : 'not paid yet'} · {timeAgo(o.at)}</span>
            {status === 'completed' && o.txid && !o.reviewed && <button type="button" className="btn small" onClick={() => setReviewing(o)}>Leave a review</button>}
          </div>
        );
      })}
      {reviewing && <ReviewSheet stored={reviewing} onClose={() => (setReviewing(undefined), setOrders(load<StoredOrder[]>('orders', []).slice().reverse()))} />}
    </>
  );
}

/** One incoming order. `check` (undefined while the seller's own listings load) decides what a payment must be. */
function IncomingOrder({ order, check, buyer, at, messages }: { order: Order; check?: OrderCheck; buyer: string; at: number; messages: Message[] }) {
  const { account, toast } = useApp();
  const [paid, setPaid] = useState<bigint>();
  const [donating, setDonating] = useState(false);
  const status = latestStatus(messages, order.orderId, account.pubkey);
  const due = check?.due;
  useEffect(() => {
    if (due === undefined) return;
    orderPayment(order, algorandUsdc, at, due).then((p) => setPaid(p.paid), () => undefined);
  }, [order, at, due]);
  const complete = due !== undefined && paid !== undefined && paid >= due;
  async function update(next: OrderStatus) {
    try {
      await sendMessage(account, buyer, `Your order is ${STATUS_LABELS[next].toLowerCase()}.`, { type: 'fairground/order-status', orderId: order.orderId, status: next });
      toast(`Marked ${STATUS_LABELS[next].toLowerCase()}`);
    } catch (e) {
      toast((e as Error).message);
    }
  }
  const nextSteps: OrderStatus[] = !status ? ['accepted', 'declined'] : status === 'accepted' ? ['ready', 'on-the-way', 'completed'] : status === 'ready' || status === 'on-the-way' ? ['completed'] : [];
  return (
    <div className="card stack">
      <div className="row between"><strong><Name pubkey={buyer} /></strong><span className="badge">{status ? STATUS_LABELS[status] : 'New'}</span></div>
      {order.lines.map((l) => <span key={l.listing} className="small">{l.quantity}× {l.title}</span>)}
      <span className="small">{usd(BigInt(order.total))} · {order.fulfillment} · {timeAgo(at)}</span>
      {order.note && <p className="small" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{order.note}</p>}
      {check && check.problems.length > 0 && <p className="small bad" style={{ margin: 0 }}>{check.problems.join(' ')}</p>}
      <span className={`small ${complete ? 'good' : check && !check.refused && check.unchecked.length ? 'muted' : 'warn'}`}>
        {!check ? 'Checking payment…' : check.refused ? 'No payment can count for this order. Don’t hand anything over on it.'
          : due === undefined ? `Couldn't check the price of ${check.unchecked.map((t) => `"${t}"`).join(', ')}: it isn't among the listings and quotes this app found for you (deleted, or not on your relays), so payment isn't confirmed here. Check it yourself before handing anything over.`
          : paid === undefined ? 'Checking payment…' : complete ? `Paid ${usd(paid)}, confirmed on the chain` : paid > 0n ? `Partly paid: ${usd(paid)} of ${usd(due)}` : 'Not paid yet'}
      </span>
      <div className="row wrap">
        {nextSteps.map((s) => <button key={s} type="button" className={`btn small${s === 'declined' ? '' : ' primary'}`} onClick={() => update(s)}>{STATUS_LABELS[s]}</button>)}
        {complete && status === 'completed' && <button type="button" className="btn small" onClick={() => setDonating(true)}>Give a little back</button>}
      </div>
      {donating && paid && <DonationSheet amount={paid} onClose={() => setDonating(false)} />}
    </div>
  );
}

function Selling() {
  const { account } = useApp();
  const messages = useMessages();
  // Orders are checked against what the seller published or sent, never the buyer's copy (checkOrders).
  const listings = useEvents({ kinds: [KIND.listing], authors: [account.pubkey], limit: 200 });
  const stores = useEvents({ kinds: [KIND.store], authors: [account.pubkey], limit: 5 });
  const incoming = messages.filter((m) => m.to === account.pubkey && m.from !== account.pubkey)
    .map((m) => ({ m, order: parseOrder(m.data) }))
    .filter((x): x is { m: Message; order: Order } => !!x.order && x.order.payTo.rail === RAIL)
    .reverse();
  if (!incoming.length) return <p className="muted center">No orders yet. Keep the app open to see new ones as they arrive.</p>;
  const terms = sellerTerms(
    listings.events.map((e) => parseListing(e)).filter((l): l is Listing => !!l),
    stores.events.map((e) => parseStore(e, () => undefined)).filter((s): s is Store => !!s),
    messages.filter((m) => m.from === account.pubkey).map((m) => ({ quote: parseQuote(m.data), to: m.to }))
      .filter((q): q is SentQuote => !!q.quote && q.quote.payTo.rail === RAIL),
    payoutAddress(),
  );
  const checks = listings.loading || stores.loading ? [] : checkOrders(incoming.map(({ m, order }) => ({ order, from: m.from })), terms);
  return <>{incoming.map(({ m, order }, i) => <IncomingOrder key={m.id} order={order} check={checks[i]} buyer={m.from} at={m.at} messages={messages} />)}</>;
}

export function Orders() {
  const [tab, setTab] = useState<'buying' | 'selling'>('buying');
  return (
    <>
      <TopBar title="Orders" back={() => history.back()} />
      <div className="page">
        <Segmented value={tab} onChange={setTab} options={[['buying', 'Buying'], ['selling', 'Selling']]} />
        {tab === 'buying' ? <Buying /> : <Selling />}
        <p className="tiny muted center">Totals are in USDC. Payments go wallet to wallet and Fairground holds nothing; orders are private messages between you and the other person.</p>
      </div>
    </>
  );
}
