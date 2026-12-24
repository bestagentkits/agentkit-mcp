/** The small shell programs a workspace needs. Values always arrive as arguments, never as code. */

/** Exit codes of the scripts below, outside the range that Git and coreutils use. */
export const EXIT = { missing: 44, outside: 45, notAFile: 46, tooLarge: 47, nested: 48, unreadable: 49 } as const;

/**
 * Ends every process of the workspace user except this shell. Refuses to run as
 * root, whose processes include the container's own. A zombie has no `exe` and is skipped.
 */
export const REAP = `[ "$(id -u)" != 0 ] || exit 126
reap() {
  left=1
  while [ -n "$left" ]; do
    left=
    for p in /proc/[0-9]*; do
      [ -O "$p" ] && [ "$p" != "/proc/$$" ] && [ -e "$p/exe" ] || continue
      kill -KILL "\${p#/proc/}" 2>/dev/null && left=1
    done
  done
}
reap`;

/**
 * Runs `$2…` for at most `$1` seconds. `timeout` signals the whole process group; the final reap
 * also ends what left the group, so no ordinary process changes files after a command has returned.
 */
export const RUN = `${REAP}
limit=$1
shift
timeout --kill-after=2 "$limit" "$@"
code=$?
reap
exit $code`;

/**
 * `mine` is true for a live process of the workspace user, and `me` is that user. Whose a process is comes from
 * its status, split at line ends only, because its name may hold anything else. The owner of its entry under
 * `/proc` does not tell: it is root's for a process whose program the user may not read. A process whose main
 * thread has ended reads as a zombie while its other threads run on, so only the thread count tells.
 */
const MINE = `me=$(id -u)
[ "$me" != 0 ] || exit 126
mine() {
  state=
  { while IFS= read -r line; do
    case "$line" in
      State:*) state=$line ;;
      Uid:*) set -- $line; [ "$2" = "$me" ] || [ "$3" = "$me" ] || [ "$4" = "$me" ] || [ "$5" = "$me" ] || return 1 ;;
      Threads:*)
        set -- $line
        case "$state" in *'(zombie)'* | *'(dead)'*) [ "$2" -gt 1 ]; return ;; esac
        return 0 ;;
    esac
  done; } 2>/dev/null < "$1/status"
  return 1
}`;

/**
 * As `REAP`, but finds the user's processes with `mine` and leaves the session `$1` of the preview server alone,
 * as long as its leader is the process that started at `$2`; both are dropped from the arguments. `stat` is read
 * after the last closing bracket, because the process name before it is free text, and by the shell itself, so that
 * no other cleanup can end a helper of this one and make it mistake the server for a stranger. A process that
 * cannot be read is looked at again.
 */
export const REAP_SPARING = `${MINE}
spare=$1
since=$2
shift 2
look() {
  line=
  { while IFS= read -r part || [ -n "$part" ]; do line="$line $part"; done; } 2>/dev/null < "/proc/$1/stat"
  [ -n "$line" ] || return 1
  set -f
  set -- \${line##*) }
  set +f
  session=$4
  start=\${20}
}
reap() {
  left=1
  while [ -n "$left" ]; do
    left=
    kept=
    if look "$spare"; then
      if [ "$session" = "$spare" ] && [ "$start" = "$since" ]; then kept=$spare; fi
    elif [ -e "/proc/$spare/stat" ]; then
      left=1
      continue
    fi
    for p in /proc/[0-9]*; do
      [ "$p" != "/proc/$$" ] && mine "$p" || continue
      if [ -n "$kept" ]; then
        if ! look "\${p#/proc/}"; then
          [ ! -e "$p/stat" ] || left=1
          continue
        fi
        [ "$session" != "$kept" ] || continue
      fi
      kill -KILL "\${p#/proc/}" 2>/dev/null && left=1
    done
  done
}
reap`;

/** `RUN` while a preview server runs: `$1` and `$2` name its session as for `REAP_SPARING`. */
export const RUN_SPARING = `${REAP_SPARING}
limit=$1
shift
timeout --kill-after=2 "$limit" "$@"
code=$?
reap
exit $code`;

