import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const here = import.meta.dirname;
// The exam folders of this repository, or another set of them for a preview (IGNOT_EXAMS=/some/folder).
const examsDir = resolve(process.env.IGNOT_EXAMS ?? resolve(here, "../exams"));

// The token's address, from the one line that sets it (src/nav.ts), so the pages name it without a script.
function tokenAddress(): string {
  const ca = readFileSync(resolve(here, "src/nav.ts"), "utf8").match(/^const CA = "(0x[0-9a-fA-F]{40}|)";/m)?.[1];
  if (ca === undefined) throw new Error('src/nav.ts must set CA to the token\'s address (0x and 40 hex digits) or to ""');
  return ca;
}

// Every page shares one header and one footer: <!--part:name--> becomes parts/name.html when a page is served or built.
// Then the token: until its address is set, <!--token-->...<!--/token--> is dropped and <!--no-token-->...<!--/no-token-->
// is kept, so the pages say what they said before it; once it is set, the reverse, <!--ca--> becomes the address and
// <!--ca-end--> its last four digits (a phone shows the address cut in the middle: its start, then these).
const parts: Plugin = {
  name: "parts",
  transformIndexHtml: {
    order: "pre",
    handler: (html) => {
      const ca = tokenAddress();
      const page = html
        .replace(/<!--part:([a-z-]+)-->/g, (_, name: string) => readFileSync(resolve(here, "parts", `${name}.html`), "utf8"))
        .replace(/<!--(no-token|token)-->([\s\S]*?)<!--\/\1-->/g, (_, when: string, body: string) => ((when === "token") === (ca !== "") ? body : ""))
        .replaceAll("<!--ca-->", ca)
        .replaceAll("<!--ca-end-->", ca.slice(-4));
      if (/<!--\/?(no-)?token-->/.test(page)) throw new Error("a <!--token--> or <!--no-token--> marker has no end");
      return page;
    },
  },
};

// ---- what an exam's folder may hold
// The pages draw these files into HTML and the site republishes them, so the build reads them as strictly as the
// engine does: every field has the kind and the form it must have, and a file holds nothing else. A folder that
// does not fit stops the build; it is never drawn.
type Shape = (value: unknown) => boolean;
const whole: Shape = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
const text: Shape = (v) => typeof v === "string";
const flag: Shape = (v) => typeof v === "boolean";
const like = (pattern: RegExp): Shape => (v) => typeof v === "string" && pattern.test(v);
const maybe = (shape: Shape): Shape => (v) => v === undefined || shape(v);
const orNull = (shape: Shape): Shape => (v) => v === null || shape(v);
const list = (shape: Shape): Shape => (v) => Array.isArray(v) && v.every(shape);
const object = (fields: Record<string, Shape>): Shape => (v) =>
  typeof v === "object" &&
  v !== null &&
  !Array.isArray(v) &&
  Object.keys(v).every((key) => Object.hasOwn(fields, key)) &&
  Object.entries(fields).every(([key, shape]) => shape((v as Record<string, unknown>)[key]));

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const hash = like(/^0x[0-9a-f]{64}$/);
const word = like(/^[A-Za-z0-9._-]{1,64}$/);
const line = like(/^[^\u0000-\u001f\u007f]{1,200}$/u);
const model = like(/^[!-~]{1,200}$/);
const track = like(/^(same-budget|unlimited)$/);
const question = like(/^q[0-9]{2,3}$/);
const moment = like(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/);
const generator = object({ name: word, version: word, commit: word });
const tx = like(/^0x[0-9a-fA-F]{64}$/);

