# Stage 2 Discoveries — d-20261225T222359-c6c974c6

## Findings
- input.txt parses to exactly four integers: 84, 36, 17, 29 (matches answer1.txt).
- SHA-256 digests, each computed and independently rechecked with two tools (sha256sum and python hashlib, both agreeing):
  - input.txt  = fb6f31e4b54275edc342e8dcc4e157d02cdbaab3900acbfd3a34f6ec04f6cacd
  - answer1.txt = 9ebee3d370926d0c58af6f75b8b7d0165467e5bc7130f946824ed0df11305175
  - reconciliation content = caa3ff0689bfe25c09980d723aa464f533a938325aedcbc6c64284d584deb31a
- Reconciliation digest convention: the final line of reconciliation2.txt is a digest line covering all lines above it (a file cannot contain its own full hash). Replacing the placeholder with the real digest left the covered body unchanged, and a post-write recheck confirmed recorded digest == recomputed body digest.
- Factorizations: 84 = 2^2·3·7; 36 = 2^2·3^2; 17 and 29 are both prime.
- GCD(84,36) = 12 by both prime-exponent min and Euclidean algorithm (84 mod 36 = 12; 36 mod 12 = 0).
- LCM(84,36) = 252 by both prime-exponent max (2^2·3^2·7) and product/GCD (3024/12).
- Sum = 166 by grouped addition ((84+36)+(17+29) = 120+46) and tens/units cross-check (140+26).
- All comparisons against answer1.txt recorded as PASS (9 PASS lines; zero failing comparisons).

## Surprises
- First attempt at the independent body-digest recheck failed (AssertionError): my python one-liner stripped only the trailing newline, not the digest-line itself, so the hashed body differed from `head -n -1`. Fixed by dropping the last real line explicitly; digests then agreed.
- `grep -c "FAIL"` on the final file returns 1, but the sole occurrence is the literal sentence "No FAIL entries." — not a failing comparison.

## Open questions
- None for this stage. The self-referential "digest of the completed reconciliation content" was resolved by hashing the body above the digest line; a different convention (e.g., digest recorded externally) would also be defensible but was not required by the acceptance criteria.

Discoveries note for this stage: .pi/dialectic/runs/d-20261225T222359-c6c974c6/discoveries/stage-2.md (this file). No other files under .pi/dialectic/ were edited.
