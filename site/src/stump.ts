// The Stump page: the rules, a question sealed in this browser to the round taking questions, the burn that puts it
// on chain through the reader's own wallet, that round's live count, and every past round with each model's answer.
import "./nav";
import "./stump.css";
import { $, DOT, count, countdown, esc, icon, local, modelName, now, roundAtOrAfter, short, utc } from "./data";
import { engine } from "./engine";

// StumpBox's address on Robinhood Chain: null until it is deployed. This line is the one place it is set (the build
// reads it, vite.config.ts). While it is null the page seals but takes no submission, and says they open soon.
const STUMPBOX: string | null = "0xeA9fa1afeE58D4A5dF4AA42c55A0c6523ab1e759";
// On a developer's machine the page can be pointed at another StumpBox (?box=0x...), to try the flow against a test
// chain or a mock wallet. Never in a build.
const asked = import.meta.env.DEV ? new URLSearchParams(location.search).get("box") : null;
const BOX = asked && /^0x[0-9a-fA-F]{40}$/.test(asked) ? asked : STUMPBOX;

// What the build hands over (vite.config.ts): each call's selector, worked out from its signature; the token's
// address (src/nav.ts); the chain's public node (the engine's source); and the rounds that have been published.
declare const __ABI__: Record<"balanceOf" | "allowance" | "approve" | "submit" | "deadline" | "count" | "Full" | "Closed" | "BadLength" | "BurnFailed", string>;
declare const __TOKEN__: string;
declare const __NODE__: string;
declare const __STUMPS__: { rounds: Published[] };

const SELECTOR = __ABI__;
const CHAIN_ID = 4663;
const EXPLORER = "https://robinhoodchain.blockscout.com"; // the chain's official explorer
const CHAIN = {
  chainId: `0x${CHAIN_ID.toString(16)}`,
  chainName: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: [__NODE__],
  blockExplorerUrls: [EXPLORER],
};
// StumpBox's terms, which its deploy makes immutable
const BURN = 250_000n * 10n ** 18n; // burnAmount: 250,000 IGNOT, in the token's 18 decimals
const PER_ROUND = 10; // maxPerExam
const MAX_SEALED = 4096; // MAX_CIPHERTEXT, in bytes
const LIMITS = { q: [10, 1000], a: [1, 80] } as const; // characters, as the round runner screens them

// The round runner's screen withholds a question for any of these, whatever else it says, and its burn stands; so a
// question that breaks one is not sealed here. The same rules as its read_question (crates/ignot-core/src/stump.rs),
// with its own word lists and its table of the punctuation phones type, which the build reads from that file.
declare const __SCREEN__: { marks: string[]; anyCaseMarks: string[]; steering: string[]; markup: string[]; smart: Record<string, string> };
/** The text as the screen reads it, and as this page seals it: the curly quotes, dashes and ellipses phones type, in plain ASCII. */
const plain = (text: string) => [...text].map((c) => __SCREEN__.smart[c] ?? c).join("");
function withheldFor(question: string, answer: string): string | undefined {
  for (const [what, part, lines] of [["question", question, true], ["answer", answer, false]] as const) {
    if (![...part].every((c) => (c >= " " && c <= "~") || (lines && c === "\n"))) return `the ${what} holds a character outside plain English text, such as an accent, an emoji or another alphabet`;
    // ANSWER: as the grader reads it, in capitals; VERDICT: in any case, and with spaces before its colon too
    const mark = __SCREEN__.marks.find((m) => part.includes(m)) ?? __SCREEN__.anyCaseMarks.find((m) => new RegExp(`${m.slice(0, -1)}\\s*:`, "i").test(part));
    if (mark) return `the ${what} holds ${mark}, which marks the last line of a model's reply`;
  }
  if (!/[A-Za-z0-9]/.test(question)) return "the question has no letter or digit";
  if (!answer.split(/[\s,]+/).some(Boolean)) return "the answer has no word to match";
  const both = `${question}\n${answer}`;
  const lower = both.toLowerCase();
  if (lower.includes("://") || lower.includes("www.")) return "it holds a link";
  if (/@[A-Za-z0-9_]/.test(both)) return "it holds an email address or an @handle";
  const markup = __SCREEN__.markup.find((m) => lower.includes(m));
  if (markup) return `it holds ${markup}, the markup of a chat model's prompt`;
  const words = ` ${lower.replace(/[^a-z0-9]+/g, " ").trim()} `;
  const phrase = __SCREEN__.steering.find((p) => words.includes(` ${p} `));
  if (phrase) return `it holds the words "${phrase}", which instruct a model`;
}

