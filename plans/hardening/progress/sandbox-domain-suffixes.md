# sandbox-domain-suffixes progress
- [x] 1 read policy.ts parseSandboxDomain, policy.test.ts, cli agent.ts (Claude sandbox line), README bullet
- [x] 2 policy.ts: reject public-suffix wildcards, numeric-label wildcards, pin IPv4; sandboxDomainWarnings
- [x] 3 export from index; CLI prints warnings
- [x] 4 tests (policy.test.ts) + README sentence
- [x] 5 build + focused vitest + tsc
- README bullet + apps/vscode/CHANGELOG.md sentence updated; policy.test.ts 75 pass
- build-locked ok; vitest policy, claude, policy-readme, cli agent, cli index: 190 pass; tsc -b agent-adapters cli clean; oxlint touched files clean. DONE

## Review fixes
- [x] should-fix: public-suffix error no longer says "which anyone can register" (false for gov/ac/sch...); now "covers every site registered under X"; comment explains restricted labels; tests pin *.co.uk and *.gov.uk wording
- [x] nit: shared hosting list adds run.app, r2.dev, cloudfunctions.net, azureedge.net, up.railway.app, replit.app; regional S3 (s3.<region>/s3-website-<region>.amazonaws.com) and Blogger country domains (blogspot.co.uk, blogspot.de) warn; comment says best-effort; tests added
- [x] nit: README/CHANGELOG say the CLI prints the warning (VS Code: MultiCode output channel) instead of "the host gets a warning"; agent.test.ts pins the warning line right after the "Claude sandbox:" line
- build-locked ok; vitest policy, agent (cli), policy-readme, claude: 182 pass; tsc -b agent-adapters cli clean; oxlint clean. DONE
