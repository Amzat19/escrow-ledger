const $ = (selector) => document.querySelector(selector);
const naira = (kobo) => `₦${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;
const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const reference = (id) => id.slice(0, 8).toUpperCase();

const START_BALANCE = 50_000_000;
const TEST_AMOUNT = 1_000_000;
const STATES = { unpaid: 'Not paid yet', held: 'Held in escrow', released: 'Paid to Tunde', refunded: 'Refunded to you' };

const jobs = [
  { title: 'Fit kitchen shelves', note: 'Three oak shelves, brackets included', amount: 12_000_000, state: 'unpaid' },
  { title: 'Build a study desk', note: '1.4 m wide, with two drawers', amount: 18_500_000, state: 'unpaid' },
  { title: 'Repair wardrobe door', note: 'New hinges and realignment', amount: 3_500_000, state: 'unpaid' },
];
const demo = { buyer: null, seller: null, busy: false, buyerBalance: START_BALANCE, sellerBalance: 0, entries: { buyer: [], seller: [] } };

async function call(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, body && { method: 'POST', body: JSON.stringify(body) });
  } catch {
    return { status: 0, error: { message: 'No connection. Check your internet and try again.' } };
  }
  const data = await res.json().catch(() => null);
  if (res.status === 429) return { status: 429, error: { message: 'Too many clicks. Wait a minute, then try again.' } };
  return data ? { ...data, status: res.status } : { status: res.status, error: { message: 'Unexpected answer from the server.' } };
}
const hold = (amount, key = crypto.randomUUID()) => call('hold', { buyer: demo.buyer, seller: demo.seller, amount, key });
const settle = (escrow, outcome) => call('settle', { escrow, outcome });

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

let toastTimer;
function say(message, bad = false) {
  clearTimeout(toastTimer);
  $('#status').textContent = message;
  $('#status').classList.toggle('bad', bad);
  if (!bad) toastTimer = setTimeout(() => ($('#status').textContent = ''), 5000);
}

function renderJobs() {
  $('#jobs').replaceChildren(
    ...jobs.map((job, i) => {
      const button = (label, onclick, className = '') => el('button', { type: 'button', textContent: label, onclick, className });
      const actions = {
        unpaid: () => [button('Pay into escrow', () => pay(i), 'primary')],
        held: () => [button('Refund me', () => decide(i, 'refund')), button('Release payment', () => decide(i, 'release'), 'primary')],
        released: () => [button('View receipt', () => showReceipt(job))],
        refunded: () => [button('View receipt', () => showReceipt(job))],
      };
      const row = el('li', { tabIndex: -1 },
        el('div', { className: 'job-line' }, el('h3', { textContent: job.title }), el('span', { textContent: naira(job.amount) })),
        el('p', { textContent: job.note }),
        el('div', { className: 'job-foot' }, el('span', { className: `state ${job.state}`, textContent: STATES[job.state] }), ...actions[job.state]()),
      );
      if (job.state === 'unpaid') row.querySelector('button').disabled = job.amount > demo.buyerBalance;
      return row;
    }),
  );
}

function describe(entry) {
  if (entry.type === 'deposit') return ['Wallet top-up', 'Demo money added'];
  const title = jobs.find((j) => j.escrow === entry.escrowId)?.title ?? 'Test payment';
  return [title, { escrow_hold: 'Paid into escrow', escrow_release: 'Payment received', escrow_refund: 'Refund from escrow' }[entry.type]];
}

function renderStatement() {
  const who = $('[name=who]:checked').value;
  const entries = demo.entries[who];
  $('#entries').replaceChildren(
    ...entries.map((e) => {
      const [title, action] = describe(e);
      const small = (textContent) => el('small', { textContent });
      return el('tr', {},
        el('td', {}, el('b', { textContent: title }), small(action), small(`${when(e.createdAt)}, ref ${reference(e.transactionId)}`)),
        el('td', { className: `num ${e.amount > 0 ? 'in' : ''}` },
          el('b', { textContent: `${e.amount > 0 ? '+' : '−'}${naira(Math.abs(e.amount))}` }),
          small(naira(e.balanceAfter)),
        ),
      );
    }),
  );
  const nothing = who === 'buyer' ? 'Pay for a job to see your first transactions.' : 'Tunde has not been paid yet. Release a payment to see it here.';
  $('#empty').textContent = entries.length ? '' : nothing;
}

function render() {
  const parts = { buyer: demo.buyerBalance, held: START_BALANCE - demo.buyerBalance - demo.sellerBalance, seller: demo.sellerBalance };
  for (const [name, amount] of Object.entries(parts)) {
    $(`#${name}`).textContent = naira(amount);
    $(`#bar .${name}`).style.flexBasis = `${(amount / START_BALANCE) * 100}%`;
  }
  renderJobs();
  renderStatement();
  for (const name of ['twice', 'race']) $(`[data-attack=${name}]`).disabled = demo.buyerBalance < TEST_AMOUNT;
}