// ---- the rounds: every day at 14:00 UTC from the first one, except Tuesdays (exam night); entries close at 13:50
const MIN = 60_000;
const DAY = 1440 * MIN;
const FIRST = Date.UTC(2026, 11, 3); // Thu 3 Dec 2026
interface Round {
  id: string; // stump-YYYY-MM-DD, the UTC date it opens
  closes: number;
  opens: number;
  drand: number; // the quicknet round whose time is 14:00:00 UTC that day: the key to every question sealed to it
}
/** The round taking questions at `ms`: the first day from the first round that is not a Tuesday and closes later. */
function taking(ms: number): Round {
  let day = Math.max(FIRST, ms - (ms % DAY));
  while (new Date(day).getUTCDay() === 2 || ms >= day + 830 * MIN) day += DAY;
  return { id: `stump-${new Date(day).toISOString().slice(0, 10)}`, closes: day + 830 * MIN, opens: day + 840 * MIN, drand: roundAtOrAfter(day + 840 * MIN) };
}
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** A round's id on chain: the SHA-256 of its id, the way the engine names an exam on chain. */
const onChainId = async (id: string) => "0x" + hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))));

// ---- calls, encoded by hand: every argument one 32-byte word; a bytes argument its offset, then its length, then
// its bytes padded to whole words
const word = (value: string | bigint | number) => (typeof value === "string" ? value.slice(2).toLowerCase() : value.toString(16)).padStart(64, "0");
const encode = {
  balanceOf: (owner: string) => SELECTOR.balanceOf + word(owner),
  allowance: (owner: string, spender: string) => SELECTOR.allowance + word(owner) + word(spender),
  approve: (spender: string, amount: bigint) => SELECTOR.approve + word(spender) + word(amount),
  deadline: (id: string) => SELECTOR.deadline + word(id),
  count: (id: string) => SELECTOR.count + word(id),
  submit: (id: string, sealed: Uint8Array) => SELECTOR.submit + word(id) + word(64) + word(sealed.length) + hex(sealed).padEnd(Math.ceil(sealed.length / 32) * 64, "0"),
};

// ---- the wallet: whatever the browser injects (EIP-1193), on Robinhood Chain
interface Provider {
  request(args: { method: string; params?: unknown[] }): Promise<any>;
  on?(event: string, listener: (value: any) => void): void;
}
const wallet = (window as Window & { ethereum?: Provider }).ethereum;
let account = "";
let onChain = false;

