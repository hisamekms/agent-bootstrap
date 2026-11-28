import { VERIFICATION_TAIL_LIMIT } from "./sandbox-runtime.ts";

const scanBytes = 4 * 1024 * 1024;
const before = 20;
const after = 5;
export const verificationGapMarker = "…";
const crossMarker = "✗";
export const verificationExcerptHeader = "== failure excerpt ==\n";
export const verificationTailHeader = "== tail ==\n";
// Mark the output format before guest text so a plain log cannot pose as an excerpt.
export const verificationExcerptFrame = "\0E";
export const verificationPlainFrame = "\0T";
export const verificationSectionTailBytes = 6 * 1024;
const excerptBytes =
  VERIFICATION_TAIL_LIMIT -
  128 -
  verificationSectionTailBytes -
  verificationExcerptFrame.length -
  verificationExcerptHeader.length -
  verificationTailHeader.length;

// Snapshot the bounded input through the opened descriptor. On systems where
// /dev/fd duplicates the descriptor, both reads would otherwise share its offset.
export const verificationOutputScript = String.raw`
verification_output() (
  file=$1
  exec 3<"$file" || exit 3
  if [ -f /proc/self/fd/3 ]; then
    file=/proc/self/fd/3
  elif [ -f /dev/fd/3 ]; then
    file=/dev/fd/3
  else
    exit 3
  fi
  case "${"${2:-excerpt}"}" in
    saved) tail -c ${VERIFICATION_TAIL_LIMIT} <"$file"; exit $? ;;
    plain) printf '\000T'; tail -c ${VERIFICATION_TAIL_LIMIT - verificationPlainFrame.length} <"$file"; exit $? ;;
  esac

  snapshot="${"${p%/*}"}/snapshot"
  rm -f -- "$snapshot" || exit 3
  trap 'rm -f -- "$snapshot"' 0
  (umask 077; set -C; tail -c ${scanBytes} <"$file" >"$snapshot") || exit 3
  if diagnostic=$(
    exec 2>/dev/null
    clipped=0
    if [ "$(wc -c <"$snapshot")" -eq ${scanBytes} ]; then clipped=1; fi
    # Time out awk itself so both the parser and its bounded input pipe finish
    # before falling back. The dot preserves trailing newlines in the substitution.
    LC_ALL=C tr -d '\000' <"$snapshot" | LC_ALL=C timeout 2 awk -v clipped="$clipped" '
      BEGIN { gap = "${verificationGapMarker}\n"; oldest = 1 }

      function emit(line, number, separator) {
        if (number <= emitted || length(line) > ${excerptBytes}) return
        if (number > emitted + 1) separator = gap
        if (length(excerpt) + length(separator) + length(line) > ${excerptBytes}) {
          full = 1
          return
        }
        excerpt = excerpt separator line
        emitted = number
      }

      # The first record may start in the middle of a credential.
      NR == 1 && clipped { oldest = 2; next }

      {
        line = $0 "\n"
        if (line == "${verificationExcerptHeader.trimEnd()}\n" || line == "${verificationTailHeader.trimEnd()}\n")
          line = "> " line

        # Keep complete lines and evict each stored line at most once.
        size = length(line)
        while (oldest < NR && tailSize + size > ${verificationSectionTailBytes}) {
          tailSize -= length(tail[oldest])
          delete tail[oldest++]
        }
        if (size <= ${verificationSectionTailBytes}) {
          tail[NR] = line
          tailSize += size
        } else oldest = NR + 1

        if (full) next
        if (size <= ${excerptBytes}) {
          lower = tolower($0)
          if (lower ~ /\(fail\)|error:|expect\(|${crossMarker}/ ||
              lower ~ /(^|[^a-z0-9_])(fail|failed|assertionerror|expected|received|panic|traceback|exception)([^a-z0-9_]|$)/) {
            # Reserve space for the match before choosing its preceding lines.
            available = ${excerptBytes} - length(excerpt) - size
            if (NR > emitted + 1) available -= length(gap)
            if (available < 0) full = 1
            else {
              first = NR
              for (i = NR - 1; i > emitted && i >= NR - ${before}; i--) {
                previous = context[i % ${before}]
                if (previous == "" || length(previous) > available) break
                first = i
                available -= length(previous)
              }
              for (i = first; i < NR; i++) emit(context[i % ${before}], i)
              through = NR + ${after}
            }
          }
        }
        if (NR <= through && !full) emit(line, NR)
        context[NR % ${before}] = size <= ${excerptBytes} ? line : ""
      }

      END {
        if (excerpt == "") exit 1
        printf "%s%s%s", "${verificationExcerptHeader.trimEnd()}\n", excerpt, "${verificationTailHeader.trimEnd()}\n"
        if (tailSize == 0) printf "%s", gap
        else for (i = oldest; i <= NR; i++) printf "%s", tail[i]
      }
    ' && printf '.'
  ); then
    printf '\000E%s' "${"${diagnostic%.}"}"
  else
    printf '\000T'
    tail -c ${VERIFICATION_TAIL_LIMIT - verificationPlainFrame.length} "$snapshot"
  fi
)
`;
