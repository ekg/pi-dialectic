# Stage 1 Discoveries — d-20261225T222359-c6c974c6

## Findings
- `input.txt` contains exactly four numbers, one line, space-separated: 84, 36, 17, 29.
- GCD(84, 36) = 12 (via prime factorization: 84 = 2x2x3x7, 36 = 2x2x3x3; common = 2x2x3).
- LCM(84, 36) = (84 x 36) / 12 = 3024 / 12 = 252.
- Sum of all four numbers: 84 + 36 + 17 + 29 = 166.
- Results with arithmetic shown were written to `answer1.txt` and read back successfully; file contents match the computed values exactly.

## Surprises
- None. The input matched the objective's stated numbers (84 and 36 as the first two), and all arithmetic resolved to integers with no rounding ambiguity.

## Open questions
- None remaining for this stage; all computations are verified against the file read-back.