async function node(method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(__NODE__, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const answer = (await response.json()) as { result?: unknown; error?: unknown };
  if (!response.ok || answer.error !== undefined) throw answer.error ?? new Error("the node refused");
  return answer.result;
}
/** A view call that returns one word: through the wallet when it is on Robinhood Chain, else the chain's public node. */
async function read(to: string, data: string): Promise<bigint> {
  const call = { to, data };
  const answer = wallet && onChain ? await wallet.request({ method: "eth_call", params: [call, "latest"] }) : await node("eth_call", [call, "latest"]);
  if (typeof answer !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(answer)) throw new Error("no contract answered");
  return BigInt(answer);
}
const isHash = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
/** An account as a wallet names it, if it is an address (0x and 40 hex digits); otherwise none. */
const address = (value: unknown) => (typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) ? value : "");
/** Stops unless the wallet is on Robinhood Chain right now, with an account: a wallet can switch at any moment. */
async function stillOnChain() {
  onChain = Number(await wallet!.request({ method: "eth_chainId" })) === CHAIN_ID;
  if (!onChain) throw new Stop("Your wallet is on another network now. Switch it back to Robinhood Chain, chain id 4663, then check again. Nothing was sent.");
  if (!account) throw new Stop("Your wallet names no account. Connect it again. Nothing was sent.");
}
async function send(to: string, data: string): Promise<string> {
  await stillOnChain();
  // chainId too, so a wallet that moved to another network refuses the transaction instead of sending it there
  const hash: unknown = await wallet!.request({ method: "eth_sendTransaction", params: [{ from: account, to, data, chainId: CHAIN.chainId }] });
  if (!isHash(hash)) throw new Error("the wallet gave no transaction hash");
  return hash;
}
const txLink = (hash: string) => `<a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noopener">${short(hash)}</a>`;
/** Whether a transaction went through, once it is mined. */
async function mined(hash: string): Promise<boolean> {
  for (let i = 0; i < 180; i++) {
    const receipt = await wallet!.request({ method: "eth_getTransactionReceipt", params: [hash] });
    if (receipt) return receipt.status === "0x1";
    await new Promise((later) => setTimeout(later, 1000));
  }
  throw new Stop(`Transaction ${txLink(hash)} is not mined yet. Look it up on the explorer, then check again.`);
}
async function toChain() {
  try {
    await wallet!.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN.chainId }] });
  } catch (e) {
    // 4902: the wallet does not know the chain yet (some wallets say so inside the error they pass on)
    const code = (e as { code?: number; data?: { originalError?: { code?: number } } } | null) ?? {};
    if (code.code !== 4902 && code.data?.originalError?.code !== 4902) throw e;
    await wallet!.request({ method: "wallet_addEthereumChain", params: [CHAIN] });
  }
  onChain = Number(await wallet!.request({ method: "eth_chainId" })) === CHAIN_ID;
  if (!onChain) throw new Stop("Your wallet is still on another network. Switch it to Robinhood Chain, chain id 4663.");
}

/** A reason to stop that the reader should read as it is. */
class Stop extends Error {}
/** The StumpBox error a failed call carries: wallets and nodes put the revert data in different places. */
function revert(e: any): string | undefined {
  const data = [e?.data, e?.data?.data, e?.data?.originalError?.data, e?.error?.data].find((d) => typeof d === "string" && /^0x[0-9a-fA-F]{8}/.test(d));
  return data && (["Full", "Closed", "BadLength", "BurnFailed"] as const).find((name) => data.slice(0, 10).toLowerCase() === SELECTOR[name]);
}
const FULL = `This round already has its ${PER_ROUND} questions. Nothing was burned.`;

// ---- the form
type Step = "seal" | "soon" | "connect" | "chain" | "approve" | "submit" | "done" | "stuck";
const LABEL: Record<Step, string> = {
  seal: "Seal it",
  soon: "Opens soon",
  connect: "Connect wallet",
  chain: "Switch to Robinhood Chain",
  approve: "Approve 250,000 IGNOT",
  submit: "Burn 250,000 IGNOT and submit",
  done: "Submitted",
  stuck: "Check again",
};
const form = $<HTMLFormElement>("#stump-form");
const q = $<HTMLTextAreaElement>("#q");
const a = $<HTMLInputElement>("#a");
const go = $<HTMLButtonElement>("#go");
const say = $("#say");
let step: Step = "seal";
let busy = false;
let sealed: { round: Round; id: string; bytes: Uint8Array; armored: string } | undefined;
let held: bigint | undefined; // the wallet's IGNOT
let approved = false;
let approveTx = "";
let submitTx = "";
/** A submission was sent and is not known to be mined: nothing may change or send it again until it is. */
const pending = () => !!submitTx && step !== "done";