/** Runs one action at a time, then reloads balances and statements from the API. */
async function run(action, rowIndex) {
  if (demo.busy) return;
  demo.busy = true;
  say('');
  const focused = document.activeElement;
  document.querySelectorAll('main button, #reset').forEach((b) => (b.disabled = true));
  try {
    // Accounts are opened on the first action, so a visitor who only looks never calls the server.
    if (!demo.buyer) {
      const r = await call('start', {});
      if (r.error) return say(`The demo could not start. ${r.error.message}`, true);
      Object.assign(demo, { buyer: r.buyer, seller: r.seller });
    }
    await action();
    const s = await call(`state?buyer=${demo.buyer}&seller=${demo.seller}`);
    if (s.error) return say(`Could not load the balances. ${s.error.message}`, true);
    Object.assign(demo, { buyerBalance: s.buyer.balance, sellerBalance: s.seller.balance, entries: { buyer: s.buyer.entries, seller: s.seller.entries } });
  } finally {
    demo.busy = false;
    document.querySelectorAll('main button, #reset').forEach((b) => (b.disabled = false));
    render();
    (focused?.isConnected ? focused : $('#jobs').children[rowIndex])?.focus({ preventScroll: true });
  }
}

const pay = (i) =>
  run(async () => {
    const job = jobs[i];
    const r = await hold(job.amount);
    if (r.error) return say(r.error.message, true);
    Object.assign(job, { state: 'held', escrow: r.escrow.id });
    say(`${naira(job.amount)} is held in escrow. Release it when the work is done.`);
  }, i);

const decide = (i, outcome) =>
  run(async () => {
    const job = jobs[i];
    const r = await settle(job.escrow, outcome);
    if (r.error) return say(r.error.message, true);
    job.state = r.result;
    job.settledAt = r.settledAt;
    say(outcome === 'release' ? `Tunde received ${naira(job.amount)}.` : `${naira(job.amount)} is back in your wallet.`);
  }, i);

function showReceipt(job) {
  const released = job.state === 'released';
  $('#receipt-title').textContent = released ? 'Payment released' : 'Payment refunded';
  $('#receipt-amount').textContent = naira(job.amount);
  const rows = {
    For: job.title,
    From: 'Escrow',
    To: released ? 'Tunde Bakare' : 'Amaka Obi',
    Date: when(job.settledAt),
    'Escrow reference': reference(job.escrow),
  };
  $('#receipt-rows').replaceChildren(
    ...Object.entries(rows).map(([name, value]) => el('div', {}, el('dt', { textContent: name }), el('dd', { textContent: value }))),
  );
  $('#receipt').showModal();
}

const addTestPayment = (escrow, extra) =>
  jobs.push({ title: 'Test payment', note: 'Created by “Try to break it”', amount: TEST_AMOUNT, escrow, ...extra });

// Each test returns the lines to show: [response, meaning].
const attacks = {
  async twice() {
    const key = crypto.randomUUID();
    const answers = await Promise.all([hold(TEST_AMOUNT, key), hold(TEST_AMOUNT, key)]);
    const first = answers.find((r) => r.escrow);
    if (first) addTestPayment(first.escrow.id, { state: 'held' });
    return answers.map((r) => [r, r.replayed ? 'Recognised as a repeat. Sent the first answer back and moved no money.' : `Held ${naira(TEST_AMOUNT)}.`]);
  },
  async overspend() {
    return [[await hold(demo.buyerBalance + 100), 'Accepted.']];
  },
  async race() {
    const held = await hold(TEST_AMOUNT);
    if (held.error) return [[held, '']];
    const [release, refund] = await Promise.all([settle(held.escrow.id, 'release'), settle(held.escrow.id, 'refund')]);
    const winner = release.error ? refund : release;
    addTestPayment(held.escrow.id, winner.error ? { state: 'held' } : { state: winner.result, settledAt: winner.settledAt });
    return [[release, 'Release won. Tunde was paid once.'], [refund, 'Refund won. The money went back to Amaka.']];
  },
};
document.querySelectorAll('[data-attack]').forEach((button) => {
  button.onclick = () =>
    run(async () => {
      const lines = await attacks[button.dataset.attack]();
      button.parentElement.querySelector('.answers').replaceChildren(
        ...lines.map(([r, meaning]) =>
          el('li', { className: r.error ? 'refused' : '' },
            el('b', { textContent: r.status || '–' }),
            el('span', { textContent: r.error ? `Refused. ${r.error.message.replace(/\.$/, '')}.` : meaning }),
          ),
        ),
      );
    });
});

document.querySelectorAll('[name=who]').forEach((input) => (input.onchange = renderStatement));
$('#reset').onclick = () => location.reload();
render();