const MANIFEST = object({
  format: whole,
  name: word,
  id: like(ID),
  examId: hash,
  title: line,
  openAt: moment,
  openRound: whole,
  drandChain: like(/^[0-9a-f]{64}$/),
  ciphertextSha256: hash,
  plaintextSha256: hash,
  questionCount: whole,
  generator,
  chain: maybe(object({ chainId: whole, contract: like(/^0x[0-9a-fA-F]{40}$/), sealTx: maybe(tx), publishTx: maybe(tx) })),
});
const EXAM = object({
  format: whole,
  id: like(ID),
  title: line,
  createdAt: moment,
  generator,
  seed: text,
  mix: list(object({ kind: word, level: whole, count: whole })),
  questions: list(object({ id: question, kind: word, level: whole, prompt: text, answer: text, grade: word })),
});
const ANSWERS = object({
  format: whole,
  examId: like(ID),
  model,
  records: list(
    object({
      model,
      track,
      questionId: question,
      raw: text,
      extracted: text,
      correct: flag,
      costNanoUsd: whole,
      promptTokens: whole,
      completionTokens: whole,
      maxTokens: whole,
      latencyMs: whole,
      finishReason: orNull(text),
      host: maybe(like(/^[ -~]{1,100}$/)),
      error: maybe(text),
    }),
  ),
});
const RESULTS = object({
  format: whole,
  examId: like(ID),
  budgetNanoUsd: whole,
  tracks: list(object({ track, models: list(object({ model, correct: whole, total: whole, costNanoUsd: whole, costPerCorrectNanoUsd: orNull(whole) })) })),
  leafCount: whole,
  resultsRoot: hash,
});

// A file's content once its shape has been checked: from here on it is used as what the shape says it is.
function read(dir: string, name: string, shape: Shape): any {
  const value: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
  if (!shape(value)) throw new Error(`${join(dir, name)} cannot be published: a field is missing, unknown or of the wrong kind`);
  return value;
}

// drand quicknet: round 1 at this second, one round every 3 seconds.
const roundTime = (round: number) => (1692803367 + (round - 1) * 3) * 1000;

// One exam's folder as the site publishes it: the manifest and the sealed file always; the opened exam, the
// answers and the results only once the round has passed. Nothing else in a folder is read or published, and
// what an exam cannot show yet is not shown, whatever its folder holds.
function folder(id: string) {
  const dir = join(examsDir, id);
  const manifest = read(dir, "manifest.json", MANIFEST);
  if (manifest.id !== id) throw new Error(`${dir} holds the exam ${manifest.id}: a folder is named after its exam`);
  const opened = roundTime(manifest.openRound) <= Date.now();
  const has = (name: string) => opened && existsSync(join(dir, name));
  const answers = has("answers")
    ? readdirSync(join(dir, "answers"))
        .filter((name) => /^[A-Za-z0-9._-]+\.json$/.test(name))
        .sort()
    : [];
  if (has("exam.json")) read(dir, "exam.json", EXAM);
  for (const name of answers) read(join(dir, "answers"), name, ANSWERS);
  const results = has("results.json") ? read(dir, "results.json", RESULTS) : null;
  const files = ["manifest.json", "exam.age", ...(has("exam.json") ? ["exam.json"] : []), ...(results ? ["results.json"] : []), ...answers.map((name) => `answers/${name}`)];
  return { id, dir, manifest, results, files };
}
// A Stump round's folder (below) is not an exam, whatever it holds: it is never listed as one.
const folders = () =>
  readdirSync(examsDir)
    .filter((id) => ID.test(id) && !STUMP_ID.test(id) && existsSync(join(examsDir, id, "manifest.json")))
    .sort()
    .map(folder);