const chars = (text: string) => [...text.trim()].length; // characters, not UTF-16 units
/** Facts on one line, each kept whole: a line breaks only between them, and never puts the dot first. */
const facts = (...parts: string[]) => parts.map((part, i) => `<span class="whole">${part}${i < parts.length - 1 ? `&nbsp;${DOT.trim()}` : ""}</span>`).join(" ");
const ignot = (units: bigint) => count.format(Number(units / 10n ** 18n));
const tell = (html: string, kind: "" | "ok" | "no" = "") => {
  say.className = kind ? `say ${kind}` : "say";
  say.innerHTML = kind ? icon(kind === "ok") + html : html;
};

function counters() {
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    const n = chars(plain($<HTMLInputElement>(`#${field}`).value)); // as it will be sealed: an ellipsis is three dots
    const shown = $(`#${field}-count`);
    shown.textContent = `${count.format(n)} / ${count.format(max)}`;
    shown.classList.toggle("over", n > max || (n > 0 && n < min));
  }
}

function draw() {
  const round = sealed?.round ?? taking(now());
  const stage = { seal: 0, soon: 1, connect: 1, chain: 1, stuck: -1, approve: 2, submit: 3, done: 4 }[step];
  const walletLine = !BOX
    ? "Opens soon: StumpBox is not deployed yet."
    : !account
      ? "An injected wallet, such as MetaMask, on Robinhood Chain."
      : facts(short(account), ...(onChain ? ["Robinhood Chain", ...(held === undefined ? [] : [`${ignot(held)} IGNOT`])] : ["on another network"]));
  const steps = [
    [
      "Seal",
      sealed
        ? `To drand round ${count.format(sealed.round.drand)} for <span class="whole">${sealed.round.id}</span>: ${count.format(sealed.bytes.length)} of ${count.format(MAX_SEALED)} bytes.<pre>${esc(sealed.armored.split("\n").slice(0, 3).join("\n"))}</pre>`
        : `In this browser, to drand round ${count.format(round.drand)}: the key that exists only at ${utc(round.opens)}.`,
      !!sealed,
    ],
    ["Connect", walletLine, !!account && onChain],
    ["Approve", approveTx ? facts("StumpBox may burn 250,000 IGNOT", txLink(approveTx)) : approved ? "StumpBox may burn 250,000 IGNOT." : "Lets StumpBox burn 250,000 IGNOT, once.", approved],
    [
      "Burn and submit",
      submitTx
        ? facts(step === "done" ? "Burned and submitted" : "Submitting", txLink(submitTx))
        : `250,000 IGNOT to the dead address, the sealed question on chain.${step === "submit" ? ` <strong>The burn is final</strong>, even if the screen withholds your question. At ${utc(round.opens).split(", ")[1]} everything sealed to the round opens to anyone, withheld or not.` : ""}`,
      step === "done",
    ],
  ] as const;
  $("#flow").innerHTML = steps
    .map(([name, line, done], i) => `<li class="${done ? "done" : i === stage ? "now" : ""}"><span class="flow-mark">${done ? icon(true) : i + 1}</span><b>${name}</b><span class="flow-line">${line}</span></li>`)
    .join("");
  go.textContent = LABEL[step];
  go.disabled = busy || step === "soon" || step === "done";
  q.readOnly = a.readOnly = busy || pending();
}

/** Where a submission stands, from what the wallet and the chain say now. */
async function next(): Promise<Step> {
  if (pending()) return "stuck"; // waited for, never sent twice
  if (!sealed) return "seal";
  if (!BOX) return "soon";
  if (!wallet) throw new Stop("No wallet in this browser. Install one, such as MetaMask, or open this page in your wallet's own browser.");
  if (!account) return "connect";
  if (!onChain) return "chain";
  if (now() >= sealed.round.closes) throw closed();
  const [balance, allowance, taken, closes] = await Promise.all([
    read(__TOKEN__, encode.balanceOf(account)),
    read(__TOKEN__, encode.allowance(account, BOX)),
    read(BOX, encode.count(sealed.id)),
    read(BOX, encode.deadline(sealed.id)),
  ]);
  held = balance;
  approved = allowance >= BURN;
  if (taken >= BigInt(PER_ROUND)) throw new Stop(FULL);
  if (closes === 0n) throw new Stop(`Entries for ${sealed.round.id} are not open yet. Check again later.`);
  if (Number(closes) * 1000 <= now()) throw closed();
  if (balance < BURN) throw new Stop(`Not enough IGNOT. This wallet holds ${ignot(balance)}, and a question burns 250,000.`);
  return approved ? "submit" : "approve";
}
/** Entries for the sealed question's round have closed: it is sealed again, for the next round, before it can go. */
function closed() {
  const round = sealed!.round;
  sealed = undefined;
  return new Stop(`Entries for ${round.id} closed at 13:50 UTC. Seal it again and it goes to the next round. Nothing was burned.`, { cause: "seal" });
}

