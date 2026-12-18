# Repository Security Gate

`od-harness` enforces the repository security gate standard (G1-G6) on pull requests and pushes to `main`.

## Gate overview

| Gate                                          | Level      | Check / Asset                                                             | Enforcement                                 |
| --------------------------------------------- | ---------- | ------------------------------------------------------------------------- | ------------------------------------------- |
| **G1 · Secret Scan**                          | L0         | `.security/gitleaks.toml` + `secret-scan` job                             | Hard block (no waiver)                      |
| **G2 · Semgrep Security Rules**               | L1         | `.security/semgrep-rules.yml` + `static-security-rules` job               | Hard block on PR diff (`--baseline-commit`) |
| **G3 · Security Contract & Regression Tests** | L0 / L1    | `test/security/` + `security-contract-tests` job                          | Hard block                                  |
| **G4 · Supply Chain & IaC Gate**              | L1         | `supply-chain-and-iac` job (Trivy `vuln,misconfig` + `pnpm audit --prod`) | Hard block on `CRITICAL`/`HIGH`             |
| **G5 · Sensitive Path Ownership & AI Audit**  | L2         | `.github/CODEOWNERS` + `.security/ai-security-prompt.md`                  | Security owner review                       |
| **G6 · Developer & Agent Redlines**           | Prevention | `AGENTS.md` (`Security coding redlines`)                                  | Enforced at authoring time                  |

## Required status checks

In GitHub Branch Protection for `main` (and `release/*`), mark the four jobs in `.github/workflows/security-gate.yml` as required status checks and enable **Require review from Code Owners**:

- `G1 · Secret Scan`
- `G2 · Semgrep Security Rules`
- `G3 · Security Contract & Regression Tests`
- `G4 · Supply Chain & IaC Gate`

## Local verification

Run the security contract and regression suite locally:

```sh
pnpm exec vitest run test/security/
```

Run the production dependency audit locally:

```sh
pnpm audit --prod --audit-level=high
```

## Waiver policy

- **L0 findings** (real leaked secrets, security regression test failures) cannot be waived and must be fixed.
- **L1 findings** require an explicit inline waiver comment with owner and expiration date (`// security-waiver: <reason> (owner: @<handle>, expires: YYYY-MM-DD)`) approved by a `CODEOWNERS` security owner.
- **Placeholder secrets in tests** must use the `test_dummy_key_` prefix allowlisted in `.security/gitleaks.toml`.
