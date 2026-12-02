# Fixtures

Made-up Stump rounds for the Stump page's tests and the development server. They are not real rounds: the
StumpBox address, the transactions, the submitters and every model's answer in them are invented. They were
written with the round runner's own code, so they read and verify like real round files; only the drand
signatures that open them are real.

The development server (`npm run dev`) shows them as past rounds. The build never publishes them: it reads
Stump rounds from `exams/` only.