async function act() {
  switch (step) {
    case "seal": {
      const question = plain(q.value.trim());
      const answer = plain(a.value.trim());
      [q.value, a.value] = [question, answer]; // the fields show what is checked and sealed, to the character
      if (chars(question) < LIMITS.q[0] || chars(question) > LIMITS.q[1]) throw new Stop("The question needs 10 to 1,000 characters.", { cause: "seal" });
      if (chars(answer) < LIMITS.a[0] || chars(answer) > LIMITS.a[1]) throw new Stop("Your answer needs 1 to 80 characters.", { cause: "seal" });
      const why = withheldFor(question, answer);
      if (why) throw new Stop(`Not sealed: the screen would withhold it, and its burn would stand. ${esc(sentence(why))}`, { cause: "seal" });
      tell("Sealing...");
      const round = taking(now());
      // Sealing needs nobody: the round's public key is known in advance, and nothing leaves this page.
      const [{ seal }, id] = await Promise.all([engine(), onChainId(round.id)]);
      const armored = seal(new TextEncoder().encode(JSON.stringify({ v: 1, q: question, a: answer })), round.drand);
      const bytes = new TextEncoder().encode(armored);
      if (bytes.length > MAX_SEALED)
        throw new Stop(`Sealed, it is ${count.format(bytes.length)} bytes, over StumpBox's limit of ${count.format(MAX_SEALED)}. Shorten the question.`, { cause: "seal" });
      sealed = { round, id, bytes, armored };
      return `Sealed. Nobody can read it before ${utc(round.opens)}, us included.${BOX ? "" : " Submissions open soon: StumpBox is not deployed yet."}`;
    }
    case "connect": {
      if (!wallet) return "";
      account = address((await wallet.request({ method: "eth_requestAccounts" }))?.[0]);
      onChain = Number(await wallet.request({ method: "eth_chainId" })) === CHAIN_ID;
      return "";
    }
    case "chain":
      await toChain();
      return "";
    case "approve": {
      approveTx = await send(__TOKEN__, encode.approve(BOX!, BURN));
      tell(facts("Approving", txLink(approveTx)));
      draw();
      if (await mined(approveTx)) return "Approved. Now burn and submit.";
      const failed = approveTx;
      approveTx = "";
      throw new Stop(`The approval ${txLink(failed)} failed on chain.`);
    }
    case "submit": {
      const data = encode.submit(sealed!.id, sealed!.bytes);
      // the same call, simulated first on Robinhood Chain: a full or closed round is refused here, before anything is signed
      await stillOnChain();
      await wallet!.request({ method: "eth_call", params: [{ from: account, to: BOX, data }, "latest"] });
      submitTx = await send(BOX!, data);
      tell(facts("Submitting", txLink(submitTx)));
      draw();
      return landed();
    }
    case "stuck":
      return submitTx ? landed() : ""; // a submission already sent is waited for, never sent twice
    default:
      return "";
  }
}
/** The submission sent from this page, once it is mined. */
async function landed() {
  if (!(await mined(submitTx))) {
    const failed = submitTx;
    submitTx = "";
    throw new Stop(`The submission ${txLink(failed)} failed on chain, so nothing was burned.`);
  }
  step = "done";
  void readCount();
  const round = sealed!.round;
  return `Submitted to ${round.id}. It opens ${utc(round.opens)} (${local(round.opens)} your time), and its answers land on this page.`;
}

