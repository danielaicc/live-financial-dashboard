# Contributing

Thanks for wanting to help. This is a free, open-source personal project, so
please be patient with response times.

## Ways to help

- **Report a bug or a bank file that did not import** by opening an issue.
- **Suggest an idea** by opening an issue before writing a lot of code, so we
  can agree on the approach first.
- **Send a fix or a feature** as a pull request (steps below).

## Never share real financial data

Issues and pull requests here are public. Do not post, attach or commit:

- real bank files (CSV, QFX, OFX, PDF), statements or screenshots of your accounts
- account or card numbers, balances, or transactions that are really yours
- your `.env` file, Plaid keys, dashboard password, or database file

If a bank's CSV is not recognized, share only its **column names** (the first
line) and two or three **made-up** rows in the same shape.

Found a security problem? Do not open a public issue. See
[SECURITY.md](SECURITY.md).

## Making a change

1. Fork the repository on GitHub and clone your fork.
2. `npm install`, then `npm test`. Everything runs offline with a fake
   Plaid; you do not need Plaid keys or a bank account.
3. Create a branch, make your change, and add or update a test for it.
4. Run `npm test` again. All tests must pass.
5. Open a pull request against `main` and describe what changed and why.

A maintainer reviews every pull request. Nothing reaches `main` without the
maintainer's approval.

## Guidelines

- Plain JavaScript (Node.js 22+), no build step, and as few dependencies as
  possible. Please ask before adding a dependency.
- Keep it easy for non-programmers to run: anything a user sees (messages,
  docs, setup steps) should be in plain language.
- Money is stored as integer cents. Money in is positive, money out negative.
- Adding a bank's CSV layout is one entry in `CSV_FORMATS`; see
  [docs/IMPORT.md](docs/IMPORT.md#adding-a-bank).
- Test data must be invented. Use obviously fictional names and merchants.
- Database changes go in a new numbered file in `src/db/migrations/`; never
  edit a migration that has already been released.

## The tour video

If you add a major feature, please also give it a few seconds in the tour
video: it is a few lines in one file, explained in [demo/TOUR.md](demo/TOUR.md).
It is never required for a merge and can follow later.

## License

By contributing, you agree that your contribution is licensed under the
project's [MIT License](LICENSE).