/** Checks out exactly commit `$2` of the repository at `$1`. */
export const CHECKOUT = `set -e
git init -q .
git remote add origin "$1"
git fetch -q --depth=1 origin "$2"
git checkout -q --detach "$2"
[ "$(git rev-parse HEAD)" = "$2" ]`;

/** The repository's own Git settings and hooks must not change what is captured. */
const GIT = `export GIT_NO_REPLACE_OBJECTS=1
index=$(mktemp -u)
trap 'rm -f "$index" "$index.lock"' EXIT
export GIT_INDEX_FILE="$index"
git() {
  command git -c core.fileMode=true -c core.symlinks=true -c core.autocrlf=false -c core.fsmonitor=false \\
    -c core.hooksPath=/dev/null -c core.excludesFile=/dev/null "$@"
}`;

/**
 * Lists the files that Git tracks although they are ignored; `git add` alone would leave them out.
 * Conflicted ones count as merged, because their content is read from the workspace anyway.
 */
const FORCED = `git ls-files -z --stage --cached --ignored --exclude-standard | sed -z -E 's/^([0-7]+ [0-9a-f]+) [123]\\t/\\1 0\\t/'`;

/**
 * Prints the change against `$1`: edited, new, deleted, binary and mode-changed files. A scratch
 * index leaves the agent's own index alone. Ignored files are part of it only when the agent's index
 * has them. A nested repository would be stored as a bare commit id and lose its files, or fail
 * `git add` when it has no commit, so it is refused.
 */
export const CAPTURE = `set -e
${GIT}
git read-tree "$1"
(unset GIT_INDEX_FILE; ${FORCED}) | git update-index -z --index-info
if ! git add -A; then
  # Only nested repositories are listed with a slash at the end.
  if git ls-files -z --others --exclude-standard | grep -qz '/$'; then exit ${EXIT.nested}; fi
  if [ -n "$(find . -path ./.git -prune -o \\( -type f -o -type d \\) ! -readable -print -quit 2>/dev/null)" ]; then
    exit ${EXIT.unreadable}
  fi
  exit 1
fi
if git diff --cached --raw --no-renames "$1" | grep -q '^:[0-7]* 160000 '; then exit ${EXIT.nested}; fi
git diff --cached --binary --full-index --unified=3 --no-renames --no-relative --no-color --no-ext-diff \\
  --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/ "$1"`;

/**
 * Applies the patch on stdin to a fresh checkout of `$1` and leaves it as uncommitted work. `--reset`
 * overwrites files that Git sees as modified right after a checkout, such as CRLF files marked `text`.
 * Ignored files go into the agent's index, or the next capture would miss them.
 */
export const APPLY = `set -e
${GIT}
git read-tree "$1"
git apply --cached --binary --whitespace=nowarn -
tree=$(git write-tree)
git read-tree "$1"
git update-index -q --refresh || true
git read-tree --reset -u "$tree"
${FORCED} | (unset GIT_INDEX_FILE; git update-index -z --index-info)`;

/** Resolves `$2` inside workspace `$1`, following symlinks, into `real`. */
const RESOLVE = `real=$(realpath -m -- "$2") || exit ${EXIT.missing}
case "$real" in "$1"/*) ;; *) exit ${EXIT.outside} ;; esac`;

/** Prints the resolved directory `$2`. */
export const DIRECTORY = `if [ "$(realpath -m -- "$2")" = "$1" ]; then printf %s "$1"; exit; fi
${RESOLVE}
[ -d "$real" ] || exit ${EXIT.missing}
printf %s "$real"`;

/** Prints file `$2` when it has at most `$3` bytes. */
export const READ = `${RESOLVE}
[ -e "$real" ] || exit ${EXIT.missing}
[ -f "$real" ] || exit ${EXIT.notAFile}
[ "$(stat -c %s -- "$real")" -le "$3" ] || exit ${EXIT.tooLarge}
exec cat -- "$real"`;

/** Writes the `$3` bytes on stdin to file `$2` and creates its directories. */
export const WRITE = `${RESOLVE}
if [ -e "$real" ] && [ ! -f "$real" ]; then exit ${EXIT.notAFile}; fi
mkdir -p -- "\${real%/*}" && cat > "$real" && [ "$(stat -c %s -- "$real")" = "$3" ]`;