/** What went wrong, in words, and the step to stand on after it. */
function explain(e: unknown): Step {
  if (e instanceof Stop) {
    tell(e.message, "no");
    return e.cause === "seal" ? "seal" : "stuck";
  }
  if ((e as { code?: number })?.code === 4001) {
    tell("You turned it down in your wallet. Nothing was sent.", "no");
    return step;
  }
  switch (revert(e)) {
    case "Full":
      tell(FULL, "no");
      return "stuck";
    case "Closed":
      return explain(closed());
    case "BadLength":
      tell(`StumpBox refused the length of the sealed question. Nothing was burned.`, "no");
      return "seal";
    case "BurnFailed":
      tell("The burn failed: the wallet needs 250,000 IGNOT, and StumpBox's approval for them. Nothing was submitted.", "no");
      return "stuck";
  }
  const words = (e as { message?: unknown })?.message;
  tell(`That did not go through${typeof words === "string" && words ? `: ${esc(words.slice(0, 200))}` : "."}`, "no");
  return step;
}

async function settle(done = "") {
  try {
    if (step !== "done") step = await next();
    if (done) tell(done, "ok");
    else if (step === "chain") tell("Your wallet is on another network. Switch it to Robinhood Chain to go on.", "no");
    else tell("");
  } catch (e) {
    step = explain(e);
  }
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (busy) return;
  busy = true;
  draw();
  try {
    await settle(await act());
  } catch (error) {
    step = explain(error);
  }
  busy = false;
  draw();
});
// a change to what is sealed makes a new seal; while a submission is on its way the form stays as it was sent
form.addEventListener("input", () => {
  counters();
  if (pending() || (!sealed && step !== "done")) return;
  sealed = undefined;
  approveTx = submitTx = "";
  step = "seal";
  tell("");
  draw();
});
// the wallet's own changes, made in the wallet
const rethink = async () => {
  if (busy || step === "done" || pending()) return draw();
  await settle();
  draw();
};
wallet?.on?.("accountsChanged", (accounts: string[]) => {
  account = address(accounts?.[0]);
  void rethink();
});
wallet?.on?.("chainChanged", (id: string) => {
  onChain = Number(id) === CHAIN_ID;
  void rethink();
});
// a wallet that has already let this site see its account is shown connected, without asking again
if (wallet && BOX)
  void Promise.all([wallet.request({ method: "eth_accounts" }), wallet.request({ method: "eth_chainId" })])
    .then(([accounts, id]: [string[], string]) => {
      account = address(accounts?.[0]);
      onChain = Number(id) === CHAIN_ID;
      draw();
    })
    .catch(() => {});

counters();
draw();

// ---- the round taking questions, live: its count from StumpBox, the time left from the clock
const live = { date: $("#live-date"), round: $("#live-round"), left: $("#live-left"), closes: $("#live-closes"), n: $("#live-n"), meter: $("#live-meter"), state: $("#live-state") };
let shown: Round | undefined;
let taken: number | undefined;
let deadline: number | undefined; // StumpBox's, in ms: 0 while it takes no question for the round
/** When entries close: at 13:50 UTC as planned, or at StumpBox's deadline once it is read, set and earlier (this page
 * seals for the next round from 13:50 UTC on, whatever the deadline says). */