// ---- Stump: a round's folder, exams/stump-YYYY-MM-DD, as the round runner writes it after the round
// (crates/ignot-core/src/stump.rs: Round, RoundResults): submissions.json, answers/ and results.json. Read as strictly
// as an exam's, and published only once the round has passed. fixtures/ holds a sample for the dev server only.
const STUMP_ID = /^stump-[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const address = like(/^0x[0-9a-fA-F]{40}$/);
const opt = (shape: Shape) => maybe(orNull(shape)); // what the engine reads as an Option: null, or left out
const STUMP_SUBMISSIONS = object({
  format: whole,
  id: like(STUMP_ID),
  examId: hash,
  openAt: moment,
  openRound: whole,
  drandChain: like(/^[0-9a-f]{64}$/),
  chain: object({ chainId: whole, contract: address, fromBlock: whole, toBlock: whole }),
  rules: word,
  contentModel: opt(model),
  submissions: list(
    object({
      txHash: tx,
      blockNumber: whole,
      logIndex: whole,
      submitter: address,
      ciphertextHash: tx,
      verdict: like(/^(passed|withheld)$/),
      reason: opt(like(/^(format|content|duplicate|full)$/)),
      detail: opt(line), // the rule it failed, in a few words
      questionId: opt(question),
      contentCheck: opt(like(/^(safe|flagged|no-verdict|refused)$/)),
      plaintext: opt(text), // only when it passed: a withheld text is not published again
      ciphertext: like(/^0x(?:[0-9a-fA-F]{2}){1,4096}$/),
    }),
  ),
});
const STUMP_RESULTS = object({
  format: whole,
  id: like(STUMP_ID),
  budgetNanoUsd: whole,
  questions: list(
    object({
      id: question,
      txHash: tx,
      submitter: address,
      question: text,
      answer: text, // the author's: the key
      answers: list(object({ model, extracted: text, correct: flag, costNanoUsd: whole, error: opt(text) })),
      correct: whole, // how many models gave the author's answer
      stumped: flag, // none did, though every one replied
    }),
  ),
  models: list(object({ model, correct: whole, total: whole, costNanoUsd: whole, costPerCorrectNanoUsd: opt(whole) })),
  totals: object({ submissions: whole, withheld: whole, questions: whole, stumped: whole, answers: whole, correct: whole, costNanoUsd: whole }),
  leafCount: whole,
  resultsRoot: hash,
});
const stumpOpens = (id: string) => Date.parse(`${id.slice(6)}T14:00:00Z`);
const fixtures = resolve(here, "fixtures");
let serving = false; // the dev server: the only place the fixtures are read

function stump(root: string, id: string) {
  const dir = join(root, id);
  const round = read(dir, "submissions.json", STUMP_SUBMISSIONS);
  const passed = round.submissions.filter((s: any) => s.verdict === "passed").map((s: any) => `${s.questionId} ${s.txHash}`.toLowerCase());
  // A round whose questions the panel has not answered yet is not shown. One in which no submission passed the screen
  // is never put to the panel: submissions.json is all it has.
  const ran = existsSync(join(dir, "results.json"));
  if (!ran && passed.length) return undefined;
  const results = ran ? read(dir, "results.json", STUMP_RESULTS) : { id, questions: [] };
  // The page joins the two files: each question that passed the screen has its results, under the same id and
  // transaction, and nothing else has any. The rest the engine checks (ignot verify).
  const problem =
    round.id !== id || results.id !== id
      ? "is named after another round"
      : round.examId !== "0x" + createHash("sha256").update(id).digest("hex")
        ? "names another on-chain id than the hash of the round's id"
        : passed.join() !== results.questions.map((q: any) => `${q.id} ${q.txHash}`.toLowerCase()).join()
          ? "has results that are not the questions that passed its screen"
          : results.questions.some((q: any) => q.correct !== q.answers.filter((a: any) => a.correct).length || (q.stumped && q.correct > 0))
            ? "counts a question's right answers wrong, or calls one stumped that a model got right"
            : "";
  if (problem) throw new Error(`${dir} ${problem}`);
  const answers = ran && existsSync(join(dir, "answers")) ? readdirSync(join(dir, "answers")).filter((name) => /^[A-Za-z0-9._-]+\.json$/.test(name)).sort() : [];
  for (const name of answers) read(join(dir, "answers"), name, ANSWERS);
  const counts = { submissions: round.submissions.length, stumped: results.questions.filter((q: any) => q.stumped).length, withheld: round.submissions.length - passed.length };
  return { id, dir, opens: stumpOpens(id), ...counts, files: ["submissions.json", ...(ran ? ["results.json"] : []), ...answers.map((name) => `answers/${name}`)] };
}
function stumps() {
  const ids = (root: string) => (existsSync(root) ? readdirSync(root).filter((id) => STUMP_ID.test(id) && existsSync(join(root, id, "submissions.json"))) : []);
  const real = ids(examsDir).filter((id) => stumpOpens(id) <= Date.now());
  const dev = serving ? ids(fixtures).filter((id) => !real.includes(id)) : [];
  return [...real.map((id) => stump(examsDir, id)), ...dev.map((id) => stump(fixtures, id))]
    .filter((round) => round !== undefined)
    .sort((a, b) => a.opens - b.opens);
}
// The screen's rules that need no model, from the round runner's own source, so that the page can refuse to seal a
// question the screen would withhold (its burn would stand) and can never drift from the runner.
function stumpScreen(): string {
  const source = readFileSync(resolve(here, "../crates/ignot-core/src/stump.rs"), "utf8");
  const words = (name: string) => {
    const [, size, body] = source.match(new RegExp(`const ${name}: \\[&str; (\\d+)\\] = \\[([\\s\\S]*?)\\];`)) ?? [];
    const found = [...(body ?? "").matchAll(/"([^"\\]*)"/g)].map((m) => m[1]!);
    if (!size || found.length !== Number(size)) throw new Error(`${name} was not found in crates/ignot-core/src/stump.rs`);
    return found;
  };
  // each ('\u{2019}', "'"): a character phones type, and the ASCII the screen reads it as
  const [, size, body] = source.match(/const SMART_PUNCTUATION: \[\(char, &str\); (\d+)\] = \[([\s\S]*?)\];/) ?? [];
  const smart = [...(body ?? "").matchAll(/\('\\u\{([0-9a-f]{1,6})\}', "((?:[^"\\]|\\.)*)"\)/g)].map((m) => [String.fromCodePoint(parseInt(m[1]!, 16)), m[2]!.replace(/\\(.)/g, "$1")]);
  if (!size || smart.length !== Number(size)) throw new Error("SMART_PUNCTUATION was not found in crates/ignot-core/src/stump.rs");
  return JSON.stringify({ marks: words("MARKS"), anyCaseMarks: words("ANY_CASE_MARKS"), steering: words("STEERING"), markup: words("CHAT_MARKUP"), smart: Object.fromEntries(smart) });
}
// The rounds as the page and scripts read them (/api/stumps.json), like the exams' index: only what the folders hold.
const stumpIndex = () => JSON.stringify({ rounds: stumps().map(({ dir, ...round }) => ({ ...round, files: round.files.map((name) => `/exams/${round.id}/${name}`) })) }, null, 2) + "\n";

// ---- what the Stump page sends to the chain: each call's selector, the first four bytes of the Keccak-256 of its
// signature, worked out here from the signatures, never typed in. Those StumpBox's own source declares are checked
// against it; once the page's StumpBox address is set (src/stump.ts), a call the contract does not declare stops the build.
const STUMP_CALLS = {
  balanceOf: "balanceOf(address)",
  allowance: "allowance(address,address)",
  approve: "approve(address,uint256)",
  submit: "submit(bytes32,bytes)",
  deadline: "deadline(bytes32)",
  count: "submissions(bytes32)", // the questions a round has taken so far
  Full: "Full()",
  Closed: "Closed()",
  BadLength: "BadLength()",
  BurnFailed: "BurnFailed()",
};
const TOKEN_CALLS = ["balanceOf", "allowance", "approve"]; // the token's, ERC-20's own

/** Keccak-256 as Ethereum uses it (Node has SHA3-256, whose padding differs). The tables are derived as FIPS 202 defines them. */
function keccak256(text: string): string {
  const M = (1n << 64n) - 1n;
  const rotl = (v: bigint, n: number) => ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M;
  const offsets: number[] = Array(25).fill(0);
  for (let t = 0, x = 1, y = 0; t < 24; t++) {
    offsets[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64;
    [x, y] = [y, (2 * x + 3 * y) % 5];
  }
  const constants: bigint[] = [];
  for (let i = 0, r = 1; i < 24; i++) {
    let c = 0n;
    for (let j = 0; j < 7; j++) {
      if (r & 1) c |= 1n << BigInt((1 << j) - 1);
      r = r & 0x80 ? (r << 1) ^ 0x171 : r << 1; // x^8 + x^6 + x^5 + x^4 + 1
    }
    constants.push(c);
  }
  const rate = 136;
  const bytes = new TextEncoder().encode(text);
  const padded = new Uint8Array((Math.floor(bytes.length / rate) + 1) * rate);
  padded.set(bytes);
  padded[bytes.length]! ^= 0x01;
  padded[padded.length - 1]! ^= 0x80;
  const a: bigint[] = Array(25).fill(0n);
  for (let at = 0; at < padded.length; at += rate) {
    for (let i = 0; i < rate / 8; i++) for (let b = 7; b >= 0; b--) a[i] = a[i]! ^ (BigInt(padded[at + i * 8 + b]!) << BigInt(8 * b));
    for (const constant of constants) {
      const c = [0, 1, 2, 3, 4].map((x) => a[x]! ^ a[x + 5]! ^ a[x + 10]! ^ a[x + 15]! ^ a[x + 20]!);
      for (let i = 0; i < 25; i++) a[i] = a[i]! ^ c[(i + 4) % 5]! ^ rotl(c[(i + 1) % 5]!, 1);
      const b: bigint[] = Array(25);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(a[x + 5 * y]!, offsets[x + 5 * y]!);
      for (let i = 0; i < 25; i++) a[i] = b[i]! ^ (~b[(i % 5 === 4 ? i - 4 : i + 1)]! & b[i % 5 >= 3 ? i - 3 : i + 2]!);
      a[0] = a[0]! ^ constant;
    }
  }
  return "0x" + a.slice(0, 4).map((lane) => Array.from({ length: 8 }, (_, k) => ((lane >> BigInt(8 * k)) & 0xffn).toString(16).padStart(2, "0")).join("")).join("");
}

/** Every signature a Solidity source declares: functions, errors, and the getters of its public variables. */
function declared(source: string): Set<string> {
  const types = (params: string) => params.split(",").map((p) => p.trim().split(/\s+/)[0]).filter(Boolean).join(",");
  return new Set([
    ...[...source.matchAll(/\b(?:function|error)\s+(\w+)\s*\(([^)]*)\)/g)].map((m) => `${m[1]}(${types(m[2]!)})`),
    ...[...source.matchAll(/\bmapping\s*\(\s*(\w+)[^;]*?\)\s+public\s+(\w+)\s*;/g)].map((m) => `${m[2]}(${m[1]})`),
    ...[...source.matchAll(/^\s*\w+\s+public\s+(?:immutable\s+|constant\s+)?(\w+)\s*[;=]/gm)].map((m) => `${m[1]}()`),
  ]);
}

function stumpSelectors(): string {
  // the hash is checked against two digests everyone knows (the engine's own test pins the second)
  if (keccak256("") !== "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470" || keccak256("Transfer(address,address,uint256)") !== "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")
    throw new Error("keccak256 in vite.config.ts is wrong");
  const box = readFileSync(resolve(here, "src/stump.ts"), "utf8").match(/^const STUMPBOX: string \| null = (null|"0x[0-9a-fA-F]{40}");/m)?.[1];
  if (box === undefined) throw new Error('src/stump.ts must set STUMPBOX to null or to the contract\'s address (0x and 40 hex digits)');
  // The round runner reads questions only from the StumpBox the engine trusts (STUMP_BOX in chain.rs). A page that sent
  // them anywhere else would have its readers burn tokens for questions no round ever reads.
  const trusted = readFileSync(resolve(here, "../crates/ignot-core/src/chain.rs"), "utf8").match(/pub const STUMP_BOX: Option<Record> =\s*([^;]*);/)?.[1];
  if (trusted === undefined) throw new Error("STUMP_BOX was not found in crates/ignot-core/src/chain.rs");
  const engineBox = /chain_id:\s*4663\b/.test(trusted) ? (trusted.match(/0x[0-9a-fA-F]{40}/)?.[0].toLowerCase() ?? null) : null;
  const pageBox = box === "null" ? null : box.slice(1, -1).toLowerCase();
  if (engineBox !== pageBox) {
    const say = `the Stump page sends questions to ${pageBox ?? "no StumpBox"}, and the engine reads them from ${engineBox ?? "none on chain 4663"} (STUMP_BOX in crates/ignot-core/src/chain.rs)`;
    if (pageBox) throw new Error(say);
    console.warn(`warning: ${say}`);
  }
  const source = declared(readFileSync(resolve(here, "../contracts/src/StumpBox.sol"), "utf8"));
  const missing = Object.entries(STUMP_CALLS).filter(([name, signature]) => !TOKEN_CALLS.includes(name) && !source.has(signature)).map(([, signature]) => signature);
  if (missing.length) {
    const say = `the Stump page calls ${missing.join(", ")}, which contracts/src/StumpBox.sol does not declare`;
    if (box !== "null") throw new Error(say);
    console.warn(`warning: ${say} (allowed while the page's StumpBox address is null)`);
  }
  return JSON.stringify(Object.fromEntries(Object.entries(STUMP_CALLS).map(([name, signature]) => [name, keccak256(signature).slice(0, 10)])));
}

// The folders are published as they are under /exams/, with one index at /api/exams.json, so a script can read
// what the pages read. Nothing here is computed: the index only lists what the folders hold.
function index(): string {
  const exams = folders().map(({ id, manifest, results, files }) => ({ manifest, results, files: files.map((name) => `/exams/${id}/${name}`) }));
  return JSON.stringify({ exams }, null, 2) + "\n";
}
// What the home page draws from the latest exam that has been opened and run: every question's kind and level, a
// sample of the first question of each kind, and every run's answers as one letter a question (r right, w wrong,
// n no answer) with what each cost. Nothing is judged here: the letters repeat what the answer files say.
function sheet(): string {
  const run = folders()
    .filter(({ files }) => files.includes("exam.json") && files.some((name) => name.startsWith("answers/")))
    .sort((a, b) => a.manifest.openRound - b.manifest.openRound)
    .pop();
  if (!run) return "null";
  const exam = read(run.dir, "exam.json", EXAM);
  const order: string[] = exam.questions.map((q: { id: string }) => q.id);
  const seen = new Set<string>();
  const questions = exam.questions.map((q: { id: string; kind: string; level: number; prompt: string; answer: string }) => {
    const first = !seen.has(q.kind) && !!seen.add(q.kind);
    return { id: q.id, kind: q.kind, level: q.level, ...(first ? { prompt: q.prompt.slice(0, 900), cut: q.prompt.length > 900, answer: q.answer } : {}) };
  });
  const runs = new Map<string, { model: string; track: string; marks: string[]; costs: number[] }>();
  for (const name of run.files.filter((name) => name.startsWith("answers/")))
    for (const r of read(run.dir, name, ANSWERS).records) {
      const key = `${r.track} ${r.model}`;
      if (!runs.has(key)) runs.set(key, { model: r.model, track: r.track, marks: [], costs: [] });
      const at = order.indexOf(r.questionId);
      if (at < 0) continue;
      runs.get(key)!.marks[at] = r.correct ? "r" : r.error || !r.extracted.trim() ? "n" : "w";
      runs.get(key)!.costs[at] = r.costNanoUsd;
    }
  // A run that skipped a question would leave a hole in its row; the hole is drawn as "no answer".
  const full = [...runs.values()].map((r) => ({ ...r, marks: order.map((_, i) => r.marks[i] ?? "n").join(""), costs: order.map((_, i) => r.costs[i] ?? 0) }));
  return JSON.stringify({ id: run.id, title: exam.title, questions, runs: full });
}

const published: Plugin = {
  name: "published-exams",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = decodeURIComponent((req.url ?? "").split("?")[0]!);
      if (path === "/api/exams.json") return res.setHeader("content-type", "application/json").end(index());
      if (path === "/api/stumps.json") return res.setHeader("content-type", "application/json").end(stumpIndex());
      // Only a file that the index lists is served: a path is matched against the list, never joined to a folder.
      const hit = path.startsWith("/exams/") ? [...folders(), ...stumps()].find(({ id, files }) => files.some((name) => path === `/exams/${id}/${name}`)) : undefined;
      if (!hit) return next();
      const name = path.slice(`/exams/${hit.id}/`.length);
      res.setHeader("content-type", name.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8").end(readFileSync(join(hit.dir, name)));
    });
  },
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "api/exams.json", source: index() });
    this.emitFile({ type: "asset", fileName: "api/stumps.json", source: stumpIndex() });
    for (const { id, dir, files } of [...folders(), ...stumps()]) for (const name of files) this.emitFile({ type: "asset", fileName: `exams/${id}/${name}`, source: readFileSync(join(dir, name)) });
  },
};

