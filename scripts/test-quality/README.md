# Check test assertions

Write a test that fails when a caller-visible contract breaks and passes after
an internal refactor. Delete the test if another test already proves the same
behavior. The PR lint job rejects three common substitutes for behavior:

| Diagnostic | What to assert instead |
| --- | --- |
| `source-text` | Run the code and check the result, or parse a public artifact and check its meaning. |
| `package-version` | Exercise the dependency, or compare the resolved version with the declared release input if identity is the contract. |
| `file-count` | Check required paths, open the artifact, or run its consumer. For a cleanup test, assert that the relevant output is gone. |

Run the same check locally after staging new test files:

```sh
node scripts/test-quality/check.cjs --base HEAD
```

The check parses changed JavaScript and TypeScript test files. It traces common
`assert` and `expect` patterns through local constants. It rejects new findings
relative to the base, not existing findings that a change leaves alone. It does
not analyze imported helpers or decide whether a test is redundant. Use code
review to catch those cases.