const closing = (round: Round) => (deadline ? Math.min(deadline, round.closes) : round.closes);
function drawCount() {
  live.n.textContent = !BOX ? "0" : taken === undefined ? "..." : String(taken); // without a StumpBox nobody can have submitted
  live.meter.innerHTML = Array.from({ length: PER_ROUND }, (_, i) => `<i${taken !== undefined && i < taken ? ' class="in"' : ""}></i>`).join("");
  live.state.textContent = !BOX
    ? "Submissions open soon."
    : taken === undefined
      ? "Reading StumpBox..."
      : taken >= PER_ROUND
        ? "Full. The next round takes questions after this one closes."
        : deadline === 0
          ? taken
            ? "Closed: StumpBox takes no more questions for this round."
            : "Not open yet: StumpBox takes no question for this round yet."
          : `${PER_ROUND - taken} ${PER_ROUND - taken === 1 ? "place" : "places"} left`;
  if (!shown) return;
  const closes = closing(shown);
  live.closes.innerHTML = facts(`at ${utc(closes).split(", ")[1]}`, `${local(closes).slice(4)} your time`);
  live.left.textContent = countdown(closes - now());
}
async function readCount() {
  const round = shown;
  if (!BOX || !round) return drawCount();
  try {
    const id = await onChainId(round.id);
    const [n, closes] = await Promise.all([read(BOX, encode.count(id)), read(BOX, encode.deadline(id))]);
    if (round === shown) [taken, deadline] = [Number(n), Number(closes) * 1000];
  } catch {
    if (round === shown) taken = deadline = undefined;
    live.state.textContent = "StumpBox did not answer. The count comes back when it does.";
    return;
  }
  drawCount();
}
function tick() {
  const round = taking(now());
  if (round.id !== shown?.id) {
    shown = round;
    taken = deadline = undefined;
    const [day, time] = utc(round.opens).split(", ");
    live.date.textContent = day!;
    live.round.innerHTML = facts(round.id, `opens ${time}`, `drand round ${count.format(round.drand)}`);
    drawCount();
    void readCount();
    if (!busy && !sealed) draw(); // the seal step names the round it will seal to
  }
  live.left.textContent = countdown(closing(round) - now());
}
tick();
setInterval(tick, 1000);
setInterval(() => document.hidden || void readCount(), 20_000);

// ---- past rounds, from the round runner's files (crates/ignot-core/src/stump.rs: Round, RoundResults). vite.config.ts
// reads both as strictly as an exam's files and lists the rounds; the page only joins them and draws them. Below is
// what it reads of them; the whole shapes are in vite.config.ts.
interface Published {
  id: string;
  opens: number;
  submissions: number; // withheld ones included
  stumped: number;
  withheld: number;
  files: string[];
}
interface Submission {
  txHash: string;
  submitter: string;
  verdict: "passed" | "withheld";
  reason?: "format" | "content" | "duplicate" | "full" | null;
  detail?: string | null; // the rule it failed, in a few words
  questionId?: string | null; // q01 to q10, once it passed
}
interface RoundFile {
  id: string;
  submissions: Submission[]; // in the order they were made
}
interface ModelAnswer {
  model: string;
  extracted: string;
  correct: boolean; // the author's answer
  error?: string | null;
}
interface QuestionResult {
  id: string;
  question: string;
  answer: string; // the author's: the key
  answers: ModelAnswer[];
  correct: number; // how many models gave the author's answer
  stumped: boolean; // none did, though every one replied
}
interface ResultsFile {
  id: string;
  questions: QuestionResult[]; // the ones that passed the screen
}
/** One submission as the page draws it: its question and what the panel answered, or why it was withheld. */
interface Row {
  n: number; // its place in the round, from 1, as the screen's reasons count them
  tx: string;
  submitter: string;
  withheld?: { reason: string; detail: string };
  result?: QuestionResult;
}

/** The page's view of a round: every submission in the order it was made, joined with what the panel answered. */
function rows(sent: RoundFile, results: ResultsFile): Row[] {
  const ran = new Map(results.questions.map((q) => [q.id, q]));
  return sent.submissions.map((s, i) => {
    const result = s.verdict === "passed" && s.questionId ? ran.get(s.questionId) : undefined;
    const row = { n: i + 1, tx: s.txHash, submitter: s.submitter };
    return result ? { ...row, result } : { ...row, withheld: { reason: s.reason ?? "format", detail: s.detail ?? "" } };
  });
}