// The headers the host sends with every file (Cloudflare Pages reads _headers). The page may run only its own
// scripts, the engine's WebAssembly and the inline scripts of the built pages (by their hashes, taken from the built
// files), and may talk only to this site, drand's relays and the record chain's node, both read from the engine's
// source so they cannot drift apart. The exam folders and their index are public data that scripts elsewhere may read.
let out = ""; // where the build writes, --outDir included
const publicNodes = () => readFileSync(resolve(here, "../crates/ignot-core/src/chain.rs"), "utf8").match(/fn public_node[\s\S]*?\n}/)?.[0].match(/https:\/\/[^"]+/g) ?? [];
const headers: Plugin = {
  name: "headers",
  apply: "build",
  configResolved(config) {
    out = resolve(config.root, config.build.outDir);
  },
  closeBundle() {
    const inline = readdirSync(out)
      .filter((name) => name.endsWith(".html"))
      .flatMap((name) => [...readFileSync(join(out, name), "utf8").matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!))
      .map((code) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`);
    const relays = readFileSync(resolve(here, "../crates/ignot-core/src/drand.rs"), "utf8").match(/RELAYS[^=]*=\s*\[([^\]]*)\]/)?.[1]?.match(/https:\/\/[^"]+/g) ?? [];
    const nodes = publicNodes();
    if (relays.length < 2 || nodes.length < 1) throw new Error("the relays or the chain node were not found in the engine's source");
    const csp = [
      "default-src 'self'",
      `script-src 'self' 'wasm-unsafe-eval' ${[...new Set(inline)].join(" ")} https://static.cloudflareinsights.com`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      `connect-src 'self' ${[...relays, ...nodes].join(" ")} https://cloudflareinsights.com`,
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
    const rules = {
      "/*": [
        `Content-Security-Policy: ${csp}`,
        "X-Content-Type-Options: nosniff",
        "X-Frame-Options: DENY",
        "Referrer-Policy: strict-origin-when-cross-origin",
        "Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        "Cross-Origin-Opener-Policy: same-origin",
        "Strict-Transport-Security: max-age=31536000",
      ],
      "/assets/*": ["Cache-Control: public, max-age=31536000, immutable"],
      "/exams/*": ["Access-Control-Allow-Origin: *", "Cache-Control: public, max-age=300"],
      "/api/*": ["Access-Control-Allow-Origin: *", "Cache-Control: public, max-age=60"],
    };
    writeFileSync(join(out, "_headers"), Object.entries(rules).map(([path, lines]) => `${path}\n${lines.map((l) => `  ${l}`).join("\n")}\n`).join(""));
  },
};

export default defineConfig(({ command, isPreview }) => {
  serving = command === "serve" && !isPreview;
  return {
    plugins: [parts, published, headers],
    define: {
      __EXAMS__: index(), // the same index, for the pages themselves, and the answer sheet
      __SHEET__: sheet(),
      __STUMPS__: stumpIndex(), // the Stump page: its rounds, its calls, the token it burns and the chain's node
      __ABI__: stumpSelectors(),
      __SCREEN__: stumpScreen(),
      __TOKEN__: JSON.stringify(tokenAddress()),
      __NODE__: JSON.stringify(publicNodes()[0] ?? ""),
    },
    build: { rollupOptions: { input: ["index.html", "exam.html", "docs.html", "price.html", "stump.html", "404.html"].map((page) => resolve(here, page)) } },
  };
});