const WHY: Record<string, string> = {
  format: "it is not one question and one answer of the form this page seals",
  content: "what it says may not go to the panel",
  duplicate: "an earlier submission asks the same question",
  full: "the round had its ten questions already",
};
const cut = (text: string, n: number) => ([...text].length > n ? [...text].slice(0, n).join("") + "..." : text);
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1) + ".";
function card(row: Row) {
  const q = row.result;
  const head = q
    ? `${q.stumped ? `<span class="tag stumped">stumped</span>` : ""}<span>${facts(esc(q.id), `${q.correct} of ${q.answers.length} matched`)}</span>`
    : `<span class="tag withheld">withheld: ${esc(row.withheld!.reason)}</span><span>no model saw it</span>`;
  const body = q
    ? `<p class="sq-text">${esc(q.question)}</p><p class="sq-key">The author's answer: <b>${esc(q.answer)}</b></p>` +
      (q.stumped ? `<p class="sq-note">No model gave this answer. ignot does not check the author's answer: a wrong one marks every model wrong.</p>` : "") +
      `<ul class="sq-models">${q.answers
        .map((x) => `<li class="${x.correct ? "right" : "wrong"}">${icon(x.correct)}<b>${modelName(x.model)}</b><span>${x.error || !x.extracted.trim() ? "no answer" : esc(cut(x.extracted, 80))}</span></li>`)
        .join("")}</ul>`
    : `<p class="sq-why">${esc(sentence(row.withheld!.detail || (WHY[row.withheld!.reason] ?? "it did not pass the screen")))} Its burn stands.</p>`;
  return (
    `<article class="sq${q?.stumped ? " is-stumped" : ""}"><p class="sq-head"><b>#${row.n}</b>${head}</p>` +
    body +
    `<p class="sq-foot">${facts(`from ${short(row.submitter)}`, `<a href="${EXPLORER}/tx/${row.tx}" target="_blank" rel="noopener">its transaction</a>`)}</p></article>`
  );
}

async function load(round: Published, body: HTMLElement) {
  const file = (name: string) =>
    fetch(round.files.find((f) => f.endsWith(`/${name}`))!).then((r) => {
      if (!r.ok) throw new Error(`${name} did not load`);
      return r.json();
    });
  try {
    // a round in which no submission passed the screen is never put to the panel, and has no results
    const ran = round.files.some((f) => f.endsWith("/results.json"));
    const [sent, results] = (await Promise.all([file("submissions.json"), ran ? file("results.json") : { id: round.id, questions: [] }])) as [RoundFile, ResultsFile];
    body.innerHTML =
      rows(sent, results).map(card).join("") +
      `<p class="round-files">Every file of the round: ${round.files.map((f) => `<a href="${esc(f)}">${esc(f.slice(`/exams/${round.id}/`.length))}</a>`).join(", ")}</p>`;
  } catch {
    body.innerHTML = `<p class="say no">${icon(false)}This round's files did not load. Reload the page to try again.</p>`;
  }
}

const past = __STUMPS__.rounds.filter((r) => r.opens <= now()).reverse();
const list = $("#rounds");
if (!past.length) {
  const first = taking(FIRST).opens;
  list.outerHTML = `<p class="empty">${now() < first ? `The first round runs ${utc(first)}.` : "No round has been published yet."} Its questions, their keys and every model's answer land here.</p>`;
} else {
  list.innerHTML = past
    .map(
      (r, i) =>
        `<li><details${i ? "" : " open"}><summary><b>${utc(r.opens).split(", ")[0]}</b><span>${r.id}</span>` +
        `<span class="tally">${facts(`${r.submissions} ${r.submissions === 1 ? "question" : "questions"}`, `${r.stumped} stumped`, ...(r.withheld ? [`${r.withheld} withheld`] : []))}</span></summary>` +
        `<div class="round-body"><p class="say">Loading the round...</p></div></details></li>`,
    )
    .join("");
  list.querySelectorAll("details").forEach((details, i) => {
    const body = details.querySelector<HTMLElement>(".round-body")!;
    let loaded = false;
    const open = () => {
      if (loaded || !details.open) return;
      loaded = true;
      void load(past[i]!, body);
    };
    details.addEventListener("toggle", open);
    open();
  });
}
